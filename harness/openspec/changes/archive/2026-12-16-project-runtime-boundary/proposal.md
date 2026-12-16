# Proposal

## Why

The project holds the shared data and the data profile in the new product model,
but the harness knows only the analysis. `Scope` has no project
(`harness/src/auth/types.ts:34-38`), a sandbox sees only its own tree
(`harness/src/sandbox/mount-plan.ts:257-282`), a path into a sibling analysis is
`out_of_scope` (`harness/src/workspace/paths.ts:84-114`), and the data profile is
keyed by the analysis
(`harness/src/state/migrations/20260927120000_baseline.ts:25-41`). The redesign
(UW-1, UW-3) needs the project as a runtime boundary of the harness: reads across
the project are real, and writes stay in `/{analysisId}`.

## What Changes

- `Scope` of an analysis carries `projectId`. A new `Scope` kind `source`
  carries the profile of one source. **BREAKING** for each embedder
  that builds a `Scope`, and for each seam realization that reads the resource
  of a session.
- A new port `ResolveProjectView(session)` gives the read view of a session: the
  sources of the project with the root of each, and each other analysis of the
  project. An
  analysis reads each file of the project, with no attach and no exclusion. The
  harness mounts each source read-only at `/project/{sourceId}` and each other
  analysis read-only at its canonical `/{siblingId}`. The one read-write mount
  stays under `/{analysisId}`. The view lists the newest 50 other analyses, and
  it gives the full set that the person can read in a bounded form (`all`,
  `allExcept`, or `only`, #1046). A call can ask the port for named analyses.
- The view holds only what the person of the session can read. Only the
  launcher of a run answers its asks and resumes it (card C15). A person who
  sends a message to the run agent of another person needs a view that contains
  the view of the run. `runs.answerAsk` takes the session of the person.
  **BREAKING** for each host that calls it.
- The output of another analysis is readable by default and never editable. Each
  tool result and each file reference part that names it carries a marker
  `fromAnalysis`. When the task does not settle whether to build on another
  analysis or to start fresh, the agent asks. **BREAKING** for each host that
  renders a file reference.
- One component, `ReadAccess`, decides each host read: each read tool, each
  search hit, each display, report, and script tool, the reconcile, and each
  preview of a file or a report that a host serves. The host process can reach
  each tree, thus the mounts of a sandbox are no boundary for it.
- The embedder stages each source once, for each project that attaches it. The
  harness owns the layout inside the root of a source: the staged files, and the
  tree of the profile. An embedder that stages the files keeps a complete
  regular file at each path, confines each path, records the hash of each
  staged file, never stages an analysis output, has no size bound, and raises
  an alert when a source passes 500 GB.
- The write tools refuse `.sandbox/`. A step writes only its step directory, and
  an analysis keeps the output location of its creation.
- Provenance captures reads under `/project` and under sibling trees. A project
  read is an `InputRef` with `source: "project"`, and its hash comes from the
  record of its staged file. A sibling read is an `artifact` read that names the
  producing analysis.
- The data profile moves to the source: one ledger row for each source, over the
  staged files of that source only, independent of the project and of the
  analysis, and reused when the source attaches to another project. The embedder
  triggers it after each change that a person makes, and the profile reuses the
  absorb of the analysis profile.
- The user decided each answer of card C4: the access model, the default of
  sibling analyses, the key of the profile, and the staging of a source. Lazy
  loading and a POSIX read layer are out of scope.
- The file index moves to the project (#1048): one index with real columns for
  the analyses of a project and for its sources, an embedded text of the facts
  of a file, an exact match on the path and the column names, and a hit that
  shows the facts and the marker, never the embedded text. Raw files are indexed
  and out of the default search. A file that the conversation writes is indexed
  when it is written. The rows of the old per-analysis tables move into the new
  index with a new embedding. **BREAKING** for each reader of a search hit.
- The mandatory project of the CLI is #1035. This change states the obligations
  of each embedder.
- The change is breaking: prov-kernel, the harness, and each embedder change in
  one release, with no transitional path. A durable workflow from before the
  change is not resumed: the first migration of the release cancels each one
  and ends its rows, once, and no rolling update crosses the change.
- The per-analysis `data/inputs/` tree and the analysis profile are not part of
  this change. The UW-4 bundle removes them (user decision 2026-12-15).

## Capabilities

### New Capabilities

- `project-read-view`: the read view of a session: the port, the cut to the
  person, the entry of a person into a run, the container paths, the read-only
  mounts, the confinement, the one access component of each host read, the
  project map, the marker of another analysis, and the write confinement.
- `project-staging`: the invariants of an embedder that stages a source: one
  staged copy of each source, the layout of the root of a source, complete regular
  files, confined paths, the record of each staged file, no analysis output, no
  size bound, and no wait.
- `analysis-output-location`: where the outputs of an analysis go: a step writes
  only its step directory, and an analysis keeps the output location of its
  creation.
- `source-data-profile`: the data profile of a source: its ledger, its scope, its
  input set, its trigger, its absorb, its reuse across projects, and its
  readers.
- `project-file-index`: the file index of a project: its rows, its writers, the
  embedded text, the tier, the search over the view, the hit, the move of the
  rows of an analysis, and the rows of an old release.

### Modified Capabilities

- `harness-session-model`: `Scope` gains `projectId` on the analysis kind and a
  `source` kind, a stored session always carries its project, and the project
  of an analysis is stable while it has work.
- `harness-workspace-tools`: frame-aware path resolution resolves `/project/...`
  and `/{siblingId}/...` for a read, and `list_files` states the new roots.
- `exec-provenance-lineage`: sandbox capture covers the mounts of the sources and
  of the siblings, and the reconcile takes the hash of a project read from its
  staging record.
- `explicit-input-classification`: `InputRef.source` gains the value `project`,
  and `InputRef` gains the producing analysis of a sibling read.
- `data-profile-init`: the durable home of a profile includes the source
  ledger, and `inspect_data_profile` keeps the profile of each source apart.
- `workspace-root-resolution`: the sandbox of the profile of a source mounts the
  tree of that profile and no analysis tree.
- `workspace-profiles`: the writers of the index and its `type` move to the
  file index of the project.
- `analysis-purge`: the purge deletes the index rows of the analysis, and drops
  its old table.
- `step-interpretation-summary`: the summary is a row of the file index of the
  project.

## Impact

- Harness: `auth/types.ts`, `sandbox/*`, `workspace/*`, `provenance/*`,
  `execution/reconcile-manifest.ts`, `state/*`, `tasks/data-profile.ts`,
  `runtime/assemble.ts` (`answerAsk`), `tools/agents.ts`, `app/work.ts`, the
  readers of the profile, each `Scope` construction site, the index writers
  (`execution/post-step-pipeline.ts`, `agents/run-agent-turn.ts`,
  `workspace/session-files.ts`), and `tools/workspace/workspace-search.ts`. One
  release.
- prov-kernel: the value `project` of `source` and the producing analysis on a used input.
- Each embedder: the obligations of design.md, decision 11. The CLI realizes
  them in #1035.
- Out of scope: the routes, the storage, the access control, and the schema of
  a host, product code, external downloads, lazy streaming, and the UI.
