import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnsafeRelKey, sortAttempts } from "../download/download.ts";

test("attempts: numeric order, newest first, filters", () => {
    const folders = ["1", "10", "2", "x"];
    assert.deepEqual(sortAttempts(folders, {}), [10, 2, 1]);
    assert.deepEqual(sortAttempts(folders, { max: 2 }), [2, 1]);
    assert.deepEqual(sortAttempts(folders, { only: 10 }), [10]);
});

test("unsafe keys", () => {
    assert.ok(isUnsafeRelKey("../x"));
    assert.ok(isUnsafeRelKey("a/../../x"));
    assert.ok(isUnsafeRelKey("/etc/passwd"));
    assert.ok(!isUnsafeRelKey("a/..b/c"));
    assert.ok(isUnsafeRelKey("a\\..\\..\\x"));
    assert.ok(isUnsafeRelKey("C:/Windows/x"));
    assert.ok(isUnsafeRelKey("\\\\server\\share\\x"));
    assert.ok(!isUnsafeRelKey("sub/c.txt"));
});
