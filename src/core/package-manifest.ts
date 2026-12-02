import type { ValidationResult } from "./model";
import { redactSecrets } from "./evidence-redaction";
import { reviewFingerprint } from "./review-package";

/** Versioned provenance shared by completed-run JSON, CSV, and Excel packages. */
export const VALIDATION_PACKAGE_MANIFEST_SCHEMA = "incursa.validation-package-manifest/v1" as const;
export const VALIDATION_PACKAGE_SCHEMA_VERSION = 1 as const;

export type ValidationPackageKind = "contract" | "suite";

export interface PackageManifestRun {
  runId?: string;
  workId?: string;
  evaluatedAt?: string;
  scope?: string;
  target?: string;
  table?: string;
  member?: string;
  spec?: string;
  status?: string;
  result?: ValidationResult;
  error?: string;
}

export interface PackageManifestOptions {
  kind?: ValidationPackageKind;
  identity?: string;
  definition?: unknown;
  definitionFingerprint?: string | null;
  toolVersion?: string;
  selectedScope?: string | string[];
  sourceLabels?: string[];
  evidenceMode?: "aggregate-only" | "detail";
  notices?: string[];
}

export interface ValidationPackageManifest {
  schema: typeof VALIDATION_PACKAGE_MANIFEST_SCHEMA;
  packageSchemaVersion: typeof VALIDATION_PACKAGE_SCHEMA_VERSION;
  tool: { name: "Validation Workbench"; version: string };
  identity: { kind: ValidationPackageKind; id: string; definitionFingerprint: string | null };
  run: { id: string; evaluatedAt?: string; constituentRunIds: string[] };
  selectedScope: string | string[];
  sourceLabels: string[];
  targets: Array<{ id: string; source?: string }>;
  evidence: {
    mode: "aggregate-only" | "detail";
    retention: {
      runCount: number;
      reportedIssueDetails: number;
      retainedIssueDetails: number;
      reportedOutcomes: number;
      retainedOutcomes: number;
      droppedOutcomes: number;
    };
    sampled: boolean;
    truncated: boolean;
    evaluationComplete: boolean;
    complete: boolean;
  };
  completenessNotices: string[];
}

export type PackageDefinitionState = "current" | "stale" | "imported";

/** Preserve one package-wide fingerprint only when every imported target has the same binding. */
export function importedPackageDefinitionFingerprint(
  targets: ReadonlyArray<{ definitionFingerprints: readonly string[] }>
): string | null {
  if (!targets.length || targets.some(target => target.definitionFingerprints.length !== 1)) return null;
  const fingerprints = new Set(targets.map(target => target.definitionFingerprints[0]));
  return fingerprints.size === 1 ? [...fingerprints][0] : null;
}

/** Bind a package only to definition evidence that belongs to the completed run. */
export function packageDefinitionProvenance(
  state: PackageDefinitionState,
  completedRunDefinition?: unknown,
  importedFingerprint?: string | null
): Pick<PackageManifestOptions, "definition" | "definitionFingerprint" | "notices"> {
  if (completedRunDefinition !== undefined) return {
    definition: completedRunDefinition,
    ...(state === "stale" ? { notices: ["Definition fingerprint was derived from preserved completed-run definitions."] } : {})
  };
  if (state === "imported" && importedFingerprint) return {
    definitionFingerprint: importedFingerprint,
    notices: ["Definition fingerprint was retained from imported completed-run provenance."]
  };
  return {
    definitionFingerprint: null,
    notices: [state === "imported"
      ? "Definition provenance is unavailable because the imported results did not retain an authoritative definition fingerprint."
      : state === "stale"
        ? "Definition provenance is unavailable because the definition changed after the completed run."
        : "Definition provenance is unavailable for this completed run."]
  };
}

function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => !!value?.trim()).map(value => redactSecrets(value)))].sort(compare);
}

function scopeFromRuns(runs: PackageManifestRun[]): string | string[] {
  const scopes = unique(runs.map(run => run.scope));
  return scopes.length < 2 ? scopes[0] ?? "all" : scopes;
}

function sampled(run: PackageManifestRun): boolean {
  if (run.result?.preview?.scope === "sample" || run.status?.toUpperCase() === "SAMPLED" || run.scope === "sample") return true;
  if (!run.scope) return false;
  try { return (JSON.parse(run.scope) as { preview?: { scope?: string } }).preview?.scope === "sample"; }
  catch { return false; }
}

