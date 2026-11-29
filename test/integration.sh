#!/usr/bin/env bash
# Integration tests for the upload and download actions against a real S3-compatible bucket.
#
# Configuration (environment):
#   S3AT_TEST_BUCKET       bucket to use (required)
#   S3AT_TEST_ENDPOINT     endpoint URL (empty = AWS)
#   S3AT_TEST_REGION       region
#   S3AT_TEST_PATH_STYLE   true for MinIO
#   credentials: the usual AWS_* variables or AWS_PROFILE
#
# Everything is written below a unique prefix "s3at-test/<id>/", which is deleted at the end
# (needs s3:DeleteObject, unlike the actions themselves).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
UPLOAD="$ROOT/upload/main.ts"
DOWNLOAD="$ROOT/download/main.ts"
NODE="$(command -v node)"
[ -n "$NODE" ] || { echo "node not found" >&2; exit 1; }

: "${S3AT_TEST_BUCKET:?S3AT_TEST_BUCKET is not set}"
BUCKET="$S3AT_TEST_BUCKET"
TEST_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
PREFIX="s3at-test/$TEST_ID/"
REPO="test-owner/test-repo"

export AWS_PAGER=""
if [ -n "${S3AT_TEST_ENDPOINT:-}" ]; then export AWS_ENDPOINT_URL="$S3AT_TEST_ENDPOINT"; fi
if [ -n "${S3AT_TEST_REGION:-}" ]; then export AWS_REGION="$S3AT_TEST_REGION"; fi

TMP="$(mktemp -d)"
PASS=0
FAIL=0
FAILED_NAMES=""
printf '{"repository":{"private":true}}\n' >"$TMP/event-private.json"

cleanup() {
    if [ "${S3AT_TEST_KEEP:-}" != "true" ]; then
        aws s3 rm "s3://$BUCKET/$PREFIX" --recursive --only-show-errors >/dev/null 2>&1 || true
    fi
    rm -rf "$TMP"
}
trap cleanup EXIT

ok() {
    PASS=$((PASS + 1))
    echo "  ok   $1"
}
nok() {
    FAIL=$((FAIL + 1))
    FAILED_NAMES="$FAILED_NAMES  - $1"$'\n'
    echo "  FAIL $1"
    if [ -n "${2:-}" ]; then printf '%s\n' "$2" | sed 's/^/         /'; fi
}
check() { # check <description> <expected> <actual>
    if [ "$2" = "$3" ]; then ok "$1"; else nok "$1" "expected: $2"$'\n'"actual:   $3"; fi
}
check_contains() { # check_contains <description> <needle> <haystack>
    case "$3" in
        *"$2"*) ok "$1" ;;
        *) nok "$1" "expected to contain: $2"$'\n'"actual: $3" ;;
    esac
}

# run_action <script> <run-id> <attempt> [VAR=value ...]  -> sets RC, LOG, OUT (GITHUB_OUTPUT), SUM (summary)
run_action() {
    local script="$1" run="$2" attempt="$3"
    shift 3
    OUT="$TMP/output.$RANDOM"
    SUM="$TMP/summary.$RANDOM"
    : >"$OUT"
    : >"$SUM"
    LOG="$(env -i PATH="$PATH" HOME="$HOME" \
        ${AWS_PROFILE:+AWS_PROFILE="$AWS_PROFILE"} \
        ${AWS_ACCESS_KEY_ID:+AWS_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID"} \
        ${AWS_SECRET_ACCESS_KEY:+AWS_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY"} \
        ${AWS_SESSION_TOKEN:+AWS_SESSION_TOKEN="$AWS_SESSION_TOKEN"} \
        GITHUB_REPOSITORY="$REPO" GITHUB_RUN_ID="$run" GITHUB_RUN_ATTEMPT="$attempt" \
        GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" GITHUB_WORKSPACE="$PWD" \
        INPUT_BUCKET="$BUCKET" INPUT_PREFIX="$PREFIX" \
        INPUT_ENDPOINT="${S3AT_TEST_ENDPOINT:-}" INPUT_REGION="${S3AT_TEST_REGION:-}" \
        INPUT_PATH-STYLE="${S3AT_TEST_PATH_STYLE:-false}" \
        "$@" "$NODE" "$script" 2>&1)"
    RC=$?
}
output() { # output <name>  (last value; written as name<<delimiter, value, delimiter)
    awk -v n="$1<<" 'index($0, n) == 1 { getline v; val = v } END { print val }' "$OUT"
}
key_of() { # key_of <run> <attempt> <name> <path>
    printf '%s%s/%s/%s/%s/%s' "$PREFIX" "$REPO" "$1" "$2" "$3" "$4"
}
list_keys() { # list_keys <run> <attempt> <name>  -> relative keys, sorted
    local p
    p="$(key_of "$1" "$2" "$3" "")"
    aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "$p" --query 'Contents[].Key' --output text |
        tr '\t' '\n' | grep -v '^None$' | sed "s|^$p||" | sort | tr '\n' ' ' | sed 's/ $//'
}
tag_of() { # tag_of <key>
    aws s3api get-object-tagging --bucket "$BUCKET" --key "$1" --query "TagSet[?Key=='s3-artifact-retention'].Value | [0]" --output text
}

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------
WS="$TMP/ws"
mkdir -p "$WS/reports/sub" "$WS/reports/.hidden" "$WS/other" "$WS/empty"
printf '<!doctype html><title>r</title><p>äöü</p>\n' >"$WS/reports/index.html"
printf '{"a":1}\n' >"$WS/reports/data.json"
printf 'tmp\n' >"$WS/reports/skip.tmp"
printf 'sub\n' >"$WS/reports/sub/deep.txt"
printf 'hidden\n' >"$WS/reports/.hidden/secret.txt"
printf 'dot\n' >"$WS/reports/.dotfile"
printf 'other\n' >"$WS/other/o.log"
printf 'single\n' >"$WS/single.txt"
cd "$WS" || exit 1

