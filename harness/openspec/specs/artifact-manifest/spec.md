# artifact-manifest Specification

## Purpose

Define the local artifact ledger (`cortex_artifacts`) and the per-step manifest
pipeline: how a step's produced files are discovered, content-attested, written
to the ledger, and registered through the injected `ArtifactRegistry` seam.

A step's manifest is a **disk walk**, not a projection of provenance records.
After the sandbox agent loop finishes, `walkStepArtifacts` walks the step
directory (`runs/{runId}/{stepId}/...`), hashes every file from disk,
and infers each file's type from its extension. The step-scoped
`ProvenanceCollector` is a *separate* concern — it carries the runtime
input/script lineage edges (which inputs each command read), consumed only by
the `ArtifactRegistry` call, never by the manifest. Disk is the source of truth
for *what was produced*; the collector is the source of truth for *what it was
derived from*.

**Content-attested lineage; no hashless edge ever registered.** The sandbox provenance
frame is path-only — it reports
which files were read and written, never their bytes. So Cortex recomputes
SHA-256 hashes from disk at `reconcileManifestWithDisk` for **every surviving
output** and **every tracked input**, and registers those. Output hashes must be
re-read because outputs mutate during the step (a long-running script flushes
after the frame fires; an atomic-rename swaps content under a stable byte count);
input hashes can be read from disk now because every tracked input's producer
has finished writing: a same-run sibling contributes an edge only when it was a
declared dependency, which the scheduler guarantees completed before this step
started, and a completed step never writes into its tree again. The read-only
mount does not establish that — it bounds what *this* step writes, while every
sibling has its own directory mounted read-write over the same host inodes and
mutates it freely. This makes the registered hash equal `sha256sum` of
the bytes the sync target receives at upload time. The reconcile/register/sync
stages are pulled out of the best-effort net, and inside that net **severity
follows what a rejection puts at risk**. An external registry commits per leaf
and per activity rather than per batch, so a result carrying accepted and
rejected rows together is an ordinary outcome, not an error. A rejected
**output** orphans bytes that exist nowhere but the step tree, so it is
**terminal** — it fails the step loudly rather than finishing green — and so is
any rejection cascaded from a real one. A rejection of a file that no activity
references registers nothing, so it orphans nothing: it is logged with its path
and reason, and the step continues. Byte sync is attempted whatever registration
returned, because it uploads exactly the rows registration accepted, while a
registration error remains the cause the step fails on.

A ref that cannot be hashed is dropped from lineage, whatever put it out of
reach: a **directory** (e.g. `ls` of a mount), a read **resolving outside the
analysis tree** (e.g. `/{resourceId}/..`, the container root, which the sandbox
may legitimately open), and a read naming a path that is **not there at all**.
None of the three is drift. The last one is not even evidence that something
was read: the capture layers report *attempted* operations — the Python audit
hook fires ahead of the open, R's `trace()` at call entry — so a read that failed
arrives indistinguishable from one that succeeded, and CPython's own traceback
printer manufactures them by the dozen (a relative Cython `co_filename` sends it
opening `<entry>/<basename>` down all of `sys.path`). Dropping upholds "never
register a hashless lineage edge" exactly as a throw would, without destroying a
legitimate analysis that has already produced its outputs; what remains terminal
is a `stat` that fails some *other* way, where the file is there and cannot be
read. The enrichment stages — file-metadata, step-summary, vector-index — stay
best-effort and keep degrading via `safeRun`, because they are search/UX quality,
not integrity.

The ledger is a thin index: identity (`path`, `hash`, `size`), provenance
(`source_step`, `source_run`), and optional external registration state
(`artifact_id`, `file_id`). It stores no file descriptions — the per-analysis
vector index is the sole source of truth for descriptions and discovery.

## Requirements

### Requirement: The step manifest is a disk walk of the step directory

The per-step artifact manifest SHALL be produced by `walkStepArtifacts`, which
recursively walks the step directory (`stepDir`, `runs/{runId}/{stepId}/...`).
The step directory holds the work directory of the agent, `work/`. For each
regular file the walk emits an `ArtifactManifestEntry` of
`{ stepId, runId, path, size, type, hash }` where `path` is relative to
`stepDir`, `hash` is the SHA-256 computed from disk via `computeSha256File`, and
`type` is inferred from the file extension by `inferArtifactType` (`output` |
`figure` | `script` | `log` | `notebook`). The walk SHALL skip directories in
`IGNORED_DIRS`, and it SHALL skip the `summary.md` of the host at the root of
the step directory. The manifest SHALL NOT be built from
`ProvenanceCollector.getRecords()` — the collector holds lineage edges, not the
manifest.

`inferArtifactType` SHALL read the extension of the file name, with no regard to
case. A folder name SHALL NOT give a type, because the agent gives its work
directory its own structure. An image or a PDF extension gives `figure`. A
`.py`, `.r`, `.sh`, `.js`, `.ts`, or `.jl` extension gives `script`. An
`.ipynb`, `.rmd`, or `.qmd` extension gives `notebook`. A `.log` extension gives
`log`. Each other file, and a file with no extension, gives `output`.

#### Scenario: Step produces agent-written and command-produced files

- **GIVEN** a step wrote `work/analysis.py` via `write_file` and then ran it, producing `work/results.csv`, `work/plots/volcano.png`, and `work/run.log`
- **WHEN** `walkStepArtifacts` walks the step directory
- **THEN** all four files appear in the manifest, each with a SHA-256 hash computed from disk and the type inferred from its extension
- **AND** no provenance-collector record is consulted to build the manifest

#### Scenario: The extension gives the type

