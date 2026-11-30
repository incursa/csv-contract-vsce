import Ajv from "ajv/dist/2020";
import { validateCsv } from "../src/core/contract";
import type { CsvContract, ValidationIssue } from "../src/core/model";
import schema from "./fixtures/ivl-corpus-v2.schema.json";

export type V2RuntimeId = "typescript-node" | "typescript-browser";
type Support = "supported" | "unsupported" | "not-claimed";
type Counts = { applicable: number | null; resolved: number | null; failed: number; unevaluated: number | null };
type Finding = { code: string; rowRefs: string[]; totalAffectedRows: number };
type Expected = {
  outcome: "Passed" | "Failed" | "Unknown" | "Unsupported" | "NotClaimed";
  coverage: "Complete" | "Partial" | "Unavailable";
  processingState: "completed" | "not-started" | "interrupted";
  rejectedCount: number;
  counts: Counts;
  reasons: string[];
  findings: Finding[];
};
type RuntimeExpectation = { support: Support; reason?: string; expected?: Expected };
type Cell = { state: "value" | "null" | "missing"; raw?: string };
type CorpusRow = { rowRef: string; cells: Record<string, Cell> };
type Binding = {
  inputMode: "raw-lexical" | "typed" | "paired";
  logicalColumns: string[];
  physicalColumns: string[];
  readableColumns: string[];
  coverage: "Complete" | "Partial" | "Unavailable";
  processingState: "completed" | "not-started" | "interrupted";
  rejectedCount: number;
};
type Rule = Record<string, unknown> & { id: string; kind: string; column?: string };
type CorpusCase = {
  id: string;
  family: string;
  runtimeExpectations: Record<string, RuntimeExpectation>;
  rule: Rule;
  binding: Binding;
  rows: CorpusRow[];
  expected: Expected;
};
type Corpus = {
  $schema: string;
  schemaVersion: number;
  corpusId: string;
  profile: string;
  cases: CorpusCase[];
};
export type V2CorpusReport = {
  totalCases: number;
  supported: string[];
  unsupported: string[];
  notClaimed: string[];
};

const validateSchema = new Ajv({ strict: false, allErrors: true, validateFormats: false }).compile(schema);
const runtimeNames = new Set(["legacy-dotnet", "tabular-dotnet", "typescript-node", "typescript-browser"]);

export function assertSharedIvlCorpusV2(input: unknown, runtime: V2RuntimeId): V2CorpusReport {
  assertRecord(input, "corpus");
  assertKnownKeys(input, ["$schema", "schemaVersion", "corpusId", "profile", "cases"], "corpus");
  if (input.$schema !== "ivl-corpus-v2.schema.json") throw new Error("IVL corpus v2 must identify the bundled schema.");
  if (!validateSchema(input)) throw new Error(`Invalid IVL corpus v2: ${JSON.stringify(validateSchema.errors)}`);
  const corpus = input as unknown as Corpus;
  if (corpus.schemaVersion !== 2 || corpus.corpusId !== "ivl-legacy-v1-conformance-v2" || corpus.profile !== "legacy-v1") {
    throw new Error("Unsupported IVL corpus v2 identity or profile.");
  }
  const ids = new Set<string>();
  const report: V2CorpusReport = { totalCases: corpus.cases.length, supported: [], unsupported: [], notClaimed: [] };
  for (const testCase of corpus.cases) {
    if (ids.has(testCase.id)) throw new Error(`Duplicate IVL corpus v2 case '${testCase.id}'.`);
    ids.add(testCase.id);
    validateAllDispositions(testCase);
    const disposition = testCase.runtimeExpectations[runtime];
    if (!disposition) throw new Error(`${runtime}/${testCase.id}: runtime disposition is required.`);
    if (disposition.support === "unsupported") { report.unsupported.push(testCase.id); continue; }
    if (disposition.support === "not-claimed") { report.notClaimed.push(testCase.id); continue; }
    const expected = disposition.expected ?? testCase.expected;
    const observed = executeSupportedCase(testCase, runtime);
    assertExpected(expected, observed, runtime, testCase.id);
    report.supported.push(testCase.id);
  }
  return report;
}

function validateAllDispositions(testCase: CorpusCase): void {
  for (const [runtime, disposition] of Object.entries(testCase.runtimeExpectations)) {
    if (!runtimeNames.has(runtime)) throw new Error(`${testCase.id}: unknown runtime disposition '${runtime}'.`);
    assertRecord(disposition, `${testCase.id}/${runtime} disposition`);
    assertKnownKeys(disposition, ["support", "reason", "expected"], `${testCase.id}/${runtime} disposition`);
    if (!(["supported", "unsupported", "not-claimed"] as Support[]).includes(disposition.support)) {
      throw new Error(`${testCase.id}/${runtime}: invalid support disposition.`);
    }
    if (disposition.support === "supported") {
      if (disposition.reason !== undefined) throw new Error(`${testCase.id}/${runtime}: supported disposition cannot carry an ignored reason.`);
    } else {
      if (typeof disposition.reason !== "string" || !disposition.reason.trim()) throw new Error(`${testCase.id}/${runtime}: ${disposition.support} disposition requires a reason.`);
      if (disposition.expected !== undefined) throw new Error(`${testCase.id}/${runtime}: ${disposition.support} disposition cannot carry an ignored expected result.`);
    }
  }
}

