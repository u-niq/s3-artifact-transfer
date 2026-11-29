// Upload action: see action.yml next to this file for the inputs.

import { statSync } from "node:fs";
import { contentTypeFor } from "../lib/content-type.ts";
import { parsePatterns, relativeTo, resolveFiles } from "../lib/glob.ts";
import {
    S3,
    appendSummary,
    boolInput,
    checkCli,
    checkName,
    fail,
    humanSize,
    input,
    inputRaw,
    intInput,
    mask,
    notice,
    pool,
    repoIsPrivate,
    requireEnv,
    setOutput,
    warn
} from "../lib/common.ts";

export const RETENTION_CLASSES = [1, 2, 3, 7, 14, 30, 90] as const;
export const RETENTION_TAG = "s3-artifact-retention";
/** Files of this size and larger go through `aws s3 cp` (multipart, parallel) instead of a single PutObject. */
const MULTIPART_THRESHOLD = 100 * 1024 * 1024;
/** Files uploaded at the same time (each is one AWS CLI process). */
const CONCURRENCY = 8;

/** Smallest retention class >= days (days in 1..90). */
export function retentionClass(days: number): number {
    return RETENTION_CLASSES.find((c) => c >= days) ?? 90;
}

/** Tag value for a class; 90 days is the bucket default and gets no tag. */
export function retentionTag(cls: number): string | undefined {
    return cls === 90 ? undefined : `${cls}d`;
}

export interface UploadedFile {
    path: string;
    key: string;
    size: number;
    url: string;
}

export async function run(): Promise<void> {
    await checkCli();
    const s3 = S3.fromInputs();
    try {
        await upload(s3);
    } finally {
        s3.dispose();
    }
}