RUN=1000
echo "Bucket s3://$BUCKET/$PREFIX"

# ---------------------------------------------------------------------------
echo "upload: single file, content type, disposition, checksum, retention rounding"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=single INPUT_PATH=single.txt INPUT_RETENTION-DAYS=5
check "exit code" 0 "$RC"
check_contains "rounding notice" "rounded up to the next retention class: 7 days" "$LOG"
check "keys" "single.txt" "$(list_keys $RUN 1 single)"
k="$(key_of $RUN 1 single single.txt)"
check "content-type" "text/plain; charset=utf-8" "$(aws s3api head-object --bucket "$BUCKET" --key "$k" --query ContentType --output text)"
check "content-disposition" "inline" "$(aws s3api head-object --bucket "$BUCKET" --key "$k" --query ContentDisposition --output text)"
check "sha256 checksum" "$(openssl dgst -sha256 -binary single.txt | base64)" \
    "$(aws s3api head-object --bucket "$BUCKET" --key "$k" --checksum-mode ENABLED --query ChecksumSHA256 --output text)"
check "tag" "7d" "$(tag_of "$k")"
check "artifact-uri" "s3://$BUCKET/$(key_of $RUN 1 single "")" "$(output artifact-uri)"
check_contains "files output" "\"path\":\"single.txt\",\"key\":\"$k\",\"size\":7,\"url\":\"\"" "$(output files)"

echo "upload: globs, excludes, subdirectories, hidden files"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=globs INPUT_PATH=$'reports/**\n!reports/*.tmp\nother/*.log' INPUT_RETENTION-DAYS=2
check "exit code" 0 "$RC"
# Base = common directory of reports/ and other/ = workspace
check "keys" "other/o.log reports/data.json reports/index.html reports/sub/deep.txt" "$(list_keys $RUN 1 globs)"
check "html content-type" "text/html; charset=utf-8" \
    "$(aws s3api head-object --bucket "$BUCKET" --key "$(key_of $RUN 1 globs reports/index.html)" --query ContentType --output text)"
check "tag" "2d" "$(tag_of "$(key_of $RUN 1 globs reports/sub/deep.txt)")"

echo "upload: directory as path, include-hidden-files, retention 90 without tag"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=dir INPUT_PATH=reports/ INPUT_INCLUDE-HIDDEN-FILES=true
check "exit code" 0 "$RC"
check "keys" ".dotfile .hidden/secret.txt data.json index.html skip.tmp sub/deep.txt" "$(list_keys $RUN 1 dir)"
check "no tag for class 90" "None" "$(tag_of "$(key_of $RUN 1 dir data.json)")"

echo "upload: explicit content-type, ./ and ** patterns"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=ctype INPUT_PATH='./reports/**/*.txt' INPUT_CONTENT-TYPE=application/x-test
check "exit code" 0 "$RC"
check "keys (relative to reports/)" "sub/deep.txt" "$(list_keys $RUN 1 ctype)"
check "content-type" "application/x-test" \
    "$(aws s3api head-object --bucket "$BUCKET" --key "$(key_of $RUN 1 ctype sub/deep.txt)" --query ContentType --output text)"

echo "upload: conflict in the same attempt"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=single INPUT_PATH=single.txt
check "exit code" 1 "$RC"
check_contains "message" "already exists in run attempt 1" "$LOG"

