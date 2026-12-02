import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import {
  previewLinkedTemplateUpdate,
  resolveContractLinkedTemplates,
  type LinkedTemplateUse
} from "../src/core/authoring";
import { parseContract, serializeContract, validateCsv } from "../src/core/contract";
import { resolveExecutableContract } from "../src/core/executable-contract";
import type { CsvContract } from "../src/core/model";
import { generateSqlServerValidation } from "../src/core/sql-server-generator";
import { loadSuite, type SuiteIO } from "../src/core/suite";
import { runCli } from "../src/cli";
import { combineSuite, fileSuiteIO, splitSuite } from "../src/node/suite-files";

const hash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const hashBytes = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const required = (linkedTemplates?: LinkedTemplateUse[]): CsvContract => ({
  version: 1,
  ...(linkedTemplates ? { linkedTemplates } : {}),
  schema: { columns: { Id: { presence: "required" }, Status: { presence: "required" } } }
});

function template(version = "1.0.0", rules: unknown[] = [{ id: "ready", expect: { column: "Status", operator: "equals", value: "${value}" } }]): string {
  return stringify({ templateVersion: 1, id: "status-policy", version, name: "Status policy", parameters: ["value"], rules });
}

function binding(text: string, snapshot: LinkedTemplateUse["snapshot"]): LinkedTemplateUse {
  return { id: "status", ref: "status.template.yaml", template: "status-policy", version: "1.0.0", sha256: hash(text), parameters: { value: "Ready" }, snapshot };
}

test("linked templates resolve the same deterministic contract through CLI and Workbench loaders", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-parity-"));
  const templateText = template();
  const use = binding(templateText, [{ id: "ready", expect: { column: "Status", operator: "equals", value: "Ready" } }]);
  const contract = required([use]);
  const source = join(root, "contract.validation.yaml");
  await Promise.all([
    writeFile(join(root, use.ref), templateText),
    writeFile(source, stringify(contract))
  ]);

  const loaded = await loadSuite(source, fileSuiteIO);
  assert.equal(loaded.members[0].error, undefined);
  assert.deepEqual(loaded.members[0].contract?.rules?.map(rule => rule.id), ["ready"]);
  assert.deepEqual(loaded.members[0].linkedTemplateProvenance?.map(item => [item.bindingId, item.template, item.version, item.sha256]),
    [["status", "status-policy", "1.0.0", hash(templateText)]]);
  assert.equal(validateCsv(loaded.members[0].contract!, "Id,Status\n1,Ready\n").valid, true);
  assert.equal(validateCsv(loaded.members[0].contract!, "Id,Status\n1,Held\n").valid, false);

  const memory = new Map<string, string>([[source, stringify(contract)], [join(root, use.ref), templateText]]);
  const io: SuiteIO = {
    read: async location => memory.get(location) ?? Promise.reject(new Error(`missing ${location}`)),
    readBytes: async location => new TextEncoder().encode(memory.get(location) ?? await Promise.reject(new Error(`missing ${location}`))),
    resolve: (containing, ref) => join(containing.slice(0, containing.lastIndexOf("\\") + 1) || root, ref),
    canonical: async location => process.platform === "win32" ? location.toLocaleLowerCase() : location
  };
  const workbench = await resolveContractLinkedTemplates(parseContract(memory.get(source)!), source, io);
  assert.deepEqual(workbench.contract, loaded.members[0].contract);
  assert.deepEqual(workbench.provenance, loaded.members[0].linkedTemplateProvenance);
  assert.equal(workbench.provenance[0].source,
    process.platform === "win32" ? join(root, use.ref).toLocaleLowerCase() : join(root, use.ref));
});