function executeSupportedCase(testCase: CorpusCase, runtime: V2RuntimeId): Expected {
  validateSupportedShape(testCase, runtime);
  const { binding } = testCase;
  if (binding.processingState !== "completed" || binding.coverage !== "Complete") {
    if (binding.coverage !== "Partial" || binding.processingState !== "not-started" || binding.rejectedCount !== 0) {
      throw new Error(`${runtime}/${testCase.id}: unsupported incomplete-acquisition shape.`);
    }
    return {
      outcome: "Unknown", coverage: "Partial", processingState: "not-started", rejectedCount: 0,
      counts: { applicable: 0, resolved: null, failed: 0, unevaluated: 1 },
      reasons: ["input-incomplete"], findings: []
    };
  }
  const contract = contractFor(testCase);
  const csv = csvFor(testCase);
  const result = validateCsv(contract, csv, undefined, "2026-11-29T00:00:00.000Z");
  const complete = result.preview?.scope !== "sample" && result.outcomeRetention?.evaluationComplete !== false;
  if (!complete) throw new Error(`${runtime}/${testCase.id}: completed acquisition produced incomplete runtime evidence.`);
  const issues = result.issues.filter(issue => issue.testId === testCase.rule.id);
  const findings = normalizeFindings(testCase, issues);
  const check = result.checkOutcomes?.find(outcome => outcome.id === testCase.rule.id);
  const unique = testCase.rule.kind === "unique";
  const applicable = unique ? testCase.rows.length : check?.selected;
  const failed = unique ? issues.length : check?.failed;
  if (applicable === undefined || failed === undefined) throw new Error(`${runtime}/${testCase.id}: runtime counts are unavailable.`);
  return {
    outcome: result.valid ? "Passed" : "Failed",
    coverage: "Complete",
    processingState: "completed",
    rejectedCount: binding.rejectedCount,
    counts: { applicable, resolved: unique ? testCase.rows.length : (check?.passed ?? 0) + failed, failed, unevaluated: 0 },
    reasons: [...new Set(findings.map(finding => finding.code))],
    findings
  };
}

function validateSupportedShape(testCase: CorpusCase, runtime: V2RuntimeId): void {
  const allowedFamilies: Record<string, string[]> = {
    required: ["required-values", "acquisition-completeness"],
    "decimal-text": ["raw-decimal-grammar"],
    unique: ["uniqueness"]
  };
  const allowedRuleKeys: Record<string, string[]> = {
    required: ["id", "kind", "column"],
    "decimal-text": ["id", "kind", "column"],
    unique: ["id", "kind", "column"]
  };
  const keys = allowedRuleKeys[testCase.rule.kind];
  if (!keys || !allowedFamilies[testCase.rule.kind]?.includes(testCase.family)) {
    throw new Error(`${runtime}/${testCase.id}: unsupported claimed rule family '${testCase.family}/${testCase.rule.kind}'.`);
  }
  assertKnownKeys(testCase.rule, keys, `${runtime}/${testCase.id} rule`);
  if (typeof testCase.rule.id !== "string" || typeof testCase.rule.column !== "string") throw new Error(`${runtime}/${testCase.id}: invalid supported rule identity.`);
  if (testCase.binding.inputMode !== "raw-lexical") throw new Error(`${runtime}/${testCase.id}: only raw-lexical acquisition is supported.`);
  if (testCase.binding.rejectedCount !== 0) throw new Error(`${runtime}/${testCase.id}: rejected-row acquisition evidence is unavailable.`);
  if (!sameStrings(testCase.binding.logicalColumns, testCase.binding.physicalColumns) ||
      !sameStrings(testCase.binding.logicalColumns, testCase.binding.readableColumns)) {
    throw new Error(`${runtime}/${testCase.id}: logical, physical and readable projections require an explicit adapter.`);
  }
  if (!testCase.binding.logicalColumns.includes(testCase.rule.column)) throw new Error(`${runtime}/${testCase.id}: rule column is outside the bound projection.`);
  for (const row of testCase.rows) {
    assertRecord(row, `${runtime}/${testCase.id} row`);
    assertKnownKeys(row, ["rowRef", "cells"], `${runtime}/${testCase.id} row`);
    if (!row.rowRef) throw new Error(`${runtime}/${testCase.id}: rowRef is required.`);
    const unexpected = Object.keys(row.cells).find(column => !testCase.binding.physicalColumns.includes(column));
    if (unexpected) throw new Error(`${runtime}/${testCase.id}: row contains unbound cell '${unexpected}'.`);
    for (const column of testCase.binding.physicalColumns) {
      const cellValue = row.cells[column];
      if (!cellValue) throw new Error(`${runtime}/${testCase.id}: row '${row.rowRef}' omits physical cell '${column}'.`);
      assertRecord(cellValue, `${runtime}/${testCase.id}/${row.rowRef}/${column}`);
      assertKnownKeys(cellValue, ["state", "raw"], `${runtime}/${testCase.id}/${row.rowRef}/${column}`);
      if (cellValue.state !== "value" || typeof cellValue.raw !== "string") throw new Error(`${runtime}/${testCase.id}: supported raw cells must have state value and raw text.`);
    }
  }
}

