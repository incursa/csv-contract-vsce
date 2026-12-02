import { errorDetails } from "../core/error-details";
import { attachCheckOutcomes, resolveEvaluation } from "../core/evaluation";
import { validatePreviewOptions, type PreviewOptions } from "../core/preview";
import { crossResult, type SqlCrossPlan } from "../core/cross-checks";
import { baselineIssues, canonicalizeSqlMetadata, type BaselineColumn, type BaselineForeignKey, type BaselineIndex, type BaselineSqlMetadata, type SchemaBaseline } from "../core/baseline";
import sql from "mssql";
import { assertCompleteSqlSummaries } from "../core/sql-server-results";
import Papa from "papaparse";
import { validateCsv } from "../core/contract";
import type { CountExpectation, CsvContract, EvidenceValue, SqlServerIntegratedConnection, SqlServerObjectInfo, ValidationIssue, ValidationResult } from "../core/model";
import { generateSqlServerValidation, safeSqlType, sqlIdentifier } from "../core/sql-server-generator";
import { canonicalSqlServerColumn, physicalSqlServerColumn, type ResolvedSqlServerTarget } from "../core/sql-server-targets";
import { OrderedRuleEvaluator, orderedColumns, compareOrderedRows } from "../core/ordered-rule";
import { RowSortStore } from "./row-sort-store";
import { GroupTestRunner, type GroupSummary } from "./group-runner";
import type { ValidationProgress } from "../core/run-progress";
import { HARD_CROSS_CONNECTION_MAX_BYTES, HARD_CROSS_CONNECTION_MAX_VALUE_LENGTH } from "./cross-connection-runner";

export interface SqlServerValidationOptions {
  preview?: PreviewOptions;
  evaluatedAt?: string;
  signal?: AbortSignal;
  maxIssues?: number;
  scopeValue?: string;
  onProgress?: (progress: ValidationProgress) => void;
}

type SqlApi = typeof sql;

interface SqlPoolHandle {
  api: SqlApi;
  pool: sql.ConnectionPool;
  closeFailures?: unknown[];
}

interface PendingSqlPool {
  controller: AbortController;
  promise: Promise<SqlPoolHandle>;
  settled: boolean;
  waiters: number;
}

async function closePool(handle: SqlPoolHandle): Promise<void> {
  await handle.pool.close();
  if (handle.closeFailures?.length) throw new AggregateError(handle.closeFailures, "SQL driver could not confirm connection closure.");
}

interface ObjectMetadataRow {
  schemaName: string;
  objectName: string;
  objectType: "table" | "view";
  columnName: string;
  ordinal: number;
}

interface SummaryRow {
  SelectedCount?: number | string | null;
  RuleId: string;
  RuleName: string;
  FailureMessage?: string | null;
  Severity: "error" | "warning";
  Code: string;
  ColumnName: string;
  FailureCount: number | string;
}

function evidenceValue(value: unknown): EvidenceValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

type MetadataRow = BaselineColumn;

interface ForeignKeyMetadataRow {
  name: string;
  schema: string;
  table: string;
  referencedSchema: string | null;
  referencedTable: string | null;
  ordinal: number;
  column: string;
  referencedColumn: string | null;
  updateAction: string | null;
  deleteAction: string | null;
}

interface IndexMetadataRow {
  name: string;
  unique: boolean | number;
  disabled: boolean | number;
  filterPredicate: string | null;
  column: string;
  keyOrdinal: number;
  indexColumnOrdinal: number;
  descending: boolean | number;
  included: boolean | number;
}

export async function queryWithCancellation<T>(request: Pick<sql.Request, "query" | "cancel">, query: string, signal?: AbortSignal): Promise<sql.IResult<T>> {
  signal?.throwIfAborted();
  const cancel = () => { request.cancel(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const retries = runtimeInteger("CSV_CONTRACT_SQL_RETRIES", 0, 2);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        const result = await request.query<T>(`SET IMPLICIT_TRANSACTIONS OFF;\n${query}`);
        signal?.throwIfAborted();
        return result;
      }
      catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
        if (signal?.aborted || attempt >= retries || !["ETIMEOUT", "ESOCKET", "ECONNRESET"].includes(code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  }
  finally { signal?.removeEventListener("abort", cancel); }
}

/** Consume one SQL result as it arrives instead of re-running sorted OFFSET pages. */
async function queryRows<T>(request: sql.Request, query: string, onRow: (row: T) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  request.stream = true;
  let streamed = false;
  let rowFailure: unknown;
  let streamError: unknown;
  let count = 0;
  const cancel = (): void => { request.cancel(); };
  const onError = (error: unknown): void => { streamError ??= error; };
  const receive = (row: T): void => {
    if (rowFailure) return;
    streamed = true;
    try {
      onRow(row);
      if (++count % 2000 === 0 && typeof request.pause === "function") {
        request.pause();
        setImmediate(() => { if (!signal?.aborted && !rowFailure) request.resume(); });
      }
    } catch (error) { rowFailure = error; request.cancel(); }
  };
  request.on("row", receive);
  request.on("error", onError);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const result = await request.query<T>(`SET IMPLICIT_TRANSACTIONS OFF;\n${query}`);
    signal?.throwIfAborted();
    if (streamError) throw streamError;
    // A few test and alternate drivers return a recordset without emitting row events.
    if (!streamed) (result.recordset ?? []).forEach(onRow);
    if (rowFailure) throw rowFailure;
  } catch (error) { throw rowFailure ?? streamError ?? error; }
  finally {
    signal?.removeEventListener("abort", cancel);
    request.removeListener("row", receive);
    request.removeListener("error", onError);
  }
}

function runtimeInteger(name: string, fallback: number, maximum: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) > maximum) throw new Error(`${name} must be an integer from 0 to ${maximum}.`);
  return Number(value);
}

