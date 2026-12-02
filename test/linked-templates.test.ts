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
import type { CsvContract } from "../src/core/model";
import { loadSuite, type SuiteIO } from "../src/core/suite";
import { combineSuite, fileSuiteIO, splitSuite } from "../src/node/suite-files";

const hash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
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
    resolve: (containing, ref) => join(containing.slice(0, containing.lastIndexOf("\\") + 1) || root, ref),
    canonical: async location => location.toLocaleLowerCase()
  };
  const workbench = await resolveContractLinkedTemplates(parseContract(memory.get(source)!), source, io);
  assert.deepEqual(workbench.contract, loaded.members[0].contract);
  assert.deepEqual(workbench.provenance, loaded.members[0].linkedTemplateProvenance);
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
