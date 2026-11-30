# Changelog

## Unreleased

## 0.28.0

- Added stable logical target selectors to checks and pinned rule-pack bindings. Omitted selectors continue to mean all targets.
- Added suite member SQL target replacement with `merge` and complete `replace` modes while preserving logical target IDs and target-specific rule behavior.
- CSV targets may now declare stable IDs. Contracts/rule packs remain `version: 1`; suites remain `suiteVersion: 1` because the new fields are additive.
- Added a versioned shared IVL corpus consumed unchanged by Node and the real VS Code browser host.
- Kept browser conformance profile-scoped and independent of a local .NET runtime; unsupported temporal, reconciliation, and acquisition profiles remain explicit.
- Preserved the existing Marketplace identity, commands, settings, saved-review contracts, and version-1 validation formats.

## 0.27.0

- Require an `asInvoker` Windows executable manifest and verify actual process elevation, integrity, and Administrators SID state during portable-runner packaging.
- Run file validation and reports with a standard user token, using current-user temporary files; never install drivers or request elevation. Windows-auth SQL still requires an already-provisioned compatible ODBC driver.
- Stream desktop, CLI, and standalone Excel exports to disk with cancellation and atomic publication; shard oversized sheets at Excel row and column limits.
- Default Excel exports to aggregate-only evidence. Detailed desktop/CLI exports require explicit opt-in; browser fallback serialization/downloads have memory caps.
- Preview local rule-pack pin updates, validate candidate dependencies, show truthful semantic comparisons, and apply only the reviewed hash without rewriting unrelated YAML.
- Preserve the existing extension identity and version-1 validation file formats.

## 0.26.0

- Add a portable Windows runner with a loopback-only UI, explicit target confirmation, cancellation, and the existing CLI engine.
- Add aggregate-first offline HTML reports and versioned, validated review packages with SHA-256 definition provenance and redaction.
- Open and compare saved review packages without re-querying sources; incomplete or incompatible comparisons remain indeterminate.
- Add bounded explicit check outcomes, optional importance weighting, and clearer Excel target/check matrices.
- Add suite environment target policies, per-member overrides, provenance, and stable run-work identities.
- Add pinned local rule packs, dependency explanations, and synthetic acceptance fixtures for complex rules.
- Extend SQL schema baselines with permission-aware foreign-key and filtered-index metadata.
- Add explicit, bounded cross-connection checks and improve CSV/SQL cancellation and resource cleanup.
- Retain version-1 validation definitions, legacy file-name compatibility, and the existing extension identity.

## 0.25.0

- Present the installed extension as Validation Workbench while preserving the existing extension ID, command IDs, settings, and file formats.
- Add first-class `*.validation.yaml` and `*.validationsuite.yaml` names alongside the fully supported `*.csvtest.yaml` and `*.csvsuite.yaml` compatibility names.
- Select groups for child-contract validation with composable filtered row-count and distinct-value-count conditions.
- Add a validation capability catalog and expand AI authoring guidance for choosing row, group, ordered, lifecycle, and suite test scopes.

## 0.24.0

- Reuse one logical suite member across identically named CSV or SQL targets with a suite `targetMatrix`.
- Expand each logical cross-check once per matrix entry while retaining the selected target and environment in run and generated-SQL identities.
- Rerun matrix-expanded failures through their original logical member dependencies without cloning contracts.

## 0.23.0

- Select cross-check rows with reusable prefilters, per-key ranking, postfilters, and unioned eligibility branches for both CSV and SQL Server participants.
- Require matches from additional suite members before a source row participates, enabling generic three-file or three-table validation without embedded client SQL.
- Normalize cross-check keys with portable trim, lowercase, and leading-zero removal operations.
- Allow aggregate-only cross-check evidence and bounded `forbidPrior` gaps for immediate ordered-event validation.

## 0.22.0