export class SqlServerValidationSession {
  public async validateCross(plan: SqlCrossPlan, signal?: AbortSignal): Promise<ValidationResult> {
    const fromValue = resolveScopeValue(plan.from), toValue = resolveScopeValue(plan.to);
    const handle = await this.getPool(plan.from.connection, plan.from.integratedConnection, signal);
    const request = handle.pool.request();
    bindScope(request, handle.api, plan.from, fromValue);
    bindScope(request, handle.api, plan.to, toValue);
    for (const target of Object.values(plan.participants)) bindScope(request, handle.api, target, resolveScopeValue(target));
    const result = await queryWithCancellation<{ FailureCount: number | string; PrimaryRowJson?: string | null; RelatedRowJson?: string | null }>(request, `${plan.sql}${plan.detailSql ? `\n${plan.detailSql}` : ""}`, signal);
    if (result.recordset.length !== 1) throw new Error("Cross-check did not return one aggregate summary.");
    const count = Number(result.recordset[0].FailureCount);
    const details = (result.recordsets[1] ?? []) as Array<{ PrimaryRowJson?: string | null; RelatedRowJson?: string | null }>;
    const parse = (value: string | null | undefined): Record<string, EvidenceValue> | undefined => {
      if (!value) return undefined;
      const parsed = JSON.parse(value) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(parsed).map(([key, item]) => [key, evidenceValue(item)]));
    };
    const samples = details.map(row => {
      const primary = parse(row.PrimaryRowJson), related = parse(row.RelatedRowJson);
      return {
        ...(primary ? { primary: { label: plan.check.from, values: primary } } : {}),
        ...(related ? { related: [{ label: plan.check.to, values: related }] } : {})
      };
    });
    return crossResult(plan.check, count, count ? { samples, aggregate: { failureCount: count }, totalSamples: count, limited: samples.length < count } : undefined);
  }
  private readonly pools = new Map<string, SqlPoolHandle>();
  private readonly pendingPools = new Map<string, PendingSqlPool>();
  private readonly closingPools = new Map<SqlPoolHandle, Promise<void>>();
  private readonly cleanupPools = new Set<SqlPoolHandle>();
  private closed = false;

  public constructor(private readonly resolveConnectionString: (profile: string) => Promise<string> | string) {}

  public async dispose(): Promise<void> {
    this.closed = true;
    for (const pending of this.pendingPools.values()) pending.controller.abort(new Error("SQL session is closed."));
    await Promise.allSettled([...this.pendingPools.values()].map(pending => pending.promise));
    const entries = [...this.pools.entries()];
    const handles = [...new Set([...entries.map(([, handle]) => handle), ...this.cleanupPools])];
    const outcomes = await Promise.allSettled(handles.map(handle => this.closeHandle(handle)));
    outcomes.forEach((outcome, index) => {
      if (outcome.status !== "fulfilled") return;
      const handle = handles[index];
      this.cleanupPools.delete(handle);
      for (const [key, cached] of entries) if (cached === handle && this.pools.get(key) === handle) this.pools.delete(key);
    });
    const failures = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason] : []);
    if (failures.length) throw new AggregateError(failures, "One or more SQL connection pools failed to close.");
  }

  private closeHandle(handle: SqlPoolHandle): Promise<void> {
    const existing = this.closingPools.get(handle);
    if (existing) return existing;
    const closing = closePool(handle);
    this.closingPools.set(handle, closing);
    closing.then(
      () => { if (this.closingPools.get(handle) === closing) this.closingPools.delete(handle); },
      () => { if (this.closingPools.get(handle) === closing) this.closingPools.delete(handle); }
    );
    return closing;
  }

  public async validate(
    contract: CsvContract,
    target: ResolvedSqlServerTarget,
    options: SqlServerValidationOptions = {}
  ): Promise<ValidationResult> {
    const evaluatedAt = options.evaluatedAt ?? new Date().toISOString();
    const evaluated = resolveEvaluation(contract, evaluatedAt);
    const result = await this.validateResolved(evaluated, target, options);
    return attachCheckOutcomes(evaluated, { ...result, evaluatedAt });
  }
  private async validateResolved(contract: CsvContract, target: ResolvedSqlServerTarget, options: SqlServerValidationOptions): Promise<ValidationResult> {
    if (target.baseline) contract = { ...contract, baseline: target.baseline };
    if (options.preview) validatePreviewOptions(options.preview);
    if (options.preview && (contract.groupTests?.length || contract.orderedRules?.length)) {
      throw new Error("SQL preview does not support grouped or ordered rules; run the complete contract.");
    }
    options.onProgress?.({ phase: "connecting" });
    const handle = await this.getPool(target.connection, target.integratedConnection, options.signal);
    const metadata = await readMetadata(handle, target, options.signal);
    if (metadata.length === 0) throw new Error(`SQL Server object ${target.schema}.${target.table} does not exist or is not visible to this connection.`);
    const metadataIssues = validateMetadata(contract, target, metadata);
    if (contract.baseline) {
      const expected = "ref" in contract.baseline ? undefined : contract.baseline;
      const sqlMetadata = expected?.sqlMetadata ? await readSqlMetadata(handle, target, options.signal) : undefined;
      metadataIssues.push(...baselineIssues(contract, sqlSchemaSnapshot(target, metadata, sqlMetadata), target.columnMap));
    }
    const generated = generateSqlServerValidation(contract, {
      target,
      declareScopeParameter: false,
      includeDetailQueries: false
    });
    const declared = Object.keys(contract.schema.columns);
    const present = new Set(metadata.map((column) => column.name));
    const mustFallback = generated.warnings.length > 0 || declared.some((column) => !present.has(physicalSqlServerColumn(target, column)));
    const scopeValue = resolveScopeValue(target, options.scopeValue);
    const sequence = contract.orderedRules?.length ? await validateSqlSequences(handle, contract, target, metadata, scopeValue,
      options.maxIssues ?? 1000, options.signal, options.onProgress) : undefined;
    const grouped = contract.groupTests?.length ? await validateSqlGroups(handle, contract, target, metadata, scopeValue,
      options.maxIssues ?? 1000, options.signal, options.onProgress) : undefined;
    options.onProgress?.({ phase: "summarizing" });
    if (mustFallback || options.preview) {
      const fallback = await validateClientSide(handle, { ...contract, baseline: undefined, orderedRules: undefined, groupTests: undefined }, target, metadata, scopeValue, options.signal, options.preview);
      const reason = options.preview ? "Explicit preview uses the shared predicate engine to collect bounded examples." : generated.warnings.length
        ? generated.warnings.join(" ")
        : "One or more declared columns are absent, so rules that reference optional columns must preserve CSV-compatible behavior.";
      const fallbackNotice: ValidationIssue = {
        level: "file",
        code: "SQL_CLIENT_FALLBACK",
        message: `Used an exact read-only client fallback for this database object. ${reason}`,
        severity: "warning"
      };
      const withNotice: ValidationResult = {
        ...fallback,
        issueCount: fallback.issueCount + 1,
        warningCount: fallback.warningCount + 1,
        issues: [fallbackNotice, ...fallback.issues]
      };
      return mergeGroups(mergeSequence(mergeMetadataIssues(withNotice, metadataIssues, metadata.length, options.maxIssues ?? 1000), sequence, options.maxIssues ?? 1000), grouped, options.maxIssues ?? 1000);
    }

    if (generated.rules.length === 0) {
      const rowCount = await readRowCount(handle, target, scopeValue, options.signal);
      const errors = metadataIssues.filter(issue => issue.severity !== "warning").length;
      const warnings = metadataIssues.length - errors;
      return mergeGroups(mergeSequence({ valid: errors === 0, rowCount, columnCount: metadata.length,
        testCount: contractTestCount(contract), issueCount: metadataIssues.length, errorCount: errors,
        warningCount: warnings, truncated: metadataIssues.length > (options.maxIssues ?? 1000),
        issues: metadataIssues.slice(0, options.maxIssues ?? 1000) }, sequence, options.maxIssues ?? 1000), grouped, options.maxIssues ?? 1000);
    }
    const request = handle.pool.request();
    bindScope(request, handle.api, target, scopeValue);
    const executed = await queryWithCancellation(request, generated.sql, options.signal);
    const summaries = (((executed.recordsets as sql.IRecordSet<unknown>[])[0]) ?? []) as unknown as SummaryRow[];
    const evidenceByRule = new Map<string, Array<Record<string, EvidenceValue>>>();
    const detailCapable = new Set(generated.rules.filter(rule => rule.detailAvailable).map(rule => rule.id));
    const failedRuleIds = summaries.filter(summary => Number(summary.FailureCount) > 0 && detailCapable.has(summary.RuleId)).map(summary => summary.RuleId);
    if (failedRuleIds.length) {
      const details = generateSqlServerValidation(contract, { target, declareScopeParameter: false, includeSummaryQuery: false, includeDetailQueries: true, detailRuleIds: failedRuleIds });
      const detailRequest = handle.pool.request();
      bindScope(detailRequest, handle.api, target, scopeValue);
      const detailResult = await queryWithCancellation<Record<string, unknown>>(detailRequest, details.sql, options.signal);
      for (const recordset of detailResult.recordsets as sql.IRecordSet<Record<string, unknown>>[]) {
      for (const row of recordset) {
        const ruleId = String(row.RuleId ?? "");
        if (!ruleId) continue;
        const values = Object.fromEntries(Object.entries(row).filter(([key]) => key !== "RuleId").map(([key, value]) => [canonicalSqlServerColumn(target, key), evidenceValue(value)]));
        const samples = evidenceByRule.get(ruleId) ?? [];
        samples.push(values);
        evidenceByRule.set(ruleId, samples);
      }
      }
    }
    assertCompleteSqlSummaries(generated.rules.map((rule) => rule.id), summaries);
    const issues = [...metadataIssues];
    let errorCount = metadataIssues.filter((issue) => issue.severity !== "warning").length;
    let warningCount = metadataIssues.length - errorCount;
    for (const summary of summaries) {
      const failures = Number(summary.FailureCount);
      if (!Number.isFinite(failures) || failures <= 0) continue;
      const diagnostic = `${summary.RuleName} failed for ${failures.toLocaleString()} ${failures === 1 ? "row or group" : "rows or groups"}.`;
      const customMessage = summary.FailureMessage?.trim();
      const samples = evidenceByRule.get(summary.RuleId) ?? [];
      const detailAvailable = detailCapable.has(summary.RuleId);
      const issue: ValidationIssue = {
        level: summary.ColumnName ? "cell" : "row",
        code: summary.Code,
        ...(summary.RuleName !== summary.RuleId ? { title: summary.RuleName } : {}),
        message: customMessage || diagnostic,
        ...(customMessage ? { diagnostic } : {}),
        column: summary.ColumnName ? canonicalSqlServerColumn(target, summary.ColumnName) : undefined,
        testId: summary.RuleId,
        actual: failures,
        expected: 0,
        severity: summary.Severity,
        evidence: {
          samples: samples.map(values => ({ primary: { label: `${target.schema}.${target.table}`, values } })),
          aggregate: {
            failureCount: failures,
            ...(summary.SelectedCount == null ? {} : { selectedCount: Number(summary.SelectedCount) })
          },
          ...(detailAvailable ? { totalSamples: failures, limited: samples.length < failures } : {})
        }
      };
      if (issues.length < (options.maxIssues ?? 1000)) issues.push(issue);
      if (summary.Severity === "warning") warningCount += failures;
      else errorCount += failures;
    }
    const rowCount = await readRowCount(handle, target, scopeValue, options.signal);
    const issueCount = errorCount + warningCount;
    return mergeGroups(mergeSequence({
      valid: errorCount === 0,
      ruleOutcomes: summaries.filter(s => s.SelectedCount != null).map(s => {
        const selected = Number(s.SelectedCount), failed = Number(s.FailureCount);
        if (!Number.isSafeInteger(selected) || selected < failed) throw new Error(`Invalid selected-row count for ${s.RuleId}.`);
        return { id: s.RuleId, ...(s.RuleName !== s.RuleId ? { name: s.RuleName } : {}), selected, failed, passed: selected - failed };
      }),
      rowCount,
      columnCount: metadata.length,
      testCount: contractTestCount(contract),
      issueCount,
      errorCount,
      warningCount,
      truncated: issueCount > issues.length,
      issues
    }, sequence, options.maxIssues ?? 1000), grouped, options.maxIssues ?? 1000);
  }

  public async listObjects(profile: string): Promise<SqlServerObjectInfo[]> {
    const handle = await this.getPool(profile);
    const result = await queryWithCancellation<ObjectMetadataRow>(handle.pool.request(), `
SELECT
  s.name AS schemaName,
  o.name AS objectName,
  CASE WHEN o.type = N'V' THEN N'view' ELSE N'table' END AS objectType,
  c.name AS columnName,
  c.column_id AS ordinal
FROM sys.objects AS o
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
JOIN sys.columns AS c ON c.object_id = o.object_id
WHERE o.type IN (N'U', N'V') AND o.is_ms_shipped = 0
ORDER BY s.name, o.name, c.column_id;`);
    const objects = new Map<string, SqlServerObjectInfo>();
    for (const row of result.recordset) {
      const key = `${row.schemaName}\u0000${row.objectName}`;
      const object = objects.get(key) ?? {
        schema: row.schemaName,
        name: row.objectName,
        objectType: row.objectType,
        columns: []
      };
      object.columns.push(row.columnName);
      objects.set(key, object);
    }
    return [...objects.values()];
  }

  public async captureSchema(target: ResolvedSqlServerTarget, signal?: AbortSignal): Promise<SchemaBaseline> {
    const handle = await this.getPool(target.connection, target.integratedConnection, signal);
    const columns = await readMetadata(handle, target, signal);
    if (!columns.length) throw new Error("Object metadata is empty: object missing or not visible to this connection.");
    return sqlSchemaSnapshot(target, columns, await readSqlMetadata(handle, target, signal));
  }

  /** Executes only the bounded, single-source SELECT produced by the cross-connection planner. */
  public async readBoundedRows(
    target: ResolvedSqlServerTarget,
    query: string,
    bindings: readonly { name: "cross_scope"; sqlType: string; value: string }[],
    rowLimit: number,
    signal?: AbortSignal
  ): Promise<{ rows: Array<Record<string, string | number | boolean | bigint | Date | null | undefined>>; limited?: boolean }> {
    if (!Number.isSafeInteger(rowLimit) || rowLimit < 1 || rowLimit > 250_001) throw new Error("Cross-connection rowLimit must be an integer from 1 through 250001.");
    if (bindings.length > 1 || bindings.some(binding => binding.name !== "cross_scope" || !binding.sqlType.trim()) || Boolean(target.scope) !== (bindings.length === 1)) {
      throw new Error("Cross-connection SQL accepts only the planner's optional cross_scope binding.");
    }
    const identifier = String.raw`\[(?:[^\]]|\]\])*\]`;
    const item = String.raw`LEFT\(CONVERT\(nvarchar\(max\), ${identifier}, 126\), ${HARD_CROSS_CONNECTION_MAX_VALUE_LENGTH + 1}\) AS ${identifier}`;
    const projection = String.raw`(?:CAST\(1 AS bit\) AS \[__csv_contract_row\]|${item}(?:, ${item})*)`;
    const table = `${sqlIdentifier(target.schema)}.${sqlIdentifier(target.table)}`;
    const where = target.scope
      ? ` WHERE ${sqlIdentifier(physicalSqlServerColumn(target, target.scope.column))} = TRY_CONVERT(${safeSqlType(target.scope.sqlType)}, @cross_scope)`
      : "";
    const exact = new RegExp(`^SELECT TOP \\(${rowLimit}\\) ${projection} FROM ${escapeRegExp(table + where)};$`);
    if (!exact.test(query) || bindings[0]?.sqlType !== target.scope?.sqlType) {
      throw new Error("Cross-connection SQL must be the exact bounded single-table SELECT produced by the planner.");
    }
    const handle = await this.getPool(target.connection, target.integratedConnection, signal);
    const request = handle.pool.request();
    for (const binding of bindings) request.input("cross_scope", handle.api.NVarChar(handle.api.MAX), binding.value);
    type BoundedRow = Record<string, string | number | boolean | bigint | Date | null | undefined>;
    const rows: BoundedRow[] = [];
    let bytes = 0;
    await queryRows<BoundedRow>(request, query, row => {
      if (rows.length >= rowLimit) throw new Error(`Cross-connection read exceeded the controlled ${rowLimit}-row limit.`);
      for (const value of Object.values(row)) {
        if (value === null || value === undefined) continue;
        const scalar = value instanceof Date ? value.toISOString()
          : ["string", "number", "boolean", "bigint"].includes(typeof value) ? String(value)
            : undefined;
        if (scalar === undefined) throw new Error("Cross-connection read returned an unsupported non-scalar value.");
        if (scalar.length > HARD_CROSS_CONNECTION_MAX_VALUE_LENGTH) {
          throw new Error(`Cross-connection value exceeded the controlled ${HARD_CROSS_CONNECTION_MAX_VALUE_LENGTH}-character limit.`);
        }
        bytes += Buffer.byteLength(scalar, "utf8");
        if (bytes > HARD_CROSS_CONNECTION_MAX_BYTES) {
          throw new Error(`Cross-connection read exceeded the controlled ${HARD_CROSS_CONNECTION_MAX_BYTES}-byte limit.`);
        }
      }
      rows.push(row);
    }, signal);
    return { rows };
  }

  private async getPool(profile: string, integrated?: SqlServerIntegratedConnection, signal?: AbortSignal): Promise<SqlPoolHandle> {
    if (this.closed) throw new Error("SQL session is closed.");
    signal?.throwIfAborted();
    const requestTimeout = runtimeInteger("CSV_CONTRACT_SQL_TIMEOUT_MS", 15000, 600000);
    if (requestTimeout < 1) throw new Error("CSV_CONTRACT_SQL_TIMEOUT_MS must be at least 1; unbounded queries are not supported.");
    const key = integrated ? `integrated:${JSON.stringify(integrated)}` : `profile:${profile}`;
    const existing = this.pools.get(key);
    if (existing) { signal?.throwIfAborted(); return existing; }
    const pending = this.pendingPools.get(key);
    if (pending) {
      const handle = await waitForPool(pending, signal);
      signal?.throwIfAborted();
      return handle;
    }
    const controller = new AbortController();
    const acquisition: Promise<SqlPoolHandle> = (async () => {
      const closeFailures: unknown[] = [];
      let handle: SqlPoolHandle | undefined;
      try {
        if (integrated) {
          if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Bundled Windows integrated authentication requires Windows x64. Use a connection profile on other platforms.");
          const nativeSql = (await import("mssql/msnodesqlv8")).default;
          const nativeDriver = (await import("msnodesqlv8")).default;
          controller.signal.throwIfAborted();
          if (this.closed) throw new Error("SQL session is closed.");
          const connectionString = integratedConnectionString(integrated);
          const nativeConfig = {
            server: integrated.server,
            database: integrated.database,
            driver: "msnodesqlv8",
            connectionString,
            requestTimeout,
            options: {
              trustedConnection: true,
              encrypt: integrated.encrypt ?? true,
              trustServerCertificate: integrated.trustServerCertificate ?? false
            }
          } as sql.config & { connectionString: string };
          // mssql wraps non-Error ODBC objects with Error(object), losing diagnostics.
          // Keep the normal pool/request lifecycle, but normalize at the open boundary.
          class DiagnosticPool extends nativeSql.ConnectionPool {
            _poolDestroy(connection: { close(callback: (error?: unknown) => void): void }) {
              return new Promise<void>((resolve, reject) => {
                connection.close(error => {
                  if (error) { const diagnostic = new Error(errorDetails(error)); closeFailures.push(diagnostic); reject(diagnostic); }
                  else resolve();
                });
              });
            }
            _poolCreate() {
              return new Promise<import("msnodesqlv8/types").Connection>((resolve, reject) => {
                nativeDriver.open({ conn_str: connectionString, conn_timeout: 15 }, (error, connection) => {
                  if (error) { reject(new Error(errorDetails(error))); return; }
                  connection.setUseUTC(true);
                  resolve(connection);
                });
              });
            }
          }
          const pool = new DiagnosticPool(nativeConfig);
          handle = { api: nativeSql as SqlApi, pool: pool as sql.ConnectionPool };
        } else {
          const connectionString = await waitForSignal(Promise.resolve(this.resolveConnectionString(profile)), controller.signal);
          if (this.closed) throw new Error("SQL session is closed.");
          if (!connectionString.trim()) throw new Error(`SQL Server connection profile '${profile}' is empty.`);
          const poolConfig = { ...sql.ConnectionPool.parseConnectionString(connectionString), requestTimeout };
          const configuredBeforeConnect = poolConfig.beforeConnect;
          poolConfig.beforeConnect = connection => {
            configuredBeforeConnect?.(connection);
            const abort = (): void => { connection.close(); };
            if (controller.signal.aborted) abort();
            else {
              controller.signal.addEventListener("abort", abort, { once: true });
              connection.once("end", () => { controller.signal.removeEventListener("abort", abort); });
            }
          };
          const pool = new sql.ConnectionPool(poolConfig);
          handle = { api: sql, pool };
        }
        handle.closeFailures = closeFailures;
        if (integrated) await waitForSignal(handle.pool.connect(), controller.signal);
        else {
          try { await handle.pool.connect(); }
          catch (error) {
            if (controller.signal.aborted) controller.signal.throwIfAborted();
            throw error;
          }
        }
        controller.signal.throwIfAborted();
        if (this.closed) throw new Error("SQL session is closed.");
        // Tarn logs destroy errors/timeouts instead of rejecting pool.destroy(). Retain them.
        const resources = (handle.pool as unknown as { pool?: { on(event: string, listener: (id: number, resource: unknown, error: unknown) => void): void } }).pool;
        resources?.on("destroyFail", (_id, _resource, error) => { closeFailures.push(error); });
        controller.signal.throwIfAborted();
        if (this.closed) throw new Error("SQL session is closed.");
        this.pools.set(key, handle);
        return handle;
      } catch (error) {
        this.pools.delete(key);
        if (!handle) throw error;
        try { await this.closeHandle(handle); }
        catch (cleanupError) {
          this.cleanupPools.add(handle);
          throw new AggregateError([error, cleanupError], "SQL connection failed and cleanup also failed.");
        }
        throw error;
      }
    })();
    const pendingPool: PendingSqlPool = { controller, promise: acquisition, settled: false, waiters: 0 };
    this.pendingPools.set(key, pendingPool);
    acquisition.then(
      () => {
        pendingPool.settled = true;
        if (this.pendingPools.get(key) === pendingPool) this.pendingPools.delete(key);
      },
      () => {
        pendingPool.settled = true;
        if (this.pendingPools.get(key) === pendingPool) this.pendingPools.delete(key);
      }
    );
    return waitForPool(pendingPool, signal);
  }
}

