// Shared helpers for the upload and download actions.
// All logic lives in TypeScript (run directly by Node 24, no build); only the S3 calls go through the AWS CLI.

import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const MIN_CLI = "2.13.0";
const INSTALL_URL = "https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html";

// ---------------------------------------------------------------------------
// Workflow commands, inputs, outputs
// ---------------------------------------------------------------------------

/** A failure with a message meant for the user (no stack trace). */
export class ActionError extends Error {}

export function fail(message: string): never {
    throw new ActionError(message);
}

function escapeData(s: string): string {
    return s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function warn(message: string): void {
    console.log(`::warning::${escapeData(message)}`);
}

export function notice(message: string): void {
    console.log(`::notice::${escapeData(message)}`);
}

export function mask(secret: string): void {
    if (secret) console.log(`::add-mask::${escapeData(secret)}`);
}

/** Input as set by the runner for JavaScript actions: INPUT_<NAME>, upper case, dashes kept. Trimmed. */
export function input(name: string, env: NodeJS.ProcessEnv = process.env): string {
    return (env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`] ?? "").trim();
}

/** Raw input (not trimmed), for multi-line values. */
export function inputRaw(name: string, env: NodeJS.ProcessEnv = process.env): string {
    return env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`] ?? "";
}

export function boolInput(name: string, fallback: boolean): boolean {
    const v = input(name);
    if (v === "") return fallback;
    if (v === "true") return true;
    if (v === "false") return false;
    return fail(`Input '${name}' must be 'true' or 'false', got '${v}'.`);
}

/** Whole number in [min, max]; leading zeros allowed. */
export function intInput(name: string, fallback: number, min: number, max: number, hint = ""): number {
    const v = input(name);
    if (v === "") return fallback;
    if (!/^\d+$/.test(v)) fail(`Input '${name}' must be a whole number between ${min} and ${max}, got '${v}'.`);
    const n = Number.parseInt(v, 10);
    if (n < min || n > max) fail(`Input '${name}' must be between ${min} and ${max}${hint}, got ${n}.`);
    return n;
}

export function setOutput(name: string, value: string): void {
    const file = process.env["GITHUB_OUTPUT"];
    if (!file) return;
    const delim = `S3AT_${randomUUID()}`;
    appendFileSync(file, `${name}<<${delim}\n${value}\n${delim}\n`);
}

export function appendSummary(markdown: string): void {
    const file = process.env["GITHUB_STEP_SUMMARY"];
    if (file) appendFileSync(file, markdown);
}

export function requireEnv(name: string): string {
    const v = process.env[name];
    if (!v) fail(`${name} is not set.`);
    return v;
}

/** Is the repository of the triggering event private? Undefined if the event does not say. */
export function repoIsPrivate(): boolean | undefined {
    const path = process.env["GITHUB_EVENT_PATH"];
    if (!path) return undefined;
    try {
        const event: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (typeof event !== "object" || event === null || !("repository" in event)) return undefined;
        const repo: unknown = event.repository;
        if (typeof repo !== "object" || repo === null || !("private" in repo)) return undefined;
        return typeof repo.private === "boolean" ? repo.private : undefined;
    } catch {
        return undefined;
    }
}

// ---------------------------------------------------------------------------
// Names, sizes, versions
// ---------------------------------------------------------------------------

/** Artifact names: like actions/upload-artifact, plus no leading dot. */
export function checkName(name: string): void {
    if (!name) fail("Artifact name must not be empty.");
    if (/[/\\:*?"<>|\r\n\t]/.test(name)) {
        fail(`Invalid artifact name '${name}': the characters / \\ : * ? " < > | and line breaks are not allowed.`);
    }
    if (name.startsWith(".")) fail(`Invalid artifact name '${name}': must not start with a dot.`);
}

export function humanSize(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${bytes} B`;
}

/** Succeeds if dotted version a >= b (first three numeric parts). */
export function versionGe(a: string, b: string): boolean {
    const parse = (v: string) => v.split(".").map((p) => Number.parseInt(p, 10) || 0);
    const va = parse(a);
    const vb = parse(b);
    for (let i = 0; i < 3; i++) {
        const x = va[i] ?? 0;
        const y = vb[i] ?? 0;
        if (x !== y) return x > y;
    }
    return true;
}

// ---------------------------------------------------------------------------
// AWS CLI
// ---------------------------------------------------------------------------

export interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
}

/** Run a command without a shell. Resolves with the exit code; rejects only if it cannot be started. */
export function exec(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on("data", (b: Buffer) => out.push(b));
        child.stderr.on("data", (b: Buffer) => err.push(b));
        child.on("error", reject);
        child.on("close", (code) => {
            resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
        });
    });
}

export class S3 {
    readonly bucket: string;
    readonly prefix: string;
    readonly env: NodeJS.ProcessEnv;
    private readonly tmp: string | undefined;

    private constructor(bucket: string, prefix: string, env: NodeJS.ProcessEnv, tmp: string | undefined) {
        this.bucket = bucket;
        this.prefix = prefix;
        this.env = env;
        this.tmp = tmp;
    }

    /** Apply the shared inputs: bucket, prefix, endpoint, region, path-style. */
    static fromInputs(): S3 {
        const bucket = input("bucket");
        if (!bucket) fail("Input 'bucket' is required.");

        let prefix = input("prefix").replace(/^\/+/, "");
        if (prefix && !prefix.endsWith("/")) prefix += "/";

        // Never page, never prompt.
        const env: NodeJS.ProcessEnv = { ...process.env, AWS_PAGER: "" };
        const endpoint = input("endpoint");
        if (endpoint) env["AWS_ENDPOINT_URL"] = endpoint;
        const region = input("region");
        if (region) {
            env["AWS_REGION"] = region;
            env["AWS_DEFAULT_REGION"] = region;
        }

        let tmp: string | undefined;
        if (boolInput("path-style", false)) {
            // There is no environment variable for the addressing style, so use a config file of our own.
            tmp = mkdtempSync(join(tmpdir(), "s3at-"));
            const file = join(tmp, "config");
            let config = "[default]\ns3 =\n  addressing_style = path\n";
            const profile = env["AWS_PROFILE"];
            if (profile) config += `[profile ${profile}]\ns3 =\n  addressing_style = path\n`;
            writeFileSync(file, config);
            env["AWS_CONFIG_FILE"] = file;
        }
        return new S3(bucket, prefix, env, tmp);
    }

    dispose(): void {
        if (this.tmp) rmSync(this.tmp, { recursive: true, force: true });
    }

    /** Key prefix of one run: <prefix><owner>/<repo>/<run-id>/ */
    runPrefix(repository: string, runId: string): string {
        return `${this.prefix}${repository}/${runId}/`;
    }

    uri(key: string): string {
        return `s3://${this.bucket}/${key}`;
    }

    /** Run `aws <args>`; on failure throw an ActionError with `what` and the CLI's message. */
    async aws(args: string[], what: string, env: NodeJS.ProcessEnv = this.env): Promise<string> {
        const r = await exec("aws", args, env);
        if (r.code !== 0) fail(`${what} failed: ${(r.stderr || r.stdout).trim()}`);
        return r.stdout;
    }

    /** `aws s3api ... --output json`, parsed. Empty output (no result) becomes undefined. */
    async api<T>(args: string[], what: string): Promise<T | undefined> {
        const out = (await this.aws(["s3api", ...args, "--output", "json"], what)).trim();
        // The shape of the CLI's JSON output is documented per command; callers only read optional fields.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return out ? (JSON.parse(out) as T) : undefined;
    }

    /** The "folders" directly below a prefix, without the prefix and the trailing slash. */
    async listFolders(prefix: string): Promise<string[]> {
        const r = await this.api<{ CommonPrefixes?: { Prefix: string }[] }>(
            ["list-objects-v2", "--bucket", this.bucket, "--prefix", prefix, "--delimiter", "/"],
            `Listing ${this.uri(prefix)}`
        );
        return (r?.CommonPrefixes ?? []).map((p) => p.Prefix.slice(prefix.length).replace(/\/$/, "")).filter((p) => p !== "");
    }

    /** All keys below a prefix. */
    async listKeys(prefix: string): Promise<{ key: string; size: number }[]> {
        const r = await this.api<{ Contents?: { Key: string; Size: number }[] }>(
            ["list-objects-v2", "--bucket", this.bucket, "--prefix", prefix],
            `Listing ${this.uri(prefix)}`
        );
        return (r?.Contents ?? []).map((c) => ({ key: c.Key, size: c.Size }));
    }
}

/** The AWS CLI must be v2 and at least MIN_CLI (understands AWS_ENDPOINT_URL). */
export async function checkCli(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    let r: ExecResult;
    try {
        r = await exec("aws", ["--version"], env);
    } catch {
        return fail(
            `AWS CLI not found. This action needs AWS CLI v2 >= ${MIN_CLI} on the runner (preinstalled on GitHub-hosted runners). Installation: ${INSTALL_URL}`
        );
    }
    const out = (r.stdout + r.stderr).trim();
    if (r.code !== 0) fail(`'aws --version' failed: ${out}`);
    const m = /^aws-cli\/(\S+)/.exec(out);
    if (!m?.[1]?.startsWith("2.")) fail(`AWS CLI v2 >= ${MIN_CLI} required, found: ${out}. Installation: ${INSTALL_URL}`);
    if (!versionGe(m[1], MIN_CLI)) fail(`AWS CLI ${m[1]} is too old, >= ${MIN_CLI} required. Installation: ${INSTALL_URL}`);
}

/** Run items with limited concurrency; stops taking new items after the first error and rethrows it. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = Array.from({ length: items.length });
    let next = 0;
    let error: unknown;
    const worker = async () => {
        while (error === undefined && next < items.length) {
            const i = next++;
            const item = items[i];
            if (item === undefined) break;
            try {
                // Each worker handles its items one after the other; the workers run in parallel.
                // oxlint-disable-next-line no-await-in-loop
                results[i] = await fn(item);
            } catch (e) {
                error ??= e;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    if (error !== undefined) throw error;
    return results;
}

/** Entry point wrapper: ActionError becomes ::error:: and exit code 1. */
export async function main(fn: () => Promise<void>): Promise<void> {
    try {
        await fn();
    } catch (e) {
        if (e instanceof ActionError) {
            console.log(`::error::${escapeData(e.message)}`);
        } else {
            console.log(`::error::${escapeData(e instanceof Error ? (e.stack ?? e.message) : String(e))}`);
        }
        process.exitCode = 1;
    }
}