- Attach bounded primary-row snapshots to retained CSV and SQL findings and show them in an expandable **Row evidence** section.
- Include primary rows, related cross-source rows, aggregate context and evidence-limit markers in suite and test CSV/JSON exports.
- Retain both sides of CSV and SQL relationship/reconciliation failures when a joined row is available.
- Export a self-contained Excel validation package for a test or suite with a graded target overview, human-readable rule catalog, aggregate findings, and one consolidated bad-row matrix per target.
- Merge matching source rows across test files and qualify every matrix check by test file so repeated rule IDs remain distinct.

## 0.21.0

- Add generic suite-level `relationship` checks with deterministic ordered lookups and side-qualified predicates.
- Use the same relationship YAML for two CSV files or two SQL Server tables, while rejecting mixed and ambiguous source combinations explicitly.
- Support typed numeric and date comparisons without embedding client-specific SQL or schema assumptions.

## 0.20.6

- Open the suite progress screen immediately from the loaded suite snapshot instead of rereading every referenced contract before the run becomes visible.
- Coalesce live suite progress updates and synchronize once the progress webview is ready, so member and target bars update throughout long runs.
- Bound concurrent suite files to four by default, configurable with `csvContract.suiteParallelMembers`, while keeping remaining files visibly queued.

## 0.20.5

- Replace visible numeric health scores with **Clean**, **Limited impact**, **Moderate impact**, and **High impact** categories; keep the numeric heuristic in hover details.
- Use the existing target progress bar for the completed health color instead of adding a second result bar.

## 0.20.4

- Show the 0–100 health score and color spectrum on completed target cards in the contract run progress screen when **Gradient** result colors are selected.
- Keep builds reliable when a running VS Code extension host has the packaged Windows integrated SQL driver open.

## 0.20.3

- Put the result color selector directly in the visible results header and use the clearer **Red / green** and **Gradient** labels.
- Package the complete Windows integrated SQL driver metadata so saved integrated-authentication profiles resolve `msnodesqlv8` correctly after installation.

## 0.20.2

- Keep CSV and SQL Server targets configured while disabling them from execution, with compact Workbench actions to enable, disable, edit, open, or remove each target.
- Optionally grade result colors on a 0–100 health scale across contracts, suites, and workspace reports while preserving exact PASS/FAIL semantics and a distinct perfect-green state.

## 0.20.1

- Rerun only failed targets from a contract run and only failed test files from a suite run while retaining successful results.
- Start independent suite member files concurrently by default, then evaluate cross-file checks after their inputs finish.

## 0.20.0

- Add aggregate-only `rowReconciliation` suite checks for missing source-to-output keys, exact blank replacement, and preservation of nonblank values.
- Give suite runs a dedicated live progress screen with an overall rollup, one progress bar per test file, and compact per-target reading and validation progress.
- Align the suite Workbench with the single-contract interface by using a compact header, condensed member cards, and a secondary tools menu.

## 0.19.2

- Run saved comparison setups against large local CSV files in VS Code desktop using the exact spill-to-disk comparison path instead of applying the browser host's 20 MiB and 250,000-row limits.
- Stream mapped columns and supported conversions into temporary normalized data while preserving renamed columns, blank values, duplicate-key protection, and automatic cleanup.

## 0.19.1

- Let row, conditional, grouped, and SQL conditional rules declare a user-facing result title and failure message while retaining the generated validator diagnostic.
- Make result navigation explicit with **View YAML definition**, move execution counts into a collapsible summary, and give the findings list a clear heading.

## 0.19.0

- Load a `incursa.csv-contract-results/v1` JSON export into its matching contract Workbench for historical, read-only review.
- Replace the dense failure table with readable finding cards that emphasize the message, location, group values, and expected-versus-actual comparison while keeping technical codes available on demand.

## 0.18.3

- Read values only for columns named by grouped child contracts while retaining the full target header list for schema and column-count checks. Continue ordering by the configured locator.

## 0.18.2

- Transfer ordinary grouped SQL fields as bounded strings instead of treating every column as a large-value field. Keep unbounded and unfamiliar types on the existing projection path.

