import { LiveTests } from "./core/live-tests";
import { DependencyWatchers } from "./vscode-dependencies";
import type { CrossExecutor } from "./core/cross-checks";
import {
  insertTemplate,
  parseTemplate,
  previewLinkedTemplateUpdate,
  type LinkedTemplateUse
} from "./core/authoring";
import { manageHistory } from "./vscode-history";
import { filterResultRuns } from "./results-view";
import { errorDetails } from "./core/error-details";
import { effectiveContract, parseSuite, runSuite, type SuiteRun } from "./core/suite";
import { resolveExecutableContract } from "./core/executable-contract";
import { editBaseline, type SqlSchemaReader } from "./vscode-baselines";
import { preflight } from "./core/preflight";
import { previewContract, type PreviewOptions } from "./core/preview";
import { resolveBaseline, baselineReferences } from "./core/baseline";
import { readEditorContract, ruleOffset, updateEditorContract } from "./core/editor-document";
import { isSuiteText } from "./core/suite";
import { editSuiteConnection, vscodeSuiteIO, registerSuiteDiagnostics, resolveSuiteEditor, showSuiteRun, showSuiteSql } from "./vscode-suites";
import * as vscode from "vscode";
import { createContractFromCsv, parseContract, serializeContract, validateCsv } from "./core/contract";
import type { CsvContract, SqlServerObjectInfo, SqlServerTableTarget, ValidationResult } from "./core/model";
import type { ValidationProgress } from "./core/run-progress";
import { resultHealth, type ResultColorMode } from "./core/result-health";
import {
  configuredTargets,
  openTargetExternally,
  openTargetInVsCode,
  readTargetText,
  resolveConfiguredTarget,
  registerTargetContentProvider,
  relativeTargetPath,
  type ResolvedTarget
} from "./vscode-targets";
import { registerWorkspaceExplorer } from "./workspace-explorer";
import { registerSemanticComparison } from "./vscode-comparison";
import type { DesktopComparisonRunner } from "./vscode-comparison";
import { generateSqlServerValidation } from "./core/sql-server-generator";
import { mergeImportedSchema, parseSqlSchemaSource, type ImportedSqlTable } from "./core/sql-schema-import";
import { hasSqlServerConnection, resolveSqlServerTargets, sqlServerTargetLabel, type ResolvedSqlServerTarget } from "./core/sql-server-targets";
import { contractForTarget } from "./core/target-scoping";
import { suggestSqlColumnMappings } from "./core/sql-server-column-mapping";
import { issueRunsToCsv, parseValidationRunExport, validationRunExportJson } from "./issue-export";
import { contractCheckCatalog } from "./bad-rows-xlsx";
import { confirmWorkbookEvidenceMode, exportValidationWorkbook } from "./vscode-workbook-export";
import { createValidationReviewPackage, parseValidationReviewPackage, VALIDATION_REVIEW_PACKAGE_SCHEMA } from "./core/review-package";
import { renderValidationReportHtml } from "./validation-report";
import { registerReviewPackageCommands } from "./vscode-review-packages";
import { hasCompleteReviewDefinition, reviewDefinitionText } from "./core/review-provenance";
import { packageDefinitionProvenance } from "./core/package-manifest";
import { isValidationContractPath, isValidationDefinitionPath, isValidationSuitePath, validationDefinitionPattern } from "./core/validation-files";

const viewType = "csv-contract-vsce.contractEditor";

interface TargetRun {
  runId?: string;
  workId?: string;
  evaluatedAt?: string;
  scope?: string;
  spec?: string;
  target: string;
  result?: ValidationResult;
  status?: string;
  error?: string;
}

export type DesktopSqlServerRunner = (contract: CsvContract, target: ResolvedSqlServerTarget, signal?: AbortSignal,
  preview?: PreviewOptions, onProgress?: (progress: ValidationProgress) => void, maxIssues?: number) => Promise<ValidationResult>;
export type DesktopCsvRunner = (contract: CsvContract, source: string, target: ResolvedTarget,
  signal?: AbortSignal, onProgress?: (progress: ValidationProgress) => void, maxIssues?: number) => Promise<ValidationResult | undefined>;
export type DesktopSqlServerBrowser = (profile: string) => Promise<SqlServerObjectInfo[]>;

const sqlConnectionProfilesKey = "csvContract.sqlServer.connectionProfiles";
const sqlConnectionSecretPrefix = "csvContract.sqlServer.connection.";
export const sqlConnectionSecretKey = (profile: string): string => `${sqlConnectionSecretPrefix}${profile}`;

export function activate(
  context: vscode.ExtensionContext,
  desktopComparisonRunner?: DesktopComparisonRunner,
  sqlServerRunner?: DesktopSqlServerRunner,
  sqlServerBrowser?: DesktopSqlServerBrowser,
  sqlSchemaReader?: SqlSchemaReader,
  crossExecutor?: CrossExecutor,
  csvRunner?: DesktopCsvRunner
): { testHooks?: ContractEditorProvider } {
  const output = vscode.window.createOutputChannel("Validation Workbench");
  const provider = new ContractEditorProvider(context, sqlServerRunner, sqlServerBrowser, sqlSchemaReader, crossExecutor, csvRunner);
  registerTargetContentProvider(context);
  registerSuiteDiagnostics(context);
  context.subscriptions.push(
    output,
    vscode.window.registerCustomEditorProvider(viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false
    }),
    vscode.commands.registerCommand("csv-contract-vsce.createFromCsv", () => createFromCsv()),
    vscode.commands.registerCommand("csv-contract-vsce.runContract", () => runContract(output, sqlServerRunner, context, crossExecutor)),
    vscode.commands.registerCommand("csv-contract-vsce.openWorkbench", (uri?: vscode.Uri) => openWorkbench(uri)),
    vscode.commands.registerCommand("csv-contract-vsce.generateSqlServerValidation", (uri?: vscode.Uri) => generateSqlServerScript(uri)),
    vscode.commands.registerCommand("csv-contract-vsce.importSqlServerSchema", (uri?: vscode.Uri) => importSqlServerSchema(uri)),
    vscode.commands.registerCommand("csv-contract-vsce.configureSqlServerConnection", () => configureSqlServerConnection(context)),
    vscode.commands.registerCommand("csv-contract-vsce.forgetSqlServerConnection", () => forgetSqlServerConnection(context)),
    vscode.commands.registerCommand("csv-contract-vsce.addSqlServerTarget", (uri?: vscode.Uri) => addSqlServerTarget(context, uri, sqlServerBrowser))
  );
  registerWorkspaceExplorer(context, output, sqlServerRunner, crossExecutor);
  registerSemanticComparison(context, desktopComparisonRunner);
  registerReviewPackageCommands(context);
  return context.extensionMode === vscode.ExtensionMode.Test ? { testHooks: provider } : {};
}

async function chooseImportedTable(tables: ImportedSqlTable[]): Promise<ImportedSqlTable | undefined> {
  if (tables.length === 1) return tables[0];
  return (await vscode.window.showQuickPick(tables.map((table) => ({
    label: `${table.schema}.${table.table}`,
    description: `${table.columns.length} columns`,
    detail: table.sourceKind,
    table
  })), { title: "Select SQL Server staging table", placeHolder: "Choose the table to import" }))?.table;
}

