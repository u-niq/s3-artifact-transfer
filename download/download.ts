// Download action: see action.yml next to this file for the inputs.

import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { toPosix } from "../lib/glob.ts";
import { S3, boolInput, pool, checkCli, checkName, fail, input, requireEnv, setOutput, warn } from "../lib/common.ts";

export interface AttemptFilter {
    /** Use only this attempt. */
    only?: number;
    /** Use only attempts up to this one (current run). */
    max?: number;
}

/** Attempt folder names to numbers, filtered, newest first (S3 lists them lexically: 1, 10, 2). */
export function sortAttempts(folders: string[], filter: AttemptFilter): number[] {
    return folders
        .filter((f) => /^\d+$/.test(f))
        .map((f) => Number.parseInt(f, 10))
        .filter((a) => (filter.only === undefined || a === filter.only) && (filter.max === undefined || a <= filter.max))
        .sort((a, b) => b - a);
}

/**
 * Unsafe relative key: absolute (also "C:..." or "\\...") or with a '..' segment. Backslashes count as separators,
 * because they are separators on Windows runners.
 */
export function isUnsafeRelKey(rel: string): boolean {
    const k = rel.replaceAll("\\", "/");
    return k.startsWith("/") || /^[A-Za-z]:/.test(k) || k.split("/").includes("..");
}

export interface DownloadedArtifact {
    name: string;
    attempt: number;
    files: number;
}

export async function run(): Promise<void> {
    await checkCli();
    const s3 = S3.fromInputs();
    try {
        await download(s3);
    } finally {
        s3.dispose();
    }
}

async function download(s3: S3): Promise<void> {
    const name = input("name");
    if (name) checkName(name);

    const dest = input("path") || process.env["GITHUB_WORKSPACE"] || ".";
    const merge = boolInput("merge-multiple", false);

    const currentRepo = requireEnv("GITHUB_REPOSITORY");
    const repo = input("repository") || currentRepo;
    if (!/^[^/]+\/[^/]+$/.test(repo)) fail(`Input 'repository' must be owner/name, got '${repo}'.`);

    let runId = input("run-id");
    if (!runId) {
        if (repo !== currentRepo) fail("Input 'run-id' is required when 'repository' is another repository.");
        runId = requireEnv("GITHUB_RUN_ID");
    }
    if (!/^\d+$/.test(runId)) fail(`Input 'run-id' must be a number, got '${runId}'.`);

    // Which attempts may be used: an explicit one, up to the current one (same run), or all (other run).
    const filter: AttemptFilter = {};
    const onlyInput = input("run-attempt");
    if (onlyInput) {
        if (!/^\d+$/.test(onlyInput)) fail(`Input 'run-attempt' must be a number, got '${onlyInput}'.`);
        filter.only = Number.parseInt(onlyInput, 10);
    } else if (repo === currentRepo && runId === process.env["GITHUB_RUN_ID"]) {
        filter.max = Number.parseInt(process.env["GITHUB_RUN_ATTEMPT"] || "1", 10);
    }

    const runPrefix = s3.runPrefix(repo, runId);

    // Per name the newest attempt that has it.
    const selected: { attempt: number; name: string }[] = [];
    const seen = new Set<string>();
    const attempts = sortAttempts(await s3.listFolders(runPrefix), filter);
    const namesPerAttempt = await Promise.all(attempts.map((a) => s3.listFolders(`${runPrefix}${a}/`)));
    for (const [i, attempt] of attempts.entries()) {
        for (const n of namesPerAttempt[i] ?? []) {
            if ((name && n !== name) || seen.has(n)) continue;
            seen.add(n);
            selected.push({ attempt, name: n });
        }
    }

    let where = `run ${runId} of ${repo}`;
    if (filter.only !== undefined) where += `, attempt ${filter.only}`;
    else if (filter.max !== undefined) where += `, attempts 1-${filter.max}`;

    if (selected.length === 0) {
        setOutput("download-path", "");
        setOutput("artifacts", "[]");
        if (name) {
            fail(`Artifact '${name}' not found in ${where} (${s3.uri(runPrefix)}). It may not have been uploaded or already expired.`);
        }
        warn(`No artifacts found in ${where} (${s3.uri(runPrefix)}).`);
        return;
    }

    mkdirSync(resolve(dest), { recursive: true });
    const destAbs = realpathSync(resolve(dest));

    // Artifacts in parallel (each `aws s3 cp --recursive` is itself parallel), in a stable order in the output.
    const downloaded = await pool(selected, 4, async ({ attempt, name: n }): Promise<DownloadedArtifact> => {
        const prefix = `${runPrefix}${attempt}/${n}/`;
        const keys = (await s3.listKeys(prefix)).filter((k) => k.key.length > prefix.length);
        for (const { key } of keys) {
            if (isUnsafeRelKey(key.slice(prefix.length))) fail(`Refusing to download artifact '${n}': unsafe key '${key}'.`);
        }

        const target = name || merge ? destAbs : join(destAbs, n);
        mkdirSync(target, { recursive: true });
        console.log(`Downloading artifact '${n}' from attempt ${attempt} (${keys.length} file(s)) to ${target}`);
        await s3.aws(["s3", "cp", "--recursive", s3.uri(prefix), `${toPosix(target)}/`, "--no-progress", "--only-show-errors"], `Download of artifact '${n}'`);
        return { name: n, attempt, files: keys.length };
    });

    setOutput("download-path", destAbs);
    setOutput("artifacts", JSON.stringify(downloaded));
}
