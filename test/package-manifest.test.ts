import test from "node:test";
import assert from "node:assert/strict";
import { createPackageManifest, importedPackageDefinitionFingerprint, packageDefinitionProvenance, parsePackageManifest, VALIDATION_PACKAGE_MANIFEST_SCHEMA } from "../src/core/package-manifest";
import type { ValidationResult } from "../src/core/model";

function result(overrides: Partial<ValidationResult> = {}): ValidationResult {
  return {
    valid: true, rowCount: 2, columnCount: 1, testCount: 1, issueCount: 0, errorCount: 0, warningCount: 0,
    truncated: false, issues: [], evaluatedAt: "2026-12-02T12:00:00.000Z", ...overrides
  };
}

test("package manifest has deterministic SHA-256 identities and canonical target ordering", () => {
  const runs = [
    { runId: "run-b", workId: "work-b", member: "second", target: "z.csv", spec: "spec-z", status: "PASS", result: result() },
    { runId: "run-a", workId: "work-a", member: "first", target: "a.csv", spec: "spec-a", status: "PASS", result: result({ evaluatedAt: "2026-12-02T11:00:00.000Z" }) }
  ];
  const options = { kind: "suite" as const, identity: "suite-one", definition: { version: 1, id: "suite-one" }, toolVersion: "0.28.0",
    selectedScope: ["second", "first"], sourceLabels: ["spec-z", "spec-a"] };
  const first = createPackageManifest("ignored", runs, options);
  const second = createPackageManifest("ignored", [...runs].reverse(), options);

  assert.deepEqual(first, second);
  assert.equal(first.schema, VALIDATION_PACKAGE_MANIFEST_SCHEMA);
  assert.match(first.identity.definitionFingerprint!, /^sha256-[0-9a-f]{64}$/);
  assert.deepEqual(first.targets.map(target => target.id), ["first/a.csv", "second/z.csv"]);
  assert.deepEqual(first.selectedScope, ["first", "second"]);
  assert.deepEqual(first.run.constituentRunIds, ["run-a", "run-b"]);
  assert.equal(first.run.evaluatedAt, "2026-12-02T12:00:00.000Z");
  assert.notEqual(first.identity.definitionFingerprint, createPackageManifest("ignored", runs, { ...options, definition: { version: 2 } }).identity.definitionFingerprint);
});

test("package manifest discloses sampled, truncated, incomplete, and aggregate-only evidence", () => {
  const manifest = createPackageManifest("contract", [{ target: "input.csv", status: "SAMPLED", result: result({
    valid: false, issueCount: 2, errorCount: 2, truncated: true,
    preview: { scope: "sample", rowLimit: 10, exampleLimit: 2 },
    issues: [{ level: "row", code: "FAILED", message: "Failed" }],
    outcomeRetention: { limit: 1, retained: 1, dropped: 2, truncated: true, evaluationComplete: false,
      counts: { pass: 0, fail: 3, "not-applicable": 0, "not-evaluated": 0, unknown: 0 } }
  }) }], { identity: "contract", evidenceMode: "aggregate-only" });

  assert.deepEqual(manifest.evidence, {
    mode: "aggregate-only",
    retention: { runCount: 1, reportedIssueDetails: 2, retainedIssueDetails: 1, reportedOutcomes: 3, retainedOutcomes: 1, droppedOutcomes: 2 },
    sampled: true, truncated: true, evaluationComplete: false, complete: false
  });
  assert.match(manifest.completenessNotices.join(" "), /sampled evidence/i);
  assert.match(manifest.completenessNotices.join(" "), /details were limited/i);
  assert.match(manifest.completenessNotices.join(" "), /not completely evaluated/i);
  assert.match(manifest.completenessNotices.join(" "), /aggregate-only/i);
});

test("manifest emits credential-free provenance and validates imported completeness", () => {
  const manifest = createPackageManifest("contract.yaml?token=top-secret", [{
    runId: "run-1", target: "Password=top-secret;table", spec: "https://user:top-secret@example.test/spec", status: "PASS", result: result()
  }], { identity: "connectionString=Server=x;Password=top-secret", definition: { password: "top-secret", token: "secret-token" },
    sourceLabels: ["https://user:top-secret@example.test/source?api_key=top-secret"] });
  const serialized = JSON.stringify(manifest);

  assert.doesNotMatch(serialized, /top-secret|secret-token/);
  assert.deepEqual(parsePackageManifest(JSON.parse(serialized)), manifest);
  assert.throws(() => createPackageManifest("x", [], { definitionFingerprint: "not-a-sha" }), /fingerprint is invalid/);
  const inconsistent = structuredClone(manifest);
  inconsistent.evidence.complete = false;
  assert.throws(() => parsePackageManifest(inconsistent), /completeness is inconsistent/);
  const unsupported = structuredClone(manifest) as unknown as { packageSchemaVersion: number };
  unsupported.packageSchemaVersion = 2;
  assert.throws(() => parsePackageManifest(unsupported), /Unsupported validation package manifest schema/);
});

test("stale and imported exports never substitute an unevaluated current definition", () => {
  const runs = [{ runId: "run-1", target: "input.csv", status: "PASS", result: result() }];
  const authoritative = createPackageManifest("contract", runs, packageDefinitionProvenance("current", { version: 1 }));
  assert.match(authoritative.identity.definitionFingerprint!, /^sha256-[0-9a-f]{64}$/);
  assert.equal(authoritative.evidence.complete, true);

  const stale = createPackageManifest("contract", runs, packageDefinitionProvenance("stale"));
  assert.equal(stale.identity.definitionFingerprint, null);
  assert.equal(stale.evidence.evaluationComplete, true, "the validation run itself completed");
  assert.equal(stale.evidence.complete, false, "unbound definition provenance prevents a complete package");
  assert.match(stale.completenessNotices.join(" "), /definition changed after the completed run/i);

  const imported = createPackageManifest("contract", runs, packageDefinitionProvenance("imported", undefined, authoritative.identity.definitionFingerprint));
  assert.equal(imported.identity.definitionFingerprint, authoritative.identity.definitionFingerprint);
  assert.equal(imported.evidence.complete, true);
  assert.match(imported.completenessNotices.join(" "), /retained from imported completed-run provenance/i);

  const legacyImport = createPackageManifest("contract", runs, packageDefinitionProvenance("imported"));
  assert.equal(legacyImport.identity.definitionFingerprint, null);
  assert.equal(legacyImport.evidence.complete, false);
  assert.match(legacyImport.completenessNotices.join(" "), /imported results did not retain/i);
});

test("imported review provenance requires the same singleton fingerprint on every target", () => {
  const fingerprint = `sha256-${"a".repeat(64)}`;
  assert.equal(importedPackageDefinitionFingerprint([
    { definitionFingerprints: [fingerprint] },
    { definitionFingerprints: [fingerprint] }
  ]), fingerprint);
  assert.equal(importedPackageDefinitionFingerprint([
    { definitionFingerprints: [fingerprint] },
    { definitionFingerprints: [] }
  ]), null, "an unbound target prevents a package-wide binding");
  assert.equal(importedPackageDefinitionFingerprint([
    { definitionFingerprints: [fingerprint, `sha256-${"b".repeat(64)}`] }
  ]), null, "an ambiguously bound target prevents a package-wide binding");
  assert.equal(importedPackageDefinitionFingerprint([]), null);
});
