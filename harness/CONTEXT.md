# Cortex Harness — context glossary

The domain language and the load-bearing architectural patterns of the OSS agent
harness. The hard decisions and their reasons are in the OpenSpec specs under
`openspec/specs/`, which is the source of truth for the harness design decisions.

## Domain

- **Analysis** — A long-lived, resource-scoped entity. It has a conversation
  thread, the files of its project (refer to **Index root**), and zero or more
  runs. Its identifier is `analysisId`, which is also the
  `threadId` and the `resourceId`. Its lifecycle is
  `created → active → archived`. Its paused work is in `cortex_paused_work`.
- **Index root** — A set of files that a project holds, for example the local files
  of a person. Its identifier is `indexRootId`, and it belongs to no single
  analysis. The **embedder** puts the files in place, before a call to the harness.
  The harness lists and reads them through the `HostFiles` port
  ([host-files](openspec/specs/host-files/spec.md)). The port
  `resolveProjectView` of the embedder names the index roots that a session can
  read. A file has the path `/project/{indexRootId}/…` in each tool and in each
  sandbox, and it is read-only there.
- **Key of a file** — An opaque text that the host gives, and that stays when the
  host moves the file to another path, also in another index root. A path says where a file is,
  and a key says which file it is. `HostFiles` names it in a listing (`fileKey`), and
  `fileKeysOf` asks for the keys of some paths. What the harness knows about a file
  hangs on the key: the words of an agent, the source of a download, and the regions
  ([file-key](openspec/specs/file-key/spec.md)). No agent sees a key.
- **Listed file** — A file or a dataset of an index root as the last look saw it, in
  `cortex_listed_files`. It says where the file of a key is now. A look replaces it,
  and no other record refers to it by its path.
- **Output** — A file or a dataset that a step, a run, or a chat wrote, in
  `cortex_outputs`: the path at that time, the hash, the step, and the key of its
  stored copy. A move of the file does not change it. An **item** is a listed file or
  an output ([project-items](openspec/specs/project-items/spec.md)).
- **Data profile** — What the files of one index root are. Each index root has one
  profile, and each analysis whose view holds the index root reads it
  ([index-root-data-profile](openspec/specs/index-root-data-profile/spec.md)). The
  embedder starts it with `CoreRuntime.triggerIndexRootProfile`, and no read starts
  it. One transaction claims the row of the index root and puts the workflow
  `index-root-profile` into the queue `data-profile-by-organization`. A trigger
  during a profile sets a flag, and the end of that profile starts one more attempt
  in its transaction. The host gives the count of profiles that run at one time on
  one server (`profileConcurrency`), and one organization has at most one of them.
  The host also gives the priority of a trigger. The workflow lists the files and
  saves their facts. Then it runs the profiler agent in a sandbox. A profile whose workflow died reads as `failed`, and
  the next trigger starts it again. The work list of an analysis does not hold a
  profile.
- **Run** — One execution of a workflow against an analysis. Its identifier is
  `runId`, a bare UUID that *is* the DBOS `workflowID`. There is no composite
  prefix and no separate `workflow_id` column. A run has a run directory at
  `runs/{runId}/` in the workspace tree of the analysis, with one subdirectory for
  each step. The `runId` and the durable `RunSession` are minted at the async edge,
  before `DBOS.startWorkflow`. The session rides in the workflow input, and DBOS
  replay builds it again on resume.
- **Step** — One node in an analysis plan DAG. Each step runs in its own sandbox
  container. The DAG is **dependency-gated**. The parent
  workflow starts the child workflow of a step when each of its `depends_on`
  steps is complete. There is no wave batching, and the scheduler admits no step
  against a budget. The step agent acquires its sandbox, and the lease grant
  admits the sandbox against the budget. A step that waits for a dependency stays
  `pending`. A topological *level* can be computed for the UI, but it never gates
  the execution. A step ends in one
  of three terminal states:
  - **`completed`** — the agent stored its deliverables and ended cleanly.
  - **`blocked`** — the agent called `report` to declare, with a reason, that
    it could not do the step. This is a distinct, honest terminal status, and
    it is final.
  - **`failed`** — an unexpected error.

  A step that is `failed` *or* `blocked` skips only its transitive dependents.
  The other branches of the plan continue.
- **Step deliverable** — The output of a step is its **persisted files**: the
  scripts that it wrote (`scripts/`), the data that those scripts computed
  (`output/`), and the figures (`figures/`). The conclusions come from those
  computed output files, which come from the input data. A conclusion never comes
  from the stdout of `execute_command`. An agent that cannot make those files
  calls `report`, and it does not improvise an inline result. The harness
  does not conclude that something went wrong from a count of the outputs. Honesty
  is structural, because the blocker tool gives it, and a real error shows as
  `failed`.
- **Blocker** — The terminal escape hatch. An agent calls `report({ reason })`
  when it genuinely cannot do its work (`tools/sandbox/report-blocker.ts`).
  Examples are absent data, a tool that is not available, and a broken
  environment. For a **step** agent it gives the `blocked` status. For the
  **run agent** it ends the run with the synthesis outcome `skipped_blocker`,
  which is not fatal, because the analysis steps already delivered.
  Interpretive aggregation that honestly has nothing to add is not a run
  failure.
- **Sandbox** — An ephemeral container that runs the sandbox HTTP worker. The
  harness submits a command with `POST /exec`, and then it polls
  `GET /exec/{execId}?since={cursor}` for `{ status, events[], cursor, result? }`.
  It does not hold a long-lived `/exec` stream. The sandbox initiates nothing, and
  each request carries the exec token of the machine.
- **Exec step (`sandbox.exec`)** — One sandbox exec, in one DBOS step
  (`sandbox/exec.ts`). The exec id is `${workflowId}:${stepId}`, from the step
  that runs the exec, thus one step holds one exec. The step submits the command,
  polls until the result or the deadline, and emits the sandbox events from
  inside the step. It reads the cancel state of its workflow each 10 s. The
  deadline is the timeout of the command plus a grace. A command with no timeout
  gets 3600 s, and a step has no deadline of its own.

  Sustained `unavailable` polls escalate to an `isAlive` probe
  (`sandbox/liveness.ts`). A dead machine gives the synthetic-failure result with
  no wait for the deadline. A step that runs again on recovery submits the same
  exec id, and sandbox-server gives the existing record.
- **Lease** — How a consumer holds a sandbox (`sandbox/leases.ts`). The consumer
  binds a lease key (a tool gives the id of its workflow), acquires a size, runs
  its execs on the lease, and releases it. One key holds at most one active
  lease. The lease table `cortex_sandbox_leases` has one row for each lease: the
  request, the grant, and the current machine. Each request makes a new lease.
- **Lease object** — The durable object `sandboxlease`, which guards the row of a
  lease. Its id is `{analysisId}:{leaseKey}:{uuid}`. The method `start` runs the label gate
  and the spawn, `release` removes the machine and the exec records, and `tick`
  removes the machine of an idle lease. No method lives as long as the lease. The
  consumer calls the methods through the mailbox, thus they are not children of the
  consumer, and a cancel of the consumer does not stop them. The consumer waits for
  the grant against the one budget. A refused spawn with the suspend flag pauses
  `start` under the work of the consumer, and a release cancels such a `start`.
- **Replaceable machine** — A machine of a lease holds no state of the work. The
  state is the files, the exec records in the records directory of the lease
  (`.sandbox/exec-records/` under the workspace root, which no workspace tool
  shows), and the checkpoints of the consumer. Each exec gets its own `TMPDIR`.
  Thus the module removes an idle machine, and the next exec gets a new one with
  no note to the agent.
- **Sandbox confinement** — The sandbox has no egress, and only the host reaches
  its exec port. On Docker, an in-container `iptables -P OUTPUT DROP` firewall
  confines it: a root entrypoint with `CAP_NET_ADMIN` installs the rule, and then
  `setpriv` drops to the workload user. The exec port is published to
  `127.0.0.1` only. On
  K8s, a NetworkPolicy of the deployment admits only Cortex to the sandbox port,
  and it denies each egress. There is no gateway sidecar and no `--internal`
  network.
- **Sandbox reconciler** — A `@DBOS.scheduled` workflow (`sandbox/reconciler.ts`)
  that each minute compares the machines of the backend with the lease rows. It
  removes each machine that is not the current one of a granted lease. It releases
  each lease whose owner ended, and it sends a `tick` to each lease that no exec
  used for the idle period. It deletes the row of a released lease when the backend
  has no machine of it. A machine whose lease has no row goes away only when a
  liveness probe finds it dead
  ([sandbox-leases](openspec/specs/sandbox-leases/spec.md)).
