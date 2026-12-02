import test from "node:test";
import assert from "node:assert/strict";
import { createValidationRunExport, issueRunsToCsv, parseValidationRunExport, validationRunExportJson } from "../src/issue-export";
import { validateCsvFile } from "../src/node/streaming-validator";
import { renderResults } from "../src/results-view";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Papa from "papaparse";

const runs = [{
  target: "exports/customers.csv",
  result: {
    valid: false,
    rowCount: 3,
    columnCount: 2,
    testCount: 2,
    issueCount: 2,
    errorCount: 1,
    warningCount: 1,
    truncated: false,
    issues: [
      {
        level: "cell" as const,
        code: "CELL_NOT_EQUAL",
        testId: "active-customer",
        column: "Status",
        row: 3,
        message: "Expected Active, found Inactive.",
        actual: "Inactive",
        expected: "Active",
        evidence: { samples: [{ primary: { label: "Source row", row: 3, values: { CustomerId: "C-3", Status: "Inactive" } } }] }
      },
      {
        level: "row" as const,
        code: "RULE_FAILED",
        severity: "warning" as const,
        message: "Review \"customer\" status."
      }
    ]
  }
}];

test("issue export includes every retained issue with target context", () => {
  const csv = issueRunsToCsv(runs);

  assert.match(csv, /^"Target","Severity","Level","Code","TestId","Column","Row","Message","Actual","Expected","PrimaryRows","RelatedRows","AggregateContext","EvidenceLimited"\n/);
  assert.match(csv, /"exports\/customers\.csv","error","cell","CELL_NOT_EQUAL","active-customer","Status","3","Expected Active, found Inactive\.","Inactive","Active"/);
  assert.match(csv, /"exports\/customers\.csv","warning","row","RULE_FAILED","","","","Review ""customer"" status\.","",""/);
  assert.equal(csv.trim().split("\n").length, 3);
  assert.match(csv, /CustomerId.*C-3/);
});

test("JSON export preserves complete run results and reports detail completeness", () => {
  const output = createValidationRunExport("contracts/customers.csvtest.yaml", runs);
  assert.deepEqual(output.totals, {
    targets: 1,
    passed: 0,
    rowsScanned: 3,
    errors: 1,
    warnings: 1,
    issues: 2,
    retainedIssueDetails: 2,
    issueDetailsComplete: true
  });
  assert.deepEqual(output.runs, runs);
  const serialized = JSON.parse(validationRunExportJson("contracts/customers.csvtest.yaml", runs));
  assert.deepEqual({ ...serialized, exportedAt: output.exportedAt }, output);
  const imported = parseValidationRunExport(JSON.stringify(serialized));
  assert.equal(imported.contract, "contracts/customers.csvtest.yaml");
  assert.deepEqual(imported.runs, runs);
  assert.match(imported.exportedAt!, /^\d{4}-\d{2}-\d{2}T/);
});

test("extended CSV keeps legacy run values aligned before manifest provenance", () => {
  const csv = issueRunsToCsv([{ ...runs[0], runId: "run-1", workId: "work-1", evaluatedAt: "2026-12-02T12:00:00.000Z", scope: "complete", status: "FAIL" }],
    { filter: "warning", selectedIssues: [1] }, { identity: "contracts/customers.csvtest.yaml", definition: { version: 1 }, toolVersion: "0.28.0", selectedScope: "selected-issue" });
  const parsed = Papa.parse<string[]>(csv, { skipEmptyLines: true });
  assert.deepEqual(parsed.errors, []);
  const [headers, ...rows] = parsed.data;
  assert.ok(rows.length > 0);
  for (const row of rows) assert.equal(row.length, headers.length, `row width ${row.length} must match header width ${headers.length}`);
  const value = (row: string[], header: string) => row[headers.indexOf(header)];
  assert.equal(value(rows[0], "RunId"), "run-1");
  assert.equal(value(rows[0], "WorkId"), "work-1");
  assert.equal(value(rows[0], "EvaluatedAt"), "2026-12-02T12:00:00.000Z");
  assert.equal(value(rows[0], "EvaluationScope"), "complete");
  assert.equal(value(rows[0], "Status"), "FAIL");
  assert.equal(value(rows[0], "TotalIssues"), "2");
  assert.equal(value(rows[0], "RetainedIssues"), "2");
  assert.equal(value(rows[0], "DetailsLimited"), "false");
  assert.equal(value(rows[0], "ManifestSchema"), "incursa.validation-package-manifest/v1");
  assert.equal(value(rows[0], "ToolVersion"), "0.28.0");
  assert.equal(value(rows[0], "PackageIdentity"), "contracts/customers.csvtest.yaml");
  assert.match(value(rows[0], "DefinitionFingerprint"), /^sha256-[0-9a-f]{64}$/);
});

