import { validateCsv } from "../src/core/contract";
import type { CsvContract } from "../src/core/model";

type RuntimeId = "typescript-node" | "typescript-browser";
type Corpus = { schemaVersion: number; corpusId: string; cases: CorpusCase[] };
type CorpusCase = {
  id: string;
  runtimes: string[];
  rule: { id: string; kind: string; column: string };
  rows: { id: string; amount: string }[];
  coverage: string;
  processingCompleted: boolean;
  expected: { outcome: string; coverage: string; ruleOutcome: string; failedCount: number; findingCodes: string[] };
};

export function assertSharedIvlCorpus(input: unknown, runtime: RuntimeId): string[] {
  const corpus = input as Corpus;
  if (corpus.schemaVersion !== 1 || corpus.corpusId !== "ivl-val-c10-minimal-v1" || !Array.isArray(corpus.cases)) {
    throw new Error("Unsupported shared IVL corpus.");
  }
  const claimed = corpus.cases.filter(testCase => testCase.runtimes.includes(runtime));
  for (const testCase of claimed) {
    const contract = contractFor(testCase);
    const csv = ["id,amount", ...testCase.rows.map(row => `${cell(row.id)},${cell(row.amount)}`), ""].join("\n");
    const sampled = testCase.coverage !== "complete" || !testCase.processingCompleted;
    const result = validateCsv(
      contract,
      csv,
      undefined,
      "2026-11-29T00:00:00.000Z",
      sampled ? { rowLimit: Math.max(1, testCase.rows.length), exampleLimit: 10 } : undefined);
    const check = result.checkOutcomes?.find(outcome => outcome.id === testCase.rule.id);
    const identityIssues = result.issues.filter(issue => issue.testId === testCase.rule.id && issue.code.startsWith("IDENTITY_"));
    if (!check && testCase.rule.kind !== "unique") throw new Error(`${runtime}/${testCase.id}: expected check ${testCase.rule.id}.`);
    const outcome = sampled ? "Unknown" : result.valid ? "Passed" : "Failed";
    const coverage = sampled ? "Partial" : "Complete";
    const ruleOutcome = sampled ? "Unknown" : testCase.rule.kind === "unique"
      ? identityIssues.length > 0 ? "Failed" : "Passed"
      : check!.status === "pass" ? "Passed" : check!.status === "fail" ? "Failed" : "Unknown";
    const failedCount = sampled ? 0 : testCase.rule.kind === "unique" ? identityIssues.length : check!.failed ?? 0;
    const findingEvents = testCase.rule.kind === "unique" ? identityIssues.length > 0 ? 1 : 0 : result.issueCount === 0 ? 0 : 1;
    assertEqual(testCase.expected.outcome, outcome, runtime, testCase.id, "outcome");
    assertEqual(testCase.expected.coverage, coverage, runtime, testCase.id, "coverage");
    assertEqual(testCase.expected.ruleOutcome, ruleOutcome, runtime, testCase.id, "rule outcome");
    assertEqual(testCase.expected.failedCount, failedCount, runtime, testCase.id, "failed count");
    assertEqual(testCase.expected.findingCodes.length, findingEvents, runtime, testCase.id, "normalized finding events");
  }
  return claimed.map(testCase => testCase.id);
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

function assertEqual(expected: string | number, actual: string | number, runtime: string, caseId: string, label: string): void {
  if (expected !== actual) throw new Error(`${runtime}/${caseId}: ${label} '${actual}' != '${expected}'.`);
}