test("linked-template fingerprints cover exact BOM-bearing bytes and reject invalid UTF-8 in every loader", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-bytes-"));
  const plainText = template();
  const plainBytes = new TextEncoder().encode(plainText);
  const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...plainBytes]);
  assert.notEqual(hashBytes(plainBytes), hashBytes(bomBytes));
  const snapshot = [{ id: "ready", expect: { column: "Status", operator: "equals" as const, value: "Ready" } }];
  const source = join(root, "contract.validation.yaml");
  const templateSource = join(root, "status.template.yaml");
  const use: LinkedTemplateUse = { ...binding(plainText, snapshot), sha256: hashBytes(bomBytes) };
  const contractText = stringify(required([use]));
  await Promise.all([writeFile(templateSource, bomBytes), writeFile(source, contractText)]);

  const cli = await loadSuite(source, fileSuiteIO);
  assert.deepEqual(cli.members[0].contract?.rules?.map(rule => rule.id), ["ready"]);
  assert.equal(cli.members[0].linkedTemplateProvenance?.[0].sha256, hashBytes(bomBytes));

  const bytes = new Map<string, Uint8Array>([[source, new TextEncoder().encode(contractText)], [templateSource, bomBytes]]);
  const workbenchIO = (): SuiteIO => ({
    read: async location => new TextDecoder("utf-8", { fatal: true }).decode(bytes.get(location) ?? await Promise.reject(new Error(`missing ${location}`))),
    readBytes: async location => bytes.get(location) ?? await Promise.reject(new Error(`missing ${location}`)),
    resolve: (containing, ref) => join(containing.slice(0, containing.lastIndexOf("\\") + 1) || root, ref),
    canonical: async location => location.toLocaleLowerCase()
  });
  const directWorkbench = await resolveExecutableContract(parseContract(contractText), source, workbenchIO());
  const suiteWorkbench = await loadSuite(source, workbenchIO());
  assert.deepEqual(directWorkbench.contract, cli.members[0].contract);
  assert.deepEqual(suiteWorkbench.members[0].contract, cli.members[0].contract);
  assert.equal(directWorkbench.linkedTemplateProvenance[0].sha256, hashBytes(bomBytes));
  assert.equal(suiteWorkbench.members[0].linkedTemplateProvenance?.[0].sha256, hashBytes(bomBytes));

  const invalid = new Uint8Array([0xc3, 0x28]);
  bytes.set(templateSource, invalid);
  await writeFile(templateSource, invalid);
  const invalidUse = { ...use, sha256: hashBytes(invalid) };
  await assert.rejects(() => resolveExecutableContract(required([invalidUse]), source, workbenchIO()), /not valid UTF-8/);
  await assert.rejects(() => loadSuite(source, fileSuiteIO), /fingerprint mismatch|not valid UTF-8/);
});

test("linked-template previews recheck raw bytes so semantic-equivalent byte changes cannot pass TOCTOU checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-toctou-"));
  const source = join(root, "contract.validation.yaml");
  const templateSource = join(root, "status.template.yaml");
  const plainText = template();
  const plain = new TextEncoder().encode(plainText);
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);
  const use = binding(plainText, [{ id: "ready", expect: { column: "Status", operator: "equals", value: "Ready" } }]);
  await writeFile(templateSource, bom);
  const first = await previewLinkedTemplateUpdate(required([use]), "status", source, fileSuiteIO);
  assert.equal(first.proposedSha256, hashBytes(bom));
  assert.deepEqual(first.proposedUse.snapshot, use.snapshot);
  await writeFile(templateSource, plain);
  const rechecked = await previewLinkedTemplateUpdate(required([use]), "status", source, fileSuiteIO);
  assert.equal(rechecked.proposedSha256, hashBytes(plain));
  assert.notEqual(rechecked.proposedSha256, first.proposedSha256);
});