function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

async function waitForPool(pending: PendingSqlPool, signal?: AbortSignal): Promise<SqlPoolHandle> {
  pending.waiters++;
  let released = false;
  const release = (): number => {
    if (!released) {
      released = true;
      pending.waiters--;
    }
    return pending.waiters;
  };
  if (!signal) {
    try { return await pending.promise; }
    finally { release(); }
  }
  let rejectAbort!: (reason?: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const abort = (): void => {
    const remaining = release();
    if (remaining === 0 && !pending.settled) pending.controller.abort(signal.reason);
    else rejectAbort(signal.reason);
  };
  if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
  try {
    const handle = await Promise.race([pending.promise, aborted]);
    signal.throwIfAborted();
    return handle;
  } finally {
    release();
    signal.removeEventListener("abort", abort);
  }
}

async function waitForSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let rejectAbort!: (reason?: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const abort = (): void => { rejectAbort(signal.reason); };
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([pending, aborted]); }
  finally { signal.removeEventListener("abort", abort); }
}

function odbcValue(value: string): string {
  if (!value.trim() || [...value].some((character) => character.charCodeAt(0) < 32)) {
    throw new Error("Integrated SQL Server connection values must be non-empty and cannot contain control characters.");
  }
  return `{${value.replaceAll("}", "}}")}}`;
}