async function upload(s3: S3): Promise<void> {
    const name = input("name");
    checkName(name);

    const pathInput = inputRaw("path");
    if (!pathInput.trim()) fail("Input 'path' is required.");

    const retention = intInput("retention-days", 90, 1, 90);
    const cls = retentionClass(retention);
    if (cls !== retention) notice(`retention-days ${retention} rounded up to the next retention class: ${cls} days.`);
    const tag = retentionTag(cls);

    const ifNoFiles = input("if-no-files-found") || "warn";
    if (!["warn", "error", "ignore"].includes(ifNoFiles)) {
        fail(`Input 'if-no-files-found' must be warn, error or ignore, got '${ifNoFiles}'.`);
    }
    const includeHidden = boolInput("include-hidden-files", false);

    const presignDays = intInput("presign-days", 0, 0, 7, " (SigV4 maximum)");
    const presignKeyId = input("presign-access-key-id");
    const presignSecret = input("presign-secret-access-key");
    mask(presignSecret);
    if (Boolean(presignKeyId) !== Boolean(presignSecret)) {
        fail("Inputs 'presign-access-key-id' and 'presign-secret-access-key' must be set together.");
    }
    if (presignDays > 0 && !presignKeyId && s3.env["AWS_SESSION_TOKEN"]) {
        warn(
            "Links are signed with temporary credentials (AWS_SESSION_TOKEN is set): they stop working when the session expires, possibly long before presign-days."
        );
    }

    const summaryInput = input("summary") || "auto";
    let summary: boolean;
    if (summaryInput === "auto") {
        summary = presignDays > 0 && repoIsPrivate() === true;
        if (presignDays > 0 && !summary) {
            notice(
                "Links are not written to the job summary because the repository is not known to be private (summary: auto). They are available in the 'files' output."
            );
        }
    } else if (summaryInput === "true" || summaryInput === "false") {
        summary = summaryInput === "true";
    } else {
        return fail(`Input 'summary' must be auto, true or false, got '${summaryInput}'.`);
    }

    const repository = requireEnv("GITHUB_REPOSITORY");
    const runId = requireEnv("GITHUB_RUN_ID");
    const attempt = process.env["GITHUB_RUN_ATTEMPT"] || "1";
    const artifactPrefix = `${s3.runPrefix(repository, runId)}${attempt}/${name}/`;

    // Resolve files
    const { includes, excludes } = parsePatterns(pathInput);
    if (includes.length === 0) fail("Input 'path' contains no include pattern.");
    const { files, base } = resolveFiles(includes, excludes, process.cwd(), includeHidden);

    if (files.length === 0) {
        const msg = `No files found for artifact '${name}' with the given path patterns.`;
        setOutput("artifact-uri", "");
        setOutput("files", "[]");
        if (ifNoFiles === "error") fail(msg);
        if (ifNoFiles === "warn") warn(`${msg} No artifact uploaded.`);
        else console.log(`${msg} No artifact uploaded.`);
        return;
    }

    // Conflict check: an artifact is written once per run attempt (no DeleteObject, so no overwrite).
    const existing = await s3.api<{ KeyCount?: number }>(
        ["list-objects-v2", "--bucket", s3.bucket, "--prefix", artifactPrefix, "--max-keys", "1", "--no-paginate"],
        `Listing ${s3.uri(artifactPrefix)}`
    );
    if ((existing?.KeyCount ?? 0) > 0) {
        fail(`Artifact '${name}' already exists in run attempt ${attempt} (${s3.uri(artifactPrefix)}). Artifact names must be unique per run attempt.`);
    }

    const threshold = Number(process.env["S3AT_MULTIPART_THRESHOLD"]) || MULTIPART_THRESHOLD; // override for tests only
    const fixedType = input("content-type");
    const presignEnv: NodeJS.ProcessEnv = { ...s3.env };
    if (presignKeyId) {
        delete presignEnv["AWS_SESSION_TOKEN"];
        delete presignEnv["AWS_SECURITY_TOKEN"];
        delete presignEnv["AWS_PROFILE"];
        presignEnv["AWS_ACCESS_KEY_ID"] = presignKeyId;
        presignEnv["AWS_SECRET_ACCESS_KEY"] = presignSecret;
    }

    console.log(`Uploading ${files.length} file(s) to ${s3.uri(artifactPrefix)} (retention class: ${cls} days)`);

    const uploaded = await pool(files, CONCURRENCY, async (file): Promise<UploadedFile> => {
        const rel = relativeTo(file, base) ?? fail(`File ${file} is outside the artifact's base directory ${base}.`);
        if (/[\r\n]/.test(rel)) fail(`File names with line breaks are not supported: ${rel}`);
        const key = artifactPrefix + rel;
        const type = fixedType || contentTypeFor(rel);
        const size = statSync(file).size;

        if (size < threshold) {
            const args = [
                "s3api",
                "put-object",
                "--bucket",
                s3.bucket,
                "--key",
                key,
                "--body",
                file,
                "--content-type",
                type,
                "--content-disposition",
                "inline",
                "--checksum-algorithm",
                "SHA256",
                "--output",
                "json"
            ];
            if (tag) args.push("--tagging", `${RETENTION_TAG}=${tag}`);
            await s3.aws(args, `Upload of ${rel}`);
        } else {
            await s3.aws(
                [
                    "s3",
                    "cp",
                    file,
                    s3.uri(key),
                    "--content-type",
                    type,
                    "--content-disposition",
                    "inline",
                    "--checksum-algorithm",
                    "SHA256",
                    "--no-progress",
                    "--only-show-errors"
                ],
                `Upload of ${rel}`
            );
            if (tag) {
                await s3.aws(
                    [
                        "s3api",
                        "put-object-tagging",
                        "--bucket",
                        s3.bucket,
                        "--key",
                        key,
                        "--tagging",
                        JSON.stringify({ TagSet: [{ Key: RETENTION_TAG, Value: tag }] })
                    ],
                    `Tagging ${rel}`
                );
            }
        }
        console.log(`  ${rel} (${humanSize(size)}, ${type})`);

        let url = "";
        if (presignDays > 0) {
            url = (await s3.aws(["s3", "presign", s3.uri(key), "--expires-in", String(presignDays * 86400)], `Signing a link for ${rel}`, presignEnv)).trim();
        }
        return { path: rel, key, size, url };
    });

    const total = uploaded.reduce((sum, f) => sum + f.size, 0);
    console.log(`Uploaded ${uploaded.length} file(s), ${humanSize(total)}.`);

    setOutput("artifact-uri", s3.uri(artifactPrefix));
    setOutput("files", JSON.stringify(uploaded));

    if (summary) appendSummary(summaryMarkdown(name, uploaded, presignDays, cls));
}

export function summaryMarkdown(name: string, files: UploadedFile[], presignDays: number, cls: number): string {
    const lines = [
        `### Artifact \`${name}\``,
        "",
        presignDays > 0 ? `Links valid for ${presignDays} day(s), files kept for ${cls} day(s).` : `Files kept for ${cls} day(s).`,
        "",
        "| File | Size |",
        "| --- | --- |"
    ];
    for (const f of files) {
        const label = f.path.replaceAll("|", "\\|");
        lines.push(`| ${f.url ? `[${label}](${f.url})` : label} | ${humanSize(f.size)} |`);
    }
    // GitHub strips target="_blank" from job summaries, so links always open in the same tab.
    if (files.some((f) => f.url)) lines.push("", "_Cmd/Ctrl-click a link to open it in a new tab._");
    return `${lines.join("\n")}\n\n`;
}