echo "upload: if-no-files-found"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=none INPUT_PATH=does-not-exist/*
check "warn: exit code" 0 "$RC"
check_contains "warn: warning" "::warning::No files found" "$LOG"
check "warn: files output" "[]" "$(output files)"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=none INPUT_PATH=empty INPUT_IF-NO-FILES-FOUND=error
check "error: exit code" 1 "$RC"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=none INPUT_PATH=empty INPUT_IF-NO-FILES-FOUND=ignore
check "ignore: exit code" 0 "$RC"
check "ignore: no warning" "" "$(printf '%s' "$LOG" | grep '::warning::' || true)"

echo "upload: input validation"
run_action "$UPLOAD" $RUN 1 INPUT_NAME='bad/name' INPUT_PATH=single.txt
check "name with slash" 1 "$RC"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=x INPUT_PATH=single.txt INPUT_RETENTION-DAYS=91
check "retention-days 91" 1 "$RC"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=x INPUT_PATH=single.txt INPUT_PRESIGN-DAYS=8
check "presign-days 8" 1 "$RC"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=x INPUT_PATH=single.txt INPUT_PRESIGN-ACCESS-KEY-ID=AKIA
check "presign key without secret" 1 "$RC"

echo "upload: large-file path (aws s3 cp + put-object-tagging)"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=big INPUT_PATH=reports/data.json INPUT_RETENTION-DAYS=3 S3AT_MULTIPART_THRESHOLD=1
check "exit code" 0 "$RC"
k="$(key_of $RUN 1 big data.json)"
check "content-type" "application/json; charset=utf-8" "$(aws s3api head-object --bucket "$BUCKET" --key "$k" --query ContentType --output text)"
check "tag" "3d" "$(tag_of "$k")"

echo "upload: presigned links and job summary"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=links INPUT_PATH=reports/index.html INPUT_RETENTION-DAYS=1 INPUT_PRESIGN-DAYS=1 INPUT_SUMMARY=true
check "exit code" 0 "$RC"
url="$(output files | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')"
check_contains "url in files output" "X-Amz-Expires=86400" "$url"
check "link not in log" "" "$(printf '%s' "$LOG" | grep -F "$url" || true)"
headers="$(curl -s -o /dev/null -D - "$url")"
check_contains "link: 200" " 200" "$(printf '%s' "$headers" | head -n 1)"
check_contains "link: content-type" "text/html; charset=utf-8" "$(printf '%s' "$headers" | tr '[:upper:]' '[:lower:]')"
check_contains "summary has link" "[index.html]($url)" "$(cat "$SUM")"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=links-public INPUT_PATH=reports/index.html INPUT_RETENTION-DAYS=1 INPUT_PRESIGN-DAYS=1
check "summary auto, public: exit code" 0 "$RC"
check "summary auto, public: no summary" "" "$(cat "$SUM")"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=links-private INPUT_PATH=reports/index.html INPUT_RETENTION-DAYS=1 INPUT_PRESIGN-DAYS=1 GITHUB_EVENT_PATH="$TMP/event-private.json"
check_contains "summary auto, private: summary" "[index.html](" "$(cat "$SUM")"

echo "upload: path-style addressing"
run_action "$UPLOAD" $RUN 1 INPUT_NAME=pathstyle INPUT_PATH=single.txt INPUT_RETENTION-DAYS=1 INPUT_PATH-STYLE=true INPUT_PRESIGN-DAYS=1
check "exit code" 0 "$RC"
check_contains "path-style link" "/$BUCKET/" "$(output files)"

echo "upload: CLI version check"
mkdir -p "$TMP/fakebin"
printf '#!/bin/sh\necho "aws-cli/2.12.9 Python/3.11 Linux"\n' >"$TMP/fakebin/aws"
chmod +x "$TMP/fakebin/aws"
LOG="$(env -i PATH="$TMP/fakebin:/usr/bin:/bin" "$NODE" "$UPLOAD" 2>&1)"
check_contains "too old" "AWS CLI 2.12.9 is too old" "$LOG"
LOG="$(env -i PATH="$TMP/emptybin:/usr/bin:/bin" "$NODE" "$UPLOAD" 2>&1)"
check_contains "missing" "AWS CLI not found" "$LOG"

# ---------------------------------------------------------------------------
echo "download: single artifact by name"
run_action "$DOWNLOAD" $RUN 1 INPUT_NAME=globs INPUT_PATH="$TMP/dl1"
check "exit code" 0 "$RC"
check "files" "other/o.log reports/data.json reports/index.html reports/sub/deep.txt" \
    "$(cd "$TMP/dl1" && find . -type f | sed 's|^\./||' | sort | tr '\n' ' ' | sed 's/ $//')"
check "content" "$(cat reports/index.html)" "$(cat "$TMP/dl1/reports/index.html")"
check "artifacts output" '[{"name":"globs","attempt":1,"files":4}]' "$(output artifacts)"
check "download-path" "$(cd "$TMP/dl1" && pwd -P)" "$(output download-path)"

echo "download: unknown name"
run_action "$DOWNLOAD" $RUN 1 INPUT_NAME=nope INPUT_PATH="$TMP/dl2"
check "exit code" 1 "$RC"
check_contains "message" "Artifact 'nope' not found" "$LOG"

echo "download: attempts"
RUN2=2000
printf 'v1\n' >"$TMP/v.txt"
(cd "$TMP" && run_action "$UPLOAD" $RUN2 1 INPUT_NAME=a INPUT_PATH=v.txt INPUT_RETENTION-DAYS=1) >/dev/null
run_action "$UPLOAD" $RUN2 1 INPUT_NAME=b INPUT_PATH=single.txt INPUT_RETENTION-DAYS=1
printf 'v2\n' >"$TMP/v.txt"
(cd "$TMP" && run_action "$UPLOAD" $RUN2 2 INPUT_NAME=a INPUT_PATH=v.txt INPUT_RETENTION-DAYS=1) >/dev/null
printf 'v10\n' >"$TMP/v.txt"
(cd "$TMP" && run_action "$UPLOAD" $RUN2 10 INPUT_NAME=a INPUT_PATH=v.txt INPUT_RETENTION-DAYS=1) >/dev/null

run_action "$DOWNLOAD" $RUN2 2 INPUT_NAME=a INPUT_PATH="$TMP/att2"
check "attempt 2 gets its own upload" "v2" "$(cat "$TMP/att2/v.txt")"
run_action "$DOWNLOAD" $RUN2 1 INPUT_NAME=a INPUT_PATH="$TMP/att1"
check "attempt 1 never sees later attempts" "v1" "$(cat "$TMP/att1/v.txt")"
run_action "$DOWNLOAD" $RUN2 3 INPUT_NAME=b INPUT_PATH="$TMP/att3"
check "re-run finds artifact of an earlier attempt" "single" "$(cat "$TMP/att3/single.txt")"
check "attempt in output" '[{"name":"b","attempt":1,"files":1}]' "$(output artifacts)"
run_action "$DOWNLOAD" $RUN2 10 INPUT_NAME=a INPUT_PATH="$TMP/att10"
check "attempt 10 sorts after 2" "v10" "$(cat "$TMP/att10/v.txt")"
run_action "$DOWNLOAD" $RUN2 10 INPUT_NAME=a INPUT_PATH="$TMP/att-explicit" INPUT_RUN-ATTEMPT=2
check "explicit run-attempt" "v2" "$(cat "$TMP/att-explicit/v.txt")"
run_action "$DOWNLOAD" 9999 1 INPUT_NAME=a INPUT_PATH="$TMP/other-run" INPUT_RUN-ID=$RUN2
check "other run: newest attempt" "v10" "$(cat "$TMP/other-run/v.txt")"

echo "download: all artifacts"
run_action "$DOWNLOAD" $RUN2 10 INPUT_PATH="$TMP/all"
check "exit code" 0 "$RC"
check "one folder per artifact" "a/v.txt b/single.txt" \
    "$(cd "$TMP/all" && find . -type f | sed 's|^\./||' | sort | tr '\n' ' ' | sed 's/ $//')"
check "artifacts output" '[{"name":"a","attempt":10,"files":1},{"name":"b","attempt":1,"files":1}]' "$(output artifacts)"
run_action "$DOWNLOAD" $RUN2 10 INPUT_PATH="$TMP/merged" INPUT_MERGE-MULTIPLE=true
check "merge-multiple" "single.txt v.txt" \
    "$(cd "$TMP/merged" && find . -type f | sed 's|^\./||' | sort | tr '\n' ' ' | sed 's/ $//')"

echo "download: run without artifacts"
run_action "$DOWNLOAD" 3000 1 INPUT_PATH="$TMP/nothing"
check "exit code" 0 "$RC"
check_contains "warning" "::warning::No artifacts found" "$LOG"

echo "download: another repository needs run-id"
run_action "$DOWNLOAD" $RUN2 1 INPUT_REPOSITORY=someone/else
check "exit code" 1 "$RC"

# ---------------------------------------------------------------------------
echo
echo "passed: $PASS, failed: $FAIL"
if [ "$FAIL" -gt 0 ]; then
    printf 'failed tests:\n%s' "$FAILED_NAMES"
    exit 1
fi
