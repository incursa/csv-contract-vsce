import { isAlias, parse, parseDocument, visit } from "yaml";
import { parseContract } from "./contract";
export { coverageDiagnostics } from "./coverage";

import type { ConditionalRule, CsvContract } from "./model";
import type { SuiteIO } from "./suite";

export interface LinkedTemplateUse {
  /** Stable identity for this binding inside the contract or parent template. */
  id: string;
  /** Relative local path. URLs and absolute paths are never accepted. */
  ref: string;
  /** Immutable identity declared by the referenced template. */
  template: string;
  /** Exact version declared by the referenced template. */
  version: string;
  /** Lowercase SHA-256 of the complete referenced file bytes. */
  sha256: string;
  parameters?: Record<string, string>;
  /** Reviewed, expanded executable rules for the pinned source and parameters. */
  snapshot: ConditionalRule[];
}

export interface RuleTemplate {
  templateVersion: 1;
  /** Required when the template is linked; optional for legacy copy-only templates. */
  id?: string;
  /** Required when the template is linked; optional for legacy copy-only templates. */
  version?: string;
  name: string;
  parameters?: string[];
  uses?: LinkedTemplateUse[];
  rules: ConditionalRule[];
}

export interface LinkedTemplateProvenance {
  bindingId: string;
  source: string;
  template: string;
  version: string;
  sha256: string;
  parameters: Record<string, string>;
  viaBindingId?: string;
}

export interface LinkedTemplateRuleChange {
  id: string;
  before?: ConditionalRule;
  after?: ConditionalRule;
}

export interface LinkedTemplateUpdatePreview {
  bindingId: string;
  referencedSource: string;
  pinnedSha256: string;
  proposedSha256: string;
  pinnedVersion: string;
  proposedVersion: string;
  changed: boolean;
  added: LinkedTemplateRuleChange[];
  removed: LinkedTemplateRuleChange[];
  changedRules: LinkedTemplateRuleChange[];
  unchanged: LinkedTemplateRuleChange[];
  proposedUse: LinkedTemplateUse;
  proposedProvenance: LinkedTemplateProvenance[];
}

/** Runtime-only, verified linked-template provenance. Never serialized. */
export const linkedTemplateProvenance = Symbol("validation-linked-template-provenance");

export function resolvedLinkedTemplateProvenance(contract: CsvContract): readonly LinkedTemplateProvenance[] {
  return (contract as CsvContract & { [linkedTemplateProvenance]?: LinkedTemplateProvenance[] })[linkedTemplateProvenance] ?? [];
}

export function parseTemplate(text: string): RuleTemplate {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length) throw new Error(`Invalid rule template YAML: ${document.errors.map(error => error.message).join("; ")}`);
  visit(document, (_, node) => {
    if (isAlias(node) || (node && typeof node === "object" && "anchor" in node && node.anchor)) throw new Error("Rule templates do not allow YAML anchors or aliases.");
  });
  const template = parse(text) as RuleTemplate;
  if (!template || template.templateVersion !== 1 || typeof template.name !== "string" || !Array.isArray(template.rules) || Object.keys(template).some(k => !["templateVersion", "id", "version", "name", "parameters", "uses", "rules"].includes(k))) throw new Error("Invalid rule template; expected templateVersion: 1, name, parameters and ordinary rules.");
  if (template.id !== undefined && (typeof template.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(template.id))) throw new Error("Invalid linked template identity.");
  if (template.version !== undefined && (typeof template.version !== "string" || !template.version.trim())) throw new Error("Invalid linked template version.");
  if (template.parameters && (!Array.isArray(template.parameters) || template.parameters.some(p => typeof p !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(p)))) throw new Error("Invalid template parameter names.");
  if (template.uses !== undefined && (!Array.isArray(template.uses) || !template.uses.length)) throw new Error("Linked template uses must be a non-empty array.");
  for (const use of template.uses ?? []) validateLinkedTemplateUse(use);
  return template;
}

export function expandTemplateRules(template: RuleTemplate, parameters: Record<string, string>): ConditionalRule[] {
  for (const p of template.parameters ?? []) if (parameters[p] === undefined) throw new Error(`Missing template parameter '${p}'.`);
  for (const p of Object.keys(parameters)) if (!(template.parameters ?? []).includes(p)) throw new Error(`Unknown template parameter '${p}'.`);
  const expand = (value: unknown): unknown => {
    if (typeof value === "string") return value.replace(/\$\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (_, key: string) => {
      if (parameters[key] === undefined) throw new Error(`Unknown template parameter '${key}'.`);
      return parameters[key];
    });
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
    return value;
  };
  return expand(template.rules) as ConditionalRule[];
}

