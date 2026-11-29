import { test } from "node:test";
import assert from "node:assert/strict";
import { contentTypeFor } from "../lib/content-type.ts";
import { checkName, humanSize, versionGe } from "../lib/common.ts";
import { retentionClass, retentionTag, summaryMarkdown } from "../upload/upload.ts";

test("retention: rounded up to the next class, 90 days has no tag", () => {
    assert.deepEqual([1, 4, 7, 8, 31, 90].map(retentionClass), [1, 7, 7, 14, 90, 90]);
    assert.equal(retentionTag(7), "7d");
    assert.equal(retentionTag(90), undefined);
});

test("content types", () => {
    assert.equal(contentTypeFor("a/Index.HTML"), "text/html; charset=utf-8");
    assert.equal(contentTypeFor("a.png"), "image/png");
    assert.equal(contentTypeFor(".bashrc"), "application/octet-stream");
    assert.equal(contentTypeFor("noext"), "application/octet-stream");
});

test("artifact names", () => {
    checkName("my-artifact_1.0");
    for (const bad of ["", "a/b", "a:b", ".hidden", "a\nb"]) assert.throws(() => checkName(bad));
});

test("versions and sizes", () => {
    assert.ok(versionGe("2.13.0", "2.13.0"));
    assert.ok(versionGe("2.31.4", "2.13.0"));
    assert.ok(!versionGe("2.9.9", "2.13.0"));
    assert.equal(humanSize(512), "512 B");
    assert.equal(humanSize(1536), "1.5 KiB");
});

test("summary escapes pipes and links files", () => {
    const md = summaryMarkdown("n", [{ path: "a|b.html", key: "k", size: 10, url: "https://x" }], 1, 7);
    assert.match(md, /\| \[a\\\|b\.html\]\(https:\/\/x\) \| 10 B \|/);
    assert.match(md, /Links valid for 1 day\(s\), files kept for 7 day\(s\)/);
    assert.match(md, /Cmd\/Ctrl-click/);
    assert.doesNotMatch(summaryMarkdown("n", [{ path: "a", key: "k", size: 1, url: "" }], 0, 7), /Cmd\/Ctrl-click/);
});
