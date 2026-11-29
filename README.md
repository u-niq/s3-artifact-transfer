# S3 Artifact Transfer (GitHub Action) <!-- omit from toc -->

## Contents <!-- omit from toc -->

- [Summary](#summary)
- [Usage](#usage)
  - [Common inputs](#common-inputs)
  - [`upload`](#upload)
  - [`download`](#download)
- [Presigned links](#presigned-links)
- [Bucket setup](#bucket-setup)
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
  (`***`) and the links break. Use `vars.XXX` for the key ID (see [Usage](#usage)).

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
