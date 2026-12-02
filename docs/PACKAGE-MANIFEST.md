# Validation package manifest

Completed-run JSON, CSV, and Excel exports carry the
`incursa.validation-package-manifest/v1` provenance model. The numeric package
schema version is `1`. Importers must reject unknown schema versions rather
than guessing how to interpret them.

The manifest identifies the Validation Workbench version, contract or suite,
effective-definition fingerprint, completed run, selected scope, source
labels, stable targets, evidence-retention counts, sampling or truncation, and
fixed completeness notices. Excel presents the same fields on its reviewer-facing
**Read Me** sheet. CSV appends one manifest value for every named manifest
column after the existing completed-run metadata columns.

Definition and package identities are deterministic. A repeated export of the
same completed run retains its ordering, run identity, target identities, and
fingerprint; export timestamps outside the manifest may vary. A definition
fingerprint is a content identity, not an authenticity signature.

The definition fingerprint is `null` when the completed run did not retain an
authoritative definition snapshot or fingerprint. This includes legacy imports
without provenance and stale results after an editor definition changes. A
preserved run-time definition snapshot or validated imported fingerprint may be
retained instead. An unavailable fingerprint makes `evidence.complete` false
and adds a fixed notice; the exporter never substitutes the current editor
definition for the definition that produced the run.

The manifest never stores a connection object, connection string, credential,
token, password, or secret. Source and target labels are sanitized before they
enter the manifest. A fingerprint may bind a package to an effective definition,
but the definition itself is not embedded by this model.

`sampled` means evaluation intentionally covered only a selected sample.
`truncated` means some issue or outcome details were not retained. Either state,
or an incomplete target evaluation, makes `evidence.complete` false and adds a
fixed notice. Aggregate counts remain authoritative only where evaluation
completed.

Aggregate-only packages also carry a fixed notice that source-row detail was
intentionally excluded. This disclosure is independent of whether the retained
aggregate result is otherwise complete.
