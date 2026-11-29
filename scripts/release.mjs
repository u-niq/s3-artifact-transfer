#!/usr/bin/env node
/**
 * Semi-automated release bump.
 *
 *   pnpm run release:patch | release:minor | release:major
 *   pnpm run release 0.5.0        # explicit target (must be > current)
 *
 * - bumps `version` in the root package.json (SemVer) and mirrors it into every
 *   tracked workspace package.json that has a version;
 * - prepends a CHANGELOG.md section built from the conventional-commit subjects
 *   since the last `v*` tag;
 * - commits `chore(release): vX.Y.Z` and creates an annotated tag `vX.Y.Z`;
 * - does NOT push — prints the command.
 *
 * Guards (any failure aborts, nothing is written):
 *   - working tree must be clean;
 *   - on `main`: must not be *behind* `origin/main` (fetched fresh first); it MAY be
 *     ahead (this script's commit + tag then go out together in one push);
 *   - the target version must be strictly greater than the current one.
 */
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// stderr is inherited (not piped): git hooks (husky, lint-staged) write there and only get colors/a TTY if it is one
const sh = (cmd) => execSync(cmd, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const ok = (cmd) => {
    try {
        execSync(cmd, { cwd: ROOT, stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
};
const die = (msg) => {
    console.error(`release: ${msg}`);
    process.exit(1);
};

const arg = process.argv[2];
const explicit = /^\d+\.\d+\.\d+$/.test(arg ?? "");
if (!["patch", "minor", "major"].includes(arg) && !explicit) die("usage: release.mjs <patch|minor|major|X.Y.Z>");

// ---- guards ----------------------------------------------------------------
const branch = sh("git rev-parse --abbrev-ref HEAD");
if (sh("git status --porcelain")) die("working tree is not clean");
const hasOrigin = ok("git remote get-url origin");
if (hasOrigin) sh("git fetch origin --quiet --tags");
if (hasOrigin && branch === "main" && ok("git rev-parse --verify --quiet origin/main") && !ok("git merge-base --is-ancestor origin/main HEAD"))
    die("`main` is behind `origin/main` — pull/rebase first");

// ---- bump ----------------------------------------------------------------
const rootPkgPath = join(ROOT, "package.json");
const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
const [maj, min, pat] = rootPkg.version.split("-")[0].split(".").map(Number);
const next = explicit ? arg : arg === "major" ? `${maj + 1}.0.0` : arg === "minor" ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
const cmp = (a, b) =>
    a
        .split(".")
        .map(Number)
        .reduce((acc, n, i) => acc || n - b.split(".").map(Number)[i], 0);
if (cmp(next, rootPkg.version.split("-")[0]) <= 0) die(`${next} is not greater than the current ${rootPkg.version}`);
console.log(`release: ${rootPkg.version} -> ${next} (${explicit ? "explicit" : arg})`);

// every tracked package.json (root + workspaces), skipping ones without a version
const pkgFiles = sh("git ls-files -- package.json '**/package.json'").split("\n").filter(Boolean);
const bumped = [];
for (const rel of pkgFiles) {
    const p = join(ROOT, rel);
    const pkg = JSON.parse(readFileSync(p, "utf8"));
    if (pkg.version === undefined) continue;
    pkg.version = next;
    writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
    bumped.push(rel);
}

// ---- changelog ----------------------------------------------------------------
const prevTag = (() => {
    try {
        return sh('git describe --tags --abbrev=0 --match "v*"');
    } catch {
        return "";
    }
})();
const range = prevTag ? `${prevTag}..HEAD` : "HEAD";
const subjects = sh(`git log ${range} --no-merges --pretty=format:%s`).split("\n").filter(Boolean);
const groups = { feat: "Features", fix: "Fixes", perf: "Performance", refactor: "Refactor", docs: "Docs" };
/** @type {Record<string, string[]>} */
const buckets = Object.fromEntries(Object.keys(groups).map((k) => [k, []]));
for (const s of subjects) {
    const m = /^(\w+)(?:\([\w,-]+\))?!?:\s*(.+)$/.exec(s);
    if (m && buckets[m[1]]) buckets[m[1]].push(m[2]);
}
const today = new Date().toISOString().slice(0, 10);
let section = `## v${next} — ${today}\n\n`;
let any = false;
for (const [k, title] of Object.entries(groups)) {
    if (!buckets[k].length) continue;
    any = true;
    section += `### ${title}\n\n${buckets[k].map((l) => `- ${l}`).join("\n")}\n\n`;
}
if (!any) section += `_No conventional-commit changes since ${prevTag || "the start"}._\n\n`;

const clPath = join(ROOT, "CHANGELOG.md");
const header = "# Changelog\n\nVersioning: `scripts/release.mjs`.\n\n";
const prior = existsSync(clPath) ? readFileSync(clPath, "utf8") : "";
const priorSections = prior.includes("\n## ") ? prior.slice(prior.indexOf("\n## ") + 1) : "";
writeFileSync(clPath, header + section + priorSections);

// ---- format, commit, tag -------------------------------------------------------
sh(`pnpm exec prettier --write CHANGELOG.md ${bumped.join(" ")}`);
sh("git add -A");
sh(`git commit -m "chore(release): v${next}"`);
sh(`git tag -a "v${next}" -m "v${next}"`);

console.log(`\nrelease: committed + tagged v${next}. Review, then:\n\n  git push --follow-tags\n`);
