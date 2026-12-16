import { test } from "node:test";
import assert from "node:assert/strict";
import {
  annotateFileDiff,
  buildHunkPatch,
  collectHunks,
  hunkCounts,
  parseFileDiff,
} from "../src/hunks.ts";
import type { DiffSegment } from "../src/types.ts";

const segment: DiffSegment = {
  path: "src/a.ts",
  text: [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,3 @@",
    "-a",
    "+A",
    " b",
    " c",
    "@@ -20,2 +20,2 @@",
    "-x",
    "+X",
    " y",
  ].join("\n"),
};

test("parseFileDiff separates the file header from its hunks", () => {
  const parsed = parseFileDiff(segment);
  assert.ok(parsed);
  assert.equal(parsed.path, "src/a.ts");
  assert.equal(parsed.header.length, 4);
  assert.equal(parsed.hunks.length, 2);
  assert.equal(parsed.hunks[0]?.index, 1);
  assert.equal(parsed.hunks[1]?.index, 2);
  assert.match(parsed.hunks[1]?.lines ?? "", /@@ -20,2 \+20,2 @@/);
});

test("parseFileDiff returns undefined when there is nothing to apply", () => {
  assert.equal(parseFileDiff({ path: "x", text: "diff --git a/x b/x" }), undefined);
});

test("annotateFileDiff labels every hunk for the model", () => {
  const parsed = parseFileDiff(segment);
  assert.ok(parsed);
  const text = annotateFileDiff(parsed);
  assert.match(text, /\[hunk 1\]/);
  assert.match(text, /\[hunk 2\]/);
  assert.match(text, /@@ -1,3 \+1,3 @@/);
});

test("buildHunkPatch keeps only the selected hunks", () => {
  const parsed = parseFileDiff(segment);
  assert.ok(parsed);
  const patch = buildHunkPatch([parsed], [{ path: "src/a.ts", hunks: [1] }]);
  assert.match(patch, /@@ -1,3 \+1,3 @@/);
  assert.match(patch, /\+A/);
  assert.ok(!patch.includes("@@ -20,2 +20,2 @@"));
  assert.ok(!patch.includes("+X"));
});

test("buildHunkPatch ignores paths and indices that do not exist", () => {
  const parsed = parseFileDiff(segment);
  assert.ok(parsed);
  assert.equal(buildHunkPatch([parsed], [{ path: "other.ts", hunks: [1] }]), "");
  const partial = buildHunkPatch([parsed], [{ path: "src/a.ts", hunks: [9] }]);
  assert.equal(partial, "");
});

test("collectHunks and hunkCounts describe the available hunks", () => {
  const hunks = collectHunks([segment]);
  assert.equal(hunks.length, 2);
  assert.deepEqual(hunks.map((hunk) => hunk.index), [1, 2]);
  assert.equal(hunkCounts(hunks).get("src/a.ts"), 2);
});
