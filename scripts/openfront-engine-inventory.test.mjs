import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeInventory, parseRemoteTags } from "./sync-openfront-engine-inventory.mjs";

test("parses lightweight and annotated upstream tags using peeled commit SHA", () => {
  const parsed = parseRemoteTags([
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v1.0",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v2.0",
    "cccccccccccccccccccccccccccccccccccccccc refs/tags/v2.0^{}",
    "invalid refs/tags/nope",
  ].join("\n"));
  assert.deepEqual(parsed, [
    { tag: "v1.0", commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    { tag: "v2.0", commit: "cccccccccccccccccccccccccccccccccccccccc", tagObject: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  ]);
});

test("merges release metadata and includes main commit if not tagged", () => {
  const inventory = mergeInventory(
    [{ tag: "v1.2.0", commit: "a".repeat(40) }],
    [{ tag_name: "v1.2.0", name: "Release 1.2", published_at: "2026-01-01T00:00:00Z", prerelease: false }],
    "b".repeat(40),
    "2026-01-02T00:00:00Z",
  );
  assert.equal(inventory.schema, 1);
  assert.equal(inventory.tagCount, 1);
  assert.equal(inventory.releaseCount, 1);
  assert.equal(inventory.engines.length, 2);
  assert.deepEqual(inventory.engines[0], {
    tag: "v1.2.0", commit: "a".repeat(40), release: "Release 1.2",
    publishedAt: "2026-01-01T00:00:00Z", prerelease: false,
  });
  assert.deepEqual(inventory.engines[1], { tag: "main", commit: "b".repeat(40), channel: "main" });
});

test("does not duplicate main when a tag points at the same commit", () => {
  const sha = "a".repeat(40);
  const inventory = mergeInventory([{ tag: "v1.0", commit: sha }], [], sha, "now");
  assert.equal(inventory.engines.length, 1);
});