function contractFor(testCase: CorpusCase): CsvContract {
  const columns = Object.fromEntries(testCase.binding.logicalColumns.map(column => [column, { presence: "required" as const }]));
  const base: CsvContract = { version: 1, csv: { allowBlankRows: true }, schema: { columns } };
  const column = testCase.rule.column!;
  switch (testCase.rule.kind) {
    case "required":
      base.rules = [{ id: testCase.rule.id, expect: { column, operator: "notBlank" } }];
      break;
    case "decimal-text":
      base.rules = [{ id: testCase.rule.id, expect: { column, operator: "equalsColumn", otherColumn: column, valueType: "number" } }];
      break;
    case "unique":
      base.identity = { id: testCase.rule.id, columns: [column], unique: true, nulls: "equal" };
      break;
  }
  return base;
}

function csvFor(testCase: CorpusCase): string {
  const headers = testCase.binding.physicalColumns;
  return [headers.map(cell).join(","), ...testCase.rows.map(row => headers.map(column => cell(row.cells[column].raw!)).join(","))].join("\n");
}

function normalizeFindings(testCase: CorpusCase, issues: ValidationIssue[]): Finding[] {
  const grouped = new Map<string, string[]>();
  for (const issue of issues) {
    const code = normalizeCode(testCase.rule.kind, issue.code);
    const rowIndex = issue.row === undefined ? undefined : issue.row - 2;
    const rowRef = rowIndex === undefined ? undefined : testCase.rows[rowIndex]?.rowRef;
    if (!rowRef) throw new Error(`${testCase.id}: finding '${code}' lacks a mapped row reference.`);
    const refs = grouped.get(code) ?? [];
    if (!refs.includes(rowRef)) refs.push(rowRef);
    grouped.set(code, refs);
  }
  return [...grouped].map(([code, rowRefs]) => ({ code, rowRefs, totalAffectedRows: rowRefs.length }));
}

function normalizeCode(kind: string, code: string): string {
  if (kind === "required" && code === "RULE_FAILED") return "blank-not-allowed";
  if (kind === "decimal-text" && code === "RULE_FAILED") return "invalid-decimal";
  if (kind === "unique" && code === "IDENTITY_NOT_UNIQUE") return "duplicate";
  return code.toLowerCase().replaceAll("_", "-");
}

function assertExpected(expected: Expected, observed: Expected, runtime: string, caseId: string): void {
  const stable = (value: unknown): string => JSON.stringify(value);
  const scalarKeys = ["outcome", "coverage", "processingState", "rejectedCount"] as const;
  for (const key of scalarKeys) if (expected[key] !== observed[key]) throw new Error(`${runtime}/${caseId}: ${key} '${observed[key]}' != '${expected[key]}'.`);
  for (const key of ["applicable", "resolved", "failed", "unevaluated"] as const) {
    if (expected.counts[key] !== observed.counts[key]) throw new Error(`${runtime}/${caseId}: counts.${key} '${observed.counts[key]}' != '${expected.counts[key]}'.`);
  }
  if (stable(expected.reasons) !== stable(observed.reasons)) throw new Error(`${runtime}/${caseId}: reasons ${JSON.stringify(observed.reasons)} != ${JSON.stringify(expected.reasons)}.`);
  if (stable(expected.findings) !== stable(observed.findings)) throw new Error(`${runtime}/${caseId}: findings ${JSON.stringify(observed.findings)} != ${JSON.stringify(expected.findings)}.`);
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function cell(value: string): string {
  return value.length === 0 || /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function assertRecord(value: unknown, location: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${location} must be an object.`);
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], location: string): void {
  const unexpected = Object.keys(value).find(key => !allowed.includes(key));
  if (unexpected) throw new Error(`${location} contains unsupported field '${unexpected}'.`);
}
