# Bucket setup <!-- omit from toc -->

The actions never delete anything because of age. Retention is handled entirely by the bucket's **lifecycle rules**,
based on an object tag the upload action sets. So a bucket is only usable once it has the rules below.

## Contents <!-- omit from toc -->

- [Requirements at a glance](#requirements-at-a-glance)
- [Retention classes](#retention-classes)
- [Lifecycle configuration](#lifecycle-configuration)
- [Permissions](#permissions)
- [Provider: Scaleway](#provider-scaleway)
- [Provider: AWS](#provider-aws)
- [Other providers](#other-providers)

## Requirements at a glance

| Setting                | Value                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| Purpose                | dedicated to artifacts (the 90-day rule applies to **every** object in the bucket)       |
| Public access          | bucket private, no public access (how: see the provider sections below)                  |
| Versioning             | off                                                                                      |
| Lifecycle rules        | 6 tag rules + 1 default rule + 1 multipart cleanup rule (below)                          |
| Server-side encryption | provider default is fine                                                                 |
| Credentials            | one key for uploading/downloading, optionally a second read-only key for presigned links |

## Retention classes

The upload action tags every object with `s3-artifact-retention=<n>d`. Requested `retention-days` are rounded **up**
to the next class (never shorter than requested):

| Class | Tag value  | Rule                                                    |
| ----- | ---------- | ------------------------------------------------------- |
| 1     | `1d`       | `retention-1d`                                          |
| 2     | `2d`       | `retention-2d`                                          |
| 3     | `3d`       | `retention-3d`                                          |
| 7     | `7d`       | `retention-7d`                                          |
| 14    | `14d`      | `retention-14d`                                         |
| 30    | `30d`      | `retention-30d`                                         |
| 90    | _(no tag)_ | `retention-default-90d` (applies to all objects anyway) |

If several rules match an object, the earliest expiration wins. Lifecycle runs roughly once a day and counts in whole
days, so objects disappear up to about a day later than the nominal retention.

If a rule for a class is missing, objects of that class silently stay until the 90-day rule removes them. The actions
cannot check this (they have no bucket-level permissions), so verify the configuration after creating the bucket.

## Lifecycle configuration

`lifecycle.json`:

```json
{
  "Rules": [
    { "ID": "retention-1d", "Status": "Enabled", "Filter": { "Tag": { "Key": "s3-artifact-retention", "Value": "1d" } }, "Expiration": { "Days": 1 } },
    { "ID": "retention-2d", "Status": "Enabled", "Filter": { "Tag": { "Key": "s3-artifact-retention", "Value": "2d" } }, "Expiration": { "Days": 2 } },
    { "ID": "retention-3d", "Status": "Enabled", "Filter": { "Tag": { "Key": "s3-artifact-retention", "Value": "3d" } }, "Expiration": { "Days": 3 } },
    { "ID": "retention-7d", "Status": "Enabled", "Filter": { "Tag": { "Key": "s3-artifact-retention", "Value": "7d" } }, "Expiration": { "Days": 7 } },
    { "ID": "retention-14d", "Status": "Enabled", "Filter": { "Tag": { "Key": "s3-artifact-retention", "Value": "14d" } }, "Expiration": { "Days": 14 } },
    { "ID": "retention-30d", "Status": "Enabled", "Filter": { "Tag": { "Key": "s3-artifact-retention", "Value": "30d" } }, "Expiration": { "Days": 30 } },
    { "ID": "retention-default-90d", "Status": "Enabled", "Filter": { "Prefix": "" }, "Expiration": { "Days": 90 } },
    { "ID": "abort-incomplete-multipart", "Status": "Enabled", "Filter": { "Prefix": "" }, "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 } }
  ]
}
```

Apply and verify with the AWS CLI:

```bash
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://lifecycle.json
```

```bash
aws s3api get-bucket-lifecycle-configuration --bucket <bucket>
```

`"Filter": {}` instead of `"Filter": { "Prefix": "" }` in the read-back rules means the same.

## Permissions

The actions only work on objects; they never touch bucket settings.

| Key                | Used by                   | S3 actions                                                             |
| ------------------ | ------------------------- | ---------------------------------------------------------------------- |
| writer             | `upload` (and `download`) | `s3:PutObject`, `s3:PutObjectTagging`, `s3:GetObject`, `s3:ListBucket` |
| reader (optional)  | `download` only           | `s3:GetObject`, `s3:ListBucket`                                        |
| presign (optional) | signing links in `upload` | `s3:GetObject`                                                         |

No `s3:DeleteObject`: deletion is the lifecycle's job, the actions never delete anything.

Consequently an artifact cannot be overwritten: uploading the same artifact name twice within one run attempt fails.
(Replacing it without delete permissions could only add files, leftovers of the first upload would end up in
downloads.) A re-run is not affected, every run attempt gets its own folder.

## Provider: Scaleway

Scaleway supports everything the actions need: lifecycle rules with tag filters, SHA256 checksums and presigned links
that serve `text/html` inline. Expired objects are deleted without leaving delete markers. Scaleway's lifecycle runs
can lag behind by a few days, so objects may stay longer than their retention class, never shorter.

- **Endpoint:** `https://s3.<region>.scw.cloud` (e.g. `https://s3.fr-par.scw.cloud`), region `fr-par`.
- **Public access:** Scaleway buckets are private by default; keep the bucket ACL `private` and do not add a public
  bucket policy. There is no separate "block public access" switch.
- **Versioning:** off.
- **Project:** put the bucket into its **own Scaleway project**. IAM permission sets for Object Storage apply to a whole
  project, so a dedicated project limits the keys to this bucket without needing a bucket policy.
- **IAM:** one IAM application per key, each with a policy scoped to that project:

  | Application                       | Permission sets                                         |
  | --------------------------------- | ------------------------------------------------------- |
  | `gh-artifacts-writer`             | `ObjectStorageObjectsRead`, `ObjectStorageObjectsWrite` |
  | `gh-artifacts-reader` (optional)  | `ObjectStorageObjectsRead`                              |
  | `gh-artifacts-presign` (optional) | `ObjectStorageObjectsRead`                              |

  According to Scaleway's documentation, `ObjectStorageObjectsRead` covers `GetObject`, `HeadObject` and
  `ListObjectsV2`, and `ObjectStorageObjectsWrite` covers objects and their tags. Neither includes deleting objects or
  changing bucket settings. If listing objects fails with these sets, add `ObjectStorageBucketsRead` (read-only) to the
  writer and reader. New permissions can take a few minutes to apply.

- **API keys:** the key's **preferred project must be the bucket's project**; Scaleway's S3 API resolves buckets in
  that project only. The preferred project alone grants nothing, the IAM policy above is still needed. Symptom of a
  wrong preferred project is a misleading error, not `AccessDenied`:

  ```text
  An error occurred (MethodNotAllowed) when calling the GetBucketPolicy operation:
  The specified method is not allowed against this resource.
  ```

  (Some calls, e.g. `get-bucket-lifecycle-configuration`, still work with such a key.)

- **Key expiration:** organizations can enforce an expiry date on API keys. When the writer key expires, all uploads
  using it fail at once; when the presign key expires, all links signed with it stop working. Rotate keys before
  `expires_at`, and remember that a link never outlives its signing key (see [Presigned links](../README.md#presigned-links)).
- **Encryption:** with SSE-KMS the keys additionally need Key Manager permissions. The default encryption needs nothing
  extra.
- **Bucket policy (alternative to a dedicated project):** once a bucket has a policy, access requires an allow in both
  IAM and the bucket policy. Users and applications not listed lose access (only the organization owner can still edit
  the policy), so list your admins too; in the console, keep "Maintain access to bucket" ticked.

OpenTofu/Terraform sketch (provider `scaleway/scaleway`):

```hcl
resource "scaleway_object_bucket" "artifacts" {
  name       = "<bucket>"
  region     = "fr-par"
  project_id = scaleway_account_project.artifacts.id

  versioning {
    enabled = false
  }

  dynamic "lifecycle_rule" {
    for_each = [1, 2, 3, 7, 14, 30]
    content {
      id      = "retention-${lifecycle_rule.value}d"
      enabled = true
      tags    = { "s3-artifact-retention" = "${lifecycle_rule.value}d" }
      expiration {
        days = lifecycle_rule.value
      }
    }
  }

  lifecycle_rule {
    id      = "retention-default-90d"
    enabled = true
    expiration {
      days = 90
    }
  }

  lifecycle_rule {
    id                                     = "abort-incomplete-multipart"
    enabled                                = true
    abort_incomplete_multipart_upload_days = 1
  }
}
```

After `apply`, check the result with `get-bucket-lifecycle-configuration` (above): the rules must match
`lifecycle.json`, in particular the tag filters.

## Provider: AWS

- Block public access:

  ```bash
  aws s3api put-public-access-block --bucket <bucket> --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  ```

- Lifecycle: `lifecycle.json` above, unchanged.
- IAM policy for the writer (reader: drop the two `Put` actions; presign: only `s3:GetObject`):

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::<bucket>" },
      { "Effect": "Allow", "Action": ["s3:PutObject", "s3:PutObjectTagging", "s3:GetObject"], "Resource": "arn:aws:s3:::<bucket>/*" }
    ]
  }
  ```

- With OIDC (`aws-actions/configure-aws-credentials`), presigned links are valid at most as long as the temporary
  session; use a long-lived presign key if links must last for days.

## Other providers

The bucket must support lifecycle rules **with tag filters**, object tagging and SigV4 presigned URLs. Many
S3-compatible stores support only prefix filters; with those, every artifact would stay until the default rule expires
it. Please check before relying on a provider (for MinIO also set `path-style`).
