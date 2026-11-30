import { validateCsv } from "../src/core/contract";
import type { CsvContract, ValidationResult } from "../src/core/model";

type RuntimeId = "typescript-node" | "typescript-browser";
type Corpus = { schemaVersion: number; corpusId: string; cases: CorpusCase[] };
type CorpusCase = {
  id: string;
  runtimes: string[];
  rule: { id: string; kind: string; column: string };
  rows: { id: string; amount: string }[];
  coverage: "complete" | "partial";
  processingCompleted: boolean;
  rejectedRows: number;
  requiresVerifiedOrder: boolean;
  expected: { outcome: string; coverage: string; ruleOutcome: string; failedCount: number; findingCodes: string[] };
};

export function assertSharedIvlCorpus(input: unknown, runtime: RuntimeId): string[] {
  assertRecord(input, "corpus");
  assertKnownKeys(input, ["schemaVersion", "corpusId", "cases"], "corpus");
  const corpus = input as Corpus;
  if (corpus.schemaVersion !== 1 || corpus.corpusId !== "ivl-val-c10-minimal-v1" || !Array.isArray(corpus.cases)) {
    throw new Error("Unsupported shared IVL corpus.");
  }
  const claimed = corpus.cases.filter(testCase => testCase.runtimes.includes(runtime));
  for (const testCase of claimed) {
    validateClaim(testCase, runtime);
    const contract = contractFor(testCase);
    const csv = ["id,amount", ...testCase.rows.map(row => `${cell(row.id)},${cell(row.amount)}`), ""].join("\n");
    const requestPartialAcquisition = testCase.coverage === "partial" || !testCase.processingCompleted;
    const result = validateCsv(
      contract,
      csv,
      undefined,
      "2026-11-29T00:00:00.000Z",
      requestPartialAcquisition ? { rowLimit: Math.max(1, testCase.rows.length), exampleLimit: 10 } : undefined);
    const check = result.checkOutcomes?.find(outcome => outcome.id === testCase.rule.id);
    const identityIssues = result.issues.filter(issue => issue.testId === testCase.rule.id && issue.code.startsWith("IDENTITY_"));
    if (!check && testCase.rule.kind !== "unique") throw new Error(`${runtime}/${testCase.id}: expected check ${testCase.rule.id}.`);
    const evaluationComplete = result.preview?.scope !== "sample" && result.outcomeRetention?.evaluationComplete !== false;
    const coverage = evaluationComplete ? "Complete" : "Partial";
    const processingCompleted = evaluationComplete;
    const outcome = evaluationComplete ? result.valid ? "Passed" : "Failed" : "Unknown";
    const ruleOutcome = evaluationComplete ? testCase.rule.kind === "unique"
      ? identityIssues.length > 0 ? "Failed" : "Passed"
      : check!.status === "pass" ? "Passed" : check!.status === "fail" ? "Failed" : "Unknown" : "Unknown";
    const failedCount = evaluationComplete ? testCase.rule.kind === "unique" ? identityIssues.length : check!.failed ?? 0 : 0;
    const findingCodes = evaluationComplete ? normalizedFindingCodes(testCase, result) : [];
    assertEqual(testCase.expected.outcome, outcome, runtime, testCase.id, "outcome");
    assertEqual(testCase.expected.coverage, coverage, runtime, testCase.id, "coverage");
    assertEqual(testCase.processingCompleted, processingCompleted, runtime, testCase.id, "processing completed");
    assertEqual(testCase.expected.ruleOutcome, ruleOutcome, runtime, testCase.id, "rule outcome");
    assertEqual(testCase.expected.failedCount, failedCount, runtime, testCase.id, "failed count");
    assertEqual(testCase.expected.findingCodes.slice().sort().join(","), findingCodes.slice().sort().join(","),
      runtime, testCase.id, "normalized finding codes");
  }
  return claimed.map(testCase => testCase.id);
}