## 0.18.1

- Reduce temporary sorting work for moderate grouped targets by retaining more rows in memory within a size limit and caching group sort keys.
- Show SQL time to first row and streaming throughput in the run view to distinguish server startup from row transfer and local processing.

## 0.18.0

- Add a run-focused Workbench view with live per-target reading, row and grouped-validation progress. Show determinate progress after a target's row count is known.
- Execute independent Workbench targets concurrently while preserving report order, cancellation and cross-check timing. Forward SQL progress through isolated Windows workers.
- Keep all available Workbench issue details for export by default, with a configurable retention cap. Limit the on-screen results table to 500 matching details.
- Accept empty SQL streams and report duplicate or invalid ordered keys through child rules instead of rejecting the entire target read.

## 0.17.1

- Stream grouped and ordered SQL rows without repeated offset queries. Keep small child groups in memory and spill larger groups to disk.
- Compare scoped SQL columns in their configured type so indexed scope filters can be used.
- Organize Workbench tools into a collapsible menu and give conditional and group rules clearer, responsive editors.

## 0.17.0

- Add direct ordered row relations for required or forbidden prior records and required next records with bounded gaps and optional intervening-row criteria.
- Let ordered rules use relations without event mappings while retaining state transitions for full sequences. Report tied or invalid sort keys with default checks when custom messages are omitted.
- Resolve relative date predicates inside child contracts and ordered relations at run start.
- Document generic per-group counts and ordering, and verify CSV, in-memory, and mocked SQL Server results.

## 0.16.0

- Apply inline or referenced child contracts to groups selected from a CSV file or SQL Server table or view, including a whole-input group.
- Add typed ordered rules for duplicate and invalid sort keys, event mappings, state transitions, cardinality, final states, adjacency, and date relations.
- Sort large CSV groups on temporary disk, read SQL targets in bounded pages through the existing session, and report grouped findings with source rows and bounded samples.
- Show group outcomes and related row positions in normal results JSON and the Workbench. Reject standalone SQL generation when it would omit grouped or ordered rules.
- Preserve existing version-1 contracts and suites; add generic CSV and mocked SQL regression coverage. Live database validation remains pending.

## 0.15.3

- Save reusable comparison setups from results and reopen them with CSV Contract: Load Comparison Setup.
- Share versioned setup JSON with SSMS Database Tools 0.27.5 for keyed CSV comparisons, renamed columns, exclusions and supported typed conversions.
- Preserve relative source paths and original rules; require an explicit run after load. Unsupported SQL sources/conversions and SSMS-incompatible legacy options are reported explicitly.
- Add shared cross-application fixtures and preserve blank rows in portable comparison mode without changing legacy comparison behavior.

## 0.15.2

- Run Windows-integrated SQL operations in short-lived workers and await process exit to release native ODBC pools; force-stop canceled workers after a five-second cleanup grace period.
- Close and await desktop SQL connections after every target, preview, cross-table check, schema capture and object browser operation instead of retaining extension-wide pools.
- Clean up failed connection attempts, await every pool close, and surface cleanup errors instead of reporting successful completion.
- Explicitly disable implicit transactions in SQL validation and metadata batches. Add mocked lifecycle regressions for success, assertion failure, errors, cancellation and failed connection setup.

## 0.15.0

- Add visual nested branch creation, removal, grouping and reordering, plus condition selector controls in the shared contract editor.
- Add typed literal/case policies, relative UTC date bounds with recorded evaluation time, decimal precision and composite uniqueness null/duplicate policies across execution engines.
- Add sampled or complete CSV/SQL previews with bounded passing/failing examples and an explicit incomplete SAMPLED status.
- Add per-issue selection/export parity and CSV run metadata while preserving complete aggregate counts and rejecting stale selections.
- Add SQL-target baseline overrides, dependency rebasing/watching, collation and unique-key metadata, and conservative drift impact classification.
- Add independently parameterized scoped cross-table checks and stable-rule aggregate history comparisons without retaining source values.
- Extend regression, mocked SQL, rendered UI and actual VS Code host coverage. Remote database verification is not performed.

