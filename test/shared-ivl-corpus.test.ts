import { test } from "node:test";
import assert from "node:assert/strict";
import corpus from "./fixtures/ivl-corpus-v1.json";
import { assertSharedIvlCorpus } from "./shared-ivl-corpus";

test("Node runtime matches every claimed shared IVL case", () => {
  assert.deepEqual(assertSharedIvlCorpus(corpus, "typescript-node"), [
    "required-empty",
    "raw-decimal-malformed",
    "unique-duplicate",
    "partial-input-cannot-pass"
  ]);
});
