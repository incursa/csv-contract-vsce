# Validation runtime and host boundary

Validation Workbench keeps portable rule semantics in browser-safe core modules.
Hosts supply authorized data access and lifecycle services through injected
functions; they do not implement a second set of rule meanings.

## Responsibilities

The portable core owns definition parsing and resolution, normalization, rule
evaluation, status and completeness semantics, review-package creation and
parsing, redaction, and deterministic evidence identities.

The host owns target selection, workspace/file authorization, credentials,
source acquisition, progress and cancellation wiring, presentation, and export
destinations. A host executor returns data and acquisition evidence to the core;
it cannot silently turn an unavailable or canceled source into a pass.

The desktop extension injects SQL Server, CSV, cross-source, comparison, and
schema-reading capabilities into the shared activation path. The web extension
uses the same activation and portable modules without injecting Node or native
capabilities. Unsupported web-only targets remain visible as errors or
unassessed results rather than being omitted.

## Runtime matrix

| Capability | .NET runner | Node/desktop extension | VS Code web extension |
| --- | --- | --- | --- |
| IVL-compatible portable rule semantics | Tabular validation engine after reviewed integration | TypeScript portable core | Same TypeScript portable core |
| Local files | Host-authorized adapter | VS Code/Node host | `vscode.workspace.fs` only |
| SQL Server | Host credential and Tabular adapter | Injected native runner | Unsupported without a remote authorized provider |
| Cancellation | Tabular execution context | `AbortSignal` plus native cleanup | `AbortSignal`; stale results cannot publish |
| Saved review v1 | Compatibility facade | Browser-safe core | Browser-safe core, read-only report |
| UI and export | CLI/Avalonia host | VS Code/standalone host | VS Code web APIs and bounded browser exports |

The web implementation remains necessary: a web-only extension host cannot
start or depend on a local .NET process. Conformance is established by shared
fixtures and normalized results, not by delegating browser evaluation to a
desktop service.

## Thin runner sequence

1. The host resolves an explicitly selected target under its permission model.
2. It binds declared population, readable projection, input profile,
   acquisition/snapshot evidence, resource policy, and cancellation.
3. The portable compiler resolves rule prerequisites and selects the relevant
   engine implementation.
4. The engine returns normalized outcomes, independent coverage, exact counts,
   and bounded source-safe evidence.
5. The host renders or exports that result without reclassifying outcomes.

Saved reviews are source-safe snapshots. Opening or comparing them never opens
the original source or reruns validation. Aggregate-only remains the default;
detail inclusion is explicit and redacted.

## Integration constraints

- The existing extension name, publisher, commands, repository, URLs, and
  Marketplace update path remain unchanged.
- Browser bundles do not import Node built-ins, native modules, or a local .NET
  launcher.
- A future .NET runner adapter depends on the reviewed Tabular validation public
  API and package/repository decision. Until then, no unpublished cross-repo
  source reference is introduced.
- Cross-runtime parity compares versioned profiles and normalized fixtures.
  Host-specific dialogs, credentials, native cleanup, and presentation use
  separate host tests.

## Current TypeScript conformance limits

The shared TypeScript corpus adapter currently proves row-local raw-text
behavior only. It rejects fixtures that require rejected-row accounting or
verified ordering instead of ignoring those prerequisites. The incomplete
input case is backed by the validator's explicit sampled-preview result; it is
not evidence of a partially read external source.

Malformed numeric text is covered, but TypeScript numeric predicates use the
JavaScript number model and do not claim arbitrary-precision decimal parity.
Typed/paired acquisition, ordered and grouped rules, and cross-source or
baseline cases require separately modeled fixtures before the TypeScript or
browser profiles can claim them. Browser-host cancellation and resource-bound
claims likewise require a cancellable acquisition path; synchronous
in-memory CSV validation is not presented as that proof.

The version-two shared corpus is consumed byte-for-byte with its canonical
schema. The TypeScript Node profile currently executes 4 of 29 cases and
records 25 as explicitly not claimed. The real browser host executes 2 of 29
and records 27 as explicitly not claimed. Every non-executed disposition must
carry a reason, and the adapter rejects unconsumed fields on claimed rules.
