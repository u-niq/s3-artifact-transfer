// Path patterns of the upload action: files, directories and globs, one per line, '!' excludes.
//
// Matching is Node's own (path.matchesGlob). On top of it, like actions/upload-artifact:
// - A pattern matches a file if it matches the file's path or one of its parent directories,
//   so a directory (literal or matched by a glob) includes everything below it.
// - Hidden files and directories (dot) below the pattern's root are skipped unless includeHidden is set.
// - The artifact's base directory is the common directory of the roots of all patterns that matched,
//   where a root is the literal part before the first glob segment.

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, matchesGlob, resolve, sep } from "node:path";

export interface SplitPattern {
    /** Resolved (real) absolute directory before the first glob segment. */
    root: string;
    /** Remaining glob relative to root, '' for a literal directory. */
    rest: string;
}

const hasGlob = (segment: string) => /[*?[{]/.test(segment);

/**
 * Split a pattern into its resolved literal root directory and the remaining glob.
 * A literal file becomes root=<its dir>, rest=<its name>. Undefined if the root does not exist.
 */
export function splitPattern(pattern: string, cwd: string): SplitPattern | undefined {
    const p = pattern.replaceAll(sep, "/");
    const literal: string[] = [];
    const glob: string[] = [];
    for (const seg of p.split("/")) {
        if (seg === "" || (seg === "." && glob.length === 0)) continue;
        if (glob.length > 0 || hasGlob(seg)) glob.push(seg);
        else literal.push(seg);
    }
    let lit = resolve(cwd, (isAbsolute(p) ? "/" : "") + literal.join("/"));
    let rest = glob.join("/");
    if (rest === "" && existsSync(lit) && statSync(lit).isFile()) {
        rest = basename(lit);
        lit = dirname(lit);
    }
    if (!existsSync(lit) || !statSync(lit).isDirectory()) return undefined;
    return { root: realpathSync(lit), rest };
}

// matchesGlob never lets a wildcard match a leading dot. To match hidden entries, the leading dots
// of all segments are replaced by a character that cannot occur in paths, in the path and the glob alike.
const DOT = "\u0000";
const undot = (s: string) => s.replace(/(^|\/)\./g, `$1${DOT}`);

/** Does the glob match the relative path or one of its parent directories? */
export function matchesPathOrParent(rel: string, glob: string, dot: boolean): boolean {
    if (glob === "") return true;
    const g = dot ? undot(glob) : glob;
    let p = dot ? undot(rel) : rel;
    for (;;) {
        if (matchesGlob(p, g)) return true;
        const i = p.lastIndexOf("/");
        if (i < 0) return false;
        p = p.slice(0, i);
    }
}

/** Path of file relative to dir, or undefined if it is not below dir. */
function relativeTo(file: string, dir: string): string | undefined {
    if (dir === "/") return file.slice(1);
    return file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : undefined;
}

/** Longest common directory of two absolute directories. */
export function commonDir(a: string, b: string): string {
    const sa = a.split("/");
    const sb = b.split("/");
    const out: string[] = [];
    for (let i = 0; i < Math.min(sa.length, sb.length) && sa[i] === sb[i]; i++) out.push(sa[i] ?? "");
    return out.join("/") || "/";
}

/** Regular files below a directory (symlinks to files count, symlinked directories are not followed). */
function walk(root: string): string[] {
    const files: string[] = [];
    for (const e of readdirSync(root, { recursive: true, withFileTypes: true })) {
        const full = `${e.parentPath === "/" ? "" : e.parentPath}/${e.name}`;
        if (e.isFile()) files.push(full);
        else if (e.isSymbolicLink()) {
            try {
                if (statSync(full).isFile()) files.push(full);
            } catch {
                // dangling link
            }
        }
    }
    return files;
}

export interface Resolved {
    /** Absolute paths, sorted, unique. */
    files: string[];
    /** Directory the artifact paths are relative to. */
    base: string;
}

/** Parse the multi-line `path` input into include and exclude patterns. Comments start with '#'. */
export function parsePatterns(text: string): { includes: string[]; excludes: string[] } {
    const includes: string[] = [];
    const excludes: string[] = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#")) continue;
        if (line.startsWith("!")) excludes.push(line.slice(1));
        else includes.push(line);
    }
    return { includes, excludes };
}

export function resolveFiles(includes: string[], excludes: string[], cwd: string, includeHidden: boolean): Resolved {
    const ex = excludes.flatMap((p) => splitPattern(p, cwd) ?? []);
    const excluded = (file: string) =>
        ex.some(({ root, rest }) => {
            const rel = relativeTo(file, root);
            return rel !== undefined && matchesPathOrParent(rel, rest, true);
        });

    const matched = new Set<string>();
    let base: string | undefined;
    for (const pattern of includes) {
        const split = splitPattern(pattern, cwd);
        if (!split) continue;
        let found = false;
        for (const file of walk(split.root)) {
            const rel = relativeTo(file, split.root) ?? "";
            if (!includeHidden && rel.split("/").some((s) => s.startsWith("."))) continue;
            if (!matchesPathOrParent(rel, split.rest, includeHidden) || excluded(file)) continue;
            matched.add(file);
            found = true;
        }
        if (found) base = base === undefined ? split.root : commonDir(base, split.root);
    }
    return { files: [...matched].sort(), base: base ?? cwd };
}