- **Workspace** — The analysis file tree and the outputs in it under one
  consistent path model that each agent shares (refer to **Workspace path model** below). The
  host root of the tree comes from the `resolveWorkspaceRoot(resourceId)` seam of
  the embedder ([workspace-root-resolution](openspec/specs/workspace-root-resolution/spec.md)):
  the embedder has *where* the tree of each analysis lives, and the harness has the
  layout inside it. A sandbox always sees it at `/{resourceId}`. The workspace has
  two surfaces with different requirements:
  - **Read surface** (`WorkspaceFilesystem`) — `read_file`, `list_files`,
    `file_stat`, `grep`, and the semantic `workspace_search`. It is
    **sandbox-independent**, thus it is available to an agent with no sandbox.
    The conversation agent reads and searches the workspace, holds the two file
    tools, and never holds a sandbox. The tool of the agent and a route of a host
    search with one function, `searchReadableFiles` (`workspace/file-search.ts`).
    A person can also search a project with no analysis open. `ReadAccess`
    (`workspace/read-access.ts`)
    decides each path for the session. Then it lists or reads through
    `HostFiles` (`workspace/host-files.ts`), the port of the embedder. The port
    gives pages of a folder, and ranges of a file at a version. The embedder
    decides if the bytes come from a disk or from a storage. The harness ships
    the realization for a disk, `createWorkspaceDiskFiles`
    ([host-files](openspec/specs/host-files/spec.md)). The harness reads finished
    work the same way, because the folder of a step can leave the disk after its
    run: the step summaries, the synthesis of a run, and an input of a step that
    is not on the disk. It opens only the files of the current step directly.
  - **Mutate surface** (`WorkspaceMutator`) — `write_file` and `edit_file`, plus
    the raw `execute_command` chokepoint. Only `execute_command` is
    **sandbox-gated**. `write_file` and `edit_file` resolve the path, confine it
    to the writable working directory of the agent, write with the host
    filesystem, and record the provenance. The confinement is the
    `resolveForWrite` prefix check plus the symlink checks. All of that is
    behind the one `WorkspaceMutator` seam, and no tool does it again.
    `execute_command` defaults its `cwd` to the same working directory.
- **Workspace working directory** — Each agent run has one writable **working
  directory** that the composition root supplies. A plannable step gets
  `runs/{runId}/{stepId}`. The data profiler gets `runs/data-profile/profile`. The
  conversation agent gets the analysis root. Thus a chat turn can write each file of its own analysis tree, and
  each successful write emits one `write-file` provenance session event. The
  working directory is the `cwd` of `execute_command` for that agent, and it
  is the confinement root for its writes.
- **Workspace path model** — One resolution rule across each file tool
  (`read_file`, `list_files`, `file_stat`, `grep`, `write_file`, `edit_file`,
  `execute_command`) and the scripts that agents run:
  - **A relative path is frame-local.** It resolves against the working directory
    of the agent. `output/x.csv` names the same byte when a script writes it, when
    `write_file` writes it, and when `read_file` reads it again.
  - **An absolute `/{resourceId}/…` path is canonical and frame-independent.** It
    ignores the working directory and resolves against the analysis root in each
    frame. This is the interchange format. A path that crosses an agent boundary
    or a frame boundary MUST be absolute. Examples are a path passed to a
    sub-agent, a path stored in working memory, and a path in a plan.
  - **A read roams, but a write is confined.** A read resolves anywhere in the
    analysis tree, and it is read-only outside the working directory. A write
    outside the working directory gives `out_of_prefix` with no I/O. A path out of
    the tree or in a different analysis gives `out_of_scope`.
  - The reserved artifact-subdir names (`scripts`, `output`, `figures`, `logs`,
    `notebooks`) MUST NOT be step ids. Plan validation rejects them, thus a step
    directory never collides with a subdir convention. Refer to
    [harness-workspace-tools](openspec/specs/harness-workspace-tools/spec.md).
- **Agent catalogs** — The host gives one `AgentCatalog` for each owner through
  `AgentCatalogs.for(owner, session)`. The role of an agent selects the owner
  (`catalog/owner.ts`). The chat agent and the analogy agent read the catalog of
  the person who owns the thread (`{ kind: "user" }`). The planner, the
  executors, the profiler, the run agent, and the reporter read the catalog of the
  analysis (`{ kind: "analysis" }`), because their output belongs to the analysis.
  The session lets the host read its stores under the credential of the work. A
  credential, a template, and an MCP connection come from the catalog of the owner
  only, and the harness reads no catalog at the boot.
- **Skills** — Runtime knowledge packs (`skills/<name>/SKILL.md` plus
  `references/`). Each agent attaches them in the agent catalog, and the
  `skill_search` and `skill_read` tools surface them to the agent through the
  `SkillStore` of the catalog. The search is by keyword, not by vector.
  `omics-general` is a default skill of each built-in executor.
- **Package store** — The host directory with the pool, the farms, and the
  graph, mounted read-only at `/mnt/libs`. The sandbox images bake no analysis
  package: the store is the one source of a library. The term replaces
  "lib store" everywhere.
- **Pool** (`store/`) — The content-addressed directories of the store, one
  per installed distribution, write-once. Ten analyses that use one package
  version share one copy.
- **Store-directory markers** — Two one-line files inside each pool
  directory. `.inflexa-pin` holds the request identity, `name==version`.
  `.inflexa-hash` holds the full sha256 of the sorted tree, because the
  directory name carries only its first 16 characters. The content hash and
  the farm links exclude the markers, and they exclude uv's own `.lock` too.
- **Farm** — The per-analysis symlink tree into the pool. A backend resolves
  it through the required `farmSource` config at each `createSandbox`, and it
  mounts as a second read-only bind nested inside the store bind. Under
  `toolchainSource: "image"` the farm container path is `/mnt/libs/farm`.
  Under `"store"` (or absent) it stays `/mnt/libs/current`, because the baked
  resolvers of the old images name it. A farm carries exactly one metadata
  file, `inflexa.lock` — the mount gate and the package inventory read it.
- **Farm source (`farmSource`)** — The required backend config field that
  names where the farm of an analysis comes from. `fixed` names one farm for
  every analysis (the managed shape). `per-analysis` supplies a resolver of
  the embedder. The harness never invents a farm location.
- **Toolchain source (`toolchainSource`)** — The declared owner of the
  sandbox toolchain: `"image"` (conda at `/opt/conda`, Node at `/opt/node`)
  or `"store"`, with absent as `"store"`. The sandbox client carries the
  normalized value, and it keys the resolver env and the orient-core prompt
  text, which the agent composition reads from the client. The harness never
  infers its host.
- **Catalog** — The published default package set that the store download
  delivers, as the farm `farms/catalog` with its prepared caches.
- **Unpacking** — The phase of the catalog download after the last byte:
  the decompress of each layer, the `tar` extraction, and the member audit.
  The word is not "staging". That word stays with the farm staging swap and
  with the input staging of the CLI.
- **Graph** (`deps.json`) — The resolved dependency edges at the store root.
  `emit_deps.py` of the provisioner writes it, and a farm composition walks
  it as a lookup, never a resolution.
- **Provisioner** — The network-enabled container
  (`images/sandbox-provisioner`) that writes the pool and the farms. Five
  subcommands, one mode each: `build`, `acquire`, `prepare`, `reclaim`,
  `remove-farm`. It holds the compilers and an egress allowlist. The runtime
  image holds neither.
- **Acquisition** — An install into the pool, by the provisioner, with no
  farm work. It is two-phase. The run stages its graph nodes in a report
  file, and it never touches `deps.json`. The host commits after the load
  check passes inside the sandbox image.
- **Farm extension (`ExtendAnalysisFarm`)** — The optional seam behind the
  `link_packages` sandbox tool and the pre-launch link pass of
  `execute_analysis`. The realization of the embedder links host-staged
  packages into the farm of the analysis, live, with no restart.

## Session and capability seams

The identity model of the harness is **host-agnostic**. A session carries an
*opaque* auth capability that the harness forwards but never inspects. Each thing
that the harness reaches *outside itself* is an injectable **seam** that the
harness *declares* and an **embedder** *wires*
([harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md)).
Examples are:

- the issue of a durable run
- the record of an artifact
- the resolution of the call attribution.

The OSS build wires a trivial **local realization** for each of them. The harness
never branches on which realization is bound, and a unit test passes a fake.

### Session model

