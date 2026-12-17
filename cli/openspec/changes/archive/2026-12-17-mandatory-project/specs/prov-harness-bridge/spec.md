## MODIFIED Requirements

### Requirement: The artifact-registry bus adapter translates registration into provenance events

The cli SHALL provide an `ArtifactRegistry` realization (the bus adapter, in
`src/modules/harness/`) constructed with the `ProvModelId` of the model driving the
step seat, whose `register(input, session)` translates one step's
registration into bus events and nothing else. The adapter emits COMMAND, FILE, and
USED-INPUT events — step lifecycle events come from the harness's scheduler
settlement:

- **Producer grouping**: partition the reconciled manifest entries by their
  collector record's `producer` object reference (the reference implementation's
  grouping — one group per command/file-tool execution surviving last-write-wins);
  entries with NO record form the LEAF bucket. The partition is exclusive: a file is
  in exactly one group or the leaf bucket, never both.
- Per COMMAND group, emit ONE `prov.command_executed` (the `command` variant with
  command / args / exitCode / durationMs / scriptPath and the group's outputs as
  analysis-scoped `(path, hash)` keys),
  stamped with the construction-time model id. Then emit
  that group's `prov.file_written` events, with `generation:
  "command"`, the model id, and the step ref. Per FILE-TOOL group, emit
  `prov.file_written` with `generation: "call"`,
  `call: { invocationId, tool }` from the collector record's producer, with the
  facts of the render when the producer carries them, the model
  id, and the step ref — and NO command event: the recorder mints the
  deterministic call activity from the event. Leaf-bucket entries emit
  `prov.file_written` with `generation: "step"`, the model id, and the step ref.
  The producer's observation timestamp SHALL NOT be forwarded.
- **Superseded versions**: before the groups, emit one `prov.file_written` with
  `generation: "call"` for each superseded version of a step file that a file tool
  wrote, in the order of the writes. The file is the `(path, hash)` of that version,
  and the call is the call of the tool that wrote it. A version whose `(path, hash)`
  is the final manifest entry, or a version already emitted, SHALL emit nothing.
- **Command-scoped inputs**: the group's `inputs` are its record's per-command reads
  with `source ∈ "input" | "artifact"` passed through (container paths
  stripped to analysis-relative), `source: "project"` reads passed through with
  their canonical path `/project/{sourceId}/{path in source}`, and `source: "own"` reads — the step's own
  prior outputs — RESOLVED to their analysis-scoped `runs/{runId}/{stepId}/…` form
  and included ONLY when that path is present in the reconciled manifest (a read of
  a written-then-deleted phantom is dropped: its entity was never registered and the
  edge would dangle). A read whose hash is the hash of an emitted superseded version
  SHALL point at that version. Each other such read points at the final entity of
  the path. This is what makes intra-step chains representable at command
  scope while the step-level registry continues to skip `"own"` reads.
- Manifest entries arrive STEP-relative; the adapter SHALL scope paths to the
  analysis-scoped form for events, QName seeds, and the `registered[].path`
  write-back key, as before.
- Emit `prov.input_used` once per tracked input ref (skip `source: "own"`),
  and report hash-less entries or refs in `failed` — both unchanged from the prior
  revision.
- The result SHALL report each emitted entry in `registered` with the file's
  deterministic PROV QName as `externalId`; `sync()` SHALL be a local no-op; the
  adapter SHALL NOT write to `cortex_artifacts` or any harness-owned table and SHALL
  NOT emit `prov.step_completed`.

#### Scenario: Registration emits command groups before their files

- **WHEN** `register` is called with three manifest entries where two share one command's producer record and one was written by a file tool
- **THEN** the bus receives one `prov.command_executed` (with two outputs), then its two `prov.file_written` events, then one call-generation `prov.file_written` for the file-tool write
- **AND** the result reports three `registered` entries

#### Scenario: A file-tool write carries its call ref and no command event

- **WHEN** a manifest entry's collector record holds a `file_tool` producer with an invocation id
- **THEN** its `prov.file_written` carries `generation: "call"`, `call: { invocationId, tool }`, the step ref, and the model id, and no `prov.command_executed` references it

#### Scenario: A rendered script that the agent edited after a run

- **GIVEN** a registration whose collector holds a superseded version of `work/tpl-x.R` that `run_template` wrote, a command that read that version, and a final version that `edit_file` wrote
- **WHEN** `register` is called
- **THEN** the bus receives a call-generation `prov.file_written` for the rendered version with its own hash, its `run_template` call, and the facts of the render
- **AND** the `prov.command_executed` of the command lists the rendered version as its input, and not the final version

#### Scenario: A leaf entry emits no command event

- **WHEN** a manifest entry has no collector record for its path
- **THEN** no `prov.command_executed` references it and its `prov.file_written` carries `producer: "command"` (the existing inotify-only fallback) — its generation edge falls to the step activity in the document

#### Scenario: An intra-step read becomes a command-scoped input

- **WHEN** a command's record contains an `"own"`-source read of a path that another group in the same registration produced
- **THEN** that command's `prov.command_executed` lists the read among `inputs` in its analysis-scoped form with `source: "own"`, while the step-level `prov.input_used` events still skip it

#### Scenario: A phantom self-read is dropped, not dangled

- **WHEN** a command's record contains an `"own"`-source read of a path absent from the reconciled manifest (written then deleted)
- **THEN** the read appears in no event — no `used` edge references an unregistered entity