export function integratedConnectionString(connection: SqlServerIntegratedConnection): string {
  const driver = connection.odbcDriver?.trim() || "ODBC Driver 18 for SQL Server";
  return [
    `Driver=${odbcValue(driver)}`,
    `Server=${odbcValue(connection.server)}`,
    `Database=${odbcValue(connection.database)}`,
    "Trusted_Connection=Yes",
    `Encrypt=${connection.encrypt ?? true ? "Yes" : "No"}`,
    `TrustServerCertificate=${connection.trustServerCertificate ?? false ? "Yes" : "No"}`,
    `Application Name=${odbcValue("Validation Workbench")}`
  ].join(";") + ";";
}

function contractTestCount(contract: CsvContract): number {
  return Object.keys(contract.schema.columns).length + (contract.rowTests?.length ?? 0) +
    (contract.rules?.length ?? 0) + (contract.groupRules?.length ?? 0) +
    (contract.sqlServer?.conditionalRules?.length ?? 0);
}

interface SequenceSummary { issues: ValidationIssue[]; issueCount: number; ruleOutcomes: NonNullable<ValidationResult["ruleOutcomes"]> }

function mergeSequence(result: ValidationResult, summary: SequenceSummary | undefined, maximum: number): ValidationResult {
  if (!summary) return result;
  const issues = [...result.issues, ...summary.issues].slice(0, maximum);
  return { ...result, valid: result.valid && summary.issueCount === 0,
    testCount: result.testCount + summary.ruleOutcomes.length,
    ruleOutcomes: [...(result.ruleOutcomes ?? []), ...summary.ruleOutcomes],
    issueCount: result.issueCount + summary.issueCount,
    errorCount: result.errorCount + summary.issueCount,
    truncated: result.truncated || result.issueCount + summary.issueCount > issues.length, issues };
}

