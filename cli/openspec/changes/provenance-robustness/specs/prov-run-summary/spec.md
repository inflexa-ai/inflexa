# prov-run-summary Specification

## Purpose

Defines the run-scoped provenance query command (`inflexa prov run`) and its local server HTTP routes backed by `@inflexa-ai/prov-kernel`'s `computeReachable`, enabling operators and agents to inspect everything a single analysis run executed without leaking sibling or downstream runs.

## ADDED Requirements

### Requirement: Run-scoped provenance projection via computeReachable

The provenance module SHALL expose a run-scoped summary projection built over
`@inflexa-ai/prov-kernel`'s `deriveLineageModel` and `computeReachable`:

1. Resolve `<runId>` against `activity: "run"` nodes in the analysis's PROV
   document by exact `runId`, full/localpart QName (`inflexa:run-<id>` /
   `run-<id>`), or unique prefix/suffix abbreviation of `runId`; ambiguous
   abbreviations SHALL return a conflict listing candidates, and unknown ids
   SHALL return not-found listing known run ids.
2. Compute the strictly run-scoped subgraph using `computeReachable`:
   - Activity spine via forward `"informed"` edges (`run`, `steps`, `commands`, `file_tool` calls).
   - Generated outputs via forward `["informed", "generated"]` edges (excluding `"used"` so downstream runs consuming those outputs are never leaked).
   - Direct inputs via 1-hop `"used"` edges from activities in the spine (excluding the `analysis-*` subject entity).
   - Plan approval via 1-hop backward `"informed"` edge from the run activity (`inflexa:ApprovePlan` and its associated user agent).
   - Actors and models via 1-hop `"associated"` edges from activities in the spine and approval.
3. Render the projection in `tree` (default), `json`, `dot`, and `mermaid`,
   surfacing run metadata, approval, models, steps, commands, file-tool calls,
   direct inputs, generated outputs, and unresolved script gaps.

#### Scenario: Multi-run isolation excludes sibling and downstream runs

- **GIVEN** an analysis with run `r1` producing `out1.csv` and a later run `r2` reading `out1.csv` and producing `out2.csv`
- **WHEN** the run summary is computed for `r1`
- **THEN** the summary includes `r1`'s approval, models, steps, commands, file-tool calls, direct inputs, and `out1.csv`
- **AND** it excludes `r2`, `r2`'s steps/commands, and `out2.csv`

#### Scenario: Ambiguous and unknown run references report candidates

- **GIVEN** an analysis with runs `abcd1111` and `abcd2222`
- **WHEN** the user queries `abcd` or `zzzz`
- **THEN** `abcd` fails with an ambiguity conflict listing both run ids, and `zzzz` fails with not-found listing known run ids

### Requirement: Local server routes and CLI command for run provenance

The local server SHALL expose:
- `GET {A}/provenance/runs` — drains the provenance recorder and lists recorded runs for the analysis (`runId`, `status`, `startedAt`, `endedAt`, `durationMs`, `planSummary`).
- `GET {A}/provenance/runs/:runId?format=tree|json|dot|mermaid` — drains the provenance recorder, resolves `:runId`, and returns the rendered run summary view.

The CLI SHALL register `inflexa prov run <analysis> [runId] [--format tree|json|dot|mermaid]`
as a client of those routes with `AgentPolicy` `auto` and `safeFlags: ["format"]`.
Omitting `[runId]` SHALL list the recorded runs of the analysis.
`inflexa prov lineage` SHALL remain focused on file generation/usage lineage with no `--all-edges` flag.

#### Scenario: Omitting runId lists recorded runs

- **GIVEN** an analysis with two recorded runs
- **WHEN** `inflexa prov run my-analysis` runs with no `runId`
- **THEN** it prints the recorded runs with their ids, statuses, and timestamps

#### Scenario: Passing runId renders each requested format

- **WHEN** `inflexa prov run my-analysis <runId> --format json` (and `tree`, `dot`, `mermaid`) runs
- **THEN** the server flushes pending provenance first and returns the isolated run summary in the requested format