- **Session** — The per-request identity is two lifetime-typed bundles, built from
  immutable value objects (`Identity`, `Scope`, `Credential`, `Provenance`,
  `RunFrame`, `auth`). `RequestSession` is the live request value. It has no
  `RunFrame`, and it MUST NOT be JSON-serialized into durable state. `RunSession`
  is durable and JSON-serializable, it carries a `RunFrame`, and the
  `RunAuthorizer` seam (below) is its only constructor. An async or durable API
  accepts only a `RunSession`, thus async work that starts without an authorized
  run is unrepresentable. A workflow body never authorizes again: the `RunSession`
  rides in the workflow input, and DBOS replay builds it again on resume. A child
  workflow gets its input from `forStep(parent.runSession, stepId)`. The two
  bundles both satisfy the structural `AgentSession` type that the loop and the
  providers consume, and neither carries a resolved call-attribution header. Refer
  to [harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md),
  [harness-session-model](openspec/specs/harness-session-model/spec.md), and
  `src/auth/types.ts`.
- **`Identity`** — `{ user }`, always complete. It is the one part of the caller
  identity that the harness itself reads.
- **`Scope`** — The value that describes what the session acts on:
  `{ kind: "analysis"; analysisId; threadId? }`. The harness reads it for the
  routing and the storage, and the seams key their behavior off it.
- **`Provenance`** — `{ agentId; callPath }`, read-only. Code MUST NOT branch on
  `callPath`. It is for the `source` stamp of an event and for sub-agent lineage
  only.
- **`RunFrame`** — `{ runId; stepId? }`, present only inside a workflow run. Its
  presence is what makes a `RunSession` different from a `RequestSession` at the
  type level.
- **`Credential` (opaque)** — A branded value that the harness never reads. The
  harness only ever *forwards* it. The embedder side defines its concrete shape
  fully. The variant that an OSS reader meets is the trivial local one. The brand
  makes the promise "never branch on the credential kind" a type rule.
- **`AuthContext` (the opaque auth capability)** — The `auth` field that each
  session carries, and the **sole source** of the credential and the scope behind
  a session. There is no top-level `orgId` field and no top-level `credential`
  field. The harness forwards it untouched and never downcasts it. An embedder
  adapter can downcast its own concrete shape. The OSS build gives a trivial empty
  `auth` (`makeLocalAuth`, `auth/local-auth-context.ts`), and the local harness
  never inspects it.

### The capability seams and the hooks

The harness declares each seam as an interface. An embedder binds one realization
at the composition root.

Each method of a seam, and each hook, is a gate or a notice (`lib/hooks.ts`). A
gate gives a value that the operation must have. Its `err` fails the operation.
If the host sets `suspend`, the `err` pauses the work inside a workflow. A notice reports a
fact after the operation. Its `err` goes to the log, and the operation continues.

- **`RunAuthorizer`** (`execution/run-authorizer.ts`) — it changes the opaque
  caller `auth` into a durable `RunSession` at the async edge. It is the sole
  constructor of a `RunSession`, thus it is the single chokepoint where the
  in-process identity becomes the durable workflow identity. OSS realization:
  `auth/local-run-authorizer.ts` issues a `RunSession` with no remote mint, no
  reference, and no revoke, thus the authorization is purely structural. The
  `RunSession` holds a durable reference to the run credential, not a time-bound
  secret, because the work has no time limit. `authorize` also gives the id of the
  mandate, and the launch writes the id to the row of the run. `authorize` and
  `renew` are gates.
  `revoke`, `revokeByMandateId`, and `suspend` are notices. A pause for a person
  calls `suspend`, and a resume calls `renew` with the `auth` of the person before
  the work goes on.
- **`ArtifactRegistry`** (`execution/artifact-registry.ts`) — post-step artifact
  recording with content-attested lineage. `resultsOf` gives the files of a step that
  are its results, and the harness asks after the machine of the step is gone.
  `versionsRead` gives the version of each file that the step could read. The
  optional `readsOf` gives the record of the host of what the step received, for
  the provenance log.
  `register` takes the manifest of the step, and `sync` copies its bytes to
  permanent storage. Each one is session-scoped, and the adapter authenticates for each run off the session. OSS
  realization: `createNoopArtifactRegistry` registers nothing outside and reports
  zero failures, because the harness itself writes the outputs
  (`cortex_outputs`) around the call. It answers the two questions about the files
  from the disk (`createDiskStepFiles`). Its `sync` does nothing, because the bytes are already
  in the local workspace tree. `sync` is a notice, and each other method is a gate.
- **`RunCharge`** (`billing/run-charge.ts`) — the run-level billing bracket that
  `executeAnalysis` opens at the init and closes on the terminal path, for one of
  four reasons. `open` is a gate, and `close` is a notice. Local realization:
  `createNoopRunCharge` does nothing.
- **`UsageRecorder`** (`billing/usage-recorder.ts`) — one attributed
  `LlmUsageRecord` for each completed LLM call, delivered from the loop. `record`
  is a notice, and the loop does not wait for it. A consumer upserts on the
  replay-stable `recordKey` of the record.
  Local realization: `createNoopUsageRecorder`
  (`billing/noop-usage-recorder.ts`) drops each record.
- **`RunLauncher`** (`execution/run-launcher.ts`) — it starts a registered
  workflow under an id that the caller chooses. `launchWith` commits the rows of
  the caller and the start of the workflow in one transaction, thus a run or a data
  profile and its workflow exist together or not at all. The caller can give no input
  for the workflow. The rows then commit, and nothing starts. A caller can also name a
  queue with a limit. A tool uses this interface, and never the durability engine. One
  host-neutral realization, `createDbosRunLauncher`
  (`execution/dbos-run-launcher.ts`), is shared by each embedder.
- **`ProvLogStore`** (`provenance/recorder.ts`) — the provenance log of the host.
  `originOf` names the log of an analysis, and `append` adds signed entries. A host
  gives it to `bootHarness` as a part of `provenanceLog`, with the signer, the
  actors, and `phiFilter`. This filter says which free texts the log keeps, for
  example a command line, because an entry is permanent. The harness holds no rule
  about them. The recorder of the harness keeps each fact in `cortex_prov_events` first,
  and it sends the facts from there. Thus an answer of `retry` only makes them wait.
  An answer of `refused` makes a fact a gap for ever. `read` gives the leaves of an
  analysis in pages, and `writeDocument` keeps a document under its digest. With the
  two, the recorder makes a signed snapshot of an analysis that is quiet for 5
  minutes. If `provenanceLog` is absent, the harness keeps no fact. No local
  realization exists.
- **`AskDataReader`** (`workspace/data-reader.ts`) — the optional port to the data
  reader, which answers questions about a large file beside the data. The harness
  decides the path and its version first. The host then signs the grant and sends
  the read. `dataReaderBody` and `dataReaderAnswer` are the wire of
  `images/data-reader/CONTRACT.md`. If the port is absent, the chat agent has no
  `measure_` tool. No local realization exists, because only a host runs a reader.

Each hook is optional, except `canMakeRegion`. `syncSessionFile` is a notice, and each other one is a gate:

- **`resolveRequestHeaders`** (`providers/request-headers.ts`) — a gate on each
  model provider and on the embedding provider. The provider adds the headers
  that the hook gives to each request. If the hook is absent, the provider adds
  no headers.
- **`resolveSandboxLabels`** (`sandbox/types.ts`) — a gate on the configuration
  of the sandbox client. The client calls it at each spawn, on the Docker backend
  and on the K8s backend. It stamps each host label as the host gives it. If the
  hook is absent, the sandbox has only the harness labels.
- **`resolveReadVolume`** (`sandbox/types.ts`) — a gate on the sandbox part of
  `assembleCoreRuntime`, for the K8s backend. The sandbox module calls it before
  it makes a machine, with the session, the lease key, and the name of the
  machine. The hook gives a volume of the host. The machine mounts its
  index roots, its siblings, and its stored outputs from this volume, read-only.
  The writable folder of the step stays on the session volume. If the hook is
  absent, the session volume holds each tree.
- **`confirmStart`** (`sandbox/types.ts`) — a gate on the sandbox part of
  `assembleCoreRuntime`, for the K8s backend. The harness calls it each 2 s while
  a machine starts, with the input of `resolveReadVolume`. A failure removes the
  machine, and the start ends as at a failure of that gate. If the hook is absent,
  a start ends when the machine runs, when it fails, or after 5 minutes.
- **`canMakeRegion`** (`tools/workspace/file-regions.ts`) — a gate on the
  conversation part of `assembleCoreRuntime`, with no default. `draw_file_region`
  calls it with the session before each write. The host answers whether the person
  of the session can write in the analysis now. A `false` draws nothing.
- **`listPinnedFindings`** (`workspace/pinned-findings.ts`) — a gate on
  `assembleCoreRuntime`. Each turn of a conversation calls it with the session. The
  host gives the ids of the findings that the persons of the project pinned, the
  newest first. The harness reads their text from the memory, and it drops a pin
  whose analysis the session cannot read. A failure keeps the last list of the
  thread. Before each model request, the harness withholds each older list with a
  finding of an analysis that the session cannot read any more. If the hook is absent, no agent knows a pin.