function mergeGroups(result: ValidationResult, summaries: GroupSummary[] | undefined, maximum: number): ValidationResult {
  if (!summaries) return result;
  for (const summary of summaries) {
    const issues = [...result.issues, ...summary.issues].slice(0, maximum);
    result = { ...result, valid: result.valid && summary.errorCount === 0,
      testCount: result.testCount + summary.testCount,
      ruleOutcomes: [...(result.ruleOutcomes ?? []), ...summary.ruleOutcomes],
      groupOutcomes: [...(result.groupOutcomes ?? []), { id: summary.groupCounts[0].id,
        groups: summary.groupCounts[0].count, passed: summary.passedGroups, failed: summary.failedGroups },
        ...summary.nestedGroupOutcomes],
      issueCount: result.issueCount + summary.issueCount,
      errorCount: result.errorCount + summary.errorCount,
      warningCount: result.warningCount + summary.warningCount,
      truncated: result.truncated || result.issueCount + summary.issueCount > issues.length, issues };
  }
  return result;
}

async function validateSqlGroups(handle: SqlPoolHandle, contract: CsvContract, target: ResolvedSqlServerTarget,
  metadata: MetadataRow[], scopeValue: string | undefined, maximum: number, signal?: AbortSignal,
  onProgress?: (progress: ValidationProgress) => void): Promise<GroupSummary[]> {
  const headers = [...new Set(metadata.map(m => canonicalSqlServerColumn(target, m.name)))];
  const required = new Set<string>();
  const available = new Set(headers);
  const seen = new WeakSet<object>();
  let observeAllValues = false;
  const visit = (value: unknown): void => {
    if (typeof value === "string") { if (available.has(value)) required.add(value); return; }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    for (const [name, nested] of Object.entries(value)) {
      if (name === "baseline" && nested) observeAllValues = true;
      if (available.has(name)) required.add(name);
      visit(nested);
    }
  };
  visit(contract.groupTests);
  if (observeAllValues) headers.forEach(header => required.add(header));
  let sentinel = "__csv_contract_row";
  while (available.has(sentinel)) sentinel += "_";
  // Keep every header for child schema/count checks, but fetch values only for
  // columns the grouped contracts name. ORDER BY can use a non-projected locator.
  const projection = headers.filter(c => required.has(c)).map(c => {
    const physical = physicalSqlServerColumn(target, c);
    const column = metadata.find(m => m.name === physical);
    const type = column?.sqlType?.toLowerCase();
    const length = column?.maxLength;
    const boundedText = ["nvarchar", "nchar"].includes(type ?? "") && typeof length === "number" && length >= 0 && length <= 8000
      || ["varchar", "char"].includes(type ?? "") && typeof length === "number" && length >= 0 && length <= 4000;
    const boundedScalar = ["bit", "tinyint", "smallint", "int", "bigint", "decimal", "numeric", "money", "smallmoney",
      "real", "float", "date", "datetime", "datetime2", "smalldatetime", "datetimeoffset", "time", "uniqueidentifier"].includes(type ?? "");
    const size = boundedText ? 4000 : boundedScalar ? 128 : "max";
    return `CONVERT(nvarchar(${size}), t.${sqlIdentifier(physical)}) AS ${sqlIdentifier(c)}`;
  }).join(", ") || `1 AS ${sqlIdentifier(sentinel)}`;
  const scope = scopeWhere(target);
  const runners = (contract.groupTests ?? []).map(group => new GroupTestRunner(group, headers, contract.csv ?? {},
    group.resolvedSource ?? "<sql-contract>", undefined, progress => onProgress?.({ phase: "validating",
      totalRows: progress.totalRows, groupId: progress.groupId, groupsValidated: progress.groupsValidated,
      groupRowsProcessed: progress.rowsProcessed })));
  try {
    const locator = contract.sqlServer?.rowLocator;
    if (!locator?.length) throw new Error("Grouped SQL validation requires sqlServer.rowLocator for bounded ordered reads.");
    const order = locator.map(column => `t.${sqlIdentifier(physicalSqlServerColumn(target, column))}`).join(", ");
    const request = handle.pool.request();
    bindScope(request, handle.api, target, scopeValue);
    let sourceRow = 0;
    let lastProgress = 0;
    const readStarted = Date.now();
    let firstRowMs: number | undefined;
    onProgress?.({ phase: "reading", rowsRead: 0 });
    const heartbeat = onProgress ? setInterval(() => onProgress({ phase: "reading", rowsRead: sourceRow,
      readElapsedMs: Date.now() - readStarted, firstRowMs }), 1000) : undefined;
    try {
      await queryRows<Record<string, string | null>>(request,
        `SELECT ${projection} FROM ${sqlIdentifier(target.schema)}.${sqlIdentifier(target.table)} AS t ${scope} ORDER BY ${order};`,
        record => {
          sourceRow++;
          firstRowMs ??= Date.now() - readStarted;
          const fields = headers.map(h => record[h] == null ? "" : String(record[h]));
          runners.forEach(runner => runner.add(sourceRow, fields));
          if (Date.now() - lastProgress >= 100) { lastProgress = Date.now(); onProgress?.({ phase: "reading", rowsRead: sourceRow,
            readElapsedMs: lastProgress - readStarted, firstRowMs }); }
        }, signal);
    } finally { if (heartbeat) clearInterval(heartbeat); }
    onProgress?.({ phase: "validating", rowsRead: sourceRow, totalRows: sourceRow,
      readElapsedMs: Date.now() - readStarted, firstRowMs });
    return await Promise.all(runners.map(runner => runner.finish(maximum, signal)));
  } finally { runners.forEach(runner => runner.dispose()); }
}