export function insertTemplate(contract: CsvContract, template: RuleTemplate, parameters: Record<string, string>): CsvContract {
  const rules = expandTemplateRules(template, parameters);
  const ids = new Set([...(contract.rules ?? []), ...(contract.rowTests ?? []), ...(contract.groupRules ?? []), ...(contract.sqlServer?.conditionalRules ?? [])].map(r => r.id));
  for (const r of rules) { if (ids.has(r.id)) throw new Error(`Duplicate rule ID '${r.id}'; choose a distinct template ID parameter.`); ids.add(r.id); }
  return parseContract(JSON.stringify({ ...contract, rules: [...(contract.rules ?? []), ...rules] }));
}

function validateLocalTemplateRef(ref: string): void {
  if (typeof ref !== "string" || !ref.trim() || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(ref) || /^[/\\]/.test(ref) || /^[A-Za-z]:[/\\]/.test(ref)) {
    throw new Error(`Linked-template reference '${String(ref)}' must be a relative local path; URLs and absolute paths are not allowed.`);
  }
  if (ref.includes("\0")) throw new Error("Linked-template references cannot contain NUL bytes.");
}

function validateLinkedTemplateUse(use: LinkedTemplateUse): void {
  if (!use || typeof use !== "object" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(use.id)) throw new Error("Linked-template binding requires a stable id.");
  validateLocalTemplateRef(use.ref);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(use.template)) throw new Error(`Linked-template binding '${use.id}' requires a valid template identity.`);
  if (typeof use.version !== "string" || !use.version.trim()) throw new Error(`Linked-template binding '${use.id}' requires an exact version.`);
  if (!/^[a-fA-F0-9]{64}$/.test(use.sha256)) throw new Error(`Linked-template binding '${use.id}' requires a 64-character SHA-256 fingerprint.`);
  if (use.parameters !== undefined && (!use.parameters || typeof use.parameters !== "object" || Array.isArray(use.parameters) || Object.values(use.parameters).some(value => typeof value !== "string"))) throw new Error(`Linked-template binding '${use.id}' parameters must be strings.`);
  if (!Array.isArray(use.snapshot)) throw new Error(`Linked-template binding '${use.id}' requires a reviewed rule snapshot.`);
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("SHA-256 is unavailable in this runtime; linked templates cannot be verified.");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

interface ResolvedTemplate {
  rules: ConditionalRule[];
  provenance: LinkedTemplateProvenance[];
  read: { source: string; text: string; sha256: string; template: RuleTemplate };
}

async function readTemplate(source: string, io: SuiteIO): Promise<ResolvedTemplate["read"]> {
  if (!io.readBytes) throw new Error("Exact-byte reads are unavailable in this host; linked templates cannot be verified.");
  const canonicalSource = await io.canonical?.(source) ?? source;
  const bytes = await io.readBytes(source);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(`Linked template ${canonicalSource} is not valid UTF-8.`); }
  return { source: canonicalSource, text, sha256: await sha256Bytes(bytes), template: parseTemplate(text) };
}

async function resolveTemplateUse(containingSource: string, use: LinkedTemplateUse, io: SuiteIO, active: string[], allowRootUpdate = false): Promise<ResolvedTemplate> {
  validateLinkedTemplateUse(use);
  const requestedSource = io.resolve(containingSource, use.ref);
  const read = await readTemplate(requestedSource, io);
  const key = `${read.source}#${use.template}`;
  const cycleAt = active.indexOf(key);
  if (cycleAt >= 0) throw new Error(`Linked-template cycle detected: ${[...active.slice(cycleAt), key].join(" -> ")}.`);
  if (read.template.id !== use.template) throw new Error(`Linked-template identity mismatch for ${read.source}: expected ${use.template}, found ${read.template.id ?? "no linked identity"}.`);
  if (!allowRootUpdate && read.template.version !== use.version) throw new Error(`Linked-template version mismatch for ${read.source}: expected ${use.version}, found ${read.template.version ?? "no version"}.`);
  if (!allowRootUpdate && read.sha256 !== use.sha256.toLowerCase()) throw new Error(`Linked-template fingerprint mismatch for ${read.source}: expected ${use.sha256.toLowerCase()}, found ${read.sha256}.`);
  if (!read.template.version) throw new Error(`Linked template ${read.source} does not declare a version.`);
  const nestedRules: ConditionalRule[] = [];
  const provenance: LinkedTemplateProvenance[] = [];
  for (const child of read.template.uses ?? []) {
    const resolved = await resolveTemplateUse(read.source, child, io, [...active, key]);
    nestedRules.push(...resolved.rules);
    provenance.push(...resolved.provenance.map(item => ({ ...item, viaBindingId: child.id })));
  }
  const localRules = expandTemplateRules(read.template, use.parameters ?? {});
  const rules = [...nestedRules, ...localRules];
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) throw new Error(`Duplicate linked-template rule ID '${rule.id}' while resolving ${use.id}.`);
    ids.add(rule.id);
  }
  if (!allowRootUpdate && canonicalJson(use.snapshot) !== canonicalJson(rules)) throw new Error(`Linked-template snapshot mismatch for binding '${use.id}'; preview and explicitly apply the update.`);
  provenance.push({ bindingId: use.id, source: read.source, template: use.template, version: read.template.version, sha256: read.sha256, parameters: use.parameters ?? {} });
  return { rules, provenance, read };
}