function evaluationComplete(run: PackageManifestRun): boolean {
  const status = run.status?.trim().toUpperCase();
  return !!run.result && !sampled(run) && run.result.outcomeRetention?.evaluationComplete !== false &&
    !["ERROR", "CANCELED", "CANCELLED", "SKIPPED", "UNKNOWN", "RUNNING", "QUEUED"].includes(status ?? "");
}

function stableTarget(run: PackageManifestRun, kind: ValidationPackageKind): { id: string; source?: string } {
  const target = redactSecrets(run.target ?? run.table ?? "unknown");
  const id = kind === "suite" ? `${redactSecrets(run.member ?? "member")}/${target}` : target;
  return { id, ...(run.spec ? { source: redactSecrets(run.spec) } : {}) };
}

export function createPackageManifest(identity: string, runs: PackageManifestRun[], options: PackageManifestOptions = {}): ValidationPackageManifest {
  const kind = options.kind ?? "contract";
  const sortedRuns = [...runs].sort((left, right) => compare(stableTarget(left, kind).id, stableTarget(right, kind).id) ||
    compare(left.spec ?? "", right.spec ?? "") || compare(left.runId ?? "", right.runId ?? "") || compare(left.workId ?? "", right.workId ?? ""));
  const targets = [...new Map(sortedRuns.map(run => {
    const target = stableTarget(run, kind);
    return [`${target.id}\u0000${target.source ?? ""}`, target] as const;
  })).values()];
  const sourceLabels = unique([...(options.sourceLabels ?? []), ...targets.map(target => target.source)]);
  const constituentRunIds = unique(sortedRuns.map(run => run.runId));
  const evaluatedTimes = unique(sortedRuns.map(run => run.evaluatedAt ?? run.result?.evaluatedAt));
  const selectedScope = options.selectedScope ?? scopeFromRuns(sortedRuns);
  const normalizedSelectedScope = Array.isArray(selectedScope) ? unique(selectedScope) : redactSecrets(selectedScope);
  const safeIdentity = redactSecrets(options.identity ?? identity);
  const definitionFingerprint = options.definitionFingerprint === null ? null : options.definitionFingerprint ??
    (options.definition === undefined ? null : reviewFingerprint(options.definition));
  if (definitionFingerprint !== null && !/^sha256-[0-9a-f]{64}$/.test(definitionFingerprint)) throw new Error("Validation package definition fingerprint is invalid.");
  const reportedIssueDetails = sortedRuns.reduce((total, run) => total + (run.result?.issueCount ?? 0), 0);
  const retainedIssueDetails = sortedRuns.reduce((total, run) => total + (run.result?.issues.length ?? 0), 0);
  const reportedOutcomes = sortedRuns.reduce((total, run) => total + (run.result?.outcomeRetention
    ? Object.values(run.result.outcomeRetention.counts).reduce((sum, count) => sum + count, 0)
    : run.result?.checkOutcomes?.length ?? 0), 0);
  const retainedOutcomes = sortedRuns.reduce((total, run) => total + (run.result?.outcomeRetention?.retained ?? run.result?.checkOutcomes?.length ?? 0), 0);
  const droppedOutcomes = sortedRuns.reduce((total, run) => total + (run.result?.outcomeRetention?.dropped ?? 0), 0);
  const isSampled = sortedRuns.some(sampled);
  const isTruncated = sortedRuns.some(run => !!run.result?.truncated || !!run.result?.outcomeRetention?.truncated) || retainedIssueDetails < reportedIssueDetails || droppedOutcomes > 0;
  const isEvaluationComplete = sortedRuns.length > 0 && sortedRuns.every(evaluationComplete);
  const notices = unique([
    ...(isSampled ? ["Validation used sampled evidence; completeness is limited to the selected sample."] : []),
    ...(isTruncated ? ["Evidence details were limited; aggregate counts remain authoritative where evaluation completed."] : []),
    ...(options.evidenceMode === "aggregate-only" ? ["The package intentionally excludes source-row detail and contains aggregate-only evidence."] : []),
    ...(definitionFingerprint === null ? ["The package is not bound to an authoritative completed-run definition fingerprint."] : []),
    ...(!isEvaluationComplete ? ["One or more targets were not completely evaluated."] : []),
    ...(options.notices ?? [])
  ]);
  const runIdentity = constituentRunIds.length === 1 ? constituentRunIds[0] : `package-${reviewFingerprint({
    kind, identity: safeIdentity, definitionFingerprint, selectedScope: normalizedSelectedScope, targets, runs: sortedRuns.map(run => ({
      runId: run.runId, workId: run.workId, evaluatedAt: run.evaluatedAt ?? run.result?.evaluatedAt,
      scope: run.scope, status: run.status, target: stableTarget(run, kind).id
    }))
  }).slice("sha256-".length, "sha256-".length + 24)}`;
  return {
    schema: VALIDATION_PACKAGE_MANIFEST_SCHEMA,
    packageSchemaVersion: VALIDATION_PACKAGE_SCHEMA_VERSION,
    tool: { name: "Validation Workbench", version: redactSecrets(options.toolVersion ?? "unknown") },
    identity: { kind, id: safeIdentity, definitionFingerprint },
    run: { id: runIdentity, ...(evaluatedTimes.length ? { evaluatedAt: evaluatedTimes.at(-1) } : {}), constituentRunIds },
    selectedScope: normalizedSelectedScope,
    sourceLabels,
    targets,
    evidence: {
      mode: options.evidenceMode ?? "detail",
      retention: { runCount: sortedRuns.length, reportedIssueDetails, retainedIssueDetails, reportedOutcomes, retainedOutcomes, droppedOutcomes },
      sampled: isSampled,
      truncated: isTruncated,
      evaluationComplete: isEvaluationComplete,
      complete: definitionFingerprint !== null && isEvaluationComplete && !isSampled && !isTruncated
    },
    completenessNotices: notices
  };
}