- **`confirmAccess`** (`sandbox/types.ts`) — a gate on the sandbox part of
  `assembleCoreRuntime`. The sandbox module calls it with the session before each
  command, and each 30 s while the command runs. A refusal ends the command and its
  lease, and the work pauses or fails. During an outage of the host, a command that
  runs goes on. Its events and its result wait until the host confirms, and no next
  command starts. If the hook is absent, each command runs to its end.
- **`syncSessionFile`** (`workspace/session-files.ts`) — a notice for each file
  that a session writes outside a step, with its bytes and its owner: the thread
  for a file of a chat or of a report session, and the run for its synthesis. The
  call runs inside the durable step of the write. The run can end directly after the
  call for its synthesis, thus the host takes in the call each right that it needs
  later. A host that keeps the files of an analysis in its own store binds it.
  The runtime of `assembleCoreRuntime` also writes a row of the artifact ledger
  for each file of a thread, with the same owner, also when the hook is absent. A GitHub clone copy reaches the hook and gets no row.

### Embedder and composition roots

The program that embeds the harness and wires its seams. The harness exports
`assembleCoreRuntime` and the local seam realizations. The host has its transport,
its process bootstrap, and any adapter that is not local.

## Streaming

- **Chat data part** — A typed JSON event that a workflow emits. It is persisted
  in the DBOS-backed stream, and there is no separate JSONB blob. A consumer reads
  the harness contract types directly, with no AI SDK mapping.

---

## Architecture

### Workflow scope

- **A chat turn is a DBOS workflow** (`app/chat-turn-workflow.ts`). The turn id
  is the workflow id. The input holds ids, settings, and the sanitized user text,
  and no credential. Each model call and each tool call is a step. A sub-agent
  call starts a child workflow with the id `${workflowId}-${toolCallId}`. If the
  process stops in the middle of a turn, a recovery continues the turn from its
  checkpoints. Refer to [chat-turn](openspec/specs/chat-turn/spec.md).
- **A DBOS workflow** is reserved for a *durable operation*: a chat turn,
  `executeAnalysis`, and the data profile of an index root. **Each run that a
  sandbox backs is a DBOS workflow.** A report session is the exception: it
  renders in-process, and it is not a DBOS workflow. There is no in-process sandbox consumer.
  Each sandbox exec is a DBOS step of a workflow.
- **Legacy ephemeral rows** — No workflow of this runtime makes an
  `ephemeral:*` workflow id. An older release did, thus a database can still
  hold a `PENDING` row under that prefix. `sweepEphemeralWorkflows`
  (`runtime/dbos.ts`) marks such a row as cancelled before the DBOS launch, and
  the recovery query then excludes it. It is an upgrade migration, and it is
  not a category of workflow. Refer to
  [harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md).

### Application service layer

- **Application service (`app/`)** — Host-agnostic *ability* functions, lifted out
  of the transport edge so that each embedder can use them again. Each one is an
  `appFn(deps, params) → result` in the shape of `app/chat-turn.ts`. **Deps** are
  construction-time values and seams (`pool`, `provider`, `embedder`, the base
  paths, the model ids). **Params** are call-time (`analysisId`, `runId`,
  `session`, `emit`). The return is a typed result. An app-fn has the ability from
  end to end: load, compute, persist, and emit a *domain* event. It has none of
  the transport:
  - no stream framing and no SSE framing
  - no HTTP status code
  - no DBOS step boundary
  - no choice of the sink that `emit` writes to
  - no choice of the billing that the injected `embedder` carries.

  Its members include `runOpenTurn`, `prepareChatTurn`, and
  `assembleMessages`.

### Decomposition

- `executeAnalysis` is the parent workflow.
- For each wave there is one **child workflow for each sandbox-agent run**,
  dispatched in parallel with `DBOS.startChildWorkflow`. Each child body is the
  sandbox-agent loop, with one DBOS step for each LLM call and each tool call
  inside it.

### Post-step pipeline

After the sandbox-agent loop of a step returns, the child workflow body
(`sandbox-step.ts`) runs a **typed post-step pipeline**. It releases the machine,
and it asks the registry **one time** for the results of the step. Then it threads
that manifest, and the typed output of each stage, explicitly through the body:
`manifest → notes / step summary / hashed results → outputs → notes of the
outputs + step-detail emit`.

A stage output is a value that the body holds and passes downstream
(`PostStepArtifacts`), not shared mutable state. Thus there is no module-global
stash, the producer-to-consumer order is a type constraint, and
`collectStepOutputs` is a pure function of the threaded products.

**An integrity stage fails fast, and an enrichment stage degrades**
([artifact-manifest](openspec/specs/artifact-manifest/spec.md)). Artifact
**registration** and **sync** are content-attested lineage: a drift or a
whole-activity rejection is terminal, and it fails the step loudly. The comment
on `attestInputs` (`src/execution/reconcile-manifest.ts`) gives the
outcome of each input read. A transient registry error throws, and DBOS retries
it. A registry that is not available is a skip. The **metadata, summary, and
notes** stages stay best-effort (`safeRun` and `safeRunValue` log and
degrade), thus a flaky LLM describer never sinks a run of many hours.

The two post-step **LLM producers** (`generateFileMetadata`,
`generateStepSummary`) are wrapped in `DBOS.runStep`, thus their outputs are
checkpointed. The conditional terminal emits that they gate then become
replay-stable, and the LLM calls stop the re-fire on recovery
([harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md)). The
list of the results and the end of the registration are recorded too. The other
stages (sync, index) still run inline and run again on replay. A durable cache for
them is a deferred follow-up that the typed returns make possible.

**The file metadata and the summary continue the conversation of the step
agent** (`continueLoop`). Each request extends the prefix that the task cached.
Thus each continuation reads that prefix from the cache. The step agent declares
`submit_file_metadata` from its first request, and the task masks it. The
file-metadata continuation lets `submit_file_metadata`, `read_file`, and `grep`
run. The summary continuation follows the file-metadata exchange, and it lets
`read_file` and `grep` run.

**A note is what an agent says about files**
([file-notes](openspec/specs/file-notes/spec.md)). A note has a target, a
description, a kind from one closed list (`contracts/file-notes.ts`), and a
warning only when a reader needs one. The target is a file, a dataset, or a
group. The profiler and a step agent submit the same note. The harness computes
each fact (the members, the counts, the formats, the columns, the values of a
column), and a note holds none of them.

The request of a step lists the output files by their names, with equal files on
one line. The agent describes what a later step or a person will open. A file
with no note keeps its output with its facts. A note on a group is one row, thus
40 equal plots give one hit.

### Durable objects

An entity of the harness has one of three shapes
([durable-objects](openspec/specs/durable-objects/spec.md)):

| Shape | Use it for | Examples |
| --- | --- | --- |
| Durable object | An entity whose changes must occur one at a time | A sandbox lease |
| Workflow | A process with a start and an end | A run, a chat turn, a data profile |
| SQL table | Data that a query compares, lists, joins, or deletes together | Transcripts, runs, files, the rows of the leases |

Before you make an object, ask if one transaction can hold the change. DBOS can
enqueue a workflow in a transaction of the caller, thus a row and the start of its
work commit together, and a unique index or the lock of the row refuses a second one.
The launch of a run and the start of a data profile work this way
(`RunLauncher.launchWith`). Make an object only for a change that one
transaction cannot hold, for example the start of a machine.

DBOS puts no lock on an object. Thus each call goes through the **mailbox** of the
object (`runtime/mailbox.ts`): a queue with one partition for each object id, which
runs one method at a time. A lint rule refuses a call around the mailbox. Obey these
rules:

- An object is the smallest thing whose changes must occur one at a time. An
  analysis is a namespace of objects, not one object.
- An object can guard a row in SQL. It never holds a copy of the row.
- A method is short. A wait for capacity is in the caller. A wait for a person can
  be in a method only when another caller can end it.
- A call comes from a step or from outside a workflow. A call from a body would make
  the method a child of the caller, and a cancel of the caller would stop it.
- The id of an object starts with the id of its analysis, thus a purge finds its
  methods by one prefix.

### Workflow recovery

There is no standing component (the harness-durable-runtime spec). The embedder
supplies a stable `executorID` to DBOS. When the same executor identity launches
again, DBOS recovery can reclaim the in-flight workflows of its predecessor. The
harness gives no HTTP recovery route. Any operator-facing recovery control belongs
to the host.

### Sandbox exec

Refer to [harness-sandbox-exec](openspec/specs/harness-sandbox-exec/spec.md) for
the protocol and for the confinement.

Two distinct lifetimes. Do not conflate them:

- **Exec command** — one submit, then a poll until the result, in one DBOS step
  (`sandbox.exec`). There are many for each sandbox, and most are near-instant
  (`ls`, `find`). The exec id is `${workflowId}:${stepId}`, from the step that
  runs the exec. sandbox-server runs the command in the background, and it dedups
  a repeated submit on the exec id. The step polls for the result, bounded by the
  timeout of the command, because one command can legitimately run for hours.
  **There are no per-exec heartbeats.**
- **Sandbox machine** — the machine of a lease. The sandbox-agent loop issues many
  commands into the *same* machine. Its concerns are machine-level: did it
  **start**, and is it still **alive** (not crashed, not OOMKilled, not
  node-lost). The lease has the lifecycle (the spawn, the replacement,
  and the teardown), and the step agent acquires and releases the lease with
  `acquire_sandbox` and `release_sandbox`.

Other facts:

- **Events are sandbox-lifetime, on-change, and coalesced.** The sandbox executor
  diffs its working tree, and it appends an event to the ring of the exec only
  when the tree changes. The exec step reads the events with each poll, and it
  gives each new event to `emit` from inside the step. A write to the stream from
  a step is at-least-once, thus a step that runs again on recovery writes its
  events again.
- **A sandbox event is folded into a typed per-step part in the sandbox-step
  body.** A raw per-exec event never reaches the observer as it is. One translator
  in the `emit` chokepoint of `sandbox-step.ts` maps it to the typed part that the
  UI renders. The `tool-started` of the agent loop becomes `data-step-activity`
  with phase `executing`. The surface reads the `detail` of the loop event. The
  phrase is the tool name, then the detail. If the event has no detail, the tool
  name is the phrase.

  The `file-tree` delta of the executor becomes `data-step-file-tree`. The body
  folds the per-exec `added`, `modified`, and `removed` deltas into a per-step path
  set, and it emits the **full** tree as nested nodes. Each node has a name, a
  type, and for a directory its children, thus a consumer never splits a path. Both parts use a stable
  per-step reconciling id, thus the run-stream fold and the observer collapse them
  latest-wins. A repeated delta changes no tree. After a recovery, the live tree
  holds only the deltas of the execs that ran in the new process. The terminal
  `walkArtifacts` tree reconciles onto the same file-tree id at the end of the
  step.
- **Completion** — sandbox-server keeps the completion payload in the record of
  the exec, and the next poll returns it as `result`. It also writes each record
  to the records directory of the lease, and a new machine of the lease reads them
  at its start. Thus a recovered step that submits again gets the first result,
  also on a new machine, and the command does not run again. A record that was
  `running` when its machine went away becomes a synthetic failure with the
  reason `sandbox-replaced`.
- **Liveness is per-sandbox-machine, not per-exec.** The oracle is the backend
  inspect (`SandboxClient.isAlive(sandboxRef)`). The exec step is its own
  fail-fast: sustained `unavailable` polls escalate to an `isAlive` probe
  (`sandbox/liveness.ts`), and a dead machine gives the synthetic failure in the
  step, with the memory limit of the grant. The exec forgets the dead machine, thus
  the next exec gets a new machine. Nothing runs the exec again.
- **A cancel reaches the exec step through a status read.** A DBOS step does not
  see a cancel of its workflow. Thus the exec step reads the status of its
  workflow each 10 s, and it throws on `CANCELLED`. The command in the sandbox
  runs on until the lease ends: the sweep of the reconciler finds its owner
  terminal.
- **The spawn is keyed, and the lease cleans up.** The name of a machine comes
  from the workflow id of the `start` that spawns it. Thus a rerun of the
  spawn step adopts the existing machine, and it does not leak a second one
  ([harness-sandbox-exec](openspec/specs/harness-sandbox-exec/spec.md)). The
  lease removes its machine at each normal end, and the **sandbox
  reconciler** covers each other end. Refer to its glossary entry above.

### Stream model

- One DBOS-backed stream for each workflow. A live consumer and a historical
  replay read the same source.
- A run reads with no AI SDK format mapping. A consumer reads the typed events of
  the harness contract directly.
- A chat turn writes the UI message chunks of the AI SDK with the writer of
  `@dbos-inc/vercel-ai`, and each fact of the harness is one `data-harness-frame`
  chunk. The reader of the harness (`loop/chat-stream.ts`) converts each chunk to
  a `ChatFrame` at its edge. It merges the stream of each sub-agent child that the
  turn names, thus a host gets the frames of the sub-agents too.
- Typed UI parts (RunStarted, DagState, StepActivity, StepOutput, RunCompleted,
  and others). **Each event is persisted, and the fold happens on read**: each
  part is written to the one DBOS stream, and a reconciling event is folded
  latest-wins by `id` on read. Thus the read stays bounded although the storage is
  append-only. The coalescence (no heartbeats, and an on-change tree only) keeps
  the volume tractable on a run of many hours.
- **The run agent reports a run to each subscribed thread**: its `progress`, its
  `ask`, and its report at the end of the run. The conversation agent reads
  where the outputs are with `inspect_run`, and it asks the run agent why. The
  DAG schedule is dependency-gated and budget-admitted, not wave-batched. Refer to
  [harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md) and
  [resource-budgeted-scheduling](openspec/specs/resource-budgeted-scheduling/spec.md).
  The scheduler loop selects the next finished child with **`DBOS.waitFirst`**, a
  checkpointed "who finished first". It does not use `Promise.race` over
  `getResult`. The race winner is not checkpointed, thus it reorders the
  downstream operations that consume a function ID on replay
  ([harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md)).

### Dependency injection

- **A construction-time dependency** (long-lived, shared, immutable) is injected
  when a module is built: `Pool`, `ChatProvider`, `EmbeddingProvider`, `Logger`,
  the `SandboxClient` factory, and the five seam realizations. **A call-time
  value** (request-scoped) is passed as an explicit parameter: `Session`,
  `AbortSignal`, and `EmitFn`.
- A module is a **factory closure**: `createX(deps) => { op1, op2 }`. A module
  with one operation is a free function that takes the deps as leading
  parameters. There are no classes, no god-ctx, no ALS, and no magic-key bag.
- **There is no ambient dependency accessor.** A process composition root
  constructs `env` and `pool` one time, and it threads them as constructor deps.
  No module reaches for a dependency. `getPool()` is a pool factory and a test
  seam, not a hidden request context. The conversation-agent factory is a nested
  composition root: it receives its deps from the root and explodes them apart for
  each tool. `ToolContext` is `{session, signal, emit, ask, invocationId, by, turnUsage}`,
  which is request-scoped values only, with no injected deps.
- **A process fact is exempt.** State that is one for each process, write-only,
  and never faked stays module-level: the `lifecycle.ts` draining flag, the
  `otel.ts` init guard, and the OTel instrument handles. Injection of it buys no
  testability. A dependency is something that you can swap or fake. A process fact
  is a truth that is one for each process. Refer to
  [harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md),
  and to the 2026-05-29 amendment in it.

### Loop primitives

- **`ChatProvider`** — AI SDK-backed. The AI SDK `ModelMessage` is the lingua
  franca of the harness everywhere: the loop, the memory persistence, and the DBOS
  step cache. Signed provider metadata (an Anthropic thinking signature, a cache
  control) rides provider-scoped in `providerOptions`. A provider is built from an
  AI SDK `LanguageModel` instance that the embedder supplies, or from an endpoint,
  key, and model configuration (`anthropic`, `openai`, or `openai-compatible`). It
  advertises `capabilities.toolCalling`. Refer to
  [harness-providers](openspec/specs/harness-providers/spec.md). It has one
  method:
  - `bind({ session, reasoning?, live }) → BoundModel` — the model of one run
    under the retry envelope of the provider, and the call settings of each
    request. The AI SDK drives each request. A call with a live reader retries
    only before its first output part. After the last attempt, a failed call
    throws a `ResultError` that carries the classified `ProviderError`.

  An output-token truncation shows as the AI SDK `finishReason: "length"`, thus
  the loop sees exactly one truncation signal.
- **`EmbeddingProvider`** — a separate narrow interface for the embeddings, and
  `providers/types.ts` declares the two provider interfaces. It
  takes a `ResolvableSession`, thus a person can embed a search of a project
  with no analysis. `minSimilarity` is the measured lowest similarity of a hit
  by meaning for the model. With no value, a search gives at most the 5 nearest
  hits by meaning.