function safeContractFilename(table: string): string {
  const safe = [...table].map((character) => character.charCodeAt(0) < 32 ? "-" : character)
    .join("").replace(/[<>:"/\\|?*]/g, "-").replace(/[ .]+$/g, "").trim();
  return `${safe || "staging-table"}.validation.yaml`;
}

async function replaceTextDocument(document: vscode.TextDocument, text: string): Promise<void> {
  const last = document.lineAt(document.lineCount - 1);
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(new vscode.Position(0, 0), last.range.end), text);
  if (!await vscode.workspace.applyEdit(edit)) throw new Error("VS Code could not apply the schema import to the contract.");
}

interface EditorBinding { read(): CsvContract; write(c: CsvContract): Promise<void> }
async function importSqlServerSchema(requestedUri?: vscode.Uri, binding?: EditorBinding): Promise<void> {
  const sourceUri = await pickFile({
    "SQL Server table schema": ["sql", "json"],
    "All files": ["*"]
  });
  if (!sourceUri) return;
  try {
    const sourceText = new TextDecoder("utf-8").decode(await vscode.workspace.fs.readFile(sourceUri));
    const extension = /\.[^./]+$/.exec(sourceUri.path)?.[0] ?? "";
    const table = await chooseImportedTable(parseSqlSchemaSource(sourceText, extension));
    if (!table) return;
    if (binding) {
      const original = binding.read();
      const merged = mergeImportedSchema(original, table);
      const preview = await vscode.workspace.openTextDocument({ language: "yaml", content: serializeContract(merged.contract) });
      await vscode.window.showTextDocument(preview, { viewColumn: vscode.ViewColumn.Beside });
      if (await vscode.window.showInformationMessage("Apply reviewed schema import?", { modal: true, detail: JSON.stringify(merged.preview) }, "Apply") !== "Apply") return;
      if (JSON.stringify(binding.read()) !== JSON.stringify(original)) throw new Error("Contract changed while reviewing import.");
      await binding.write(merged.contract);
      return;
    }

    const active = vscode.window.activeTextEditor?.document.uri;
    let contractUri = requestedUri && isValidationContractPath(requestedUri.path) ? requestedUri
      : active && isValidationContractPath(active.path) ? active : undefined;
    let contract: CsvContract;
    let existingDocument: vscode.TextDocument | undefined;
    if (!contractUri) {
      const action = await vscode.window.showQuickPick([
        { label: "Create a new contract", description: `Start from ${table.schema}.${table.table}`, create: true },
        { label: "Update an existing contract", description: "Merge without replacing reviewed rules", create: false }
      ], { title: "Import SQL Server table schema", placeHolder: "Choose where to apply the imported schema" });
      if (!action) return;
      if (!action.create) contractUri = await pickFile({ "Validation contracts": ["validation.yaml", "validation.yml", "csvtest.yaml", "csvtest.yml", "yaml", "yml"] });
    }
    if (contractUri) {
      existingDocument = await vscode.workspace.openTextDocument(contractUri);
      contract = parseContract(existingDocument.getText());
    } else {
      contract = { version: 1, schema: { allowAdditionalColumns: true, columns: {} } };
    }

    const merged = mergeImportedSchema(contract, table);
    const details = [
      `Source: ${table.sourceKind}`,
      `Table: ${table.schema}.${table.table}`,
      `Columns: ${table.columns.length}`,
      `Add: ${merged.preview.addedColumns.length}; already declared: ${merged.preview.existingColumns.length}; contract-only preserved: ${merged.preview.contractOnlyColumns.length}`,
      `Technical constraints inferred: ${merged.preview.inferredConstraints.length}; reviewed conflicts preserved: ${merged.preview.preservedConflicts.length}`,
      merged.preview.targetChanged ? "The SQL target will change; existing scope, detail, and conditional-rule settings remain preserved." : "SQL target identity is unchanged.",
      merged.preview.identityInitialized ? `Composite identity initialized from primary key: ${table.primaryKeyColumns.join(", ")}` : "Existing identity preserved.",
      merged.preview.preservedConflicts.length ? `Preserved conflicts: ${merged.preview.preservedConflicts.slice(0, 10).join(", ")}` : "No reviewed constraint conflicts."
    ].join("\n");
    const confirmation = await vscode.window.showInformationMessage(
      `Import schema for ${table.schema}.${table.table}?`,
      { modal: true, detail: details },
      "Import Schema"
    );
    if (confirmation !== "Import Schema") return;

    if (!contractUri) {
      contractUri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.joinPath(sourceUri, "..", safeContractFilename(table.table)),
        filters: { "Validation contract": ["validation.yaml", "csvtest.yaml"] },
        title: "Save imported staging contract"
      });
      if (!contractUri) return;
    }
    const schemaUrl = "https://raw.githubusercontent.com/incursa/csv-contract-vsce/main/schemas/csvtest.schema.json";
    const serialized = serializeContract(merged.contract, schemaUrl);
    if (existingDocument) await replaceTextDocument(existingDocument, serialized);
    else await vscode.workspace.fs.writeFile(contractUri, new TextEncoder().encode(serialized));
    await vscode.commands.executeCommand("vscode.openWith", contractUri, viewType);
    void vscode.window.showInformationMessage(`Imported ${table.columns.length} columns from ${table.schema}.${table.table}. Reviewed rules were preserved.`);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

async function generateSqlServerScript(requestedUri?: vscode.Uri): Promise<void> {
  const active = vscode.window.activeTextEditor?.document.uri;
  const specUri = requestedUri && isValidationDefinitionPath(requestedUri.path)
    ? requestedUri
    : active && isValidationDefinitionPath(active.path)
      ? active
      : await pickFile({ "Validation definitions": ["validation.yaml", "validation.yml", "validationsuite.yaml", "validationsuite.yml", "csvtest.yaml", "csvtest.yml", "csvsuite.yaml", "csvsuite.yml", "yaml", "yml"] });
  if (!specUri) return;
  try {
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(specUri));
    if (isSuiteText(text)) { await showSuiteSql(specUri); return; }
    const contract = (await resolveExecutableContract(parseContract(text), specUri.toString(), vscodeSuiteIO)).contract;
    const sqlTargets = resolveSqlServerTargets(contract, false);
    const target = sqlTargets.length === 1 ? sqlTargets[0] : (await vscode.window.showQuickPick(
      sqlTargets.map((candidate) => ({
        label: candidate.name ?? `${candidate.schema}.${candidate.table}`,
        description: candidate.connection || "standalone script",
        target: candidate
      })),
      { title: "Generate SQL Server validation", placeHolder: "Choose the table for this script" }
    ))?.target;
    if (!target) return;
    const generated = generateSqlServerValidation(contractForTarget(contract, target.id), { target });
    const filename = (specUri.path.split("/").pop() ?? "staging.validation.yaml").replace(validationDefinitionPattern, ".validation.sql");
    const outputUri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(specUri, "..", filename),
      filters: { "SQL Server validation script": ["sql"] },
      title: `Generate ${generated.ruleCount} SQL validation rules`
    });
    if (!outputUri) return;
    await vscode.workspace.fs.writeFile(outputUri, new TextEncoder().encode(generated.sql));
    const document = await vscode.workspace.openTextDocument(outputUri);
    await vscode.window.showTextDocument(document, { preview: false });
    const warningSuffix = generated.warnings.length ? ` ${generated.warnings.length} translation warning(s) were added as SQL comments.` : "";
    void vscode.window.showInformationMessage(`Generated ${generated.ruleCount} staging validation rules.${warningSuffix}`);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

export function deactivate(): void {}

async function pickFile(filters: Record<string, string[]>): Promise<vscode.Uri | undefined> {
  return (await pickFiles(filters, false))?.[0];
}

async function pickFiles(filters: Record<string, string[]>, canSelectMany = true): Promise<vscode.Uri[] | undefined> {
  return vscode.window.showOpenDialog({ canSelectMany, filters });
}

async function createFromCsv(): Promise<void> {
  const csvUri = await pickFile({ "CSV files": ["csv"], "All files": ["*"] });
  if (!csvUri) return;
  const csvText = new TextDecoder("utf-8").decode(await vscode.workspace.fs.readFile(csvUri));
  const contract = createContractFromCsv(csvText);
  const suggested = vscode.Uri.joinPath(csvUri, "..", `${csvUri.path.split("/").pop()}.validation.yaml`);
  const outputUri = await vscode.window.showSaveDialog({
    defaultUri: suggested,
    filters: { "Validation contract": ["validation.yaml", "csvtest.yaml"] }
  });
  if (!outputUri) return;
  contract.targets = [{ path: relativeTargetPath(outputUri, csvUri) }];
  const schemaUrl = "https://raw.githubusercontent.com/incursa/csv-contract-vsce/main/schemas/csvtest.schema.json";
  await vscode.workspace.fs.writeFile(outputUri, new TextEncoder().encode(serializeContract(contract, schemaUrl)));
  await vscode.commands.executeCommand("vscode.openWith", outputUri, viewType);
}

