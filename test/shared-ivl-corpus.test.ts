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

test("TypeScript corpus adapter rejects semantics it cannot prove", () => {
  const rejected = structuredClone(corpus);
  rejected.cases[0].rejectedRows = 1;
  assert.throws(() => assertSharedIvlCorpus(rejected, "typescript-node"), /rejected-row acquisition evidence is unsupported/);

  const ordered = structuredClone(corpus);
  ordered.cases[0].requiresVerifiedOrder = true;
  assert.throws(() => assertSharedIvlCorpus(ordered, "typescript-node"), /verified-order semantics are unsupported/);

  const unknown = structuredClone(corpus) as unknown as { cases: Array<Record<string, unknown>> };
  unknown.cases[0].unmodeledAcquisition = true;
  assert.throws(() => assertSharedIvlCorpus(unknown, "typescript-node"), /unsupported field 'unmodeledAcquisition'/);
});

test("TypeScript corpus adapter compares runtime-derived coverage and normalized diagnostic codes", () => {
  const wrongCoverage = structuredClone(corpus);
  wrongCoverage.cases[3].expected.coverage = "Complete";
  assert.throws(() => assertSharedIvlCorpus(wrongCoverage, "typescript-node"), /coverage 'Partial' != 'Complete'/);

  const wrongCode = structuredClone(corpus);
  wrongCode.cases[1].expected.findingCodes = ["some-failure"];
  assert.throws(() => assertSharedIvlCorpus(wrongCode, "typescript-node"), /normalized finding codes 'invalid-decimal' != 'some-failure'/);
});