- **WHEN** `inferArtifactType` reads `volcano.PNG`, `a.py`, `run.log`, and `n.ipynb`
- **THEN** the types are `figure`, `script`, `log`, and `notebook`

#### Scenario: A folder name gives no type

- **WHEN** `inferArtifactType` reads `figures/results.csv` and `scripts/notes`
- **THEN** each type is `output`

#### Scenario: The summary of the host is not walked

- **GIVEN** a step directory that holds `summary.md` beside `work/`
- **WHEN** `walkStepArtifacts` walks the step directory
- **THEN** the manifest holds no entry for `summary.md`

#### Scenario: Ignored directories are not walked

- **WHEN** the step directory contains a path under an `IGNORED_DIRS` directory
- **THEN** files under that directory do NOT appear in the manifest

### Requirement: cortex_artifacts is the local ledger

The `cortex_artifacts` table SHALL be the local ledger for file registration and
provenance tracking. Each row SHALL carry: `analysis_id` (TEXT, NOT NULL),
`path` (TEXT, NOT NULL — analysis-relative canonical path), `hash` (TEXT, NOT
NULL), `size` (BIGINT, NOT NULL), `role` (TEXT, NOT NULL — the kind of file, one of `'input'`,
`'step_output'`, or `'step_summary'`), `source_step` (TEXT, nullable), `source_run` (TEXT, nullable),
`owner_kind` (TEXT, NOT NULL — `'run'`, `'thread'`, or `'analysis'`, the owner kinds of Nexus), `owner_id` (TEXT,
nullable — the thread id of a thread owner, else `NULL`: the run of a run owner is `source_run`, as in Nexus),
`artifact_id` (TEXT, nullable — external artifact ID, set only when the registry
returns one), `file_id` (TEXT, nullable — external file ID, set only when an
adapter syncs bytes), `file_type` (TEXT, nullable), `unrecoverable_at` (TEXT,
nullable), `template` (JSONB, nullable — the template of a script that
`run_template` wrote), and `created_at` (TEXT, NOT NULL). The primary key is `(analysis_id,
path)`. The table SHALL NOT store file descriptions or metadata — the vector
index owns those.

#### Scenario: Artifact registered with canonical path

- **WHEN** a step produces `results.csv` in its work directory in the sandbox
- **THEN** the artifact is registered with `path = 'runs/{runId}/{stepId}/work/results.csv'`
- **AND** `hash` contains the SHA-256 content hash and `role = 'step_output'`

- **AND** the row has `owner_kind = 'run'`

#### Scenario: A session file is registered with its owner

- **WHEN** the session of the thread `t-1` writes `report-sessions/t-1/derived/by_group.csv` with the owner thread `t-1`
- **THEN** the row has `role = 'step_output'`, `source_run` and `source_step` NULL, `owner_kind = 'thread'`, and `owner_id = 't-1'`

#### Scenario: A file of write_file is owned by the analysis

- **WHEN** a session writes `notes/summary.md` with `write_file`
- **THEN** the row has `owner_kind = 'analysis'` and `owner_id` NULL

### Requirement: The manifest is reconciled against disk before registration

`reconcileManifestWithDisk(input)` SHALL run after the sandbox is destroyed and
before any artifact is registered or synced. For each manifest entry it SHALL
stat the file at `{workspaceRoot}/runs/{runId}/{stepId}/{entry.path}`, bounded
to the step root, and:

- If the file does not exist (`ENOENT`) → drop the entry from the returned manifest, call `collector.removeRecord(path)`, increment the `cortex.artifact.reconcile.dropped` counter (tagged `agent_id`), and emit a debug log line.
- If the path is not a regular file (a directory) → drop it the same way.
- Otherwise → recompute SHA-256 from disk via `computeSha256File` and replace the entry's `hash` and `size` with the on-disk values.

Every surviving entry SHALL be re-hashed from disk — there is no matched-size
fast path that skips hashing. The reconcile step SHALL also content-attest the
collector's tracked inputs via `fillInputHashesFromDisk`: for each tracked input
that is not an `artifacts`-source read and lacks a valid content hash, it maps
the container path onto the host workspace tree, bounds it to
`{workspaceRoot}`, and hashes the file from disk. Each ref that gets a hash also
gets `size`, from the same `stat`. Thus a host reads the hash and the size of a
data input from the ref, not from `cortex_artifacts`.

The checks and the stats SHALL run one ref at a time, in ref order, thus the
drops keep that order. The hashes SHALL run after them in a queue of fixed width.
A bounded in-memory map of the process SHALL keep each hash, keyed on the host
path, `dev`, `ino`, `size`, `mtimeMs`, and `ctimeMs` of the stat. A hit SHALL
give the kept hash and read no byte: a step reads the same inputs as the steps
before it. An edit in place changes the mtime or the ctime, and a replacement
changes the inode, thus a hit is always the same bytes. The first failure in
ref order SHALL be the one that fails the step.

An input that is not a content-attestable file **of this analysis** SHALL be
dropped via `collector.dropInput` and SHALL NOT fail the step:

- An input resolving to a **directory** (e.g. `ls` of a mount) → dropped, logged at debug.
- An input resolving **outside the analysis tree**, at either the container-prefix or the workspace-root bound → dropped, logged at **warn** with the ref and a `boundSite` discriminator; the workspace-root record also carries the resolved host path (the container-prefix bound rejects the path before a host mapping exists).
- An input naming a path that is **not present** at reconcile (`ENOENT`) → dropped, logged at **warn** with the ref, its resolved host path, and `dropSite: "input-enoent"`.

Every input drop SHALL increment the `cortex.artifact.reconcile.input_dropped`
counter, tagged `agent_id` and `reason` (`directory`,
`container-prefix`, `workspace-root`, or `missing`).