test("results import upgrades legacy manifest-free JSON and rejects invalid supplied provenance", () => {
  const legacy = createValidationRunExport("contracts/customers.csvtest.yaml", runs) as unknown as Record<string, unknown>;
  delete legacy.manifest;
  const upgraded = parseValidationRunExport(JSON.stringify(legacy));
  assert.equal(upgraded.manifest.schema, "incursa.validation-package-manifest/v1");
  assert.equal(upgraded.manifest.tool.version, "unknown");
  assert.equal(upgraded.manifest.identity.definitionFingerprint, null);
  assert.equal(upgraded.manifest.evidence.complete, false);

  const invalid = createValidationRunExport("contracts/customers.csvtest.yaml", runs);
  invalid.manifest.evidence.complete = true;
  assert.throws(() => parseValidationRunExport(JSON.stringify(invalid)), /completeness is inconsistent/);
  const mismatched = createValidationRunExport("contracts/customers.csvtest.yaml", runs);
  mismatched.manifest.targets[0].id = "other.csv";
  assert.throws(() => parseValidationRunExport(JSON.stringify(mismatched)), /does not match its completed-run payload/);
});

test("results import rejects unrelated JSON and malformed finding details", () => {
  assert.throws(() => parseValidationRunExport("{}"), /Unsupported results JSON/);
  const invalid = createValidationRunExport("contracts/customers.csvtest.yaml", structuredClone(runs));
  (invalid.runs[0].result!.issues[0] as { message?: string }).message = undefined;
  assert.throws(() => parseValidationRunExport(JSON.stringify(invalid)), /missing its level, code, or message/);
  const invalidEvidence = createValidationRunExport("contracts/customers.csvtest.yaml", structuredClone(runs));
  (invalidEvidence.runs[0].result!.issues[0] as { evidence?: unknown }).evidence = { samples: [{ primary: { values: { unsafe: { nested: true } } } }] };
  assert.throws(() => parseValidationRunExport(JSON.stringify(invalidEvidence)), /invalid row values/);
});

test("JSON export discloses when validation retained fewer issue details than it counted", () => {
  const truncatedRuns = [{
    ...runs[0],
    result: { ...runs[0].result, issueCount: 12, errorCount: 11, truncated: true }
  }];
  const output = createValidationRunExport("contracts/customers.csvtest.yaml", truncatedRuns);
  assert.equal(output.totals.issues, 12);
  assert.equal(output.totals.retainedIssueDetails, 2);
  assert.equal(output.totals.issueDetailsComplete, false);
  assert.equal(output.runs[0].result!.truncated, true);
});

test("a Workbench-sized retention setting exports more than one thousand CSV findings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "csv-contract-export-"));
  try {
    const csvPath = join(directory, "entities.csv");
    await writeFile(csvPath, ["State", ...Array.from({ length: 1205 }, () => "invalid")].join("\n") + "\n");
    const result = (await validateCsvFile(csvPath, [{ spec: join(directory, "entities.csvtest.yaml"), contract: {
      version: 1, schema: { columns: { State: { presence: "required", constraints: { allowedValues: ["valid"] } } } }
    } }], { maxIssues: Number.MAX_SAFE_INTEGER })).runs[0].result;
    assert.equal(result.issueCount, 1205);
    assert.equal(result.issues.length, 1205);
    assert.equal(result.truncated, false);
    const csv = issueRunsToCsv([{ target: "entities.csv", result }]);
    assert.equal(csv.trim().split("\n").length, 1206);
    const html = renderResults([{ target: "entities.csv", result }]);
    assert.match(html, /Showing the first 500 matching details/);
    assert.equal((html.match(/data-result-search=/g) ?? []).length, 500);
    assert.match(html, /finding-card/);
    assert.match(html, /Row evidence/);
    assert.equal(result.issues[0].evidence?.samples[0].primary?.values.State, "invalid");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
