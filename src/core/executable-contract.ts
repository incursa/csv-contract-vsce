import { resolveContractLinkedTemplates, type LinkedTemplateProvenance } from "./authoring";
import { resolveGroupContracts } from "./group-contracts";
import type { CsvContract } from "./model";
import { resolveContractRulePacks, type RulePackProvenance } from "./rule-packs";
import type { SuiteIO } from "./suite";

export interface ResolvedExecutableContract {
  contract: CsvContract;
  linkedTemplateProvenance: LinkedTemplateProvenance[];
  rulePackProvenance: RulePackProvenance[];
}

/** Resolve every executable dependency, including dependencies of group children. */
export async function resolveExecutableContract(contract: CsvContract, source: string, io: SuiteIO): Promise<ResolvedExecutableContract> {
  const linkedTemplateProvenance: LinkedTemplateProvenance[] = [];
  const rulePackProvenance: RulePackProvenance[] = [];
  const resolve = async (current: CsvContract, currentSource: string, ancestors: string[] = [], depth = 0): Promise<CsvContract> => {
    const templates = await resolveContractLinkedTemplates(current, currentSource, io);
    linkedTemplateProvenance.push(...templates.provenance);
    const packs = await resolveContractRulePacks(templates.contract, currentSource, io);
    rulePackProvenance.push(...packs.provenance);
    return resolveGroupContracts(packs.contract, currentSource, io, ancestors, depth, resolve);
  };
  return { contract: await resolve(contract, source), linkedTemplateProvenance, rulePackProvenance };
}
