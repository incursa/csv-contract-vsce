import { test } from "node:test";
import assert from "node:assert/strict";
import corpus from "./fixtures/ivl-corpus-v2.json";
import { assertSharedIvlCorpusV2 } from "./shared-ivl-corpus-v2";

test("Node runtime executes every supported v2 case and validates all dispositions", () => {
  assert.deepEqual(assertSharedIvlCorpusV2(corpus, "typescript-node"), {
    totalCases: 30,
    supported: ["required-empty-fails", "raw-decimal-malformed-fails", "unique-duplicate-fails", "partial-input-cannot-pass"],
    unsupported: [],
    notClaimed: [
      "required-value-passes", "whitespace-blank-fails", "explicit-null-fails", "raw-decimal-valid-passes",
      "unique-distinct-passes", "allowed-value-passes", "allowed-value-fails", "regex-passes", "regex-fails",
      "maximum-length-boundary-passes", "maximum-length-fails", "exact-number-boundary-passes",
      "exact-number-adjacent-fails", "iso-date-boundary-passes", "iso-date-after-boundary-fails",
      "cross-column-equality-passes", "cross-column-equality-fails", "typed-acquisition-unavailable",
      "paired-acquisition-unavailable", "row-missing-versus-null-unavailable", "verified-order-pass",
      "completed-group-boundary", "temporal-gap-detected", "temporal-overlap-detected",
      "temporal-as-of-missing", "reconciliation-difference"
    ]
  });
});

test("v2 adapter rejects ignored supported-rule fields and malformed dispositions", () => {
  const ignored = structuredClone(corpus) as unknown as { cases: Array<{ rule: Record<string, unknown> }> };
  ignored.cases[0].rule.unmodeledPolicy = true;
  assert.throws(() => assertSharedIvlCorpusV2(ignored, "typescript-node"), /unsupported field 'unmodeledPolicy'/);

  const missingReason = structuredClone(corpus) as unknown as { cases: Array<{ runtimeExpectations: Record<string, { reason?: string }> }> };
  delete missingReason.cases[1].runtimeExpectations["typescript-node"].reason;
  assert.throws(() => assertSharedIvlCorpusV2(missingReason, "typescript-node"), /not-claimed disposition requires a reason/);

  const ignoredExpected = structuredClone(corpus) as unknown as { cases: Array<{ runtimeExpectations: Record<string, Record<string, unknown>>; expected: unknown }> };
  ignoredExpected.cases[1].runtimeExpectations["typescript-node"].expected = ignoredExpected.cases[1].expected;
  assert.throws(() => assertSharedIvlCorpusV2(ignoredExpected, "typescript-node"), /not-claimed disposition cannot carry an ignored expected result/);
});

test("v2 adapter uses runtime expectation overrides and compares normalized findings", () => {
  const wrongOverride = structuredClone(corpus) as unknown as {
    cases: Array<{
      runtimeExpectations: Record<string, { expected?: { counts: { failed: number } } }>;
    }>;
  };
  wrongOverride.cases[7].runtimeExpectations["typescript-node"].expected!.counts.failed = 2;
  assert.throws(() => assertSharedIvlCorpusV2(wrongOverride, "typescript-node"), /counts.failed '1' != '2'/);
});