test("linked templates fail closed for missing, remote, changed, incompatible, unpinned and edited snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-closed-"));
  const templateText = template();
  const source = join(root, "contract.validation.yaml");
  const snapshot = [{ id: "ready", expect: { column: "Status", operator: "equals" as const, value: "Ready" } }];
  const use = binding(templateText, snapshot);
  await writeFile(join(root, use.ref), templateText);

  await assert.rejects(() => resolveContractLinkedTemplates(required([{ ...use, ref: "missing.template.yaml" }]), source, fileSuiteIO), /ENOENT|cannot find/i);
  await assert.rejects(() => resolveContractLinkedTemplates(required([{ ...use, ref: "https://example.invalid/template.yaml" }]), source, fileSuiteIO), /relative local path/);
  await assert.rejects(() => resolveContractLinkedTemplates(required([{ ...use, template: "other" }]), source, fileSuiteIO), /identity mismatch/);
  await assert.rejects(() => resolveContractLinkedTemplates(required([{ ...use, version: "0.9.0" }]), source, fileSuiteIO), /version mismatch/);
  await assert.rejects(() => resolveContractLinkedTemplates(required([{ ...use, sha256: "0".repeat(64) }]), source, fileSuiteIO), /fingerprint mismatch/);
  await assert.rejects(() => resolveContractLinkedTemplates(required([{ ...use, snapshot: [] }]), source, fileSuiteIO), /snapshot mismatch/);
  assert.throws(() => parseContract(stringify(required([{ ...use, sha256: "unpinned" }]))), /Invalid contract/);

  await writeFile(join(root, use.ref), template("1.0.1"));
  await assert.rejects(() => resolveContractLinkedTemplates(required([use]), source, fileSuiteIO), /version mismatch|fingerprint mismatch/);
});

test("CLI SQL generation and direct CSV or SQL execution use the same fully resolved linked rules", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-hosts-"));
  const templateText = template();
  const snapshot = [{ id: "ready", expect: { column: "Status", operator: "equals" as const, value: "Ready" } }];
  const contract: CsvContract = {
    ...required([binding(templateText, snapshot)]),
    sqlServer: { schema: "dbo", table: "Input" }
  };
  const source = join(root, "contract.validation.yaml");
  const output = join(root, "contract.validation.sql");
  await Promise.all([
    writeFile(join(root, "status.template.yaml"), templateText),
    writeFile(source, stringify(contract))
  ]);

  assert.equal(await runCli(["sql", "--spec", source, "--out", output]), 0);
  const generatedByCli = await readFile(output, "utf8");
  assert.match(generatedByCli, /ready/i);

  const executable = await resolveExecutableContract(contract, source, fileSuiteIO);
  const csvResult = validateCsv(executable.contract, "Id,Status\n1,Held\n");
  assert.equal(csvResult.valid, false);
  assert(csvResult.issues.some(issue => issue.testId === "ready"));
  const generatedDirectly = generateSqlServerValidation(executable.contract);
  assert(generatedDirectly.rules.some(rule => rule.id === "ready"));
  assert.throws(() => validateCsv(contract, "Id,Status\n1,Held\n"), {
    message: "Contract rule packs and linked templates must be resolved before validation, including nested group contracts."
  });
  assert.throws(() => generateSqlServerValidation(contract), {
    message: "Contract linked templates must be resolved before SQL generation."
  });
  const nestedRaw: CsvContract = {
    ...contract,
    linkedTemplates: undefined,
    groupTests: [{ id: "nested", groupBy: ["Id"], contract: required([binding(templateText, snapshot)]) }]
  };
  assert.throws(() => generateSqlServerValidation(nestedRaw), /linked templates must be resolved/i);

  const mismatched = { ...contract, linkedTemplates: [{ ...contract.linkedTemplates![0], sha256: "0".repeat(64) }] };
  await assert.rejects(() => resolveExecutableContract(mismatched, source, fileSuiteIO), /fingerprint mismatch/);
});