## 0.14.0

- Share the visual contract editor across standalone, referenced and inline suite members, preserving YAML nodes and supporting nested predicate edits.
- Add versioned CSV, SQL and manual schema baselines, sidecar dependencies, severity policies, drift review and explicit selective acceptance.
- Add validation presets, ISO date comparisons and executable full-scope conditional, row and group previews with real rule outcomes.
- Add opt-in debounced live tests, dependency watching, cancellation, stale-result protection, selected reruns and incomplete-work statuses.
- Add connection provenance, reviewed bulk editing, shared metadata preflight, searchable result grids, rule navigation, local history retention, parameterized templates and coverage diagnostics.
- Add same-connection foreign-key, population and decimal-total cross-table checks, plus bounded SQL timeouts and opt-in transient retries.
- Preserve SQL-only McKee combine/split semantics through offline acceptance; add mocked SQL, scheduler, rendered CSP and actual VS Code host regression tests. No remote database verification was performed.
- Document the remaining roadmap work explicitly, including relative/typed preset semantics, preview examples/sampling, per-issue export selection and scoped cross-table checks.

## 0.13.2

- Preserve structured SQL/ODBC execution error messages and diagnostic fields instead of displaying `[object Object]`.
- Add suite default and per-member/table connection editing, plus access to secret-backed profile configuration.
- Add CSV error export and JSON suite result export, including execution errors, member/table/rule identity and truncation indicators. Expand assertion details by default.
- Cover structured errors, connection scope preservation and the new Workbench actions with regression tests.

## 0.13.1

- Fixed suite files opening as plain YAML: registered both suite suffixes with the default Workbench editor and removed the text-editor redirect.
- Added a Suite Workbench with searchable members, schema/rule inspection, execution results, SQL generation, and referenced/inline editing links. Opening a suite never executes tests.
- Added rendered-control tests and real VS Code web-host checks for automatic suite editor selection.

## 0.13.0

- Added referenced and portable inline compound suites with independent member schemas, rules and SQL targets.
- Added lossless-semantic combine/split tooling, dependency reporting, safe output handling and explicit connection precedence.
- Added suite execution reports, collect-all/fail-fast behavior and complete isolated SQL batch generation.
- Integrated suites into YAML validation, Workspace Tests, Run Contract and existing reports.
- Treat missing SQL rule summaries as execution errors. Verified 23 local McKee contracts offline (1,303 equivalent generated checks); no database connection.

## 0.12.0

- Added self-contained Windows integrated authentication through the native `msnodesqlv8` driver.
- Added non-secret `integratedConnection` contract targets containing only the server, database, and ODBC connection options, so users can run database contracts without configuring a named profile.
- Preserved secret-backed connection profiles for SQL Server logins and custom connection strings.

## 0.11.0

- Added a Workbench **Add table or view** flow that browses objects from secret-backed SQL Server connection profiles and saves the selected target in contract YAML.
- Added table- and view-specific column mappings so canonical contract column names can validate differently named SQL Server columns without changing CSV behavior or report labels.
- Added conservative mapping suggestions for exact, case-insensitive, and standardized names such as `CustomerId` and `customer_id`, with unmatched and ambiguous names called out for review.
- Added SQL Server view discovery and validation while keeping database access read-only and preserving multiple connections and targets per contract.

## 0.10.0

- Added direct, read-only SQL Server table validation with the same `ValidationResult` and workspace report used for CSV targets.
- Added secret-backed VS Code connection profiles and environment-backed CLI profiles so credentials never need to appear in contract YAML.
- Added multiple SQL Server table and connection targets per contract.
- Added server-side translation for shared conditional rules, row counts, row tests, grouped completeness, and the existing column and uniqueness rules.
- Added exact client-side fallback for JavaScript regex semantics while keeping all database access read-only.
- Added the `dbtest` CLI command with repeated contracts, scoped parameter binding, JSON output, and CI-friendly exit codes.