An out-of-tree read is out of scope rather than drift: the analysis tree mounts
at `/{resourceId}`, so a reported read of `/{resourceId}/..` names the container
root and describes nothing about the analysis. The capture hooks are meant to
filter such reads by data prefix, so the lineage graph already describes only
in-tree inputs — dropping a leaked one restores that graph. Dropping upholds
"never register a hashless lineage edge" exactly as a throw would, without
destroying a legitimate analysis over an untracked read, and it mirrors the
out-of-bounds *output* skip in the same function. Warn rather than debug is
deliberate: a directory read is ordinary, whereas an out-of-tree read means a
capture layer reported something it should have filtered — not worth a dead
analysis, but worth noticing.

An absent path is not drift either, and for a reason that belongs to the capture
layers: they report **attempted** operations, not completed ones. The Python
audit hook fires on the `open` audit event, which CPython raises before the open
is attempted; R's `trace()` fires at call entry over a
`normalizePath(mustWork = FALSE)` name. A read that failed therefore arrives
indistinguishable from one that succeeded, and the commonest source of them is
ordinary: displaying an uncaught traceback whose frame carries a relative
`co_filename` (every Cython frame — pandas' `.pxi`/`.pyx`) makes CPython open
`<entry>/<basename>` for every `sys.path` entry until one succeeds, and the
entries under the analysis mount become reported reads of files that were never
there. Nothing was consumed, so there is no edge to attest, and the step that
already produced its outputs is not made more correct by dying. Warn rather than
debug for the same reason as an out-of-tree read: the count of these is how a
reader tells a noisy capture layer from an artifact that genuinely vanished
under a step.

Fail-fast SHALL remain for a `stat` that fails any **other** way — the file is
there and cannot be read, which says something is wrong with the tree itself —
and no drop SHALL ever register a hashless lineage edge.

#### Scenario: Phantom file is dropped silently

- **GIVEN** the agent wrote `output/temp.csv` and later deleted it, but the walk had already recorded it (or the collector still holds a record)
- **WHEN** `reconcileManifestWithDisk` runs and stat fails with `ENOENT`
- **THEN** the entry for `output/temp.csv` is removed from the returned manifest, `collector.removeRecord("output/temp.csv")` is called, a debug line is logged, and `cortex.artifact.reconcile.dropped` is incremented once
- **AND** `output/temp.csv` reaches neither registration nor the vector index

#### Scenario: Every surviving output is re-hashed from disk

- **GIVEN** a manifest entry for `output/clean.csv` whose on-disk size equals the entry's size
- **WHEN** `reconcileManifestWithDisk` runs
- **THEN** `computeSha256File` IS invoked for `output/clean.csv` and the entry's hash and size are set from the on-disk bytes

#### Scenario: An input that is not present at reconcile is dropped, not failed

- **GIVEN** the collector tracked a non-`artifacts` input read whose file is absent at reconcile time
- **WHEN** `fillInputHashesFromDisk` runs
- **THEN** `collector.dropInput` is called for that ref, a warn record naming the ref, its resolved `hostPath`, and `dropSite: "input-enoent"` is emitted, `cortex.artifact.reconcile.input_dropped` is incremented with `reason: "missing"`, and the step does NOT fail
- **AND** the step's real outputs still reconcile and register, and no hashless lineage edge is registered

#### Scenario: A traceback's source-file probe does not fail the step

- **GIVEN** a step whose script lives in a declared dependency's `scripts/` directory and died with an uncaught pandas `KeyError`, so the capture layer reported a read of `runs/{runId}/{depStepId}/scripts/hashtable_class_helper.pxi` — a `sys.path` probe for the Cython frame's source, which never existed
- **WHEN** `fillInputHashesFromDisk` runs
- **THEN** the ref is dropped from lineage and the step completes, while the real read of the script itself is attested with its on-disk hash

#### Scenario: A directory read is dropped from lineage, not failed

- **GIVEN** a tracked input that resolves to a directory (e.g. `ls` of a mount)
- **WHEN** `fillInputHashesFromDisk` runs
- **THEN** `collector.dropInput` is called for that ref and the step does NOT fail

#### Scenario: An attested input carries its size

- **GIVEN** a tracked input read of a staged data file
- **WHEN** `fillInputHashesFromDisk` runs
- **THEN** the ref carries the hash of the file and the `size` of its `stat`

#### Scenario: An input edited in place gets a new hash

- **GIVEN** an input that an earlier reconcile of the process hashed
- **WHEN** the file is rewritten with the same size and the same mtime, and `fillInputHashesFromDisk` runs again
- **THEN** the ref carries the hash of the new bytes, because the ctime of the key changed

#### Scenario: A read resolving outside the analysis tree is dropped, not failed

- **GIVEN** a tracked input read of `/{resourceId}/..` — the container root, which maps to a host path above the workspace root
- **WHEN** `fillInputHashesFromDisk` runs
- **THEN** `collector.dropInput` is called for that ref, a warn record naming the ref, its resolved `hostPath`, and `boundSite` is emitted, and the step does NOT fail
- **AND** the step's real outputs still reconcile and register

### Requirement: Registration through the ArtifactRegistry seam

`registerStepArtifacts(db, registry, input, session)` SHALL: (1) build the
`cortex_artifacts` rows from the reconciled manifest — `role = 'step_output'`,
or `role = 'step_summary'` for the `summary.md` of the host, `path` prefixed
`runs/{runId}/{stepId}/`, `file_type` from the entry's inferred type, and
`template` from the provenance record of a script that `run_template` wrote —
and upsert them; (2) call the injected `ArtifactRegistry.register(input,
session)`; (3) write each returned external id back via `updateArtifactId` for
paths the local upsert owns. If `register` gives `ok`, `registerStepArtifacts` MUST return
`{ localCount, externalRegistered, externalFailed, failureDetails }` as an `ok` value. When the artifacts array is
empty it SHALL return all-zero counts immediately and SHALL NOT call the registry.

`ArtifactRegistry.register` MUST be a gate, as the host-hooks capability describes. It MUST return
`ResultAsync<ExternalRegistrationResult, GateFailure>`, and it MUST give a failure as an `err`, never as a throw. A
partial outcome MUST be an `ok` value, not an `err`. If `register` gives an `err`, `registerStepArtifacts` MUST write
no external id, and it MUST return that refusal as an `err` of the variant `refused`. The upserted rows stay in the
ledger with `artifact_id = NULL`. The step then records the failure with the reason of the host.

If a write of the local ledger fails, `registerStepArtifacts` MUST stop at that write. It MUST return the `DbError` as
an `err` of the variant `ledger_failed`, and it MUST NOT throw. The step then fails the same as for a refusal with
`suspend: false`.

The registry's outcome is partial by contract — it commits per leaf and per
activity, with no batch-wide rollback — so `registered` and `failed` arriving
together describes a normal registration. `failed`, surfaced as
`failureDetails`, and `failedCount`, surfaced as `externalFailed`, SHALL both
describe only the **terminal** rejections: a rejected artifact whose bytes exist
nowhere but the step tree, and any rejection cascaded from one — a row the
registry rejected as a consequence of a genuine failure. A rejection of a file
that no activity in the payload references SHALL NOT appear in either, because
it registers nothing and so puts no bytes at risk. The two move together so that
the fail-fast message lists exactly the paths that cost the step something: a
`failed` array padded with harmless rejections would name them, during an
incident, in the same breath and the same format as the real ones.

A rejection the registry excludes SHALL still be reported, in `notCounted`, and
`registerStepArtifacts` SHALL log a warn record naming each such path and the
registry's reason for it. Excluding a rejection decides only that it is not
worth failing a step over; it is never licence to drop it silently, because that
record is the only place a reader can check the verdict against what the
external system actually said. The log SHALL be emitted by
`registerStepArtifacts` rather than left to the registry: the seam is
implementable by an embedder, and a rejection does not get to go unrecorded
because one implementation chose not to log it.

#### Scenario: Successful registration

- **WHEN** `registerStepArtifacts` is called with 3 reconciled artifacts
- **THEN** 3 rows are upserted into `cortex_artifacts`, the registry's `register` is called, returned external ids are stored via `updateArtifactId`, and the result is `{ localCount: 3, externalRegistered: 3, externalFailed: 0, failureDetails: [] }`

#### Scenario: External registration partially fails

- **WHEN** the registry returns some of the step's outputs in `failed`
- **THEN** accepted artifacts get their `artifact_id` stored, rejected ones retain `artifact_id = NULL`, and `externalFailed` reflects the count of terminal rejections

#### Scenario: A rejection that nothing references is surfaced, not counted

- **WHEN** the registry accepts every row except a file that no activity in the payload references
- **THEN** `notCounted` carries that path with the registry's reason, a warn record names the path and that reason, and both `externalFailed` and `failureDetails` are empty

#### Scenario: Empty artifact list short-circuits

- **WHEN** `registerStepArtifacts` is called with an empty artifacts array
- **THEN** it returns `{ localCount: 0, externalRegistered: 0, externalFailed: 0, failureDetails: [] }` and the registry is NOT called

#### Scenario: A register err fails the registration

- **GIVEN** a registry whose `register` gives `errAsync({ reason: "r", suspend: false })`
- **WHEN** the harness calls `registerStepArtifacts` with 3 reconciled artifacts
- **THEN** `cortex_artifacts` holds 3 rows with `artifact_id = NULL`
- **AND** `registerStepArtifacts` returns an `err` of the variant `refused` that carries the reason `r`, and it does not throw

#### Scenario: A failed ledger write fails the registration

- **GIVEN** a ledger connection whose write fails
- **WHEN** the harness calls `registerStepArtifacts` with 3 reconciled artifacts
- **THEN** `registerStepArtifacts` returns an `err` of the variant `ledger_failed` that carries the `DbError` of the upsert, and it does not throw

### Requirement: Integrity stages fail-fast; enrichment stages degrade

`reconcileAndRegisterStepArtifacts` SHALL reconcile, then register, and the
sandbox-step body SHALL then `ArtifactRegistry.sync` the step's artifacts. Registration is fail-fast. A gate `err`
from `register` or a non-zero `externalFailed` MUST fail the registration, with the reason of the host or the per-file
failure detail. Then the sandbox-step body MUST remove the sandbox, mark the step failed, and throw, so that the
fail-fast cascade of the parent starts. If the gate `err` has `suspend: true`, the step MUST pause in place of the
failure, and it MUST register again after the resume, as the `work-pause`
capability describes. The OSS `createNoopArtifactRegistry` returns `externalFailed: 0` and never
trips this.

The sandbox-step body MUST try the byte sync after each registration, also after a failed registration. Sync selects
only the rows that registration accepted (`artifact_id IS NOT NULL AND file_id IS NULL`). Thus a sync after a failed
registration uploads exactly those rows and reaches no rejected row. If the body does not do the sync, each accepted
artifact stays registered but not uploaded. A registration failure MUST stay the cause that the step fails on.

`ArtifactRegistry.sync` MUST be a notice, as the host-hooks capability describes. It MUST return
`ResultAsync<void, NoticeFailure>`. If `sync` gives an `err`, the body MUST log the reason at the error level, and the
outcome of the step MUST NOT change. A sync `err` MUST NOT replace a registration failure as the cause of the step
failure. The rows stay unsynced, thus `queryUnsyncedStepArtifacts` selects them again at a later sync of the step.

The enrichment stages — file-metadata generation, step-summary generation, and
vector indexing — SHALL run under `safeRun`/`safeRunValue` so any single failure
degrades without failing the step.

Within the vector-index stage, degradation SHALL be per-item: each surviving
file description and the step summary SHALL be embedded and upserted under its
own failure boundary, so one rejected input costs only its own index entry and
every remaining item is still attempted. Index setup (ensuring the search index
exists and constructing the store) SHALL remain all-or-nothing — a setup failure
degrades the whole stage. Each per-item failure SHALL be logged with the item's
id and input text length, and when at least one item fails the stage SHALL log a
summary carrying the counts of items indexed and items failed — a partial index
returns fewer search hits rather than an error, so the logged counts are the
only signal that degradation occurred.

#### Scenario: An output rejection fails the step

- **WHEN** `reconcileAndRegisterStepArtifacts` gets `externalFailed > 0` from registration
- **THEN** the registration fails with the per-file detail, and the body marks the step failed

#### Scenario: A rejection that orphans nothing does not fail the step

- **GIVEN** a step whose outputs all registered and whose only rejection is a file no activity references
- **WHEN** `reconcileAndRegisterStepArtifacts` runs
- **THEN** `externalFailed` is `0`, the rejection is logged with its path and reason, and the step completes with its artifacts synced

#### Scenario: Registered bytes sync even when registration fails

- **GIVEN** registration that accepted most of the step's artifacts and failed on a rejected output
- **WHEN** the sandbox-step body gets the failure
- **THEN** the body still tries `ArtifactRegistry.sync`, the sync uploads the accepted rows, and the step fails with the registration failure as its cause

#### Scenario: A register err fails the step

- **GIVEN** a registry whose `register` gives `errAsync({ reason: "r", suspend: false })`
- **WHEN** the sandbox-step body registers the artifacts of the step
- **THEN** the body still tries `ArtifactRegistry.sync`
- **AND** the step fails with the reason `r` as its cause

#### Scenario: A register err with suspend suspends the step

- **GIVEN** a registry whose `register` gives `errAsync({ reason: "r", suspend: true })`, and then `ok`
- **WHEN** the sandbox-step body registers the artifacts of the step, and the user resumes the run
- **THEN** the step pauses with the cause `host` and the reason `r`, and it does not fail
- **AND** after the resume, the body calls `register` again, and the step completes

#### Scenario: A sync err does not fail the step

- **GIVEN** registration that accepted each output, and a `sync` that gives `errAsync({ reason: "s" })`
- **WHEN** the sandbox-step body syncs the artifacts of the step
- **THEN** the body logs the reason `s` at the error level, and the step completes
- **AND** `queryUnsyncedStepArtifacts` still selects the accepted rows

#### Scenario: A sync err keeps the registration failure as the cause

- **GIVEN** registration that failed, and a `sync` that gives an `err`
- **WHEN** the sandbox-step body gets the two failures
- **THEN** the step fails with the registration failure as its cause
- **AND** the body logs the reason of the sync `err` at the error level

#### Scenario: A degraded enrichment stage does not fail the step

- **WHEN** vector indexing throws while indexing a step's outputs
- **THEN** the failure is logged and swallowed and the step still completes

#### Scenario: One rejected input costs only its own entry

- **WHEN** embedding one file description fails while the step has other file descriptions and a summary
- **THEN** every other file description and the summary are still embedded and upserted, and the step completes

#### Scenario: Partial indexing is observable in the logs

- **WHEN** at least one item fails to index while others succeed
- **THEN** each failed item is logged with its id and text length, and a summary log reports the indexed and failed counts

#### Scenario: Index setup failure degrades the whole stage

- **WHEN** ensuring the search index exists fails before any item is indexed
- **THEN** the stage logs the failure and indexes nothing, and the step still completes

### Requirement: Artifact upsert semantics

`upsertArtifacts` SHALL use a Postgres `INSERT ... ON
CONFLICT (analysis_id, path) DO UPDATE` that updates `hash`, `size`, `role`,
`source_step`, `source_run`, `owner_kind`, `owner_id`, and `template`, and `COALESCE`s `file_type` and `file_id`.
An entry of the role `input` SHALL have no run and no step, and an entry of each other role SHALL name its run and its step. The type of the entry SHALL refuse a different shape at compile time.
Each row that it writes with a run SHALL have the owner `'run'`, and its run is `source_run`. An `input` row SHALL have the owner `'analysis'`.
`upsertArtifacts` SHALL write every entry in a single round-trip via a multi-row
`INSERT ... VALUES (...), (...), ...`. Re-execution of a step SHALL update the
existing row rather than fail on the duplicate key.

#### Scenario: Re-execution updates the existing row

- **WHEN** a step is re-executed and produces the same output path
- **THEN** the existing `cortex_artifacts` row is updated with the new `hash`, `size`, and `source_run`, and no duplicate row is created

The upsert of a session file SHALL update a conflicting row only when it is a session row: the owner is a thread or the analysis, it has no run, and its role is not `input`. Thus a session write never changes a run row, and a step registration of a path replaces a session row whole, with the owner `'run'`.

#### Scenario: An input registration is owned by the analysis

- **WHEN** the registration writes the `input` row `data/inputs/f1/counts.csv`
- **THEN** the row has no run, no step, `owner_kind = 'analysis'`, and `owner_id` NULL
- **AND** a later session write or session delete of that path does not change the row

#### Scenario: A step registration replaces a session row

- **GIVEN** a session row of `runs/r1/s1/output/a.csv` with the owner thread `t-1`
- **WHEN** step `s1` of run `r1` registers the same path
- **THEN** the row has the role `step_output`, the run `r1`, the step `s1`, and the owner `run` with no `owner_id`

### Requirement: Optional external sync tracking

`cortex_artifacts` SHALL track external sync state via `artifact_id` (set after
external registration by `updateArtifactId`) and `file_id` (set when an adapter
reports an external file identity, applied in batch by `updateFileIds`). A
registry realization with no external system (the OSS noop) MAY leave both null
because the bytes already live in the local workspace tree. `queryUnsyncedStepArtifacts(pool, resourceId, runId,
stepId)` SHALL return the `step_output` and `step_summary` rows of the step where
`artifact_id IS NOT NULL AND file_id IS NULL`, ordered by `created_at`.

#### Scenario: Query step artifacts awaiting byte sync

- **WHEN** `queryUnsyncedStepArtifacts(pool, resourceId, runId, stepId)` is called
- **THEN** it returns rows with `artifact_id IS NOT NULL AND file_id IS NULL AND role IN ('step_output', 'step_summary')`, ordered by `created_at`

#### Scenario: External sync lifecycle

- **WHEN** an artifact is first upserted
- **THEN** `artifact_id` and `file_id` are both NULL
- **WHEN** external registration succeeds
- **THEN** `artifact_id` is set via `updateArtifactId`
- **WHEN** an adapter reports an external file identity
- **THEN** `file_id` is set via `updateFileIds`

### Requirement: Manifest is scoped per analysis with cross-run visibility

`cortex_artifacts` SHALL hold all runs of an analysis in one table, queryable by
`source_run`; the flat read-only mount gives filesystem access to all runs.
Agents discover cross-run files via workspace vector search, not by reading the
artifact table directly.

#### Scenario: A new run finds prior-run artifacts via search

- **WHEN** a step in run-2 runs `workspace_search("normalized expression matrix")`
- **THEN** results MAY include files from run-1 (e.g. `runs/run-01/qc/output/normalized.csv`)
- **AND** the file is accessible via the flat read-only mount

### Requirement: The artifact ledger helpers give a Result

`src/state/artifacts.ts` MUST export these helpers. Each helper takes a `Querier` first and returns
`ResultAsync<…, DbError>`:

- `upsertArtifacts(pool, entries)`: the upsert of the artifact upsert semantics requirement.
- `upsertSessionArtifact(pool, input)`: the row of a file that a session wrote outside a run.
- `deleteSessionArtifacts(pool, analysisId, paths)` and `deleteSessionArtifactsUnder(pool, analysisId, dirs)`: the deletes of the session rows of a list of paths and of a list of session folders.
- `queryUnsyncedStepArtifacts(pool, resourceId, runId, stepId)`: the rows of the optional external sync tracking requirement.
- `queryStepArtifactPaths(pool, resourceId, runId, stepId, limit)`: the step outputs of a step, most consequential first.
- `queryAnalysisArtifacts(pool, analysisId)`: each artifact of an analysis that is not a session row, ordered by path.
- `queryArtifactPage(pool, analysisId, query)`: one page of the ledger of an analysis, and the count of the rows that its filters select.
- `queryArtifactOrigins(pool, analysisId, paths)`: the run and the step of each path of a list that has a row.
- `countArtifactsByRuns(pool, analysisId, runIds)`: the count of the step outputs of each run of a list.
- `updateArtifactId(pool, resourceId, path, artifactId, fileType?)` and `updateFileIds(pool, pairs)`: the sync writes.

A driver failure MUST be an `err`, never a throw. Absence rides the `ok` channel as `[]` or `0`. A workflow body or a
step body changes an `err` into a throw with `unwrapOrThrow`. Each other caller keeps the Result.

#### Scenario: A driver failure is an err

- **GIVEN** a `Querier` whose query rejects
- **WHEN** the harness calls `upsertArtifacts`
- **THEN** it gives an `err` with the `op` `artifacts.upsertArtifacts`, and it does not throw

#### Scenario: No matching row is an empty ok

- **WHEN** the harness calls `queryArtifactOrigins` with paths that no row holds
- **THEN** it gives `ok([])`

### Requirement: One read gives a page of the artifact ledger of an analysis

The state module MUST give a paged read of the artifact ledger. The read takes a `Querier`, an analysis id, the filters, a sort, a limit, and an offset. It MUST give the entries of one page, `total`, and `extensionCounts`. `total` is the exact count of the rows that the filters select.

The read MUST give each ledger row of the analysis that the filters select. This includes an `input` row, a `step_output` row of a run or of a session, and a row that carries `unrecoverable_at`. Each entry MUST carry these fields:

- `path`, the workspace-relative path of the row
- `size`, in bytes, as a number
- `fileType`, the `file_type` of the row, or `null`
- `role`, `input`, `step_output`, or `step_summary`
- `ownerKind`, `run`, `thread`, or `analysis`. A row with a run is `run`.
- `runId` and `stepId`, the `source_run` and the `source_step` of the row, or `null`
- `threadId`, the owner id of a thread owner, else `null`
- `createdAt`, as the ledger stores it

The extension of a path is the text after the last dot of the file name, in lower case. The file name is the part of the path after the last `/`. A file name has no extension in each of these cases:

- It has no dot.
- Its only dot is its first character.
- It ends with a dot.

Thus `runs/r1/s1/figures/Volcano.PNG` has the extension `png`, and `a.tar.gz` has `gz`. `.bashrc` and `notes.` have no extension.

The filters MUST combine with AND. A filter that is absent MUST select each row:

- `runId` selects the rows whose `source_run` is equal to the value.
- `stepId` selects the rows whose `source_step` is equal to the value.
- `fileType` selects the rows whose `file_type` is equal to the value.
- `q` selects the rows whose path holds the value, with no regard to case. Each character of `q` MUST match only itself, thus `%` and `_` are not wildcards.
- `path` selects the row whose path is equal to the value. Case is significant.
- `role` is `input`, `step_output`, or `step_summary`. It selects the rows whose `role` is equal to the value.
- `extensions` is a list of extensions in lower case. It selects the rows whose path has an extension that is in the list. A row with no extension never matches. An empty list MUST select each row.

`extensionCounts` MUST give one entry `{ extension, count }` for each extension that a selected row has. It MUST give one entry with `extension` `null` for the selected rows that have no extension. It MUST give no entry with a count of 0. The entries MUST be in the order of the extension, and the `null` entry MUST come last. The sum of the counts MUST be equal to `total`. The entries do not depend on the sort, the limit, or the offset.

The sort `path` MUST order the entries by path. The sort `recent` MUST order the entries by `created_at`, newest first, and the path MUST break a tie. The read MUST give at most `limit` entries, from the position `offset` of the sort.

The read MUST send at most two statements, whatever the filters, the limit, and the size of the ledger. Each statement MUST select the rows of the one analysis through the leading column of the primary key. Thus the read never visits a row of a different analysis. A failed query MUST ride the error channel as a `DbError`.

#### Scenario: The figures that match a text

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/Volcano.png` and `runs/r2/s3/figures/volcano_up.png` of the type `figure`, and `runs/r1/s1/output/volcano.csv` of the type `output`
- **WHEN** the read runs for `a1` with `fileType` `figure` and `q` `VOLCANO`
- **THEN** it gives the two figures in path order, each with its run and its step, and `total` is 2

#### Scenario: A wildcard character matches only itself

- **GIVEN** analysis `a1` with `runs/r1/s1/output/a_b.csv` and `runs/r1/s1/output/axb.csv`
- **WHEN** the read runs with `q` `a_b`
- **THEN** it gives only `runs/r1/s1/output/a_b.csv`

#### Scenario: The newest artifacts come first

- **GIVEN** three rows of analysis `a1` that were registered at different times
- **WHEN** the read runs with the sort `recent`
- **THEN** the newest row comes first

#### Scenario: A page past the end

- **GIVEN** analysis `a1` with 3 ledger rows
- **WHEN** the read runs with a limit of 2 and an offset of 4
- **THEN** it gives no entry, `total` is 3, and the counts of `extensionCounts` sum to 3

#### Scenario: The rows of a different analysis stay out

- **GIVEN** analysis `a1` with `runs/r1/s1/output/x.csv` and analysis `a2` with `runs/r9/s1/output/x.csv`
- **WHEN** the read runs for `a1` with `q` `x.csv`
- **THEN** it gives only the row of `a1`

#### Scenario: An exact path selects one row

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv` and `runs/r2/s1/output/de.csv.bak`
- **WHEN** the read runs with `path` `runs/r1/s1/output/de.csv`
- **THEN** it gives only that row, with the run `r1` and the step `s1`, and `total` is 1

#### Scenario: An exact path is case-sensitive

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv`
- **WHEN** the read runs with `path` `runs/r1/s1/output/DE.csv`
- **THEN** it gives no entry, and `total` is 0

#### Scenario: The figures by their extensions

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/a.PNG`, `runs/r1/s1/output/b.svg`, `runs/r1/s1/output/c.csv`, and `runs/r1/s1/output/README`
- **WHEN** the read runs with `extensions` `png` and `svg`
- **THEN** it gives the two images in path order, and `total` is 2

#### Scenario: The count of each extension of a run

- **GIVEN** run `r1` of analysis `a1` with `runs/r1/s1/figures/a.png`, `runs/r1/s1/figures/b.PNG`, `runs/r1/s1/output/c.csv`, and `runs/r1/s1/output/README`
- **AND** run `r2` with `runs/r2/s1/output/d.csv`
- **WHEN** the read runs with `runId` `r1` and a limit of 1
- **THEN** it gives one entry, and `total` is 4
- **AND** `extensionCounts` is `csv` with 1, `png` with 2, and `null` with 1, in this order

#### Scenario: The counts follow the filters

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/a.png` and `runs/r1/s1/output/c.csv`
- **WHEN** the read runs with `extensions` `png`
- **THEN** `extensionCounts` is `png` with 1 only

#### Scenario: The run outputs of an analysis

- **GIVEN** analysis `a1` with the `input` row `data/inputs/f1/counts.csv`, two `step_output` rows of run `r1`, and one `step_output` row of run `r2`
- **WHEN** the read runs for `a1` with `role` `step_output` and no `runId`
- **THEN** it gives the three run outputs, and `total` is 3
- **AND** `extensionCounts` counts only the three run outputs
- **AND** `total` is equal to the sum of the counts that the grouped run count gives for `r1` and `r2`

#### Scenario: The input rows of an analysis

- **GIVEN** the rows of the scenario above
- **WHEN** the read runs for `a1` with `role` `input`
- **THEN** it gives only `data/inputs/f1/counts.csv`, and `total` is 1

#### Scenario: The statement count does not grow with the page

- **WHEN** the read runs with a limit of 1, and again with a limit of 200 and each filter
- **THEN** each read sends the same count of statements, and the count is at most 2

#### Scenario: A session file gives its owner

- **GIVEN** analysis `a1` with the session row `report-sessions/t-1/derived/by_group.csv` of the owner thread `t-1`, the session row `notes/summary.md` of the owner analysis, and a `step_output` row of run `r1`
- **WHEN** the read runs for `a1` with `role` `step_output`
- **THEN** it gives the three rows, and `total` is 3
- **AND** the row of `by_group.csv` has `ownerKind` `thread`, `threadId` `t-1`, and `runId` and `stepId` `null`
- **AND** the row of `notes/summary.md` has `ownerKind` `analysis` and `threadId` `null`
- **AND** the row of run `r1` has `ownerKind` `run` and `threadId` `null`

#### Scenario: A row with a run reads as a run row

- **GIVEN** a session row of `runs/r1/s1/output/a.csv` with the owner thread `t-1`
- **WHEN** a replica of a release with no owner column registers the same path for run `r1`, and it keeps the owner thread `t-1`
- **THEN** the read gives the row with `ownerKind` `run`, the run `r1`, and `threadId` `null`
- **AND** the report pin holds the row as a member

### Requirement: One read gives the artifact count of each run of a list

The state module MUST give a grouped read that takes a `Querier`, an analysis id, and a list of run ids. It MUST give one entry `{ runId, count }` for each run of the list that has a `step_output` row of the analysis. A run with no such row MUST have no entry, and a caller reads it as 0. The count MUST cover the `step_output` rows only, thus an `input` row never counts.

The read MUST run as one SQL statement for the whole list. An empty list MUST give an empty result and send no query. A failed query MUST ride the error channel as a `DbError`.

The run-completed card MUST get its artifact count from this read, with the one run of the card.

#### Scenario: The counts of a page of runs

- **GIVEN** run `r1` with 3 step outputs, run `r2` with no step output, and an input row of the analysis
- **WHEN** the read runs for `[r1, r2]`
- **THEN** it gives one entry, `r1` with the count 3

#### Scenario: One statement serves the list

- **WHEN** the read runs for a list of 20 run ids
- **THEN** it sends one query

### Requirement: One read gives the origin of each path of a list

The state module MUST give a read that takes a `Querier`, an analysis id, and a list of workspace-relative paths. It MUST give one entry `{path, runId, stepId}` for each path of the list that has a ledger row of the analysis. `runId` and `stepId` are the `source_run` and the `source_step` of the row, or `null`. A path with no row MUST have no entry.

The read MUST run as one SQL statement for the whole list, through the key `(analysis_id, path)`. An empty list MUST give an empty result and send no query. A failed query MUST ride the error channel as a `DbError`. The caller bounds the length of the list.

#### Scenario: The origins of a page of paths

- **GIVEN** analysis `a1` with the step output `runs/r1/s1/output/de.csv` of run `r1` and step `s1`
- **AND** the input row `data/inputs/f1/counts.csv` of `a1`, and a row of analysis `a2` at `runs/r1/s1/output/de.csv`
- **WHEN** the read runs for `a1` with `runs/r1/s1/output/de.csv`, `data/inputs/f1/counts.csv`, and `runs/r1/s1/output/none.csv`
- **THEN** it gives two entries: `de.csv` with `r1` and `s1`, and `counts.csv` with `null` for each
- **AND** the path `none.csv` has no entry

#### Scenario: One statement serves the list

- **WHEN** the read runs for a list of 200 paths
- **THEN** it sends one query

#### Scenario: An empty list

- **WHEN** the read runs for an empty list
- **THEN** it gives `ok([])` and sends no query

### Requirement: The package root exports the artifact list reads

The root barrel of the package MUST export the paged ledger read, the origin read, and the grouped run count. It MUST also export the types of their query and their entries. The type of an entry of `extensionCounts` is one of these types. An embedder MUST reach them with no deep import.

#### Scenario: An embedder imports the reads from the root

- **WHEN** an embedder imports the reads and their types from `@inflexa-ai/harness`
- **THEN** the imports resolve

### Requirement: A host deletes the session rows under a folder that it removed

The state module MUST give a delete of the session rows (the owner is a thread or the analysis, with no run, and not an `input` row) of one analysis whose path is under one of a list of analysis-relative folders. A folder MUST be two non-empty segments with no trailing `/`, for example `report-sessions/t-1`, and the delete MUST refuse a different folder before it sends a statement. A path is under a folder when its first two segments are the folder and it has a third segment. The delete MUST NOT change a run row, a row of a different analysis, or a row of a folder that is not in the list. It MUST send one statement with no name. Thus Postgres plans it for the list that it gets and hashes the list, and its cost MUST NOT grow with the product of the folders and the rows. A generic plan (a named statement, or `plan_cache_mode = force_generic_plan`) does not hash the list. An empty list MUST send no statement. A host that removes the folder of a session calls it with the folders that it removed.

#### Scenario: The rows of a removed report folder

- **GIVEN** analysis `a1` with the session rows `report-sessions/t-1/derived/a.csv` and `report-sessions/t-10/derived/b.csv`, and a step row
- **WHEN** the delete runs for `a1` with the folder `report-sessions/t-1`
- **THEN** only the row of `report-sessions/t-1/derived/a.csv` is gone

#### Scenario: A malformed folder is refused before the statement

- **GIVEN** analysis `a1` with the session row `report-sessions/t-1/derived/a.csv`
- **WHEN** the delete runs for `a1` with the folders `report-sessions/t-1` and `report-sessions/`
- **THEN** the delete fails, and the row of `report-sessions/t-1/derived/a.csv` stays

#### Scenario: The cost does not grow with the list

- **GIVEN** analysis `a1` with many session rows under many report folders
- **WHEN** the delete runs with one folder, and again with 1,000 folders
- **THEN** each delete sends one statement, and the planned cost of the second is less than two times the cost of the first