test("workspace-style loading resolves linked rules and group children recursively, failing closed on child references", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-groups-"));
  const templateText = template();
  const snapshot = [{ id: "ready", expect: { column: "Status", operator: "equals" as const, value: "Ready" } }];
  const child: CsvContract = required([{ ...binding(templateText, snapshot), ref: "status.template.yaml" }]);
  const parent: CsvContract = {
    version: 1,
    schema: { columns: { Id: { presence: "required" }, Status: { presence: "required" } } },
    groupTests: [{ id: "by-id", groupBy: ["Id"], ref: "child.validation.yaml" }]
  };
  const source = join(root, "parent.validation.yaml");
  const childSource = join(root, "child.validation.yaml");
  await Promise.all([
    writeFile(source, stringify(parent)),
    writeFile(childSource, stringify(child)),
    writeFile(join(root, "status.template.yaml"), templateText)
  ]);

  const loaded = await loadSuite(source, fileSuiteIO);
  assert.equal(loaded.members[0].error, undefined);
  assert.deepEqual(loaded.members[0].contract?.groupTests?.[0].resolvedContract?.rules?.map(rule => rule.id), ["ready"]);
  assert.equal(loaded.members[0].linkedTemplateProvenance?.[0].source,
    process.platform === "win32" ? join(root, "status.template.yaml").toLowerCase() : join(root, "status.template.yaml"));
  const result = validateCsv(loaded.members[0].contract!, "Id,Status\n1,Held\n");
  assert.equal(result.valid, false);
  assert(result.issues.some(issue => issue.testId === "by-id/ready"));

  await writeFile(childSource, stringify({ ...child, linkedTemplates: [{ ...child.linkedTemplates![0], ref: "missing.template.yaml" }] }));
  await assert.rejects(() => loadSuite(source, fileSuiteIO), /ENOENT|cannot find/i);
});

test("linked-template preview reports ordered add, remove and change evidence without mutating the binding", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-preview-"));
  const before = template("1.0.0", [
    { id: "remove", expect: { column: "Status", operator: "equals", value: "Old" } },
    { id: "change", expect: { column: "Status", operator: "equals", value: "Ready" } },
    { id: "keep", expect: { column: "Id", operator: "notBlank" } }
  ]);
  const use = binding(before, [
    { id: "remove", expect: { column: "Status", operator: "equals", value: "Old" } },
    { id: "change", expect: { column: "Status", operator: "equals", value: "Ready" } },
    { id: "keep", expect: { column: "Id", operator: "notBlank" } }
  ]);
  const contract = required([use]);
  const source = join(root, "contract.validation.yaml");
  const after = template("2.0.0", [
    { id: "keep", expect: { column: "Id", operator: "notBlank" } },
    { id: "change", expect: { column: "Status", operator: "equals", value: "Approved" } },
    { id: "add", expect: { column: "Status", operator: "notBlank" } }
  ]);
  await writeFile(join(root, use.ref), after);

  const preview = await previewLinkedTemplateUpdate(contract, "status", source, fileSuiteIO);
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.added.map(item => item.id), ["add"]);
  assert.deepEqual(preview.removed.map(item => item.id), ["remove"]);
  assert.deepEqual(preview.changedRules.map(item => item.id), ["change"]);
  assert.deepEqual(preview.unchanged.map(item => item.id), ["keep"]);
  assert.equal(preview.proposedVersion, "2.0.0");
  assert.equal(preview.proposedSha256, hash(after));
  assert.equal(use.version, "1.0.0");
  assert.equal(use.sha256, hash(before));
  assert.deepEqual(preview.proposedUse.snapshot.map(rule => rule.id), ["keep", "change", "add"]);

  const accepted = required([{ ...preview.proposedUse }]);
  const resolved = await resolveContractLinkedTemplates(accepted, source, fileSuiteIO);
  assert.deepEqual(resolved.contract.rules?.map(rule => rule.id), ["keep", "change", "add"]);
});