- **`defineTool({id, description, inputSchema: ZodSchema, execute(input, ctx) => result, describeCall, view})`**
  — `ctx` is `ToolContext = {session, signal, emit, ask, invocationId, by, turnUsage}`,
  which is request-scoped values with no deps. `tools/define-tool.ts` has it. The
  `z.toJSONSchema()` of Zod 4 emits the tool input schema that the AI SDK accepts:
  a top-level object only, and it rejects a union at construction. A tool that
  carries deps is a factory closure (`createXTool(deps)`) that captures the deps
  and calls `defineTool`. Inside a workflow, each call of a tool is one durable
  step. Thus a tool body must be safe to run again from its start. Refer to *The
  loop*.

  A tool gives each effect on process-local state as a **call record**: its ok
  value carries the record (`withToolCallRecord`), and its `foldCallRecord`
  applies it. The record rides under a symbol key, thus the model never reads it.
  The error contract: an expected outcome, which
  includes "not found", is a data variant of the result type. An unexpected
  failure throws or gives `err(ToolError)`, and the loop maps it to a
  model-visible error tool result. A Zod input-validation failure gives an error
  tool result at the boundary, without a call to `execute`.

  `view` is a required decision, as `describeCall` is. Give a `ToolCallView`
  or `"none"`. A `ToolCallView` has the optional members `input`, `result`, and
  `error`. These members give the values that a host shows for a call.
  `"none"` declares that no call of the tool shows a value. `defineTool` drops
  the sentinel, thus a tool that declares `"none"` has no `view` key. Refer to
  the `tool-call-values` capability.
- **`describeCall(input) => string` is the call-time counterpart of
  `description`** (the `tool-call-detail` capability). `description`
  self-describes the tool at attach time. `describeCall` self-describes one
  invocation, thus a surface renders four `read_file` calls as four
  distinct lines. The decision is required: give a function or `"none"`. The
  function is synchronous, pure, and typed against `z.infer<Schema>`. The
  function is colocated with the schema, because that is the one place where
  the compiler checks the two against each other. The loop computes
  the detail best-effort at dispatch: it does `safeParse` on the raw model input
  first, and it calls the hook only on success. A `tool-started` event is emitted
  BEFORE dispatch-time validation, thus the value there is unvalidated. It
  guards the call, and it drops the detail on any failure. The normalization
  happens one time at the emit site, never in tool code: one line, control
  characters stripped, secrets redacted, and a cap of 120 characters. A host
  renders the string and parses nothing out of it. The activity surfaces read
  the `detail` of the loop event. The loop event carries no raw input, thus no
  surface computes a detail from a tool name and an input.
  Nothing is persisted, thus the storage stays the pure model transcript.
- **`tool-finished` reports `outcome: "ok" | "error" | "denied"`**, not an error
  boolean ([harness-agent-loop](openspec/specs/harness-agent-loop/spec.md)). The
  loop already separates a denial from a recoverable tool error in the control
  flow, because a denial hard-stops the turn. Thus the observation channel carries
  the same distinction, and a user who rejects an approval no longer sees their
  own decision reported as a fault. It is one three-state field, not two booleans,
  which would admit the impossible "not an error, but denied".
- **There is no processor pipeline.** The SOUL kernel and the conversational
  personality are a static `systemPrompt` composition in the agent definition. The
  input sanitization (`normalizeUnicode`, a trimmed `redactSecrets`) is two
  functions, applied one time to the user input in the chat route. The analysis
  context is injected at the message assembly of the chat route.
- **Sub-agents** — exposed as regular tools. The `execute` of such a tool calls
  `runLoop(subAgent, prompt, childSession, opts)`, where `childSession` derives the
  agentId and the callPath from the parent, through
  `forSubAgent(ctx.session, childAgentId)`. The examples are `planner`
  and `analogical-reasoner`. There is no special delegation
  primitive and no message stripping. A sub-agent transcript is ephemeral. The
  workflow-decides path uses `runLoop` directly, with no tool wrapper.
- **The loop** (`loop/run-loop.ts`) —
  `runLoop(agent, messages, session, opts) → { messages, finish, steps }`,
  where `finish = { reason, cappedOut, usage?, turnUsage? }`: the terminal finish
  reason, and whether the step cap ended the run. `steps` holds each completed
  request and the tool calls of its reply, with the output of each call. The AI
  SDK `streamText` drives the requests.

  Inside a DBOS workflow, `durableCalls` of `@dbos-inc/vercel-ai` makes each model
  call a step named `<agentId>.model`. `durableTools` makes each tool call a step
  named `<tool>.<toolCallId>`. Outside a workflow, each call runs directly. Thus
  the same loop serves a chat turn, a workflow step, and a sub-agent. The loop
  emits orchestration events stamped with `source` from `session.callPath`.

  Each request of a conversation declares the same tools and the same tool
  choice. A signed thinking block and the prompt cache bind to that prefix.

  At the step cap, the run ends, and the finish reports the cap. A reply cut at
  the output limit also ends the run. At each exit, the loop answers each tool
  call that has no result with a not-run error result. It removes no message, and
  it changes no message.

  `LoopOptions.onRound` is an optional round sink. The loop gives the sink each
  message that it appended, one round at a time. It calls the sink before each model
  request, at each exit, and before a throw. The loop awaits the sink, and it knows
  no store. A durable loop passes no sink, because a DBOS replay runs the loop body
  again.

  `LoopOptions.compaction` is an optional compaction policy. With a policy, each
  request sends the view of the transcript. The loop compacts through a pass of
  the observation log (`loop/observation.ts`). A pass runs at the start of a
  turn when the prompt cache is cold and the unobserved messages hold at least
  30,000 tokens. A pass also runs before each task request whose latest input
  passes the hard cap of the policy.

  A pass sends the messages that no pass read to an observer on a small model,
  in chunks of at most 50,000 tokens. The observer gives dated observations with
  a priority, and the loop appends them to the log. A reflector condenses a log
  over 40,000 tokens. Each request of a pass is its own one-request loop on the
  observer provider, thus it is a durable model step, and it is not a request
  of the conversation. Then the loop appends an observation marker with the
  full log, and the next request starts at the marker.

  A pass with no log appends no marker, and the run compacts no more. Only the
  root loop of a chat turn gets a policy.

  The outcome of an agent comes from `steps`. Each agent has one selector over the
  recorded tool calls and their results, for example `blockerOf`
  (`tools/sandbox/report-blocker.ts`). A submit tool checks one submission, and it
  does not end the run. Thus a replay selects the same outcome. When a run ends
  with no outcome and no abort, `runWithSalvage` sends one salvage request. Only
  the terminal tools of the agent can run in it.
- **The call policy** (`loop/call-policy.ts`) — `LoopOptions.policy` holds the
  mask, the budget, and the guard of a run. The mask (`ToolMask`) gives the tools
  that can run for each request. It is `"none"`, or `{ allow: [...] }` with the
  ids of the tools. The budget gives the maximum count of calls of a tool in one
  run. The guard refuses the repeated calls of a set of tools. A request still
  declares each tool of the agent.

  The loop applies the policy in the `toolApproval` of the AI SDK, in the order of
  the calls of a round. A refused call gets an error result that gives the reason,
  and its tool does not run. The run continues. Refer to
  [harness-agent-loop](openspec/specs/harness-agent-loop/spec.md).
- **The follow-up request** (`loop/run-loop.ts`) —
  `continueLoop(agent, conversation, request, session, opts)` continues an
  existing conversation of an agent with one harness request. It appends the
  request as a synthetic user message, thus the request opens no turn in a stored
  thread. It sends the system prompt, the declared tools, and the tool choice of
  the conversation, and a mask limits the tools that run. It returns only the new
  messages, the steps, and the finish.

  An accounting agent id names its usage records, its token counters, and its run
  metrics. The salvage of `runWithSalvage`, the file metadata, and the step
  summary are follow-up requests.
- **The cut of a long tool result** (`loop/tool-output.ts`) — the tool adapter
  measures each tool result inside the step of the call. Thus the step output
  holds the excerpt, and a rerun of the call gives the same excerpt.

  A text longer than `TOOL_RESULT_CAP`, 32,768 characters, becomes an excerpt.
  The excerpt gives a line that states the cut, the first 4,096 characters, a
  marker line, and the last 8,192 characters.

  When the run has a `toolOutputStore` and the agent declares
  `read_tool_output`, the adapter keeps the text. A rerun of the call gives the
  same reference, and the excerpt gives that reference.
  `read_tool_output` reads a kept text by its reference: a window of characters,
  or the matches of a pattern.
- **Each tool call is one step**
  ([harness-tools](openspec/specs/harness-tools/spec.md)). The tool adapter
  (`loop/tool-adapter.ts`) makes an AI SDK tool from each harness tool, and
  `durableTools` wraps each one. The AI SDK starts the calls of one reply
  together, in stream order. A tool that starts a child workflow (`startsWorkflow`, for
  example a sub-agent) runs in the workflow body, because a step cannot start a
  workflow. The sandbox exec of `execute_command` runs inside its tool step.

  The adapter changes an `err` and a throw into an error result that the model
  reads. A cancel of the workflow passes out of the loop. The step output holds the
  value, the call record, and the pictures. After the round, the loop folds the
  call record of each call in call order, on the first run and on each replay.
  Thus process-local state, for example the lineage collector of a step, gets the
  same records after a recovery.

  The adapter writes the `tool-started` and `tool-finished` events of a call
  inside the step of the call. A write from a step is at-least-once, and each
  reader keeps the latest part for each id
  ([harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md)).

  A quiet tool (`quiet: true`, for example `remember`) is plumbing
  of the agent. The adapter writes no event for its call, and the model still
  reads the result. A quiet tool must be inline, and it cannot ask an approval
  or be a script tool. The loop writes the events of a refused call from the
  body of the workflow, thus a refused quiet call still shows
  ([tool-call-detail](openspec/specs/tool-call-detail/spec.md)).