async function validateSqlSequences(handle: SqlPoolHandle, contract: CsvContract, target: ResolvedSqlServerTarget,
  metadata: MetadataRow[], scopeValue: string | undefined, maximum: number, signal?: AbortSignal,
  onProgress?: (progress: ValidationProgress) => void): Promise<SequenceSummary> {
  const issues: ValidationIssue[] = [];
  let issueCount = 0;
  const add = (issue: ValidationIssue): void => { issueCount++; if (issues.length < maximum) issues.push(issue); };
  const present = new Set(metadata.map(m => m.name));
  const outcomes: NonNullable<ValidationResult["ruleOutcomes"]> = [];
  for (const rule of contract.orderedRules ?? []) {
    const columns = orderedColumns(rule);
    const missing = columns.filter(c => !present.has(physicalSqlServerColumn(target, c)));
    if (missing.length) {
      for (const column of missing) add({ level: "column", code: "SEQUENCE_COLUMN_MISSING", testId: rule.id,
        column, message: `Sequence ${rule.id} requires SQL column ${physicalSqlServerColumn(target, column)}.` });
      continue;
    }
    const store = new RowSortStore((a, b) => compareOrderedRows(a, b, rule, contract.csv ?? {}));
    try {
      const projection = columns.map(c => `CONVERT(nvarchar(max), t.${sqlIdentifier(physicalSqlServerColumn(target, c))}) AS ${sqlIdentifier(c)}`).join(", ");
      const order = [...(rule.partitionBy ?? []).map(c => `t.${sqlIdentifier(physicalSqlServerColumn(target, c))}`),
        ...rule.orderBy.map(k => k.type === "date" ? `TRY_CONVERT(date, t.${sqlIdentifier(physicalSqlServerColumn(target, k.column))}, 111)` :
          k.type === "number" ? `TRY_CONVERT(decimal(38, 10), t.${sqlIdentifier(physicalSqlServerColumn(target, k.column))})` :
            `t.${sqlIdentifier(physicalSqlServerColumn(target, k.column))}`),
        ...columns.map(c => `CONVERT(nvarchar(4000), t.${sqlIdentifier(physicalSqlServerColumn(target, c))}) COLLATE Latin1_General_100_BIN2`)].join(", ");
      const scope = scopeWhere(target);
      const request = handle.pool.request();
      bindScope(request, handle.api, target, scopeValue);
      let sourceRow = 0;
      let lastProgress = 0;
      onProgress?.({ phase: "reading", rowsRead: 0 });
      await queryRows<Record<string, string | null>>(request,
        `SELECT ${projection} FROM ${sqlIdentifier(target.schema)}.${sqlIdentifier(target.table)} AS t ${scope} ORDER BY ${order};`,
        record => {
          store.add({ row: ++sourceRow,
            values: Object.fromEntries(columns.map(c => [c, record[c] == null ? "" : String(record[c])])) });
          if (Date.now() - lastProgress >= 100) { lastProgress = Date.now(); onProgress?.({ phase: "reading", rowsRead: sourceRow }); }
        }, signal);
      onProgress?.({ phase: "validating", rowsRead: sourceRow, totalRows: sourceRow });
      const evaluator = new OrderedRuleEvaluator(rule, contract.csv ?? {}, add);
      for await (const row of store.rows()) evaluator.add(row);
      evaluator.finish();
      outcomes.push(...evaluator.ruleOutcomes);
    } finally { store.dispose(); }
  }
  return { issues, issueCount, ruleOutcomes: outcomes };
}

function resolveScopeValue(target: ResolvedSqlServerTarget, explicit?: string): string | undefined {
  if (!target.scope) return undefined;
  const value = explicit ?? (target.scope.valueEnvironment ? process.env[target.scope.valueEnvironment] : undefined);
  if (value === undefined) {
    const source = target.scope.valueEnvironment ? ` environment variable ${target.scope.valueEnvironment}` : " runtime scope value";
    throw new Error(`SQL Server target ${target.schema}.${target.table} requires${source} for @${target.scope.parameter}.`);
  }
  return value;
}

function bindScope(request: sql.Request, api: SqlApi, target: ResolvedSqlServerTarget, value: string | undefined): void {
  if (target.scope) request.input(target.scope.parameter, api.NVarChar(api.MAX), value);
}

function scopeWhere(target: ResolvedSqlServerTarget): string {
  if (!target.scope) return "";
  const column = sqlIdentifier(physicalSqlServerColumn(target, target.scope.column));
  return `WHERE t.${column} = TRY_CONVERT(${safeSqlType(target.scope.sqlType)}, @${target.scope.parameter})`;
}

async function readMetadata(handle: SqlPoolHandle, target: ResolvedSqlServerTarget, signal?: AbortSignal): Promise<MetadataRow[]> {
  const request = handle.pool.request()
    .input("schema", handle.api.NVarChar(128), target.schema)
    .input("table", handle.api.NVarChar(128), target.table);
  const result = await queryWithCancellation<MetadataRow>(request, `
SELECT c.name, c.column_id AS ordinal, TYPE_NAME(c.user_type_id) AS sqlType,
  CONVERT(int, c.max_length) AS maxLength, CONVERT(int, c.precision) AS precision,
  CONVERT(int, c.scale) AS scale, c.is_nullable AS nullable,
  c.is_identity AS [identity], c.is_computed AS computed, c.collation_name AS collation,
  (SELECT i.name, ic.key_ordinal AS ordinal FROM sys.index_columns ic
    JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
    WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND i.is_unique = 1 AND ic.key_ordinal > 0
    ORDER BY i.name, ic.key_ordinal FOR JSON PATH) AS uniqueKeys,
  COALESCE((SELECT ic.key_ordinal FROM sys.index_columns ic
    JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
    WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND i.is_primary_key = 1), 0) AS primaryKeyOrdinal
FROM sys.columns AS c
JOIN sys.objects AS o ON o.object_id = c.object_id AND o.type IN (N'U', N'V')
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
WHERE s.name = @schema AND o.name = @table
ORDER BY c.column_id;`, signal);
  return result.recordset;
}

