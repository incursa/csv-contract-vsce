import { parseContract } from "./contract";
import type { CsvContract } from "./model";
import type { GroupTest } from "./model";
import type { SuiteIO } from "./suite";
import { resolveContractRulePacks, rulePackGroupSource } from "./rule-packs";

export type GroupContractResolver = (contract: CsvContract, source: string, ancestors: string[], depth: number) => Promise<CsvContract>;

export async function resolveGroupContracts(contract: CsvContract, source: string, io: SuiteIO,
  ancestors: string[] = [], depth = 0, resolveChild?: GroupContractResolver): Promise<CsvContract> {
  if (!contract.groupTests?.length) return contract;
  if (depth > 4) throw new Error("Group contract nesting exceeds four levels.");
  const canonical = await io.canonical?.(source) ?? source;
  if (ancestors.includes(canonical)) throw new Error(`Group contract reference cycle: ${[...ancestors, canonical].join(" -> ")}`);
  const nextAncestors = [...ancestors, canonical];
  const groups: GroupTest[] = [];
  for (const group of contract.groupTests ?? []) {
    const packSource = (group as GroupTest & { [rulePackGroupSource]?: string })[rulePackGroupSource];
    const containingSource = packSource ?? source;
    const childSource = group.ref ? io.resolve(containingSource, group.ref) : containingSource;
    const child = group.ref ? parseContract(await io.read(childSource)) : group.contract!;
    if (child.targets?.length || child.sqlServer) throw new Error(`Child contract ${group.id} must inherit the parent target.`);
    const childAncestors = group.ref ? nextAncestors : ancestors;
    let resolved: CsvContract;
    if (resolveChild) resolved = await resolveChild(child, childSource, childAncestors, depth + 1);
    else {
      const packedChild = await resolveContractRulePacks(child, childSource, io);
      resolved = await resolveGroupContracts(packedChild.contract, childSource, io, childAncestors, depth + 1);
    }
    const copy = { ...group };
    if (group.ref) Object.defineProperty(copy, "resolvedContract", { value: resolved, enumerable: false });
    else copy.contract = resolved;
    Object.defineProperty(copy, "resolvedSource", { value: childSource, enumerable: false });
    groups.push(copy);
  }
  return { ...contract, groupTests: groups };
}