test("nested linked-template cycles are rejected before any rules can execute", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-cycle-"));
  const source = join(root, "contract.validation.yaml");
  const zero = "0".repeat(64);
  const aUse: LinkedTemplateUse = { id: "a", ref: "a.template.yaml", template: "a", version: "1", sha256: zero, snapshot: [] };
  const bUseFromA: LinkedTemplateUse = { id: "b", ref: "b.template.yaml", template: "b", version: "1", sha256: "", snapshot: [] };
  const aFromB: LinkedTemplateUse = { ...aUse, ref: "a.template.yaml", sha256: zero };
  const bText = stringify({ templateVersion: 1, id: "b", version: "1", name: "B", uses: [aFromB], rules: [] });
  bUseFromA.sha256 = hash(bText);
  const aText = stringify({ templateVersion: 1, id: "a", version: "1", name: "A", uses: [bUseFromA], rules: [] });
  await Promise.all([writeFile(join(root, "a.template.yaml"), aText), writeFile(join(root, "b.template.yaml"), bText)]);
  await assert.rejects(() => previewLinkedTemplateUpdate(required([aUse]), "a", source, fileSuiteIO), /cycle detected/);
});

test("legacy contracts and copy-only templates remain backward compatible", async () => {
  const contract = parseContract("version: 1\nschema:\n  columns:\n    Id: { presence: required }\n");
  assert.equal(contract.linkedTemplates, undefined);
  assert.equal(validateCsv(contract, "Id\n1\n").valid, true);
  const source = "memory/legacy.validation.yaml";
  const legacyIO: SuiteIO = {
    read: async location => location === source ? serializeContract(contract) : Promise.reject(new Error(`missing ${location}`)),
    resolve: (_containing, ref) => ref
  };
  const loaded = await loadSuite(source, legacyIO);
  assert.equal(loaded.members[0].error, undefined);
  assert.equal(validateCsv(loaded.members[0].contract!, "Id\n1\n").valid, true);
  const text = await readFile(join(process.cwd(), "docs", "VALIDATOR-WORKFLOWS.md"), "utf8");
  assert.match(text, /templateVersion: 1/);
});

test("linked-template bindings serialize and preserve effective semantics through suite combine and split", async () => {
  const root = await mkdtemp(join(tmpdir(), "linked-template-suite-"));
  const templateText = template();
  const use = binding(templateText, [{ id: "ready", expect: { column: "Status", operator: "equals", value: "Ready" } }]);
  const contract = required([use]);
  const contractPath = join(root, "member.validation.yaml");
  const suitePath = join(root, "source.validationsuite.yaml");
  const combinedPath = join(root, "combined", "portable.validationsuite.yaml");
  await mkdir(join(root, "combined"));
  await Promise.all([
    writeFile(join(root, use.ref), templateText),
    writeFile(contractPath, serializeContract(contract)),
    writeFile(suitePath, stringify({ suiteVersion: 1, id: "linked", members: [{ id: "member", ref: "./member.validation.yaml" }] }))
  ]);

  const reparsed = parseContract(serializeContract(contract));
  assert.deepEqual(reparsed.linkedTemplates, contract.linkedTemplates);
  await assert.rejects(() => combineSuite(suitePath, combinedPath), /linked template/);
  const combined = await combineSuite(suitePath, combinedPath, { allowExternal: true });
  assert.equal(combined.portable, false);
  assert(combined.dependencies.some(item => item.includes("linked template")));
  const combinedLoaded = await loadSuite(combinedPath, fileSuiteIO);
  assert.deepEqual(combinedLoaded.members[0].contract?.rules?.map(rule => rule.id), ["ready"]);

  const split = await splitSuite(combinedPath, join(root, "split"));
  const splitLoaded = await loadSuite(split.master, fileSuiteIO);
  assert.deepEqual(splitLoaded.members[0].contract?.rules?.map(rule => rule.id), ["ready"]);
  assert.equal(splitLoaded.members[0].linkedTemplateProvenance?.[0].sha256, hash(templateText));
});