### Memory

- **Thread history** — the `messages` table. A row stores an AI SDK model message
  in a versioned envelope (`{kind: "ai-sdk-model-message", aiSdkMajor, message}`).
  A legacy Anthropic row is backfilled at startup. A host opens a chat turn with
  the `open` of `CoreRuntime.chatTurns`. The turn stores its opening, and then each
  round when the round completes. The store appends each round in one transaction.

  The table `cortex_thread_turns` holds one turn record for each chat turn: the
  outcome, the usage rollup, the duration, and the origin. The outcome is `open` while the
  turn runs, and then `done`, `aborted`, or `failed`. The transcript read merges
  the rounds of a turn into one assistant message.

  The store deletes no row, and stored markers decide what a turn sends.
  `loadRecent` gives the view of the latest marker: the seed of a report thread,
  then the latest observation marker, then each later message. An older harness
  stored summary markers, drop markers, and exchange messages. A summary marker
  is a front of the view as an observation marker is, a drop marker keeps the
  newest turns after it, and an exchange message never joins the view.
  The view never holds an orphan tool result. It is conversation-scoped.
- **Memory module** — one port, `MemoryPort` (`memory/port.ts`), with the
  preferences of a user in an organization and the memory of an analysis
  ([memory-module](openspec/specs/memory-module/spec.md)). The memory of an
  analysis is a log of typed entries in `cortex_memory_entries`, for example a
  goal, a constraint, or a finding. No write changes an entry. A link from a later
  entry gives an earlier entry its state, for example `superseded`. The
  conversation agent writes with the tool `remember` and reads with the tool
  `recall_memory`. The end of a run adds the findings of its synthesis. The first
  turn of a chat gets a card with the preferences, the goal, the constraints, and
  the decisions. A later turn gets only the new entries of other chats and a few
  related entries. After an observation marker, the turn gets the card again.
- **No search finds an old message.** A conversation operates inside the view of
  its latest marker only. Refer to
  [harness-thread-store](openspec/specs/harness-thread-store/spec.md).
- **Workflow and sandbox agent loops** — no `messages` table. The durability is
  the DBOS step cache, and the debug method is read-side reconstruction from
  `dbos.operation_outputs`. The step cache holds the excerpt of a cut tool
  result, and `cortex_tool_outputs` holds its full text under the analysis and
  the reference. A text of a chat turn also names its thread. Refer to
  [harness-thread-store](openspec/specs/harness-thread-store/spec.md).

### Thread inbox and background calls

The OpenSpec capabilities `thread-inbox` and `background-calls` hold the
requirements.

- **Inbox item** — one row of `cortex_inbox_items` for a thread: a message of a
  person, or a notification. `inbox/items.ts` puts an item and takes the items.
  A take is a durable step that its turn and its step key, thus a replay takes
  the same items. The kind registry (`inbox/kinds.ts`) gives the text, the
  display, and the wake flag of each kind. A notification starts with the
  envelope "This is a system notification, not a message of the user."
- **Claim** — the turn that holds a thread is the claimer
  (`cortex_analysis_threads.active_turn_id`). `inbox/claim.ts` claims and
  releases a thread in one transaction with a row lock. A message to a held
  thread joins the turn that runs, and `open` gives `queued`. A turn releases the
  thread at its close only when the inbox holds no new item. Otherwise the turn
  runs its loop again.
- **Wake turn** — a turn that an item starts on a free thread, with the id
  `notify-<hash>`, a hash of the id of the item (`wakeTurnIdOf`), and the origin
  `notification`. It waits a short time, and
  then it takes the items as its opening, with no user message. A cap for each
  hour (`cortex_thread_wakes`) limits the wake turns of a thread. A thread with
  no credential gets no wake turn, and `CoreRuntime.work` reports that it waits
  for a person. If the first item is a message of a person, the turn has the
  origin `user`.
- **Turn-start marker** — the first row of each turn carries
  `providerOptions.cortex.turnStart` with the origin of the turn. The column
  `messages.turn_origin` holds the same value. A partial index serves the
  boundary reads. A row of a thread stored before the marker is a turn start
  when it is a genuine user message and no marked row comes before it.
- **Background call** — a tool call that a message of a person moves out of its
  turn. The step of the call records a placeholder, and the work continues in
  the process (`background/promote.ts`). The row of the call
  (`cortex_background_calls`) has a lease that the work renews. The end of the
  call writes its state and its inbox item in one transaction. A tool with
  `inline` never moves.
- **Promoted sub-agent** — a sub-agent call that moves to the background. The
  child workflow continues, and its end puts the item of the call. The parent
  waits for its child with one `recv` on the topic of the call, thus a replay
  takes the same branch. A stop of the turn cancels each child that the call
  table does not list.
- **Sweep** — `bootHarness` marks each call with no process as `interrupted`
  at launch and on a timer. The sweep also marks a promoted child whose
  workflow ended with no end. At launch, each thread with a new item that wakes
  is claimed again.
- **Call parts** — a part that a promoted call emits goes to
  `cortex_call_parts`. The display of the thread puts each kept part after the
  card of the call.
- **Wait** — the tool `wait` (`tools/wait.ts`) blocks a turn until a new item
  arrives in the inbox of its thread, or until its timeout. The cap of the host
  is 600 seconds by default. The tool takes no item, thus the turn takes the
  items at its next step boundary.
- **Run items** — the thread that launches a run subscribes to it with `wake`
  (`cortex_run_subscriptions`, `state/run-subscriptions.ts`).
  `ChatTurns.subscribeToRun` subscribes another thread with `wake` or
  `observe`. The run agent puts `agent.progress`, `agent.ask`, and
  `agent.report` into the inbox of each subscribed thread. Only a `wake`
  subscription wakes. The run body puts `run.failed` when the run ends
  `failed` or `canceled` (`inbox/run-items.ts`).

### Agent instances

The OpenSpec capability `agent-instances` holds the requirements.

- **Agent instance** — a persistent sub-agent of a thread, for example the
  planner. It is a child thread with the type `planner` or `analogy` and a
  number (`state/agent-instances.ts`). Each start of a role takes the next
  number of that role in the thread. The handle is the role and the number,
  for example `planner-2`. An instance lives as long as its thread.
- **Instance turn** — `start_agent` and `send_to_agent` (`tools/agents.ts`)
  send an `agent.message` item to the instance (`agents/instances.ts`). The turn of the
  instance is the child workflow of the call, and the call moves to the
  background at once. The turn reads the history of the instance thread, and it
  stores its messages with a turn record.
- **Report** — the result of the terminal tool of an instance is its report:
  `submit` of the planner, or `report` when the instance ends with no result.
  The `call.done` item of the call carries it, after the header of the agent.
  The generation is the count of the reports of the instance.
- **Ask and progress** — the instance tools `ask` and `progress` put
  `agent.ask` and `agent.progress` into the inbox of the parent
  (`inbox/agent-kinds.ts`). Each item starts with a header that names the
  sender and states that it approves nothing. An ask waits for the
  `agent.answer` item. A message of the parent to an instance that asks is that
  answer.
- **Strict tree** — an instance sends only to its parent, and a parent sends
  only to its instances. A refused send goes to `cortex_agent_dead_letters`.
- **Roster** — the context record `agent-roster` of a parent turn lists the
  instances of the thread with their state. It also lists the run agents that
  the thread subscribes to and the running run agents of the analysis, with
  the count of the ended steps against the total.

### Run agent

The OpenSpec capability `run-agent` holds the requirements.

- **Run agent** — one instance thread for each run, of the type `run`, with no
  parent thread and the run id in `run_id`. The launch inserts it with the run
  row. Its handle is `run-` and the first 8 hex digits of the run id.
  `start_agent` cannot start one. Its thread stays after the run.
- **Wake turn of the run agent** — an item that wakes starts the workflow
  `run-agent-turn` on its free thread. The turn runs under the `RunSession` of
  the run, from the input of the run workflow. Only a decision wakes it:
  `step.reported`, `step.failed`, a step `ask`, `run.steps.ended`, and a
  message of a chat. `step.submitted` waits for the next turn
  (`inbox/run-agent-kinds.ts`). A host cannot open a turn on the thread.