## 0.9.0

- Added generic conditional CSV rules with nested predicates, cross-column checks, string matching, numeric comparisons, and error/warning severity.
- Added exact declared header ordering for fixed-layout receiving systems.
- Added cross-row group completeness rules with exact required values or required name fragments.
- Kept group validation order-independent and bounded-memory by spilling normalized group observations to hash-partitioned temporary files and reducing them after EOF.
- Added error and warning counts across CLI, Workbench, workspace reports, and JSON results.

## 0.8.0

- Added offline SQL Server table-schema import with a preview and explicit confirmation before contract changes.
- Added support for ordinary `CREATE TABLE` scripts, Database Tracking canonical `*.structure.json` models, and compact Database Knowledge snapshots.
- Added non-destructive merge behavior that preserves reviewed descriptions, allowed values, regexes, identities, conditional rules, scope, and manually chosen constraint values.
- Added imported SQL type, nullability, length, precision, scale, identity, computed-column, ordinal, table, and schema metadata to the YAML contract.
- Added safe creation of a new contract or update of an existing one from the Command Palette, visual Workbench, and bundled CLI.
- Kept identity and computed columns optional for CSV validation and avoided inferring a CSV identity from a generated identity primary key.

## 0.7.0

- Added deterministic, read-only SQL Server staging validation generation from reviewed CSV contracts.
- Translated null, length, allowed-value, uniqueness, and composite-identity constraints into failure counts and bounded diagnostic rows.
- Added SQL-only conditional rules for finite value sets, null and blank checks, column comparisons, and nested `all`/`any` logic.
- Added an optional required load/batch scope parameter without persisting the parameter value in the contract.
- Added Command Palette, visual Workbench, and bundled CLI entry points plus a documented staging contract example.
- Added strict SQL identifier/literal quoting, an allowlist for scope parameter types, and explicit warnings for non-equivalent regex and CSV row-test semantics.
- Fixed the release PowerShell harness so later web tests and VSIX packaging cannot be skipped, and verified it under Windows PowerShell 5.1 and PowerShell 7.

## 0.6.0

- Added canonical pure-TypeScript full-row multiset and explicit keyed semantic comparison.
- Added duplicate-key detection without arbitrary pairing, schema summaries, and counts for added, removed, changed, unchanged, and duplicate rows.
- Added opt-in ignored columns, trimming, invariant case folding, blank/null equivalence, date normalization, and exact decimal normalization without business-key inference.
- Added bounded redacted diagnostics plus deterministic JSON, CSV, Markdown, schema, difference, and normalized evidence files.
- Added a responsive aggregate comparison result view and native VS Code normalized diff action.
- Added browser-host comparison through `vscode.workspace.fs` with explicit 20 MiB and 250,000-row portable limits.
- Added a separate Node desktop entry with exact 128-partition spill-to-disk comparison for large local files.
- Added PowerShell parity fixtures, spill tests, and a real headless VS Code web-extension-host workflow test.

## 0.5.0

- Added a dedicated workspace test report that opens automatically after selected contracts finish.
- Added aggregate contract, target, run, pass, failure, and duration metrics for the complete batch.
- Added expandable per-run results with rows, columns, test counts, durations, and full diagnostics.
- Changed successful and failed run nodes in the Activity Bar to open their result in the report instead of reopening the YAML Workbench.
- Made the **Last run** tree node reopen the complete report while contract nodes continue to open the editor.

## 0.4.1

- Added an immediate spinner and disabled state to the Workbench **Run tests** button.
- Added live per-target progress so long-running validations show which CSV is currently being tested.
- Ensured the running indicator clears after successful runs, validation errors, and missing-target warnings.

## 0.4.0