function ruleDiff(before: ConditionalRule[], after: ConditionalRule[]): Pick<LinkedTemplateUpdatePreview, "added" | "removed" | "changedRules" | "unchanged"> {
  const left = new Map(before.map(rule => [rule.id, rule]));
  const right = new Map(after.map(rule => [rule.id, rule]));
  const added: LinkedTemplateRuleChange[] = [], removed: LinkedTemplateRuleChange[] = [], changedRules: LinkedTemplateRuleChange[] = [], unchanged: LinkedTemplateRuleChange[] = [];
  for (const id of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const oldRule = left.get(id), newRule = right.get(id);
    if (!oldRule) added.push({ id, after: newRule });
    else if (!newRule) removed.push({ id, before: oldRule });
    else if (canonicalJson(oldRule) !== canonicalJson(newRule)) changedRules.push({ id, before: oldRule, after: newRule });
    else unchanged.push({ id, before: oldRule, after: newRule });
  }
  return { added, removed, changedRules, unchanged };
}

export function linkedTemplateReferences(contract: CsvContract): string[] {
  return (contract.linkedTemplates ?? []).map(use => use.ref);
}

/** Verify and materialize pinned local templates into an executable contract. */
export async function resolveContractLinkedTemplates(contract: CsvContract, source: string, io: SuiteIO): Promise<{ contract: CsvContract; provenance: LinkedTemplateProvenance[] }> {
  const bindings = contract.linkedTemplates ?? [];
  if (!bindings.length) return { contract, provenance: [] };
  const bindingIds = new Set<string>();
  const rules: ConditionalRule[] = [];
  const provenance: LinkedTemplateProvenance[] = [];
  for (const binding of bindings) {
    if (bindingIds.has(binding.id)) throw new Error(`Duplicate linked-template binding id ${binding.id}.`);
    bindingIds.add(binding.id);
    const resolved = await resolveTemplateUse(source, binding, io, []);
    rules.push(...resolved.rules);
    provenance.push(...resolved.provenance);
  }
  const existingIds = new Set([...(contract.rules ?? []), ...(contract.rowTests ?? []), ...(contract.groupRules ?? []), ...(contract.sqlServer?.conditionalRules ?? [])].map(rule => rule.id));
  for (const rule of rules) {
    if (existingIds.has(rule.id)) throw new Error(`Duplicate linked-template rule ID '${rule.id}' in the effective contract.`);
    existingIds.add(rule.id);
  }
  const local = { ...contract };
  delete local.linkedTemplates;
  const resolved = parseContract(JSON.stringify({ ...local, rules: [...rules, ...(local.rules ?? [])] }));
  Object.defineProperty(resolved, linkedTemplateProvenance, { value: provenance, enumerable: false });
  return { contract: resolved, provenance };
}

/** Read-only update proposal. The caller must show the diff and explicitly persist proposedUse. */
export async function previewLinkedTemplateUpdate(contract: CsvContract, bindingId: string, source: string, io: SuiteIO): Promise<LinkedTemplateUpdatePreview> {
  const use = contract.linkedTemplates?.find(binding => binding.id === bindingId);
  if (!use) throw new Error(`Linked-template binding '${bindingId}' was not found.`);
  const resolved = await resolveTemplateUse(source, use, io, [], true);
  const proposedUse: LinkedTemplateUse = {
    ...use,
    version: resolved.read.template.version!,
    sha256: resolved.read.sha256,
    snapshot: structuredClone(resolved.rules)
  };
  return {
    bindingId,
    referencedSource: resolved.read.source,
    pinnedSha256: use.sha256.toLowerCase(), proposedSha256: resolved.read.sha256,
    pinnedVersion: use.version, proposedVersion: resolved.read.template.version!,
    changed: use.sha256.toLowerCase() !== resolved.read.sha256 || use.version !== resolved.read.template.version || canonicalJson(use.snapshot) !== canonicalJson(resolved.rules),
    ...ruleDiff(use.snapshot, resolved.rules), proposedUse, proposedProvenance: resolved.provenance
  };
}