function record(value: unknown, location: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${location} is invalid.`);
  return value as Record<string, unknown>;
}

/** Validate a supplied v1 manifest before retaining it during legacy results import. */
export function parsePackageManifest(value: unknown): ValidationPackageManifest {
  const manifest = record(value, "Validation package manifest");
  if (manifest.schema !== VALIDATION_PACKAGE_MANIFEST_SCHEMA || manifest.packageSchemaVersion !== VALIDATION_PACKAGE_SCHEMA_VERSION) throw new Error("Unsupported validation package manifest schema.");
  const tool = record(manifest.tool, "Validation package tool");
  const identity = record(manifest.identity, "Validation package identity");
  const run = record(manifest.run, "Validation package run");
  const evidence = record(manifest.evidence, "Validation package evidence");
  const retention = record(evidence.retention, "Validation package retention");
  const selectedScope = manifest.selectedScope;
  const targetFieldsValid = Array.isArray(manifest.targets) && manifest.targets.every(item => !!item && typeof item === "object" &&
    typeof (item as { id?: unknown }).id === "string" && !!String((item as { id?: unknown }).id).trim() &&
    ((item as { source?: unknown }).source === undefined || typeof (item as { source?: unknown }).source === "string"));
  if (tool.name !== "Validation Workbench" || typeof tool.version !== "string" || !tool.version.trim() || !["contract", "suite"].includes(String(identity.kind)) ||
      typeof identity.id !== "string" || !identity.id.trim() || !(identity.definitionFingerprint === null || /^sha256-[0-9a-f]{64}$/.test(String(identity.definitionFingerprint))) || typeof run.id !== "string" || !run.id.trim() ||
      (run.evaluatedAt !== undefined && typeof run.evaluatedAt !== "string") ||
      !Array.isArray(run.constituentRunIds) || run.constituentRunIds.some(item => typeof item !== "string") ||
      !(typeof selectedScope === "string" || Array.isArray(selectedScope) && selectedScope.every(item => typeof item === "string")) ||
      !Array.isArray(manifest.sourceLabels) || manifest.sourceLabels.some(item => typeof item !== "string") || !targetFieldsValid ||
      !["aggregate-only", "detail"].includes(String(evidence.mode)) || ["sampled", "truncated", "evaluationComplete", "complete"].some(key => typeof evidence[key] !== "boolean") ||
      ["runCount", "reportedIssueDetails", "retainedIssueDetails", "reportedOutcomes", "retainedOutcomes", "droppedOutcomes"].some(key => !Number.isSafeInteger(retention[key]) || Number(retention[key]) < 0) ||
      !Array.isArray(manifest.completenessNotices) || manifest.completenessNotices.some(item => typeof item !== "string")) {
    throw new Error("Validation package manifest fields are invalid.");
  }
  if (Number(retention.retainedIssueDetails) > Number(retention.reportedIssueDetails) ||
      Number(retention.retainedOutcomes) + Number(retention.droppedOutcomes) !== Number(retention.reportedOutcomes) ||
      evidence.complete !== (identity.definitionFingerprint !== null && evidence.evaluationComplete === true && evidence.sampled === false && evidence.truncated === false)) {
    throw new Error("Validation package manifest completeness is inconsistent.");
  }
  return value as ValidationPackageManifest;
}
