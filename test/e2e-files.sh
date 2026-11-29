#!/usr/bin/env bash
# Creates the deterministic test files of the E2E workflow in the given directory (default: out).
# Upload and download jobs run on different runners, so each one creates them itself to compare.
set -euo pipefail
dir="${1:-out}"
mkdir -p "$dir/sub"
echo "hello" >"$dir/hello.txt"
echo "<!doctype html><title>e2e</title><p>e2e</p>" >"$dir/report.html"
echo '{"ok":true}' >"$dir/sub/data.json"
