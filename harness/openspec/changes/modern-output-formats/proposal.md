# Proposal

## Why

Agents write CSV for almost each table, because the skills ask for it. CSV loses the types and the exact values, and R needs 14 s to read a table of one million rows that it reads from Parquet in 0.02 s. The user decided that agents write modern formats inside the system, and that a legacy format is for a person who asks.

## What Changes

- The step standards name the default formats, with the reason: Parquet for a table and `.h5ad` for an annotated matrix. They name the cases that keep a different format.
- The skills state the content of an output, for example its key columns, and no longer its format. The request of `omics-general` to save each output two times goes away.
- `omics-general` names the way to read an `.h5ad` in R that works without a network.
- `read_table` and the report blocks read Parquet with gzip, brotli, and zstd pages, not only snappy.
- `list_pinned_artifacts` gives the columns of a Parquet table.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `sandbox-format-standards`: the rule of the output formats names the default formats and the exceptions.
- `script-tools`: `read_table` reads each common compression of Parquet, and a refusal names them.
- `report-value-resolution`: the host fast path reads the same compressions.
- `report-session-agent`: the listing tool gives the columns of a Parquet artifact.

## Impact

- `harness/src/prompts/sandbox-standards.ts`, `skills/*/SKILL.md`.
- `harness/src/report-model/production-resolver.ts`, `harness/src/input-scan/`, `harness/src/tools/report-session/list-artifacts.ts`.
- No new dependency, and no change of a stored shape. A person who opens the result table of a step now finds Parquet, unless the request names a format.
