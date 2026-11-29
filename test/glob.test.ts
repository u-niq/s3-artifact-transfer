import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commonDir, matchesPathOrParent, parsePatterns, relativeTo, resolveFiles, toPosix } from "../lib/glob.ts";

test("globs: * and ? stay within a segment, ** spans segments, classes, braces", () => {
    assert.ok(matchesPathOrParent("a.txt", "*.txt", false));
    assert.ok(!matchesPathOrParent("d/a.txt", "*.txt", false));
    assert.ok(matchesPathOrParent("ab.txt", "a?.txt", false));
    assert.ok(matchesPathOrParent("x/y/a.txt", "**/*.txt", false));
    assert.ok(matchesPathOrParent("a.txt", "**/*.txt", false));
    assert.ok(matchesPathOrParent("c.txt", "[!ab].txt", false));
    assert.ok(!matchesPathOrParent("a.txt", "[!ab].txt", false));
    assert.ok(matchesPathOrParent("a.js", "*.{js,css}", false));
});

test("globs: a matching parent directory includes the file", () => {
    assert.ok(matchesPathOrParent("d/sub/f.txt", "d", false));
    assert.ok(matchesPathOrParent("d/sub/f.txt", "d*", false));
    assert.ok(!matchesPathOrParent("e/f.txt", "d", false));
    assert.ok(matchesPathOrParent("anything", "", false));
});

test("globs: hidden entries only with dot", () => {
    assert.ok(!matchesPathOrParent(".h/c.txt", "**/*.txt", false));
    assert.ok(matchesPathOrParent(".h/c.txt", "**/*.txt", true));
    assert.ok(matchesPathOrParent(".h/c.txt", ".h/*", true));
});

test("commonDir", () => {
    assert.equal(commonDir("/a/b/c", "/a/b/d"), "/a/b");
    assert.equal(commonDir("/a", "/b"), "/");
    assert.equal(commonDir("/", "/a"), "/");
    assert.equal(commonDir("C:/a/b", "C:/a/c"), "C:/a");
    assert.equal(commonDir("C:/a", "C:/b"), "C:/");
    assert.equal(commonDir("C:/a", "D:/a"), undefined);
});

test("Windows paths: toPosix and relativeTo", () => {
    assert.equal(toPosix("C:\\work\\out\\a.txt", "\\"), "C:/work/out/a.txt");
    assert.equal(toPosix("dir/a\\b.txt", "/"), "dir/a\\b.txt"); // a backslash is part of the name on POSIX
    assert.equal(relativeTo("C:/work/out/a.txt", "C:/work"), "out/a.txt");
    assert.equal(relativeTo("C:/a.txt", "C:/"), "a.txt");
    assert.equal(relativeTo("/a.txt", "/"), "a.txt");
    assert.equal(relativeTo("C:/workx/a.txt", "C:/work"), undefined);
});

test("parsePatterns: comments, blanks, excludes", () => {
    assert.deepEqual(parsePatterns(" a/**\n\n# c\n!a/*.tmp\r\nb "), { includes: ["a/**", "b"], excludes: ["a/*.tmp"] });
});

test("resolveFiles: directories, globs, excludes, hidden files, base", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "s3at-glob-")));
    try {
        const files = [
            // prettier: force multiline formatting
            "reports/index.html",
            "reports/sub/a.txt",
            "reports/x.tmp",
            "reports/.hidden/h.txt",
            "other/o.log",
            "single.txt"
        ];
        for (const f of files) {
            mkdirSync(join(tmp, f, ".."), { recursive: true });
            writeFileSync(join(tmp, f), f);
        }
        symlinkSync(join(tmp, "single.txt"), join(tmp, "reports/link.txt"));
        const rel = (r: { files: string[]; base: string }) => r.files.map((f) => f.slice(r.base.length + 1));

        // A directory includes everything below it, base is the directory itself.
        const dir = resolveFiles(["reports/"], [], tmp, false);
        assert.equal(dir.base, join(tmp, "reports"));
        assert.deepEqual(rel(dir), ["index.html", "link.txt", "sub/a.txt", "x.tmp"]);

        // Hidden files only on request.
        assert.ok(rel(resolveFiles(["reports"], [], tmp, true)).includes(".hidden/h.txt"));
        assert.deepEqual(rel(resolveFiles(["reports/**/*.txt"], [], tmp, true)), [".hidden/h.txt", "link.txt", "sub/a.txt"]);

        // Several patterns: base is the common root, excludes apply.
        const multi = resolveFiles(["reports/**", "other/*.log"], ["reports/*.tmp"], tmp, false);
        assert.equal(multi.base, tmp);
        assert.deepEqual(rel(multi), ["other/o.log", "reports/index.html", "reports/link.txt", "reports/sub/a.txt"]);

        // A single file: base is its directory.
        assert.deepEqual(rel(resolveFiles(["./single.txt"], [], tmp, false)), ["single.txt"]);

        // Nothing found.
        assert.deepEqual(resolveFiles(["missing/*"], [], tmp, false).files, []);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