- Added **Open in VS Code** and **Open externally** actions for every configured CSV target in the Workbench.
- Added expandable target nodes with the same actions to the Workspace Tests Activity Bar view.
- Opened local files with the registered desktop application and remote URLs in the browser when using the external action.
- Opened URL targets as read-only CSV documents inside VS Code without requiring a local download.
- Moved the latest test results directly below the summary metrics so failures remain visible above long column lists.
- Improved responsive wrapping for target controls, results, and row/cell test editing at narrower editor widths.

## 0.3.0

- Added a native CSV Contract Activity Bar view that discovers contract files across every workspace folder.
- Added persistent checkboxes for selecting several contracts and a **Run Selected** workspace action.
- Grouped selected contracts by resolved target so shared CSV files are loaded once per workspace run.
- Added consolidated pass/fail reporting in the tree and CSV Contract output channel, including expandable diagnostics.
- Reported invalid contracts, missing configured targets, inaccessible files, and failed URL downloads alongside validation failures.
- Added installed-extension PowerShell usage to the end of the Marketplace README.

## 0.2.1

- Preserved an absolute Windows target path when a generated contract and its source CSV are on different drives.

## 0.2.0

- Added optional contract-level CSV targets using relative or absolute file paths and HTTP/HTTPS URLs.
- Added Workbench controls for saving multiple file paths or URLs, temporarily overriding them, and reviewing per-target results.
- Added automatic multi-file execution to the Command Palette, Node CLI, and PowerShell wrapper.
- Grouped contracts that reference the same CSV so compatible validations still share a streaming pass.
- Downloaded remote CSV targets incrementally to isolated temporary disk for bounded-memory batch validation.
- Updated contract generation to save the source CSV as a portable relative target.
- Added separate desktop and browser extension bundles so normal remote URLs are not constrained by browser CORS in VS Code desktop.

## 0.1.5

- Renamed the Workbench CSV picker to **Select test CSV** to make clear that selecting a validation target does not replace the existing contract or its tests.
- Updated the Marketplace instructions and screenshots to match the clearer workflow.

## 0.1.4

- Replaced low-contrast presence badges with readable required and optional labels.
- Added a bounded, sticky-header column scroller that preserves position for contracts with hundreds of columns.
- Kept the column inspector top aligned beside large column lists.
- Added complete visual editing for row selectors, match counts, and exact cell expectations.
- Added browser coverage for a 202-column contract, row/cell editing, and responsive overflow.

## 0.1.3

- Refined and enlarged the table-and-check mark for cleaner balance and stronger small-size legibility.
- Added deliberate negative space between the CSV grid and validation check across Marketplace, banner, wordmark, monochrome, and compact assets.
- Documented the approved refinement in the CSV Contract Figma design file and verified it at 256, 64, 32, and 16 pixels.

## 0.1.2

- Reworked the Marketplace overview around end-user workflows and validation capabilities.
- Added current workbench screenshots for column-rule authoring and validation-result review.
- Removed repository build, test, publishing, benchmark, and one-off batch details from the Marketplace README.

## 0.1.1

- Added the CSV table-and-check product mark in Marketplace, wordmark, README banner, monochrome, and compact icon variants.
- Added deterministic brand-asset rendering and verification scripts.
- Added separate Incursa brand asset and trademark terms.

## 0.1.0

- Added the visual CSV Contract Workbench custom editor.
- Added YAML JSON Schema IntelliSense.
- Added shared column, row, and cell validation.
- Added a single-pass streaming Node CLI and PowerShell validator with multiple-contract support, bounded diagnostics, progress reporting, and exact disk-backed uniqueness.
- Added a PowerShell contract-outline generator with safe overwrite handling and optional sample-bounded constraint inference.
- Added comprehensive positive and negative CSV fixtures, PowerShell 7 and Windows PowerShell 5.1 coverage, and large-file performance tooling.
- Added an AI-agent contract-authoring guide and reusable prompt.
- Added browser smoke tests, VSIX packaging, CI, and release automation.