- **Step instance** — each dispatched step is an instance thread of the type
  `step` under the run agent. Its handle is the step id. The sandbox-step
  workflow is its one turn. A chat cannot send to a step: the refusal reason is
  `not_a_child`.
- **Runner brief and latitude** — `submit` of the planner carries
  `runner_brief`: the goal, what matters, the limits, and the latitude. `fixed`
  answers facts and accepts blockers. `adapt` can also send a step a change of
  a setting or a method, with a `departure`. No latitude changes the DAG. A plan
  with no brief launches with `fixed`.
- **Ladder** — the rungs of an intervention, in their order: answer, ask with a
  fallback, ask with no fallback, report. A step answers itself, asks the run
  agent, or reports. The run agent answers the step, or it asks the subscribed
  chats. An ask with a fallback gives the fallback at the deadline
  `runAskFallbackSeconds` (24 hours by default). An ask with no fallback waits
  until an answer or a stop of the run, and its threads show the attention
  `approval`.
- **Decisions** — `cortex_run_decisions` records each rung that a tool call
  shows, each fallback that applied, and each departure, keyed by the call
  (`state/run-decisions.ts`). Each new row counts one in
  `inflexa.run.decisions` with `kind`, `latitude`, and `actor`.
  `CoreRuntime.runs.decisionsOf(runId)` gives the rows in their order.
- **Outcome** — after `run.steps.ended`, the run body waits on the topic
  `run-agent.outcome`. `submit` gives `produced`. `report` gives
  `skipped_blocker`, or `skipped_no_summaries` when no step submitted a
  summary. A turn of the run agent that ends failed ends the run
  `failed`. After the run, a message of a chat starts a turn as the background
  call of its `send_to_agent` call, and the call policy masks the tools that
  change the run.

### Thread stream

The OpenSpec capability `thread-stream` holds the requirements.

- **Thread stream** — `ChatTurns.readThread(threadId, { after?, signal })`
  (`app/thread-stream.ts`) gives the events of a thread across its turns:
  `turn-started`, each `frame` of a turn, `turn-ended`, `item`, and
  `background-item`. The turn records give the turns in their order, keyed by
  `turn_id`. A turn opens its record only at its first write, thus the claim of
  the thread gives the turn in flight before its record.
- **Thread cursor** — each event carries the cursor after it:
  `{ turnId, frameOffset, frameIndex, shownChars, itemSeq, callSeq, partSeq }`.
  `frameOffset` is a record offset of the stream of the turn, or `-1` after its
  `turn-ended`. `frameIndex` is the index of the last frame in that record, and
  `shownChars` is the length of the shown text of the current model attempt.
  `itemSeq`, `callSeq`, and `partSeq` are values of one event sequence
  (`cortex_thread_event_seq`). A host puts `encodeThreadCursor` in the SSE `id`.
  `ChatTurns.threadCursor` gives the cursor after the latest turn record, and a
  host reads it before the page of the thread. The turn of a cursor must be of
  the thread: its record or the input of its workflow shows it. For each other
  turn, the read starts before the first turn of the thread.
- **Latest state** — an `item` or a `background-item` event gives the state of
  the row when the reader reads it. A reader that reads after two changes gets
  the latest state one time. A `call-part` event gives each part of a promoted
  call.
- **Thread signal** — each change of an item, a call, a claim, or a turn record
  sends the signal `thread:<threadId>` in its transaction
  (`inbox/thread-events.ts`). Each writer of an item or a call takes the event
  lock of the thread first. Thus the values of a thread commit in their order.
  A reader wakes on the signal, with a fallback read each 2 s.
- **Background item** — the descriptor of a call row
  (`background/descriptor.ts`): the id, the short id, the kind, the state, the
  title, the detail, the times, the tool call, the turn, the turn that took its
  end, and the actions. `ChatTurns.backgroundOf` gives the running items and the
  items that ended in the last 24 hours, at most 50. `Work.call` holds the same
  descriptor.
- **Attention** — `app/attention.ts` gives why a thread waits for a person:
  `approval` for a pending ask or a paused work, and `results` for a wake item
  that waits for the next conversation of a person. `ChatTurns.attentionOf`,
  `WorkSurface.attention`, and the `attention` event give it.
- **Interrupt** — `ChatTurns.interrupt` stops the model request in flight when
  the inbox holds a new item, before the first tool call of the request. The
  step gives an interrupt marker in the model stream, takes the items, and sends
  the request again. The reader gives the marker as `text-superseded`.
- **Withdraw** — `ChatTurns.withdraw` withdraws a queued message of a person.
  Each withdrawn item keeps its cause.
- **Message id** — `ChatTurns.open` takes the id of the user message from the
  host. It is the id of the inbox item and of the user message of the turn. The
  turn id derives from the thread and the message id. A resend gives the
  result of the first open. An id of a different thread or text gives
  `message_id_in_use`.

### Request headers at the wire boundary

- The session is the compile-time obligation. `ChatProvider.bind({ session, ... })`
  takes an `AgentSession`, and `EmbeddingProvider.embed(texts, session)` takes a
  `ResolvableSession`, whose scope can also be a project. Thus you cannot
  construct a wire call without a session. The provider calls its optional
  `resolveRequestHeaders(session)` hook before each attempt of a request. Then it
  adds the headers that the hook gives to the request, and it does not read them.
  Without the hook, the provider adds no headers.
- There is no ALS, no fetch-patch, and no wrapper. A read-only route never calls
  the hook, because the hook runs only at the LLM or embedding call site.
- A background task (the trigger of a data profile, an async memory write) constructs
  an explicit `RunSession` through the `RunAuthorizer` seam. The task then
  carries that session. The scope is whatever resource the task acts against. The
  data profile keeps its synthetic `RunFrame` literals
  (`DATA_PROFILE_RUN_LITERAL` and `DATA_PROFILE_STEP_LITERAL`) as the run tag
  and the step tag. The unique DBOS `workflowID` does the routing.

### Pause

A failure that a person or time can repair pauses the work, and the work does
not fail ([work-pause](openspec/specs/work-pause/spec.md)).

- **Pod-crash recovery** (the harness-durable-runtime spec) replays the body
  with the same input. Each step name is identical, thus the whole body hits the
  cache. The step names carry no attempt number, for example `<agentId>.model`,
  `<tool>.<toolCallId>`, `open-running-charge`, and `close-running-charge`.
- The causes are an outage after the retries of the provider, an outage of a
  service of the host, a `suspend` error or a gate refusal with the suspend flag,
  and a refused or missing credential. A host names its outage with `HostOutage`,
  or with `transient: true` of the request headers hook.
  The suspend map of the provider makes the `suspend` error. Its default maps
  `402` to `payment_required`. The harness carries the reason of the host and
  never reads it.
- The workflow that meets a cause waits in its own body with `DBOS.recv`, on the
  topic of its pause (`workflows/pause.ts`). It stays active, thus a recovery
  replays it to the same wait. The loop waits at the failed request and sends it
  again. A gate waits at the refusal and runs again.
- An outage starts in `retrying`: the wait ends at a deadline, and the request
  runs again. The last delay repeats with no end. For each other cause, the wait
  is `paused`, and only a resume or a stop ends it.
- Two places can record no pause: a replay of a build that passed, and the first
  reads of a run, of a step, and of the run agent. The work waits there in place
  and tries again (`waitOut` of `workflows/pause.ts`). After 1 minute it writes a
  row with the topic `in-place:<uuid>`, thus the list shows it as `retrying` and a
  person controls it (`workflows/wait-in-place.ts`). It writes no part in the
  stream.
- Each waiting workflow writes a row in `cortex_paused_work` and a `data-pause`
  part in the stream of its work. A host lists the active work, stops it, and
  resumes or holds paused work with `CoreRuntime.work`. A stop ends a turn or a
  run in each state. Only a client resumes paused work, and only for the person
  who started it.
- A run that starts to wait for a person leaves a record in `cortex_run_pauses`,
  and the record stays after the wait. The steps that wait at the same time share
  one record. The timeline of the analysis reads it.
- A data profile pauses for an outage only. It is no work of an analysis, thus no
  person resumes it. A cause that needs a person fails the profile, and the next
  trigger starts it again.
- A paused step keeps its run `running`, and the other steps go on. Its lease
  stays, and the idle removal takes the machine of a long pause. A refused spawn
  pauses the start of the machine under the work of the consumer, and the wait of the
  `acquire_sandbox` call writes the pause part to the stream of the step.
- The harness gives DBOS one constant version, thus a host that gives none keeps one
  version across upgrades, and paused work recovers after an upgrade. A change
  of the operations of a workflow body goes behind `DBOS.patch`.
