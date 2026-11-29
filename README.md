# S3 Artifact Transfer (GitHub Action) <!-- omit from toc -->

## Contents <!-- omit from toc -->

- [Summary](#summary)
- [Usage](#usage)
  - [Common inputs](#common-inputs)
  - [`upload`](#upload)
  - [`download`](#download)
- [Bucket setup](#bucket-setup)
  - [Requirements at a glance](#requirements-at-a-glance)
  - [Retention classes](#retention-classes)
  - [Lifecycle configuration](#lifecycle-configuration)
  - [Permissions](#permissions)
  - [Presigned links](#presigned-links)
  - [Provider: Scaleway](#provider-scaleway)
  - [Provider: AWS](#provider-aws)
  - [Other providers](#other-providers)
- [Development](#development)

## Summary

Upload and download GitHub Actions artifacts to your own S3-compatible bucket instead of GitHub's artifact storage.

> **Status:** pre-1.0. Inputs and behaviour may still change until v1.

## Usage

Example GitHub Workflow

```yaml
jobs:
  build:
    runs-on: ubuntu-latest # or self-hosted
    env:
      AWS_ACCESS_KEY_ID: ${{ vars.ARTIFACTS_ACCESS_KEY_ID }} # provide in your repo
      AWS_SECRET_ACCESS_KEY: ${{ secrets.ARTIFACTS_SECRET_ACCESS_KEY }} # provide in your repo
    steps:
      - run: ./build.sh
      - uses: u-niq/s3-artifact-transfer/upload@v1
        with:
          bucket: my-artifacts-bucket
          endpoint: https://s3.fr-par.scw.cloud
          region: fr-par
          name: report
          path: |
            reports/**
            !reports/**/*.tmp
          retention-days: 7
          presign-days: 7

  check:
    needs: build
    runs-on: ubuntu-latest # or self-hosted
    env:
      AWS_ACCESS_KEY_ID: ${{ vars.ARTIFACTS_ACCESS_KEY_ID }} # provide in your repo
      AWS_SECRET_ACCESS_KEY: ${{ secrets.ARTIFACTS_SECRET_ACCESS_KEY }} # provide in your repo
    steps:
      - uses: u-niq/s3-artifact-transfer/download@v1
        with:
          bucket: my-artifacts-bucket
          endpoint: https://s3.fr-par.scw.cloud
          region: fr-par
          name: report
          path: report
      - run: ./check-reports.sh
```

Credentials come from the environment only (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, or
`aws-actions/configure-aws-credentials`). The runner needs **AWS CLI v2 ≥ 2.13** (preinstalled on GitHub-hosted
runners; self-hosted runners must bring it: [installation](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)).
Both actions are JavaScript actions on `node24` (no build, no dependencies; only the S3 calls go to the AWS CLI), so
self-hosted runners need a runner version that supports `node24`. Linux runners are explicitly supported. macOS
runners should work as well, but are not tested. Windows runners are not supported.

Files are stored one by one (no zip) at `<prefix><owner>/<repo>/<run-id>/<run-attempt>/<name>/<path>`.

### Common inputs

| Input        | Default | Description                          |
| ------------ | ------- | ------------------------------------ |
| `bucket`     |         | Bucket name (required)               |
| `prefix`     | `""`    | Key prefix inside the bucket         |
| `endpoint`   | `""`    | S3 endpoint URL, empty = AWS         |
| `region`     | `""`    | Region, empty = from the environment |
| `path-style` | `false` | Path-style addressing (MinIO)        |

### `upload`

| Input                                                 | Default | Description                                                                                         |
| ----------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `name`                                                |         | Artifact name (required). Must be unique per run attempt: a second upload with the same name fails. |
| `path`                                                |         | Files, directories or globs (`*`, `**`, `?`, `[...]`), one per line; `!` excludes (required)        |
| `retention-days`                                      | `90`    | 1–90, rounded up to the next [retention class](#retention-classes)                                  |
| `content-type`                                        | `""`    | Content-Type for all files; empty = from the file extension                                         |
| `if-no-files-found`                                   | `warn`  | `warn`, `error` or `ignore`                                                                         |
| `include-hidden-files`                                | `false` | Include files and directories starting with a dot                                                   |
| `presign-days`                                        | `0`     | Create [presigned links](#presigned-links) valid for 1–7 days; 0 = none                             |
| `presign-access-key-id` / `presign-secret-access-key` | `""`    | Separate key to sign the presigned links                                                            |
| `summary`                                             | `auto`  | Job summary table with links: `auto` (only in private repositories, with links), `true`, `false`    |

Paths inside the artifact are relative to the common directory of all patterns, as with `actions/upload-artifact`.

Outputs: `artifact-uri` (`s3://` URI of the artifact folder), `files` (JSON array of `path`, `key`, `size`, `url`).

### `download`

| Input            | Default      | Description                                                                                   |
| ---------------- | ------------ | --------------------------------------------------------------------------------------------- |
| `name`           | `""`         | Artifact name; empty = all artifacts of the run                                               |
| `path`           | workspace    | Destination directory. Without `name`, each artifact goes into a subdirectory named after it. |
| `merge-multiple` | `false`      | Without `name`: all artifacts into `path` directly                                            |
| `repository`     | current repo | `owner/name`                                                                                  |
| `run-id`         | current run  | Required with another `repository`                                                            |
| `run-attempt`    | `""`         | Use only this attempt                                                                         |

Per artifact name the newest run attempt that has it wins; in the current run only attempts up to the current one count.
So re-running only a failed download job finds the artifact uploaded in the first attempt.

Outputs: `download-path`, `artifacts` (JSON array of `name`, `attempt`, `files`).

## Bucket setup

The actions never delete anything because of age. Retention is handled entirely by the bucket's **lifecycle rules**,
based on an object tag the upload action sets. So a bucket is only usable once it has the rules below.

### Requirements at a glance

| Setting                | Value                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| Purpose                | dedicated to artifacts (the 90-day rule applies to **every** object in the bucket)       |
| Public access          | bucket private, no public access (how: see the provider sections below)                  |
| Versioning             | off                                                                                      |
| Lifecycle rules        | 6 tag rules + 1 default rule + 1 multipart cleanup rule (below)                          |
| Server-side encryption | provider default is fine                                                                 |
| Credentials            | one key for uploading/downloading, optionally a second read-only key for presigned links |

### Retention classes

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

### Lifecycle configuration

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

### Permissions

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

### Presigned links

A presigned link only allows `GET` on exactly one object until it expires, even when signed with the writer key. A
separate presign key is an **emergency switch**: disabling it invalidates all links handed out so far, while uploads
keep working.

Limits to keep in mind when using `presign-days`:

- **Only self-contained HTML files work.** Relative references in a page (images, CSS, other pages) are loaded by the
  browser without a signature and get `403` from the private bucket. Single-file reports are fine.
- **At most 7 days** (SigV4 limit). The AWS CLI happily creates longer links, and the provider only rejects them when
  they are opened (`400 AuthorizationQueryParametersError`), so the action refuses values above 7 up front.
- **Never longer than the signing credentials live.** A link dies when the key that signed it expires, is disabled or
  deleted, or, with temporary credentials (OIDC), when the session ends. A 7-day link signed with a key that expires in
  3 days is valid for 3 days.
- **The access key ID must not be a GitHub secret.** Otherwise GitHub masks it inside the links with asterisks
  (`***`) and the links break. Use `vars.XXX` for the key ID (see [Usage](#usage)).

### Provider: Scaleway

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
  `expires_at`, and remember that a link never outlives its signing key (see [Presigned links](#presigned-links)).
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

### Provider: AWS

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

### Other providers

The bucket must support lifecycle rules **with tag filters**, object tagging and SigV4 presigned URLs. Many
S3-compatible stores support only prefix filters; with those, every artifact would stay until the default rule expires
it. Please check before relying on a provider (for MinIO also set `path-style`).

## Development

Node 24 and pnpm (via corepack). The actions run their TypeScript directly, there is no build step.

```bash
pnpm install
```

```bash
pnpm test
```

`pnpm test` runs formatting, lint, type and unit checks. The integration tests need a real bucket with the lifecycle
rules above and credentials in the usual `AWS_*` variables (or `AWS_PROFILE`); they write below `s3at-test/` and delete
it afterwards:

```bash
S3AT_TEST_BUCKET=<bucket> S3AT_TEST_ENDPOINT=<endpoint> S3AT_TEST_REGION=<region> pnpm test:integration
```

The workflow `.github/workflows/e2e.yml` runs both actions from the checkout against a real bucket on every push
(repository secrets `S3AT_TEST_BUCKET`, `S3AT_TEST_ENDPOINT`, `S3AT_TEST_REGION`, `S3AT_TEST_ACCESS_KEY_ID` and
`S3AT_TEST_SECRET_ACCESS_KEY`; all of them secrets, so the values are masked in the public logs). It also lets
actionlint check the `action.yml` definitions, which it only sees through a workflow that uses them.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/). Pull requests are squash-merged, so
their title must be a conventional commit too (checked by `.github/workflows/pr-title.yml`). Releases are made by
[release-please](https://github.com/googleapis/release-please): after every merge to `main` it updates a release PR
with the next version and the CHANGELOG (`fix` → patch, `feat` → minor); merging that PR tags the release.

---

Maintained by [U-NIQ GmbH](https://www.u-niq.com). Licensed under the [MIT License](LICENSE).