async function readSqlMetadata(handle: SqlPoolHandle, target: ResolvedSqlServerTarget, signal?: AbortSignal): Promise<BaselineSqlMetadata> {
  const request = handle.pool.request()
    .input("schema", handle.api.NVarChar(128), target.schema)
    .input("table", handle.api.NVarChar(128), target.table);
  let result: sql.IResult<Record<string, unknown>>;
  try {
    result = await queryWithCancellation<Record<string, unknown>>(request, `
DECLARE @qualifiedName nvarchar(517) = QUOTENAME(@schema) + N'.' + QUOTENAME(@table);
DECLARE @objectId int = OBJECT_ID(@qualifiedName);
DECLARE @metadataAvailable bit = CONVERT(bit, CASE WHEN HAS_PERMS_BY_NAME(@qualifiedName, N'OBJECT', N'VIEW DEFINITION') = 1 THEN 1 ELSE 0 END);
SELECT @metadataAvailable AS metadataAvailable;
IF @metadataAvailable = 1
BEGIN
  SELECT fk.name, ps.name AS [schema], po.name AS [table], rs.name AS referencedSchema,
    ro.name AS referencedTable, fkc.constraint_column_id AS ordinal, pc.name AS [column],
    rc.name AS referencedColumn, fk.update_referential_action_desc AS updateAction,
    fk.delete_referential_action_desc AS deleteAction
  FROM sys.foreign_keys AS fk
  JOIN sys.foreign_key_columns AS fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.objects AS po ON po.object_id = fk.parent_object_id
  JOIN sys.schemas AS ps ON ps.schema_id = po.schema_id
  LEFT JOIN sys.objects AS ro ON ro.object_id = fk.referenced_object_id
  LEFT JOIN sys.schemas AS rs ON rs.schema_id = ro.schema_id
  JOIN sys.columns AS pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
  LEFT JOIN sys.columns AS rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
  WHERE fk.parent_object_id = @objectId
  ORDER BY ps.name, po.name, fk.name, fkc.constraint_column_id;

  SELECT i.name, i.is_unique AS [unique], i.is_disabled AS disabled, i.filter_definition AS filterPredicate,
    c.name AS [column], ic.key_ordinal AS keyOrdinal, ic.index_column_id AS indexColumnOrdinal,
    ic.is_descending_key AS descending, ic.is_included_column AS included
  FROM sys.indexes AS i
  JOIN sys.index_columns AS ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
  JOIN sys.columns AS c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
  WHERE i.object_id = @objectId AND i.index_id > 0 AND i.is_hypothetical = 0
  ORDER BY i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id;
END
ELSE
BEGIN
  SELECT TOP (0) N'' AS name, N'' AS [schema], N'' AS [table], N'' AS referencedSchema, N'' AS referencedTable,
    0 AS ordinal, N'' AS [column], N'' AS referencedColumn, N'' AS updateAction, N'' AS deleteAction;
  SELECT TOP (0) N'' AS name, CONVERT(bit, 0) AS [unique], CONVERT(bit, 0) AS disabled, N'' AS filterPredicate,
    N'' AS [column], 0 AS keyOrdinal, 0 AS indexColumnOrdinal, CONVERT(bit, 0) AS descending, CONVERT(bit, 0) AS included;
END;`, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (isSqlSessionFailure(error)) throw error;
    return { foreignKeys: { availability: "unavailable" }, indexes: { availability: "unavailable" } };
  }
  const sets = result.recordsets as unknown as [Array<{ metadataAvailable?: boolean | number }>, ForeignKeyMetadataRow[], IndexMetadataRow[]];
  if (sets[0]?.[0]?.metadataAvailable !== true && Number(sets[0]?.[0]?.metadataAvailable) !== 1) {
    return { foreignKeys: { availability: "unavailable" }, indexes: { availability: "unavailable" } };
  }
  const foreignKeys = new Map<string, BaselineForeignKey>();
  let foreignKeysAvailable = true;
  for (const row of sets[1] ?? []) {
    if (!row.referencedSchema || !row.referencedTable || !row.referencedColumn) { foreignKeysAvailable = false; continue; }
    const key = JSON.stringify([row.schema, row.table, row.name]);
    const item = foreignKeys.get(key) ?? { name: row.name, schema: row.schema, table: row.table,
      referencedSchema: row.referencedSchema, referencedTable: row.referencedTable, columns: [],
      updateAction: row.updateAction ?? null, deleteAction: row.deleteAction ?? null };
    item.columns.push({ ordinal: Number(row.ordinal), column: row.column, referencedColumn: row.referencedColumn });
    foreignKeys.set(key, item);
  }
  const indexes = new Map<string, BaselineIndex>();
  for (const row of sets[2] ?? []) {
    const item = indexes.get(row.name) ?? { name: row.name, unique: sqlBit(row.unique), disabled: sqlBit(row.disabled),
      filterPredicate: row.filterPredicate ?? null, keyColumns: [], includedColumns: [] };
    if (sqlBit(row.included)) item.includedColumns.push({ name: row.column, ordinal: Number(row.indexColumnOrdinal) });
    else item.keyColumns.push({ name: row.column, ordinal: Number(row.keyOrdinal), direction: sqlBit(row.descending) ? "desc" : "asc" });
    indexes.set(row.name, item);
  }
  return canonicalizeSqlMetadata({
    foreignKeys: foreignKeysAvailable ? { availability: "available", items: [...foreignKeys.values()] } : { availability: "unavailable" },
    indexes: { availability: "available", items: [...indexes.values()] }
  });
}

function isSqlSessionFailure(error: unknown): boolean {
  const pending = [error];
  const seen = new Set<object>();
  while (pending.length) {
    const candidate = pending.pop();
    if (!candidate || typeof candidate !== "object" || seen.has(candidate)) continue;
    seen.add(candidate);
    const detail = candidate as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; originalError?: unknown };
    if (detail.name === "AbortError") return true;
    const code = typeof detail.code === "string" ? detail.code.toUpperCase() : "";
    if (["EALREADYCONNECTED", "EALREADYCONNECTING", "ECANCEL", "ECONNCLOSED", "ECONNRESET", "EINSTLOOKUP", "ELOGIN", "ENOCONN", "ENOTOPEN", "ESOCKET", "ETIMEOUT"].includes(code)) return true;
    if (typeof detail.message === "string" && /SQL session is closed|connection (?:is )?(?:closed|not open|not connected)/i.test(detail.message)) return true;
    pending.push(detail.cause, detail.originalError);
  }
  return false;
}

function sqlBit(value: boolean | number): boolean { return value === true || Number(value) === 1; }

export function sqlSchemaSnapshot(target: { schema: string; table: string }, columns: BaselineColumn[], sqlMetadata?: BaselineSqlMetadata): SchemaBaseline {
  return { baselineVersion: 1, revision: 1, capturedAt: new Date().toISOString(), sourceKind: "sql", captureMethod: "sql-metadata",
    object: { schema: target.schema, name: target.table }, columns: structuredClone(columns),
    ...(sqlMetadata ? { sqlMetadata: canonicalizeSqlMetadata(sqlMetadata) } : {}) };
}