async function runContract(output: vscode.OutputChannel, sqlServerRunner?: DesktopSqlServerRunner, context?: vscode.ExtensionContext, crossExecutor?: CrossExecutor): Promise<void> {
  const specUri = await pickFile({ "Validation definitions": ["validation.yaml", "validation.yml", "validationsuite.yaml", "validationsuite.yml", "csvtest.yaml", "csvtest.yml", "csvsuite.yaml", "csvsuite.yml", "yaml", "yml"] });
  if (!specUri) return;
  const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(specUri));
  if (isSuiteText(text) && context) { await showSuiteRun(context, specUri, sqlServerRunner, crossExecutor); return; }
  const executable = await resolveExecutableContract(parseContract(text), specUri.toString(), vscodeSuiteIO);
  const contract = await resolveBaseline(executable.contract, specUri.toString(), vscodeSuiteIO);
  let targets = configuredTargets(specUri, contract);
  const sqlTargets = resolveSqlServerTargets(contract, false).filter(hasSqlServerConnection);
  if (targets.length === 0 && sqlTargets.length === 0) {
    const csvUris = await pickFiles({ "CSV files": ["csv"] });
    if (!csvUris?.length) return;
    targets = csvUris.map((uri) => ({ label: vscode.workspace.asRelativePath(uri, false), source: uri }));
  }
  output.clear();
  let valid = true;
  for (const target of targets) {
    const result = validateCsv(contractForTarget(contract, target.targetId), await readTargetText(target));
    valid &&= result.valid;
    output.appendLine(`${result.valid ? "PASS" : "FAIL"} ${target.label}`);
    output.appendLine(`${result.rowCount} rows · ${result.columnCount} columns · ${result.errorCount} errors · ${result.warningCount} warnings`);
    result.issues.forEach((issue) => output.appendLine(`${(issue.severity ?? "error").toUpperCase()} ${issue.code}: ${issue.message}`));
    output.appendLine("");
  }
  for (const target of sqlTargets) {
    if (!sqlServerRunner) throw new Error("Direct SQL Server validation requires the desktop extension host.");
    const result = await sqlServerRunner(contractForTarget(contract, target.id), target);
    valid &&= result.valid;
    output.appendLine(`${result.valid ? "PASS" : "FAIL"} ${sqlServerTargetLabel(target)}`);
    output.appendLine(`${result.rowCount} rows · ${result.columnCount} columns · ${result.errorCount} errors · ${result.warningCount} warnings`);
    result.issues.forEach((issue) => output.appendLine(`${(issue.severity ?? "error").toUpperCase()} ${issue.code}: ${issue.message}`));
    output.appendLine("");
  }
  output.show(true);
  void vscode.window.showInformationMessage(
    valid ? `Validation passed for ${targets.length + sqlTargets.length} target(s).` : "Validation failed. See the Validation Workbench output channel."
  );
}

async function configureSqlServerConnection(context: vscode.ExtensionContext): Promise<string | undefined> {
  const profile = await vscode.window.showInputBox({
    title: "Configure SQL Server connection",
    prompt: "Connection profile name referenced by sqlServer.connection or sqlServer.targets[].connection.",
    placeHolder: "warehouse-readonly",
    validateInput: (value) => /^[A-Za-z0-9._-]+$/.test(value) ? undefined : "Use letters, numbers, dots, underscores, or hyphens."
  });
  if (!profile) return undefined;
  const connectionString = await vscode.window.showInputBox({
    title: `SQL Server connection: ${profile}`,
    prompt: "Stored in VS Code Secret Storage. Use a login with SELECT-only permissions.",
    password: true,
    ignoreFocusOut: true,
    placeHolder: "Server=...;Database=...;User Id=...;Password=...;Encrypt=true"
  });
  if (!connectionString) return undefined;
  await context.secrets.store(sqlConnectionSecretKey(profile), connectionString);
  const profiles = new Set(context.globalState.get<string[]>(sqlConnectionProfilesKey, []));
  profiles.add(profile);
  await context.globalState.update(sqlConnectionProfilesKey, [...profiles].sort());
  void vscode.window.showInformationMessage(`Stored SQL Server connection profile '${profile}' in Secret Storage.`);
  return profile;
}

async function forgetSqlServerConnection(context: vscode.ExtensionContext): Promise<void> {
  const profiles = context.globalState.get<string[]>(sqlConnectionProfilesKey, []);
  const profile = await vscode.window.showQuickPick(profiles, { title: "Forget SQL Server connection", placeHolder: "Choose a secret-backed profile to remove" });
  if (!profile) return;
  await context.secrets.delete(sqlConnectionSecretKey(profile));
  await context.globalState.update(sqlConnectionProfilesKey, profiles.filter((candidate) => candidate !== profile));
  void vscode.window.showInformationMessage(`Forgot SQL Server connection profile '${profile}'.`);
}

async function chooseSqlConnectionProfile(context: vscode.ExtensionContext): Promise<string | undefined> {
  const profiles = context.globalState.get<string[]>(sqlConnectionProfilesKey, []);
  const configureLabel = "$(add) Configure a new connection";
  const selected = await vscode.window.showQuickPick([...profiles, configureLabel], {
    title: "Add SQL Server table or view",
    placeHolder: profiles.length ? "Choose a read-only connection profile" : "Configure a connection profile first"
  });
  if (!selected) return undefined;
  return selected === configureLabel ? configureSqlServerConnection(context) : selected;
}

function addConfiguredSqlTarget(contract: CsvContract, target: SqlServerTableTarget): void {
  const config = contract.sqlServer ??= {};
  if (config.targets?.length) {
    const existing = config.targets.findIndex((candidate) =>
      candidate.connection === target.connection &&
      JSON.stringify(candidate.integratedConnection) === JSON.stringify(target.integratedConnection) &&
      candidate.schema === target.schema && candidate.table === target.table
    );
    if (existing >= 0) config.targets[existing] = target;
    else config.targets.push(target);
    return;
  }
  if (!config.schema || !config.table || (config.schema === target.schema && config.table === target.table)) {
    config.connection = target.connection;
    config.integratedConnection = target.integratedConnection;
    config.schema = target.schema;
    config.table = target.table;
    config.objectType = target.objectType;
    config.columnMap = target.columnMap;
    return;
  }
  const previous: SqlServerTableTarget = {
    enabled: config.enabled,
    connection: config.connection,
    integratedConnection: config.integratedConnection,
    schema: config.schema,
    table: config.table,
    objectType: config.objectType,
    columnMap: config.columnMap
  };
  config.targets = [previous, target];
  delete config.connection;
  delete config.enabled;
  delete config.integratedConnection;
  delete config.schema;
  delete config.table;
  delete config.objectType;
  delete config.columnMap;
}