function validateClaim(testCase: CorpusCase, runtime: RuntimeId): void {
  assertRecord(testCase, "case");
  assertKnownKeys(testCase, ["id", "runtimes", "rule", "rows", "coverage", "processingCompleted", "rejectedRows", "requiresVerifiedOrder", "expected"], `case ${testCase.id ?? "<unknown>"}`);
  if (typeof testCase.id !== "string" || !testCase.id || !Array.isArray(testCase.runtimes) ||
      !testCase.runtimes.every(value => typeof value === "string") || !Array.isArray(testCase.rows)) {
    throw new Error(`${runtime}: invalid shared IVL case shape.`);
  }
  assertRecord(testCase.rule, `case ${testCase.id} rule`);
  assertKnownKeys(testCase.rule, ["id", "kind", "column"], `case ${testCase.id} rule`);
  if (typeof testCase.rule.id !== "string" || typeof testCase.rule.kind !== "string" || typeof testCase.rule.column !== "string") {
    throw new Error(`${runtime}/${testCase.id}: invalid rule shape.`);
  }
  testCase.rows.forEach((row, index) => {
    assertRecord(row, `case ${testCase.id} row ${index}`);
    assertKnownKeys(row, ["id", "amount"], `case ${testCase.id} row ${index}`);
    if (typeof row.id !== "string" || typeof row.amount !== "string") throw new Error(`${runtime}/${testCase.id}: rows must contain raw string id and amount values.`);
  });
  assertRecord(testCase.expected, `case ${testCase.id} expected`);
  assertKnownKeys(testCase.expected, ["outcome", "coverage", "ruleOutcome", "failedCount", "findingCodes"], `case ${testCase.id} expected`);
  if (!Number.isSafeInteger(testCase.rejectedRows) || testCase.rejectedRows < 0) throw new Error(`${runtime}/${testCase.id}: rejectedRows must be a nonnegative safe integer.`);
  if (testCase.rejectedRows !== 0) throw new Error(`${runtime}/${testCase.id}: rejected-row acquisition evidence is unsupported by this TypeScript corpus adapter.`);
  if (typeof testCase.requiresVerifiedOrder !== "boolean") throw new Error(`${runtime}/${testCase.id}: requiresVerifiedOrder must be boolean.`);
  if (testCase.requiresVerifiedOrder) throw new Error(`${runtime}/${testCase.id}: verified-order semantics are unsupported by this row-local TypeScript corpus adapter.`);
  if (!(["complete", "partial"] as const).includes(testCase.coverage)) throw new Error(`${runtime}/${testCase.id}: unsupported coverage '${testCase.coverage}'.`);
  if (typeof testCase.processingCompleted !== "boolean" || (testCase.coverage === "complete") !== testCase.processingCompleted) {
    throw new Error(`${runtime}/${testCase.id}: coverage and processingCompleted contradict each other.`);
  }
  if (!Array.isArray(testCase.expected.findingCodes) || !testCase.expected.findingCodes.every(value => typeof value === "string") ||
      !Number.isSafeInteger(testCase.expected.failedCount) || testCase.expected.failedCount < 0) {
    throw new Error(`${runtime}/${testCase.id}: invalid expected counts or finding codes.`);
  }
}

function normalizedFindingCodes(testCase: CorpusCase, result: ValidationResult): string[] {
  const relevant = result.issues.filter(issue => issue.testId === testCase.rule.id);
  const map = (code: string): string => {
    if (testCase.rule.kind === "required" && code === "RULE_FAILED") return "required";
    if (testCase.rule.kind === "decimal-text" && code === "RULE_FAILED") return "invalid-decimal";
    if (testCase.rule.kind === "unique" && code === "IDENTITY_NOT_UNIQUE") return "duplicate";
    return code.toLowerCase().replaceAll("_", "-");
  };
  return relevant.map(issue => map(issue.code));
}

function assertRecord(value: unknown, location: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${location} must be an object.`);
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], location: string): void {
  const unexpected = Object.keys(value).find(key => !allowed.includes(key));
  if (unexpected) throw new Error(`${location} contains unsupported field '${unexpected}'.`);
}

function contractFor(testCase: CorpusCase): CsvContract {
  const base: CsvContract = {
    version: 1,
    schema: {
      columns: {
        id: { presence: "required" },
        amount: { presence: "required" }
      }
    }
  };
  switch (testCase.rule.kind) {
    case "required":
      base.rules = [{ id: testCase.rule.id, expect: { column: testCase.rule.column, operator: "notBlank" } }];
      return base;
    case "decimal-text":
      base.rules = [{
        id: testCase.rule.id,
        expect: {
          column: testCase.rule.column,
          operator: "equalsColumn",
          otherColumn: testCase.rule.column,
          valueType: "number"
        }
      }];
      return base;
    case "unique":
      base.identity = { id: testCase.rule.id, columns: [testCase.rule.column], unique: true, nulls: "equal" };
      return base;
    default:
      throw new Error(`TypeScript qualification does not claim '${testCase.rule.kind}'.`);
  }
}

function cell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function assertEqual(expected: string | number | boolean, actual: string | number | boolean, runtime: string, caseId: string, label: string): void {
  if (expected !== actual) throw new Error(`${runtime}/${caseId}: ${label} '${actual}' != '${expected}'.`);
}
