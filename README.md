# S3 Artifact Transfer <!-- omit from toc -->

[![CI](https://github.com/u-niq/s3-artifact-transfer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/u-niq/s3-artifact-transfer/actions/workflows/ci.yml)
[![E2E Test](https://github.com/u-niq/s3-artifact-transfer/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/u-niq/s3-artifact-transfer/actions/workflows/e2e.yml)
[![Release](https://img.shields.io/github/v/release/u-niq/s3-artifact-transfer)](https://github.com/u-niq/s3-artifact-transfer/releases)
[![License: MIT](https://img.shields.io/github/license/u-niq/s3-artifact-transfer)](LICENSE)

**GitHub Actions artifacts in your own S3 bucket: no artifact quota, your region, and reports that open with one click.**

A drop-in replacement for `actions/upload-artifact` and `actions/download-artifact` that stores artifacts in any
S3-compatible bucket (AWS, Scaleway, MinIO, …) instead of GitHub's artifact storage. Same path patterns, same download
behaviour, one line to switch.

## Contents <!-- omit from toc -->

- [Why](#why)
- [Who it is for](#who-it-is-for)
- [Quick start](#quick-start)
- [Compared with `actions/upload-artifact`](#compared-with-actionsupload-artifact)
- [Usage](#usage)
  - [Common inputs](#common-inputs)
  - [`upload`](#upload)
  - [`download`](#download)
- [Presigned links](#presigned-links)
- [Bucket setup](#bucket-setup)
- [Development](#development)

## Why

**Artifact storage fills up.** In private repositories, artifacts count against your account's GitHub storage, shared
with Packages. When it is used up, uploads fail or the extra storage is billed. Big builds, nightly test runs and
coverage reports get there fast. In your own bucket there is no quota to hit, and you pay plain object storage prices.

**Your data stays where you want it.** Build outputs, test data and reports land in a bucket you own, in the region you
choose, under your access policies. That matters when artifacts contain customer data or have to stay in the EU.

**Reports open in the browser, not in a zip.** Files are stored one by one. With presigned links, the job summary links
every file directly: an HTML test report opens with one click, also for people without access to the repository. Each
link is read-only, for exactly one file, and expires after at most 7 days.

**Self-hosted runners stay close to their data.** With runners and bucket in the same cloud or region, artifacts do not
make a round trip through GitHub.

**Retention you control.** Cleanup is done by the bucket's lifecycle rules, not by the action. Storage costs stay
predictable, and nothing depends on a workflow running.

## Who it is for

- Teams with private repositories and large or many artifacts: builds, test reports, coverage, logs.
- Companies with data residency or compliance requirements.
- Teams running self-hosted runners in their own cloud.
- Anyone who shares HTML reports with people outside GitHub: QA, product owners, customers.

For public repositories with small artifacts, `actions/upload-artifact` is the simpler choice.

## Quick start

1. Create a bucket with the lifecycle rules from [docs/bucket-setup.md](docs/bucket-setup.md) and a key with object
   read/write permissions.
2. Store bucket, endpoint, region and key as [repository variables and a secret](#usage).
3. Replace the GitHub actions and point them to the bucket:

```diff
-      - uses: actions/upload-artifact@v4
+      - uses: u-niq/s3-artifact-transfer/upload@v1
         with:
+          bucket: ${{ vars.S3_ARTIFACTS_BUCKET }}
+          endpoint: ${{ vars.S3_ARTIFACTS_ENDPOINT }}
+          region: ${{ vars.S3_ARTIFACTS_REGION }}
           name: report
           path: reports/**
```

The full example, with credentials and the download side, is under [Usage](#usage).

## Compared with `actions/upload-artifact`

|                         | `actions/upload-artifact`                 | S3 Artifact Transfer                                 |
| ----------------------- | ----------------------------------------- | ---------------------------------------------------- |
| Storage                 | GitHub, counts against your quota         | Your S3-compatible bucket                            |
| Location                | GitHub's data centers                     | Provider and region of your choice                   |
| Format                  | One zip archive per artifact (default)    | Files one by one                                     |
| Sharing a file          | Download the zip, needs repository access | Presigned link per file, 1–7 days, no GitHub account |
| Retention               | 1–90 days                                 | 1–90 days, enforced by lifecycle rules               |
| Path patterns           | Globs, `!` excludes, hidden files opt-in  | Same                                                 |
| Download all / by name  | Yes, with `merge-multiple`                | Same                                                 |
| From other repos / runs | Yes                                       | Yes                                                  |

## Usage

Set these on your repository (Settings → Secrets and variables → Actions) and use them in the workflows:

| Name                    | Kind     | Example                       |
| ----------------------- | -------- | ----------------------------- |
| `S3_ARTIFACTS_BUCKET`   | Variable | `my-artifacts-bucket`         |
| `S3_ARTIFACTS_ENDPOINT` | Variable | `https://s3.fr-par.scw.cloud` |
| `S3_ARTIFACTS_REGION`   | Variable | `fr-par`                      |
| `S3_ARTIFACTS_KEY_ID`   | Variable | Access key ID                 |
| `S3_ARTIFACTS_SECRET`   | Secret   | Secret access key             |

The access key ID is a variable on purpose: as a secret, GitHub would mask it inside the
[presigned links](#presigned-links) and break them. Organization-level variables and secrets work the same way.

```yaml
jobs:
  build:
    runs-on: ubuntu-latest # or self-hosted
    env:
      AWS_ACCESS_KEY_ID: ${{ vars.S3_ARTIFACTS_KEY_ID }}
      AWS_SECRET_ACCESS_KEY: ${{ secrets.S3_ARTIFACTS_SECRET }}
    steps:
      - run: ./build.sh
      - uses: u-niq/s3-artifact-transfer/upload@v1
        with:
          bucket: ${{ vars.S3_ARTIFACTS_BUCKET }}
          endpoint: ${{ vars.S3_ARTIFACTS_ENDPOINT }}
          region: ${{ vars.S3_ARTIFACTS_REGION }}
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
      AWS_ACCESS_KEY_ID: ${{ vars.S3_ARTIFACTS_KEY_ID }}
      AWS_SECRET_ACCESS_KEY: ${{ secrets.S3_ARTIFACTS_SECRET }}
    steps:
      - uses: u-niq/s3-artifact-transfer/download@v1
        with:
          bucket: ${{ vars.S3_ARTIFACTS_BUCKET }}
          endpoint: ${{ vars.S3_ARTIFACTS_ENDPOINT }}
          region: ${{ vars.S3_ARTIFACTS_REGION }}
          name: report
          path: report
      - run: ./check-reports.sh
```

Credentials come from the environment only (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, or
`aws-actions/configure-aws-credentials`). The runner needs **AWS CLI v2 ≥ 2.13** (preinstalled on GitHub-hosted
runners; self-hosted runners must bring it: [installation](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)).
Both actions are JavaScript actions on `node24` (no build, no dependencies; only the S3 calls go to the AWS CLI), so
self-hosted runners need a runner version that supports `node24`. Linux, macOS and Windows runners are
supported; the end-to-end tests run on all three.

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

| Input                                                 | Default | Description                                                                                                |
| ----------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `name`                                                |         | Artifact name (required). Must be unique per run attempt: a second upload with the same name fails.        |
| `path`                                                |         | Files, directories or globs (`*`, `**`, `?`, `[...]`), one per line; `!` excludes (required)               |
| `retention-days`                                      | `90`    | 1–90, rounded up to 1, 2, 3, 7, 14, 30 or 90 ([retention classes](docs/bucket-setup.md#retention-classes)) |
| `content-type`                                        | `""`    | Content-Type for all files; empty = from the file extension                                                |
| `if-no-files-found`                                   | `warn`  | `warn`, `error` or `ignore`                                                                                |
| `include-hidden-files`                                | `false` | Include files and directories starting with a dot                                                          |
| `presign-days`                                        | `0`     | Create [presigned links](#presigned-links) valid for 1–7 days; 0 = none                                    |
| `presign-access-key-id` / `presign-secret-access-key` | `""`    | Separate key to sign the presigned links                                                                   |
| `summary`                                             | `auto`  | Job summary table with links: `auto` (only in private repositories, with links), `true`, `false`           |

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

## Presigned links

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
  (`***`) and the links break. Use a variable for the key ID (see [Usage](#usage)).

## Bucket setup

The actions never delete anything because of age: retention is handled by the bucket's **lifecycle rules**, based on
an object tag the upload action sets. So a bucket is only usable once it has these rules. In short, the bucket must be
dedicated to artifacts, private, without versioning, with 8 lifecycle rules, and needs one key with object read/write
permissions.

The full setup — lifecycle configuration, permissions and step-by-step notes for Scaleway and AWS — is in
**[docs/bucket-setup.md](docs/bucket-setup.md)**.

## Development

Node 24 and pnpm (via corepack). The actions run their TypeScript directly, there is no build step.

```bash
pnpm install
```

```bash
pnpm test
```

`pnpm test` runs formatting, lint, type and unit checks. The integration tests need a real bucket with the lifecycle
rules from [docs/bucket-setup.md](docs/bucket-setup.md) and credentials in the usual `AWS_*` variables (or `AWS_PROFILE`); they write below `s3at-test/` and delete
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
with the next version and the CHANGELOG (`fix` → patch, `feat` → minor); merging that PR tags the release
(`vX.Y.Z`) and moves the major tag (`v1`) to it.

---

Maintained by [U-NIQ GmbH](https://www.u-niq.com). Licensed under the [MIT License](LICENSE).