async function addSqlServerTarget(
  context: vscode.ExtensionContext,
  requestedUri: vscode.Uri | undefined,
  sqlServerBrowser: DesktopSqlServerBrowser | undefined,
  binding?: EditorBinding
): Promise<void> {
  if (!sqlServerBrowser) {
    void vscode.window.showErrorMessage("Browsing SQL Server tables and views requires the desktop extension host.");
    return;
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  const specUri = binding ? requestedUri : requestedUri && isValidationContractPath(requestedUri.path) ? requestedUri
    : active && isValidationContractPath(active.path) ? active
      : await pickFile({ "Validation contracts": ["validation.yaml", "validation.yml", "csvtest.yaml", "csvtest.yml", "yaml", "yml"] });
  if (!specUri) return;
  try {
    const document = await vscode.workspace.openTextDocument(specUri);
    const contract = binding?.read() ?? parseContract(document.getText());
    const original = JSON.stringify(contract);
    const profile = await chooseSqlConnectionProfile(context);
    if (!profile) return;
    const objects = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Reading tables and views from ${profile}`,
      cancellable: false
    }, () => sqlServerBrowser(profile));
    if (objects.length === 0) throw new Error(`Connection profile '${profile}' did not expose any tables or views.`);
    const selected = (await vscode.window.showQuickPick(objects.map((object) => ({
      label: `${object.schema}.${object.name}`,
      description: object.objectType === "view" ? "View" : "Table",
      detail: `${object.columns.length} columns`,
      object
    })), {
      title: `Add SQL Server table or view · ${profile}`,
      placeHolder: "Choose a table or view"
    }))?.object;
    if (!selected) return;
    const suggestion = suggestSqlColumnMappings(Object.keys(contract.schema.columns), selected.columns);
    const nonExact = suggestion.matches.filter((match) => match.method !== "exact");
    const detail = [
      `Connection: ${profile}`,
      `Object: ${selected.schema}.${selected.name} (${selected.objectType})`,
      `Columns: ${selected.columns.length}; exact matches: ${suggestion.matches.length - nonExact.length}`,
      nonExact.length ? `Suggested mappings:\n${nonExact.slice(0, 20).map((match) => `  ${match.contractColumn} → ${match.physicalColumn}`).join("\n")}` : "No non-exact mappings are needed.",
      suggestion.unmatched.length ? `Unmatched contract columns: ${suggestion.unmatched.join(", ")}` : "All contract columns matched.",
      suggestion.ambiguous.length ? `Ambiguous contract columns (not mapped): ${suggestion.ambiguous.join(", ")}` : undefined
    ].filter((line): line is string => line !== undefined).join("\n\n");
    const confirmation = await vscode.window.showInformationMessage(
      `Add ${selected.schema}.${selected.name} as a contract target?`,
      { modal: true, detail },
      "Add Target"
    );
    if (confirmation !== "Add Target") return;
    addConfiguredSqlTarget(contract, {
      connection: profile,
      schema: selected.schema,
      table: selected.name,
      objectType: selected.objectType,
      columnMap: Object.keys(suggestion.columnMap).length ? suggestion.columnMap : undefined
    });
    if (binding) {
      if (JSON.stringify(binding.read()) !== original) throw new Error("Contract changed while browsing SQL targets.");
      await binding.write(contract);
    } else await replaceTextDocument(document, updateEditorContract(document.getText(), contract));
    void vscode.window.showInformationMessage(`Added ${selected.objectType} ${selected.schema}.${selected.name} using '${profile}'.`);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

async function openWorkbench(requestedUri?: vscode.Uri): Promise<void> {
  if (isValidationSuitePath((requestedUri ?? vscode.window.activeTextEditor?.document.uri)?.path ?? "")) {
    await vscode.commands.executeCommand("vscode.openWith", requestedUri ?? vscode.window.activeTextEditor!.document.uri, viewType);
    return;
  }
  if (requestedUri && isValidationContractPath(requestedUri.path)) {
    await vscode.commands.executeCommand("vscode.openWith", requestedUri, viewType);
    return;
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  const uri = active && isValidationDefinitionPath(active.path)
    ? active
    : await pickFile({ "Validation definitions": ["validation.yaml", "validation.yml", "validationsuite.yaml", "validationsuite.yml", "csvtest.yaml", "csvtest.yml", "csvsuite.yaml", "csvsuite.yml"] });
  if (uri) await vscode.commands.executeCommand("vscode.openWith", uri, viewType);
}

class ContractEditorProvider implements vscode.CustomTextEditorProvider {
  public readonly testActions = new Map<string, (message: any) => Promise<void>>();
  public readonly testStates = new Map<string, { runs: TargetRun[]; stale: boolean; live: boolean; completedRuns: number }>();
  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly sqlServerRunner?: DesktopSqlServerRunner,
    private readonly sqlServerBrowser?: DesktopSqlServerBrowser,
    private readonly sqlSchemaReader?: SqlSchemaReader,
    private readonly crossExecutor?: CrossExecutor,
    private readonly csvRunner?: DesktopCsvRunner
  ) {}

  public async resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
    if (isValidationSuitePath(document.uri.path) || isSuiteText(document.getText())) {
      await resolveSuiteEditor(document, panel, this.sqlServerRunner, async (memberId) => {
        const child = vscode.window.createWebviewPanel(viewType, memberId, vscode.ViewColumn.Beside, {});
        const member = parseSuite(document.getText()).members.find(m => m.id === memberId)!;
        if (member.ref) await this.resolveContractEditor(await vscode.workspace.openTextDocument(vscode.Uri.parse(vscodeSuiteIO.resolve(document.uri.toString(), member.ref))), child, undefined, document);
        else await this.resolveContractEditor(document, child, memberId);
      }, this.context, this.crossExecutor, this.sqlSchemaReader);
      return;
    }
    await this.resolveContractEditor(document, panel);
  }

  public async resolveContractEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel, memberId?: string, suiteContext?: vscode.TextDocument): Promise<void> {
    const read = () => readEditorContract(document.getText(), memberId);
    const effective = (contract: CsvContract) => effectiveContract(contract, suiteContext ? parseSuite(suiteContext.getText()).defaults : memberId ? parseSuite(document.getText()).defaults : undefined);
    const write = (contract: CsvContract) => this.replaceDocument(document, updateEditorContract(document.getText(), contract, memberId));
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri]
    };
    panel.webview.html = this.html(panel.webview);
    let manualTargets: ResolvedTarget[] | undefined;
    let latestRuns: TargetRun[] = [];
    let stale = false;
    let runNotice = "";
    let resultsSource: "run" | "imported" = "run";
    let importedDefinitionFingerprint: string | null | undefined;
    let importedResultsName = "";
    let previewRule: string | undefined;
    let completedRuns = 0;
    let watchInputs = false;
    let consecutiveErrors = 0;
    let rerunRevision = 0;
    let dependencies = new Set([document.uri.toString(), ...(suiteContext ? [suiteContext.uri.toString()] : [])]);
    const partialRunKeys = new Set<string>();
    const scheduler = new LiveTests<{ contract: CsvContract; preview?: string; targets?: ResolvedTarget[]; sqlTargets?: ResolvedSqlServerTarget[] }, SuiteRun[]>(async (draft, signal) => {
      const executable = await resolveExecutableContract(draft.contract, document.uri.toString(), vscodeSuiteIO);
      let contract = await resolveBaseline(executable.contract, document.uri.toString(), vscodeSuiteIO);
      let files = draft.targets ?? configuredTargets(document.uri, contract);
      let sqlTargets = draft.sqlTargets ?? resolveSqlServerTargets(contract, false);
      let preview: PreviewOptions | undefined;
      if (draft.preview) {
        contract = previewContract(contract, draft.preview);
        const target = await vscode.window.showQuickPick([
          ...files.map((t, index) => ({ label: t.label, sourceKind: "csv", index })),
          ...sqlTargets.map((t, index) => ({ label: sqlServerTargetLabel(t), sourceKind: "sql", index }))
        ], { title: `Select preview source: ${draft.preview}`, placeHolder: "Executes the current draft against one selected source. Regex/date SQL predicates may read the full scope into the client." });
        if (!target) {
          runNotice = "Preview canceled before execution.";
          return [{ suite: document.uri.toString(), spec: document.uri.toString(), member: memberId ?? "contract", status: "CANCELED", error: runNotice }];
        }
        files = target.sourceKind === "csv" ? [files[target.index]] : [];
        sqlTargets = target.sourceKind === "sql" ? [{ ...sqlTargets[target.index], baseline: undefined }] : [];
        const mode = await vscode.window.showQuickPick([
          { label: "Sample up to 1,000 rows", rowLimit: 1000 },
          { label: "Complete configured scope", rowLimit: undefined }
        ], { title: "Preview execution scope", placeHolder: "Retains up to 5 passing and 5 failing examples per conditional rule. SQL samples are unordered; CSV samples use the first records." });
        if (!mode) return [{ suite: document.uri.toString(), spec: document.uri.toString(), member: memberId ?? "contract", status: "CANCELED", error: "Preview scope selection canceled." }];
        preview = { rowLimit: mode.rowLimit, exampleLimit: 5 };
      }
      if (!files.length && !sqlTargets.length) throw new Error("No targets configured. Choose a CSV or configure a SQL target.");
      contract = { ...contract, targets: files.map((_, index) => ({ path: String(index) })),
        sqlServer: sqlTargets.length ? { ...contract.sqlServer, table: undefined, targets: sqlTargets } : undefined };
      const labels = [...sqlTargets.map(sqlServerTargetLabel), ...files.map(file => file.label)];
      const retainedLimit = vscode.workspace.getConfiguration("csvContract").get<number>("maxRetainedIssues", 0);
      if (!Number.isSafeInteger(retainedLimit) || retainedLimit < 0) throw new Error("csvContract.maxRetainedIssues must be zero or a positive integer.");
      const maxIssues = retainedLimit === 0 ? Number.MAX_SAFE_INTEGER : retainedLimit;
      const lastProgress = new Map<number, number>();
      const reportProgress = (index: number | undefined, progress: ValidationProgress): void => {
        if (index === undefined) return;
        const now = Date.now();
        if (progress.phase === "reading" && now - (lastProgress.get(index) ?? 0) < 100) return;
        lastProgress.set(index, now);
        void panel.webview.postMessage({ type: "runTargetProgress", index, progress });
      };
      runNotice = `${draft.preview ? `${preview?.rowLimit ? "Sampled" : "Complete-scope"} preview: ${draft.preview}` : "Full validation"} · ${new Date().toISOString()}`;
      await panel.webview.postMessage({ type: "runTargets", targets: labels });
      await panel.webview.postMessage({ type: "runState", running: true, total: files.length + sqlTargets.length });
      try {
        const report = await runSuite({ id: document.uri.toString(), source: document.uri.toString(), isSuite: false,
          members: [{ id: memberId ?? "contract", source: document.uri.toString(), contract }] }, async (c, target, _source, index) => {
          if (!this.sqlServerRunner) throw new Error("SQL execution requires the desktop extension host.");
          return this.sqlServerRunner(c, target, signal, preview, progress => reportProgress(index, progress), maxIssues);
        }, false, async (c, source, target, index) => {
          const file = files[Number(target.path)];
          if (!preview && this.csvRunner) {
            const result = await this.csvRunner(c, source, file, signal, progress => reportProgress(index, progress), maxIssues);
            if (result) return result;
          }
          reportProgress(index, { phase: "reading" });
          const csv = await readTargetText(file);
          reportProgress(index, { phase: "validating", bytesRead: csv.length, totalBytes: csv.length });
          return validateCsv(c, csv, undefined, undefined, preview);
        }, {
          signal, parallelTargets: labels.length,
          onTargetStart: (_run, index) => { void panel.webview.postMessage({ type: "runTargetStart", index }); },
          onProgress: (run, index) => { void panel.webview.postMessage({ type: "runTargetComplete", index,
            status: run.status, rows: run.result?.rowCount, groups: run.result?.groupOutcomes, error: run.error,
            health: resultHealth(run.result, run.status, "graded") }); }
        });
        return report.runs.map((run, index) => ({ ...run, target: labels[index] ?? run.table ?? files[Number(run.target)]?.label ?? run.target }));
      } finally { await panel.webview.postMessage({ type: "runState", running: false }); }
    }, (runs, key) => { completedRuns++; stale = false; resultsSource = "run"; importedDefinitionFingerprint = undefined; importedResultsName = "";
      const completed = runs.map(r => ({ ...r, target: r.target ?? r.member }));
      if (partialRunKeys.delete(key)) {
        const replacements = new Map(completed.map(run => [run.target, run]));
        latestRuns = latestRuns.map(run => replacements.get(run.target) ?? run);
        for (const run of completed) if (!latestRuns.some(existing => existing.target === run.target)) latestRuns.push(run);
      } else latestRuns = completed;
      consecutiveErrors = runs.some(r => r.status === "ERROR") ? consecutiveErrors + 1 : 0;
      if (consecutiveErrors >= 3) { scheduler.pause(); runNotice += " · Live tests paused after three consecutive execution errors."; }
      void postState(); },
    error => { runNotice = `Execution error: ${errorDetails(error)}`; stale = true; void postState(); });
    const refreshRevision = (): void => {
      stale = latestRuns.length > 0;
      try { const contract = effective(read()); scheduler.change({ key: JSON.stringify([contract, manualTargets?.map(t => t.label), previewRule]), value: { contract, preview: previewRule, targets: manualTargets } }); }
      catch { scheduler.change(); }
    };

    const postState = async (runs?: TargetRun[]): Promise<void> => {
      if (runs) latestRuns = runs;
      if (this.context.extensionMode === vscode.ExtensionMode.Test) this.testStates.set(`${document.uri.toString()}#${memberId ?? ""}`, { runs: latestRuns, stale, live: scheduler.enabled, completedRuns });
      try {
        const contract = read();
        const savedTargets = configuredTargets(document.uri, contract);
        const activeTargets = manualTargets ?? savedTargets;
        const nextDependencies = [document.uri.toString(), ...(suiteContext ? [suiteContext.uri.toString()] : [])];
        const executable = await resolveExecutableContract(effective(contract), document.uri.toString(), vscodeSuiteIO);
        nextDependencies.push(...baselineReferences(contract).map(ref => vscodeSuiteIO.resolve(document.uri.toString(), ref)));
        nextDependencies.push(...executable.linkedTemplateProvenance.map(item => item.source));
        if (watchInputs) nextDependencies.push(...activeTargets.filter(t => typeof t.source !== "string").map(t => t.source.toString()));
        dependencies = new Set(nextDependencies);
        dependencyWatchers.set(dependencies);
        const effectiveValue = executable.contract;
        const sqlTargets = resolveSqlServerTargets(effectiveValue, false);
        const declaredSqlTargets = effectiveValue.sqlServer?.targets?.length ? effectiveValue.sqlServer.targets
          : effectiveValue.sqlServer?.schema && effectiveValue.sqlServer.table ? [{ ...effectiveValue.sqlServer, schema: effectiveValue.sqlServer.schema, table: effectiveValue.sqlServer.table }] : [];
        await panel.webview.postMessage({
          type: "state",
          stale, live: scheduler.enabled, watchInputs, runNotice, resultsSource, importedResultsName,
          resultColorMode: vscode.workspace.getConfiguration("csvContract").get<ResultColorMode>("resultColorMode", "binary"),
          documentVersion: document.version, dirty: document.isDirty,
          contract,
          linkedTemplateProvenance: executable.linkedTemplateProvenance,
          contractName: vscode.workspace.asRelativePath(document.uri, false) + (memberId ? ` / ${memberId} (inline; saved in suite)` : ""),
          targetNames: [...activeTargets.map((target) => target.label), ...sqlTargets.map(sqlServerTargetLabel)],
          connectionOverview: declaredSqlTargets.map((target, index) => {
            const own = (value: { connection?: string; integratedConnection?: unknown } | undefined) => value?.connection !== undefined || value?.integratedConnection !== undefined;
            const origin = own(contract.sqlServer?.targets?.[index]) ? "table override" : own(contract.sqlServer) ? "contract" : memberId || suiteContext ? "suite default" : "unconfigured";
            const connection = target.integratedConnection ? `${target.integratedConnection.server}/${target.integratedConnection.database} (Windows)` : target.connection || "unconfigured";
            return `${target.name ?? `${connection}:${target.schema}.${target.table}`} · ${origin}`;
          }),
          fileTargetCount: activeTargets.length,
          configuredTargetCount: (contract.targets?.length ?? 0) + declaredSqlTargets.length,
          usingConfiguredTargets: manualTargets === undefined && ((contract.targets?.length ?? 0) > 0 || declaredSqlTargets.length > 0),
          runs: latestRuns
        });
      } catch (error) {
        await panel.webview.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    };

    const documentSubscription = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() === document.uri.toString() || event.document.uri.toString() === suiteContext?.uri.toString()) { refreshRevision(); void postState(); }
    });
    const watcher = vscode.workspace.createFileSystemWatcher("**/*");
    const dependencyChange = (uri: vscode.Uri): void => {
      if (uri.toString() === document.uri.toString() || uri.toString() === suiteContext?.uri.toString()) return;
      try {
        const contract = read();
        const inputChanged = watchInputs && (manualTargets ?? configuredTargets(document.uri, contract)).some(t => typeof t.source !== "string" && t.source.toString() === uri.toString());
        if (inputChanged || dependencies.has(uri.toString())) { scheduler.change(); refreshRevision(); void postState(); }
      } catch { scheduler.change(); }
    };
    const dependencyWatchers = new DependencyWatchers(dependencyChange);
    const baselineEdit = vscode.workspace.onDidChangeTextDocument(e => dependencyChange(e.document.uri));
    const changed = watcher.onDidChange(dependencyChange), deleted = watcher.onDidDelete(dependencyChange), created = watcher.onDidCreate(dependencyChange);
    panel.onDidDispose(() => { documentSubscription.dispose(); baselineEdit.dispose(); changed.dispose(); deleted.dispose(); created.dispose(); watcher.dispose(); dependencyWatchers.dispose(); scheduler.dispose(); });
    const receive = async (message: any): Promise<void> => {
      try {
      if (message.type === "ready") {
        refreshRevision();
        await postState();
      } else if (message.type === "chooseCsv") {
        const uris = await pickFiles({ "CSV files": ["csv"] });
        if (!uris?.length) return;
        manualTargets = uris.map((uri) => ({ label: vscode.workspace.asRelativePath(uri, false), source: uri }));
        refreshRevision();
        await postState();
      } else if (message.type === "useConfiguredTargets") {
        manualTargets = undefined;
        refreshRevision();
        await postState();
      } else if (message.type === "setResultColorMode") {
        const mode: ResultColorMode = message.mode === "graded" ? "graded" : "binary";
        await vscode.workspace.getConfiguration("csvContract").update("resultColorMode", mode, vscode.ConfigurationTarget.Global);
        await postState();
      } else if (message.type === "addTargetFiles") {
        const uris = await pickFiles({ "CSV files": ["csv"] });
        if (!uris?.length) return;
        const contract = read();
        contract.targets ??= [];
        const existing = new Set(contract.targets.map((target) => target.path ?? target.url));
        for (const uri of uris) {
          const path = relativeTargetPath(document.uri, uri);
          if (!existing.has(path)) contract.targets.push({ path });
        }
        await write(contract);
      } else if (message.type === "addTargetUrl") {
        const url = await vscode.window.showInputBox({
          title: "Add CSV URL",
          prompt: "Enter an HTTP or HTTPS URL that returns CSV content.",
          placeHolder: "https://example.com/export.csv",
          validateInput: (value) => /^https?:\/\/\S+$/i.test(value) ? undefined : "Enter a valid HTTP or HTTPS URL."
        });
        if (!url) return;
        const contract = read();
        contract.targets ??= [];
        if (!contract.targets.some((target) => target.url === url)) contract.targets.push({ url });
        await write(contract);
      } else if (message.type === "openTargetInVsCode" || message.type === "openTargetExternally") {
        const contract = read();
        const configured = contract.targets?.[Number(message.index)];
        const target = configured ? resolveConfiguredTarget(document.uri, configured) : undefined;
        if (!target) {
          void vscode.window.showWarningMessage("That configured CSV target is no longer available.");
          return;
        }
        try {
          if (message.type === "openTargetInVsCode") await openTargetInVsCode(target);
          else await openTargetExternally(target);
        } catch (error) {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        }
      } else if (message.type === "openActiveTargetInVsCode" || message.type === "openActiveTargetExternally") {
        const contract = read();
        const targets = manualTargets ?? configuredTargets(document.uri, contract);
        const target = await selectTargetToOpen(targets);
        if (!target) return;
        try {
          if (message.type === "openActiveTargetInVsCode") await openTargetInVsCode(target);
          else await openTargetExternally(target);
        } catch (error) {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        }
      } else if (message.type === "exportIssues") {
        const retainedIssueCount = latestRuns.reduce((total, run) => total + (run.result?.issues.length ?? 0), 0);
        if (latestRuns.length === 0) {
          void vscode.window.showWarningMessage("Run the contract before exporting results.");
          return;
        }
        const format = await vscode.window.showQuickPick([
          { label: "HTML review report", description: "Human-readable offline report; aggregate-only evidence", extension: "validation-report.html" },
          { label: "Review package JSON", description: "Versioned, aggregate-only results for saved-run review", extension: "validation-review.json" },
          { label: "JSON", description: "Legacy detailed export; may contain sensitive source values", extension: "results.json" },
          { label: "CSV", description: "Detailed issue export; may contain sensitive source values", extension: "issues.csv" },
          { label: "Excel validation package", description: "Aggregate-only workbook; source row evidence is removed", extension: "validation-package.xlsx", excelMode: "aggregate-only" as const },
          { label: "Detailed Excel validation package", description: "Sensitive opt-in workbook; may contain source and joined values", extension: "validation-package.xlsx", excelMode: "detail" as const }
        ], { title: "Export validation results", placeHolder: "Choose a review report or detailed export" });
        if (!format) return;
        const contractFilename = document.uri.path.split("/").at(-1) ?? "contract.validation.yaml";
        const exportFilename = contractFilename.replace(/\.(?:csvtest|validation)\.ya?ml$/i, "") + `.${format.extension}`;
        const outputUri = await vscode.window.showSaveDialog({
          title: "Export validation results",
          defaultUri: document.uri.with({ path: document.uri.path.replace(/[^/]+$/, exportFilename) }),
          filters: format.extension.endsWith("json") ? { "JSON files": ["json"] } : format.extension.endsWith("html") ? { "HTML reports": ["html"] } : format.label === "CSV" ? { "CSV files": ["csv"] } : { "Excel workbooks": ["xlsx"] }
        });
        if (!outputUri) return;
        const isReview = format.label === "HTML review report" || format.label === "Review package JSON";
        const isExcel = "excelMode" in format;
        if (isExcel && !await confirmWorkbookEvidenceMode(format.excelMode!)) return;
        const exportRuns = isExcel || isReview ? latestRuns : filterResultRuns(latestRuns, String(message.filter ?? ""), message.selectedIssues);
        const exportContext = { filter: message.filter ?? "", selectedIssues: message.selectedIssues ?? [], stale, runNotice, totals: "original target scope; exported details may be selected or filtered" };
        const source = vscode.workspace.asRelativePath(document.uri, false);
        const toolVersion = String(vscode.extensions.getExtension("incursa.csv-contract-vsce")?.packageJSON.version ?? "unknown");
        const packageRuns = exportRuns.map(run => ({ ...run, workId: run.workId ?? `${source}::${run.target}`, evaluatedAt: run.evaluatedAt ?? run.result?.evaluatedAt,
          scope: run.scope ?? (stale ? "stale-definition" : run.result?.preview?.scope === "sample" ? "sample" : "complete"), spec: run.spec ?? source }));
        const selectedScope = isExcel || isReview ? "all" : JSON.stringify({ filter: message.filter ?? "", selectedIssues: [...(message.selectedIssues ?? [])].sort() });
        const completeDefinition = !stale && resultsSource !== "imported" && hasCompleteReviewDefinition(read());
        const definitionState = resultsSource === "imported" ? "imported" as const : stale ? "stale" as const : "current" as const;
        const definitionProvenance = packageDefinitionProvenance(definitionState,
          completeDefinition ? reviewDefinitionText(read()) : undefined, importedDefinitionFingerprint);
        const manifestOptions = { kind: "contract" as const, identity: source, ...definitionProvenance, toolVersion, selectedScope, sourceLabels: [source], evidenceMode: "detail" as const };
        const review = isReview ? createValidationReviewPackage({
          source,
          toolVersion,
          definitions: completeDefinition ? [{ source, text: reviewDefinitionText(read()) }] : [],
          ...(completeDefinition ? { definitionBindings: Object.fromEntries(exportRuns.map(run => [`${source}::${run.target}`, [source]])) } : {}),
          provenance: { definitionState: stale ? "changed-since-run" : resultsSource === "imported" ? "imported-results" : completeDefinition ? "current-at-export" : "dependency-snapshots-unavailable" },
          runs: exportRuns.map(run => ({ ...run, workId: run.workId ?? `${source}::${run.target}`, evaluatedAt: run.evaluatedAt ?? run.result?.evaluatedAt,
            scope: run.scope ?? (stale ? "stale-definition" : run.result?.preview?.scope === "sample" ? "sample" : "complete") }))
        }) : undefined;
        const content = review ? format.label === "HTML review report" ? renderValidationReportHtml(review) : JSON.stringify(review, null, 2) + "\n"
          : format.label === "JSON"
          ? JSON.stringify({ ...JSON.parse(validationRunExportJson(source, packageRuns, manifestOptions)), exportScope: exportContext }, null, 2)
          : format.label === "CSV" ? issueRunsToCsv(packageRuns, exportContext, manifestOptions)
          : undefined;
        if (isExcel) await exportValidationWorkbook(outputUri, packageRuns, {
          title: `${contractFilename} validation results`, testLabel: contractFilename, checkCatalog: () => contractCheckCatalog(read()),
          packageKind: "contract", packageIdentity: source, ...definitionProvenance, toolVersion, selectedScope, sourceLabels: [source]
        }, format.excelMode!);
        else await vscode.workspace.fs.writeFile(outputUri, new TextEncoder().encode(content!));
        const totalIssueCount = latestRuns.reduce((total, run) => total + (run.result?.issueCount ?? 0), 0);
        if (isExcel && format.excelMode === "aggregate-only") {
          void vscode.window.showInformationMessage(`Exported aggregate-only results for ${latestRuns.length.toLocaleString()} validation target${latestRuns.length === 1 ? "" : "s"}. Source row and joined-value evidence was removed.`);
        } else if (totalIssueCount > retainedIssueCount) {
          void vscode.window.showWarningMessage(
            `Exported ${retainedIssueCount.toLocaleString()} details for ${totalIssueCount.toLocaleString()} reported issue events. SQL aggregate rules summarize matching rows; a configured issue retention limit may also reduce details.`
          );
        } else {
          void vscode.window.showInformationMessage(`Exported results for ${latestRuns.length.toLocaleString()} validation target${latestRuns.length === 1 ? "" : "s"}.`);
        }
      } else if (message.type === "reviewResults") {
        const selected = await vscode.window.showOpenDialog({
          title: "Review validation results",
          canSelectMany: false,
          defaultUri: document.uri.with({ path: document.uri.path.replace(/[^/]+$/, "") }),
          filters: { "Validation results JSON": ["json"] }
        });
        if (!selected?.[0]) return;
        const savedText = new TextDecoder().decode(await vscode.workspace.fs.readFile(selected[0]));
        const savedValue: unknown = JSON.parse(savedText);
        const review = savedValue && typeof savedValue === "object" && "schema" in savedValue && savedValue.schema === VALIDATION_REVIEW_PACKAGE_SCHEMA
          ? parseValidationReviewPackage(savedText) : undefined;
        const legacy = review ? undefined : parseValidationRunExport(savedText);
        const imported = review ? { contract: review.source.reference, exportedAt: review.identity.createdAt, runs: review.targets } : legacy!;
        const expected = vscode.workspace.asRelativePath(document.uri, false).replaceAll("\\", "/");
        const declared = imported.contract.replaceAll("\\", "/");
        if (declared !== expected) {
          throw new Error(`These results belong to ${imported.contract}, not ${expected}. Use Open Saved Review Package to inspect a relocated package without attaching it to this contract.`);
        }
        latestRuns = imported.runs.map(run => ({ runId: run.runId, workId: run.workId, evaluatedAt: run.evaluatedAt, scope: run.scope,
          spec: "spec" in run ? run.spec : undefined,
          target: run.target, result: run.result, status: run.status, error: run.error }));
        resultsSource = "imported";
        if (review) {
          const fingerprints = [...new Set(review.targets.flatMap(target => target.definitionFingerprints))];
          importedDefinitionFingerprint = fingerprints.length === 1 ? fingerprints[0] : null;
        } else importedDefinitionFingerprint = legacy!.manifest.identity.definitionFingerprint;
        importedResultsName = selected[0].path.split("/").at(-1) ?? "results.json";
        stale = false;
        const exported = imported.exportedAt && Number.isFinite(Date.parse(imported.exportedAt))
          ? ` from ${new Date(imported.exportedAt).toLocaleString()}` : "";
        runNotice = `Loaded ${latestRuns.length.toLocaleString()} target result${latestRuns.length === 1 ? "" : "s"}${exported}.`;
        await postState();
      } else if (message.type === "rerunFailed") {
        const failed = new Set(latestRuns.filter(run => run.status === "FAIL" || run.status === "ERROR").map(run => run.target));
        if (!failed.size) {
          void vscode.window.showInformationMessage("There are no failed targets to rerun.");
          return;
        }
        const contract = effective(read());
        const files = (manualTargets ?? configuredTargets(document.uri, contract)).filter(target => failed.has(target.label));
        const sqlTargets = resolveSqlServerTargets(contract, false).filter(target => failed.has(sqlServerTargetLabel(target)));
        if (!files.length && !sqlTargets.length) throw new Error("The failed targets no longer match this contract. Run all tests to refresh the target list.");
        previewRule = undefined;
        const key = JSON.stringify([contract, files.map(target => target.label), sqlTargets.map(sqlServerTargetLabel), "failed", ++rerunRevision]);
        partialRunKeys.add(key);
        scheduler.change({ key, value: { contract, targets: files, sqlTargets } });
        scheduler.request();
      } else if (message.type === "run" || message.type === "preview") {
        previewRule = message.type === "preview" ? String(message.ruleId) : undefined;
        refreshRevision();
        scheduler.request();
      } else if (message.type === "live") {
        if (scheduler.enabled) scheduler.pause();
        else { previewRule = undefined; refreshRevision(); scheduler.enable(); }
        await postState();
      } else if (message.type === "cancel") {
        scheduler.cancel(); stale = true; await postState();
      } else if (message.type === "watchInputs") {
        watchInputs = !watchInputs; await postState();
      } else if (message.type === "createBaseline" || message.type === "reviewBaseline") {
        try { await editBaseline(document.uri, read, write, this.sqlSchemaReader, message.type === "reviewBaseline", effective); }
        catch (error) { void vscode.window.showErrorMessage(String(error)); }
      } else if (message.type === "updateContract") {
        if (message.documentVersion !== undefined && message.documentVersion !== document.version) { runNotice = "The document changed before this edit arrived. Review the current values and retry."; await postState(); return; }
        await write(message.contract as CsvContract);
      } else if (message.type === "editCsvTarget") {
        const contract = read();
        const index = Number(message.index);
        const target = contract.targets?.[index];
        if (!target) return;
        const isUrl = target.url !== undefined;
        const value = await vscode.window.showInputBox({ title: `Edit ${isUrl ? "CSV URL" : "CSV path"}`, value: target.url ?? target.path,
          prompt: isUrl ? "HTTP or HTTPS URL returning CSV content" : "Path relative to the contract, or an absolute path",
          validateInput: input => !input.trim() ? "A target is required." : isUrl && !/^https?:\/\/\S+$/i.test(input) ? "Enter an HTTP or HTTPS URL." : undefined });
        if (value === undefined) return;
        const enabled = target.enabled;
        contract.targets![index] = isUrl ? { url: value.trim(), ...(enabled !== undefined ? { enabled } : {}) } : { path: value.trim(), ...(enabled !== undefined ? { enabled } : {}) };
        await write(contract);
      } else if (message.type === "editSqlServerTarget") {
        const contract = read();
        const index = Number(message.index);
        const targets = contract.sqlServer?.targets;
        const target = targets?.[index] ?? (index === 0 && contract.sqlServer?.schema && contract.sqlServer.table ? {
          enabled: contract.sqlServer.enabled, name: undefined, connection: contract.sqlServer.connection,
          integratedConnection: contract.sqlServer.integratedConnection, schema: contract.sqlServer.schema, table: contract.sqlServer.table,
          objectType: contract.sqlServer.objectType, columnMap: contract.sqlServer.columnMap, scope: contract.sqlServer.scope
        } : undefined);
        if (!target) return;
        const choice = await vscode.window.showQuickPick([
          { label: "Target details", description: "Display name, schema, table, and object type", action: "details" },
          { label: "Connection", description: "Profile or Windows integrated settings", action: "connection" },
          { label: "Column mappings and scope", description: "Open the YAML at this target", action: "yaml" }
        ], { title: `Edit ${target.schema}.${target.table}` });
        if (!choice) return;
        if (choice.action === "connection") { await editSuiteConnection(document, undefined, true, memberId, index); return; }
        if (choice.action === "yaml") {
          const marker = target.name || target.table;
          const offset = document.getText().indexOf(marker, document.getText().indexOf("sqlServer"));
          const position = document.positionAt(Math.max(0, offset));
          await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, selection: new vscode.Range(position, position) });
          return;
        }
        const name = await vscode.window.showInputBox({ title: "Target display name (optional)", value: target.name ?? "", prompt: "Leave blank to display the connection and object name." });
        if (name === undefined) return;
        const schema = await vscode.window.showInputBox({ title: "SQL Server schema", value: target.schema, validateInput: value => value.trim() ? undefined : "Schema is required." });
        if (!schema) return;
        const table = await vscode.window.showInputBox({ title: "SQL Server table or view", value: target.table, validateInput: value => value.trim() ? undefined : "Table or view is required." });
        if (!table) return;
        const objectType = await vscode.window.showQuickPick(["table", "view"] as const, { title: "Object type", placeHolder: target.objectType ?? "table" });
        if (!objectType) return;
        if (targets) Object.assign(targets[index], { name: name.trim() || undefined, schema: schema.trim(), table: table.trim(), objectType });
        else Object.assign(contract.sqlServer!, { schema: schema.trim(), table: table.trim(), objectType });
        await write(contract);
      } else if (message.type === "jumpRule") {
        const offset = ruleOffset(document.getText(), String(message.ruleId), memberId);
        const position = offset === undefined ? undefined : document.positionAt(offset);
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, selection: position ? new vscode.Range(position, position) : undefined });
      } else if (message.type === "openYaml") {
        await vscode.commands.executeCommand("vscode.openWith", document.uri, "default");
      } else if (message.type === "generateSqlServerValidation") {
        const contract = (await resolveExecutableContract(effective(read()), document.uri.toString(), vscodeSuiteIO)).contract;
        const targets = resolveSqlServerTargets(contract, false);
        const chosen = await vscode.window.showQuickPick(targets.map(target => ({ label: sqlServerTargetLabel(target), target })), { title: "Generate SQL from current draft" });
        if (chosen) {
          const generated = generateSqlServerValidation(contractForTarget(contract, chosen.target.id), { target: chosen.target });
          await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: "sql", content: generated.sql }), { viewColumn: vscode.ViewColumn.Beside });
        }
      } else if (message.type === "editConnection") {
        await editSuiteConnection(document, undefined, true, memberId);
      } else if (message.type === "history") {
        if (stale) throw new Error("Run current definitions before saving or comparing history.");
        await manageHistory(this.context, `${document.uri.toString()}#${memberId ?? ""}`, latestRuns, JSON.stringify(read()), stale);
      } else if (message.type === "insertTemplate") {
        const source = await pickFile({ "Rule template": ["yaml", "yml", "json"] });
        if (!source) return;
        const template = parseTemplate(new TextDecoder().decode(await vscode.workspace.fs.readFile(source)));
        const parameters: Record<string, string> = {};
        for (const key of template.parameters ?? []) {
          const value = await vscode.window.showInputBox({ title: `${template.name}: ${key}`, prompt: "Literal substitution; leading zeros are preserved." });
          if (value === undefined) return;
          parameters[key] = value;
        }
        const mode = template.id && template.version
          ? await vscode.window.showQuickPick(["Link pinned template", "Insert independent rule copies"], {
              title: template.name,
              placeHolder: "Linked rules remain pinned and require an explicit reviewed update. Inserted copies remain independent."
            })
          : "Insert independent rule copies";
        if (!mode) return;
        const original = read();
        if (mode === "Link pinned template") {
          const id = await vscode.window.showInputBox({
            title: "Linked-template binding ID",
            value: template.id,
            validateInput: value => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !original.linkedTemplates?.some(binding => binding.id === value)
              ? undefined : "Use a unique ID containing letters, numbers, dots, underscores or hyphens."
          });
          if (!id) return;
          const ref = relativeTargetPath(document.uri, source);
          const provisional: LinkedTemplateUse = { id, ref, template: template.id!, version: template.version!, sha256: "0".repeat(64), parameters, snapshot: [] };
          const draft: CsvContract = { ...original, linkedTemplates: [...(original.linkedTemplates ?? []), provisional] };
          const proposal = await previewLinkedTemplateUpdate(draft, id, document.uri.toString(), vscodeSuiteIO);
          const preview = await vscode.workspace.openTextDocument({ language: "yaml", content: serializeContract({ version: 1, schema: original.schema, rules: proposal.proposedUse.snapshot }) });
          await vscode.window.showTextDocument(preview, { viewColumn: vscode.ViewColumn.Beside });
          const accepted = await vscode.window.showInformationMessage(
            `Link ${proposal.proposedUse.template}@${proposal.proposedUse.version} with ${proposal.proposedUse.snapshot.length} reviewed rule(s)?`,
            { modal: true, detail: `Source: ${proposal.referencedSource}\nSHA-256: ${proposal.proposedSha256}\nNo contract change occurs until you choose Link.` },
            "Link"
          );
          if (accepted !== "Link") return;
          if (JSON.stringify(read()) !== JSON.stringify(original)) throw new Error("Contract changed while reviewing the linked template.");
          const checked = await previewLinkedTemplateUpdate(draft, id, document.uri.toString(), vscodeSuiteIO);
          if (checked.proposedSha256 !== proposal.proposedSha256 || JSON.stringify(checked.proposedUse.snapshot) !== JSON.stringify(proposal.proposedUse.snapshot)) throw new Error("Template changed while reviewing; preview it again.");
          await write({ ...original, linkedTemplates: [...(original.linkedTemplates ?? []), proposal.proposedUse] });
          return;
        }
        const next = insertTemplate(original, template, parameters);
        const preview = await vscode.workspace.openTextDocument({ language: "yaml", content: serializeContract(next) });
        await vscode.window.showTextDocument(preview, { viewColumn: vscode.ViewColumn.Beside });
        if (await vscode.window.showInformationMessage("Insert these reviewed template rules?", { modal: true }, "Insert") !== "Insert") return;
        if (JSON.stringify(read()) !== JSON.stringify(original)) throw new Error("Contract changed while reviewing template.");
        await write(next);
      } else if (message.type === "updateLinkedTemplate") {
        const original = read();
        const uses = original.linkedTemplates ?? [];
        if (!uses.length) throw new Error("This contract has no linked templates.");
        const selected = uses.length === 1 ? uses[0] : (await vscode.window.showQuickPick(uses.map(use => ({
          label: use.id, description: `${use.template}@${use.version}`, detail: use.ref, use
        })), { title: "Preview linked-template update", placeHolder: "Choose the exact binding to review" }))?.use;
        if (!selected) return;
        const version = document.version;
        const proposal = await previewLinkedTemplateUpdate(original, selected.id, document.uri.toString(), vscodeSuiteIO);
        if (!proposal.changed) {
          void vscode.window.showInformationMessage(`Linked-template binding '${selected.id}' is already pinned to the current reviewed rules.`);
          return;
        }
        const before = await vscode.workspace.openTextDocument({ language: "yaml", content: serializeContract({ version: 1, schema: original.schema, rules: selected.snapshot }) });
        const after = await vscode.workspace.openTextDocument({ language: "yaml", content: serializeContract({ version: 1, schema: original.schema, rules: proposal.proposedUse.snapshot }) });
        await vscode.commands.executeCommand("vscode.diff", before.uri, after.uri, `Linked-template update: ${selected.id}`);
        const detail = [
          `Source: ${proposal.referencedSource}`,
          `Version: ${proposal.pinnedVersion} -> ${proposal.proposedVersion}`,
          `SHA-256: ${proposal.pinnedSha256} -> ${proposal.proposedSha256}`,
          `Rules: ${proposal.added.length} added, ${proposal.removed.length} removed, ${proposal.changedRules.length} changed, ${proposal.unchanged.length} unchanged`,
          `Added: ${proposal.added.map(item => item.id).join(", ") || "none"}`,
          `Removed: ${proposal.removed.map(item => item.id).join(", ") || "none"}`,
          `Changed: ${proposal.changedRules.map(item => item.id).join(", ") || "none"}`,
          "The contract is not changed until you choose Apply."
        ].join("\n");
        if (await vscode.window.showInformationMessage(`Apply the reviewed linked-template update for '${selected.id}'?`, { modal: true, detail }, "Apply") !== "Apply") return;
        if (document.version !== version || JSON.stringify(read()) !== JSON.stringify(original)) throw new Error("Contract changed during linked-template review; preview again.");
        const checked = await previewLinkedTemplateUpdate(original, selected.id, document.uri.toString(), vscodeSuiteIO);
        if (checked.proposedSha256 !== proposal.proposedSha256 || JSON.stringify(checked.proposedUse.snapshot) !== JSON.stringify(proposal.proposedUse.snapshot)) throw new Error("Template changed during linked-template review; preview again.");
        await write({ ...original, linkedTemplates: uses.map(use => use.id === selected.id ? proposal.proposedUse : use) });
      } else if (message.type === "preflight") {
        if (!this.sqlSchemaReader) throw new Error("SQL preflight requires the desktop extension host.");
        const contract = effective(read());
        const checks = await preflight(contract, this.sqlSchemaReader);
        runNotice = checks.map(c => `${c.status} · ${c.target}: ${c.message}`).join("\n") || "No SQL targets configured."; await postState();
      } else if (message.type === "configureSqlServerConnection") {
        await configureSqlServerConnection(this.context);
      } else if (message.type === "addSqlServerTarget") {
        await addSqlServerTarget(this.context, document.uri, this.sqlServerBrowser, { read, write });
      } else if (message.type === "importSqlServerSchema") {
        await importSqlServerSchema(document.uri, { read, write });
      }
      } catch (error) { runNotice = errorDetails(error); await postState(); void vscode.window.showErrorMessage(runNotice); }
    };
    panel.webview.onDidReceiveMessage(receive);
    if (this.context.extensionMode === vscode.ExtensionMode.Test) {
      const key = `${document.uri.toString()}#${memberId ?? ""}`;
      this.testActions.set(key, receive);
      panel.onDidDispose(() => { this.testActions.delete(key); this.testStates.delete(key); });
    }
  }

  private async replaceDocument(document: vscode.TextDocument, text: string): Promise<void> {
    const edit = new vscode.WorkspaceEdit();
    const last = document.lineAt(document.lineCount - 1);
    edit.replace(document.uri, new vscode.Range(new vscode.Position(0, 0), last.range.end), text);
    await vscode.workspace.applyEdit(edit);
  }

  private html(webview: vscode.Webview): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "dist", "web", "webview.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "dist", "web", "webview.css"));
    const nonce = String(Date.now());
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${style}">
  <title>Validation Workbench</title>
</head>
<body>
  <main id="app" aria-live="polite"></main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}

async function selectTargetToOpen(targets: ResolvedTarget[]): Promise<ResolvedTarget | undefined> {
  if (targets.length === 0) {
    void vscode.window.showWarningMessage("Select a test CSV or add a configured target first.");
    return undefined;
  }
  if (targets.length === 1) return targets[0];
  return (await vscode.window.showQuickPick(
    targets.map((target) => ({
      label: target.label,
      description: typeof target.source === "string" ? "URL" : "File",
      target
    })),
    {
      title: "Open test CSV",
      placeHolder: "Choose a test target"
    }
  ))?.target;
}