async function readRowCount(handle: SqlPoolHandle, target: ResolvedSqlServerTarget, scopeValue: string | undefined, signal?: AbortSignal): Promise<number> {
  const request = handle.pool.request();
  bindScope(request, handle.api, target, scopeValue);
  const scope = scopeWhere(target);
  const result = await queryWithCancellation<{ count: number | string }>(request, `SELECT COUNT_BIG(*) AS count FROM ${sqlIdentifier(target.schema)}.${sqlIdentifier(target.table)} AS t ${scope};`, signal);
  const count = result.recordset[0]?.count;
  if (count === undefined || count === null || !Number.isSafeInteger(Number(count)) || Number(count) < 0) throw new Error("SQL row-count query did not return a valid count.");
  return Number(count);
}

function countIssues(name: string, actual: number, expectation: CountExpectation | undefined): ValidationIssue[] {
  if (!expectation) return [];
  const issues: ValidationIssue[] = [];
  if (expectation.exact !== undefined && actual !== expectation.exact) issues.push({ level: "file", code: `${name}_EXACT`, message: `${name.toLowerCase()} is ${actual}; expected exactly ${expectation.exact}.`, actual, expected: expectation.exact });
  if (expectation.min !== undefined && actual < expectation.min) issues.push({ level: "file", code: `${name}_MIN`, message: `${name.toLowerCase()} is ${actual}; expected at least ${expectation.min}.`, actual, expected: expectation.min });
  if (expectation.max !== undefined && actual > expectation.max) issues.push({ level: "file", code: `${name}_MAX`, message: `${name.toLowerCase()} is ${actual}; expected at most ${expectation.max}.`, actual, expected: expectation.max });
  return issues;
}

function validateMetadata(contract: CsvContract, target: ResolvedSqlServerTarget, metadata: MetadataRow[]): ValidationIssue[] {
  const issues = countIssues("COLUMN_COUNT", metadata.length, contract.schema.columnCount);
  const actual = metadata.map((column) => column.name);
  const actualSet = new Set(actual);
  const declared = Object.keys(contract.schema.columns);
  for (const [column, definition] of Object.entries(contract.schema.columns)) {
    const physical = physicalSqlServerColumn(target, column);
    if (definition.presence === "required" && !actualSet.has(physical)) {
      issues.push({ level: "column", code: "REQUIRED_COLUMN_MISSING", message: `Required column "${column}" is missing (expected SQL column "${physical}").`, column });
    }
  }
  if (contract.schema.allowAdditionalColumns === false) {
    const declaredSet = new Set(declared.map((column) => physicalSqlServerColumn(target, column)));
    for (const column of actual) if (!declaredSet.has(column)) issues.push({ level: "column", code: "ADDITIONAL_COLUMN", message: `Undeclared column "${column}" is not allowed.`, column });
  }
  if (contract.schema.columnOrder === "exact") {
    const expected = declared.map((column) => physicalSqlServerColumn(target, column)).filter((column) => actualSet.has(column));
    const filteredActual = actual.filter((column) => new Set(declared.map((name) => physicalSqlServerColumn(target, name))).has(column));
    if (expected.some((column, index) => filteredActual[index] !== column) || expected.length !== filteredActual.length) {
      issues.push({ level: "file", code: "COLUMN_ORDER_MISMATCH", message: "SQL Server columns do not follow the declaration order in schema.columns." });
    }
  }
  return issues;
}

async function validateClientSide(
  handle: SqlPoolHandle,
  contract: CsvContract,
  target: ResolvedSqlServerTarget,
  metadata: MetadataRow[],
  scopeValue: string | undefined,
  signal?: AbortSignal,
  preview?: PreviewOptions
): Promise<ValidationResult> {
  const present = new Set(metadata.map((column) => column.name));
  const columns = Object.keys(contract.schema.columns).filter((column) => present.has(physicalSqlServerColumn(target, column)));
  if (columns.length === 0) {
    return { valid: false, rowCount: await readRowCount(handle, target, scopeValue, signal), columnCount: metadata.length, testCount: contractTestCount(contract), issueCount: 0, errorCount: 0, warningCount: 0, truncated: false, issues: [] };
  }
  const projections = columns.map((column) => `CONVERT(nvarchar(max), t.${sqlIdentifier(physicalSqlServerColumn(target, column))}) AS ${sqlIdentifier(column)}`);
  const dateAliases = new Map<string, string>();
  for (const column of columns) {
    const physical = physicalSqlServerColumn(target, column);
    const type = metadata.find(m => m.name === physical)?.sqlType?.toLowerCase();
    if (!type || !["date", "datetime", "datetime2", "smalldatetime", "datetimeoffset"].includes(type)) continue;
    let alias = `__csv_contract_date_${dateAliases.size}`;
    while (columns.includes(alias) || [...dateAliases.values()].includes(alias)) alias += "_";
    dateAliases.set(column, alias);
    // Date predicates receive ISO values; ordinary string rules retain the legacy representation.
    const iso = `CONVERT(nvarchar(40), t.${sqlIdentifier(physical)}, 127)`;
    projections.push(`${type === "date" || type === "datetimeoffset" ? iso : `${iso} + N'Z'`} AS ${sqlIdentifier(alias)}`);
  }
  const projection = projections.join(", ");
  const scope = scopeWhere(target);
  const request = handle.pool.request();
  bindScope(request, handle.api, target, scopeValue);
  const result = await queryWithCancellation<Record<string, string | null>>(request, `SELECT ${preview?.rowLimit ? `TOP (${preview.rowLimit}) ` : ""}${projection} FROM ${sqlIdentifier(target.schema)}.${sqlIdentifier(target.table)} AS t ${scope};`, signal);
  const rows = result.recordset.map((row) => columns.map((column) => row[column] ?? ""));
  const fallbackContract: CsvContract = {
    ...contract,
    schema: { ...contract.schema, allowAdditionalColumns: true, columnCount: undefined, columnOrder: undefined },
    rules: [...(contract.rules ?? []), ...((contract.sqlServer?.conditionalRules ?? []) as NonNullable<CsvContract["rules"]>)]
  };
  const nativeDates = Object.fromEntries([...dateAliases].map(([column, alias]) => [column, result.recordset.map(row => row[alias] ?? undefined)]));
  return validateCsv(fallbackContract, Papa.unparse({ fields: columns, data: rows }), nativeDates, undefined, preview);
}

function mergeMetadataIssues(result: ValidationResult, metadataIssues: ValidationIssue[], actualColumnCount: number, maxIssues: number): ValidationResult {
  const freshMetadata = metadataIssues.filter((metadata) => !result.issues.some((issue) =>
    issue.code === metadata.code && issue.column === metadata.column && issue.testId === metadata.testId
  ));
  const errors = freshMetadata.filter((issue) => issue.severity !== "warning").length;
  const warnings = freshMetadata.length - errors;
  const issues = [...freshMetadata, ...result.issues].slice(0, maxIssues);
  return {
    ...result,
    columnCount: actualColumnCount,
    valid: result.valid && errors === 0,
    issueCount: result.issueCount + freshMetadata.length,
    errorCount: result.errorCount + errors,
    warningCount: result.warningCount + warnings,
    truncated: result.truncated || result.issueCount + freshMetadata.length > issues.length,
    issues
  };
}
