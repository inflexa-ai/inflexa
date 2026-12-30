# CLAUDE.md

Guidance for Claude Code that works with the Cortex **harness** package
(`@inflexa-ai/harness`).

## Project Overview

The harness is the **host-agnostic agent runtime** of Cortex. It is an agent loop
on the AI SDK and an execution boundary for long-running bioinformatics analysis. One
Conversation Agent handles each interactive task: data discovery, analysis
planning, workflow triggers, result interpretation, and hypothesis exploration.
Compute-heavy work in R and Python runs in isolated sandbox containers, and
DBOS-durable workflows operate them.

The harness ships each part that does not depend on a particular host. Those parts
are:

- the loop
- the two provider interfaces
- `defineTool`
- the dependency-injection composition pattern
- the session value objects
- the sandbox submit and poll protocol
- the memory
- the storage layout
- the capability **seams** and the optional hooks that the harness
  declares, plus the shared `RunLauncher` seam.

An embedder gives its own composition root. It can also swap a local seam
realization for a host-specific one.

The source is under `harness/src/...`, and this document uses those paths.

The OpenSpec specs (`openspec/specs/`) record the design decisions, and they are
the source of truth. There is no `docs/adr`. Make a spec change with the openspec
CLI from this directory (`cd harness && openspec ...`).

### Public interface

`harness/src/index.ts` is the curated front door. It re-exports only the surface
that an embedder faces:

- `assembleCoreRuntime` and `createConversationAgent`
- the four capability seams and their local adapters:
  `RunAuthorizer`/`createLocalRunAuthorizer`,
  `ArtifactRegistry`/`createNoopArtifactRegistry`, `RunCharge`/`createNoopRunCharge`,
  `UsageRecorder`/`createNoopUsageRecorder`
- the optional hooks `ResolveRequestHeaders`, `ResolveSandboxLabels`,
  `ResolveReadVolume`, `ConfirmAccess`, and `SyncSessionFile`, and
  the failure types of a hook, `GateFailure` and `NoticeFailure`
- `RunLauncher`/`createDbosRunLauncher`
- the `Logger` seam and its realizations (`createConsoleLogger`,
  `createNoopLogger`, `defaultErrorFields`)
- the agent catalogs: `AgentCatalogs` gives one `AgentCatalog` for each owner, and
  the role of an agent selects the owner (`ownerOf`)
- `defineTool`, and the types of the chat turns (`ChatTurns`, `CoreRuntime.chatTurns`)
- the public types of the loop, the session, and the provider.

No embedder drives the loop. A host opens a chat turn, and the harness runs each
loop in the workflow of the turn.

Prefer an import from `@inflexa-ai/harness`, because the bare specifier resolves to
this barrel. Each deep subpath (`@inflexa-ai/harness/...`) stays importable for
internal wiring. The barrel is additive, not a wall.

The test kit is `src/testing.ts`. An embedder imports it from
`@inflexa-ai/harness/testing`. Its `scriptedModel` gives a `ChatProvider` over a
scripted model, for a test of a chat turn or of a tool that runs a sub-agent. Its
`inProcessChatTurns` gives the chat turns of a runtime with no DBOS engine, over
the turn in the process of the test.

`harness/package.json` is the package manifest. It declares the name
`@inflexa-ai/harness` and `type: "module"`. It declares the `exports` map: `.` goes
to `dist/index.js`, and `./*` and `./*.js` go to `dist/*.js`.

The pattern with the extension exists because a harness-internal self-import and a
consumer alike can write a deep specifier with a `.js` suffix. A lone `./*` would
capture the extension into `*` and resolve them to `dist/*.js.js`. The manifest
also declares the `build` script that emits `dist/`.

At publish time a consumer resolves the public surface through that `exports` map.
During in-repo development the bare and deep specifiers (`@inflexa-ai/harness`,
`@inflexa-ai/harness/*`) resolve through the `paths` map of
`harness/tsconfig.json`: bare goes to `src/index.ts`, and `/*` goes to `src/*`. The
manifest declares its own `dependencies`, thus the third-party packages of the
harness resolve from its own install. It is a standalone package, not a workspace
member.

## Commands

`@inflexa-ai/harness` is a library. There is no server entry point and no task
runner here.

```bash
bun run build           # Build: emit dist/ from src/, the assets, and the script of the HTML file of a report
bun test                # Database test files start a Postgres container that goes at the end of the run (see Testing notes)
```

**Runtime**: Node.js. Bun is only for the tests (`bun test`).

**Composition**: `assembleCoreRuntime` is the single host-neutral assembly point.
It registers the durable workflows with DBOS, and it builds the conversation agent
over the registered callables. The local seam realizations have no dependencies,
and `index.ts` exports them: `createLocalRunAuthorizer`, `createNoopRunCharge`,
`createNoopUsageRecorder`, `createNoopArtifactRegistry`, and `makeLocalAuth`.
An embedder constructs them, or its own realizations, and passes them into
`assembleCoreRuntime` at its composition root. The local sandbox path makes a
Docker container for each lease of a sandbox. The session data, the files of
the project, and the package store are host directories, bind-mounted into them.

**LLM backend** is whatever the wired `ChatProvider` and `EmbeddingProvider` point
at. An embedder supplies an AI SDK `LanguageModel` instance, or an endpoint, key,
and model configuration (Anthropic or OpenAI-compatible). Without a
`resolveRequestHeaders` hook, the provider adds no host header to a request.

The sandbox client includes a Docker backend and a Kubernetes backend. The
`SANDBOX_BACKEND` value (`docker` or `k8s`) selects the backend that the
composition root wires.

**After a big change**, run `bun run build` and `bun test`.

## Formatting

**After you edit a source file in `src/`, run `bun run format:file <paths>` on the
files that you changed.** Do this before you report the task as complete. Format
only a file inside `src/`. Never format a markdown file, a config file, or a spec
file. Use `bun run format` for the format of the full project.

## Architecture

**Core Philosophy**: The harness has the agent loop and the execution boundary.
A chat turn and each other durable operation is a DBOS workflow. The same loop
(`runLoop`) runs in each one. The operative architectural decisions are in
[`CONTEXT.md`](CONTEXT.md) and in the OpenSpec specs
([`openspec/specs/`](openspec/specs/)).

### Two-Layer Architecture

A chat turn is a DBOS workflow, and a host reads its frames from the durable
stream of the turn. A run and the data profile are DBOS workflows too. The layer
model is in [`CONTEXT.md`](CONTEXT.md), under `Workflow scope`.

**There is no sandbox access from the route of a host.** Sandbox work happens
inside a step of a workflow.

### Design Principles

The loop, the providers, `defineTool`, the dependency injection, and the stream
model are in [`CONTEXT.md`](CONTEXT.md), under `Loop primitives`,
`Dependency injection`, and `Stream model`. Read that before you change any of
them. These two rules bind the code, and `CONTEXT.md` does not carry them:

1. **Diagnostics go through the injected `Logger`, never through `console`**
   ([structured-logging](openspec/specs/structured-logging/spec.md)).
   `lib/logger.ts` declares the shape. The harness names no logging library,
   because it is published and it must not push one onto a consumer. The shape is
   message-first (`error(msg, fields?)`), which is the order of `slog`, winston,
   and `console`, and it is deliberately not the object-first order of pino. It
   has `with(fields)` for context, `named(name)` for the `[a.b]` module prefix,
   and `errorFields(err)`.

   `errorFields` is on the interface for a reason. A realization can then defer to
   the native error handling of its sink, instead of the shipped
   `defaultErrorFields`. Examples are the `err` serializer of pino and the
   `exception.*` of OTel.

   An identifier rides as a structured field, and it is never interpolated into
   the message. This includes "which stage failed", which rides as a `named(...)`
   namespace and not as prose. `bootHarness` **requires** a `logger`, because
   booting is the one place where the embedder must consciously decide where the
   diagnostics go. Each deps bag below it takes `logger?` and resolves
   `?? createNoopLogger()` one time for each entry point, thus an internal call
   site never threads `?.`. The fallback is never console, which a host with a UI
   that has stdout would discard. That silent loss is the reason for the ban, and
   `no-console` in `oxlint.config.ts` enforces it. It exempts
   `lib/console-logger.ts` and its test by path, not by an inline disable.
2. **Keep a step body self-contained.** Each child workflow runs the sandbox
   agent, asks for the notes on its files, summarizes, registers the artifacts, and
   indexes. All of that stays inside the same DBOS workflow body. The synthesis,
   which is a cross-step literature-grounded aggregation, is the `submit` of the
   run agent. The parent body waits for its outcome, and it runs no model.

### Append-only agent conversations

Each agent conversation is append-only. The harness never edits, removes, or
reorders a message that it sent in a conversation. The prompt cache of the
provider matches only an unchanged prefix. Some models also bind each signed
thinking block to the exact prefix: the system prompt, the tool set, and the
earlier messages. A change of that prefix makes the cache miss, and the API drops
or refuses the later thinking blocks.

Obey these rules:

1. **The system prompt is a function of the agent type only.** A value that
   changes between requests goes into a message, never into the system prompt or
   into a tool description. Refer to rule 7 of `Prompt Design Principles`.
2. **The declared tools stay the same for the whole conversation.** A request
   never changes `tools` or `toolChoice`. `@ai-sdk/anthropic` removes the tools
   from a request with `toolChoice: "none"`, thus that value also changes the
   prefix. The description of `run_script` lists the script tools of the agent,
   thus the script tools also stay the same.
3. **A call policy limits the tools that can run.** To stop a tool for one
   request, give a mask in the call policy (`loop/call-policy.ts`). Do not remove
   the tool. The policy refuses a call outside the mask, past its budget, or past
   the guard, as an approval refusal (`toolApproval` of the AI SDK). The refused
   call gets an error result, and the tool does not run.
4. **A follow-up task continues the conversation.** For a summary, a metadata
   request, or a salvage, use `continueLoop` (`loop/run-loop.ts`). It appends one
   harness request, and it keeps the system prompt, the tools, the tool choice,
   the provider, and the effort. Do not start a new call that sends the transcript
   again under a different system prompt or tool set.
5. **An unanswered tool call gets a result.** At the exit of the loop, each call
   without a result gets a "not run" error result. Do not remove the call from the
   history.
6. **The effort stays the same for each request of one conversation.** Anthropic
   discards its message cache when the effort changes.

Compaction is the one exception. The chat thread sends its history from the
latest observation marker, thus each pass of the observation log starts a new
prefix. A pass runs at a cold turn start or at the hard cap, thus the prefix
holds still while the cache is warm.

### Session model

The value objects, the two bundles, and their lifetimes are in
[`CONTEXT.md`](CONTEXT.md), under `Session model`, and in `src/auth/types.ts`.
Three rules bind the code:

- **`RequestSession` MUST NOT be JSON-serialized into durable state.**
- **`RunAuthorizer.authorize(...)` (`execution/run-authorizer.ts`) is the sole
  constructor of a `RunSession`.** An async or durable API accepts only a
  `RunSession`, thus async work that starts without an authorized run is
  unrepresentable.
- **Code MUST NOT branch on `callPath`, and it MUST NOT read the `auth`
  capability.** The harness forwards `auth` untouched. An embedder downcasts it at
  its own adapters.

### Capability Seams

The harness declares each external seam as an interface, and it ships a trivial
OSS realization. An embedder binds one at its composition root. **The code of the
harness only ever sees the interface, and it never branches on which realization
is bound.**

Each seam, its path, and its OSS realization are in [`CONTEXT.md`](CONTEXT.md),
under `The capability seams and the hooks`. Each method of a seam, and each hook,
is a gate or a notice (`src/lib/hooks.ts`), and its type shows its kind.

### Sandbox Architecture

```
Harness host process
  |
  +- the sandbox module (sandbox/leases.ts)
  |   +- acquire / release / exec, by lease key (a tool gives its workflow id)
  |   |     the consumer waits for its grant against one budget
  |   +- lease object (one mailbox for each lease, runtime/mailbox.ts)
  |   |     start: label gate -> keyed spawn | tick: idle removal | release: teardown
  |   +- reconciler (sandbox/reconciler.ts), each minute
  |         the machines of the backend against the lease rows, and the ended owners
  |
  +- createSandboxClient (sandbox/create-sandbox.ts), called only by the module
  |   +- Shared: exec step (sandbox/exec.ts), provenance, liveness probe
  |   |
  |   +- Docker backend                         K8s backend
  |       docker run sandbox-base                 K8s Job sandbox-base
  |       bind mounts (host dirs)                 PVC mounts
  |       loopback-published :8765                pod IP:8765
  |       + in-container egress firewall          + NetworkPolicy (Cortex in, no egress)
  |
  +- sandbox.exec  (one DBOS step; execId = ${workflowId}:${stepId})
  |   |
  |   +- POST /exec  (submit; sandbox-server dedups on execId)
  |   |
  |   +- GET /exec/{execId}?since={cursor}   (1.5 s for 40 polls, then 10 s)
  |   |     -> { status, events[], cursor, result? }
  |   |     events -> emit -> run-event stream, from inside the step
  |   |
  |   +- result -> the step cache
  |
  +- Machine removed at the release, the idle removal, or the end of the owner
```

The submit and poll protocol
([harness-sandbox-exec](openspec/specs/harness-sandbox-exec/spec.md)) lets a long
sandbox run survive a host restart. The sandbox worker runs apart from the host,
and the host polls it for the result. The sandbox initiates nothing.

Each exec runs inside one DBOS step. The exec id is `${workflowId}:${stepId}`,
from the step that runs the exec. Thus one step holds one exec. A tool call of
the agent loop is a step, and its exec runs inside it. A completed step replays
from the step cache and sends no request.

A step that did not complete runs again on recovery. It submits the same exec id
again. sandbox-server dedups the submit and gives the existing record, thus the
poll attaches to the exec that already ran. The step then emits the events of
the exec again. A tree part is the whole tree, and a reader keeps the latest part
for each id. Thus a repeated event does no harm.

The step reads the cancel state of its workflow each 10 s. When the host gives
`confirmAccess`, the step asks it each 30 s, and it holds the output of the command
during an outage of the host. After consecutive
failed polls, it probes the liveness of the machine with `isAlive`. A dead
machine ends the exec with a synthetic failure, and the next exec of the lease
gets a new machine. Otherwise the step ends on the result or on the deadline,
which is the timeout of the command plus a grace.

A consumer holds a sandbox only through a lease
([sandbox-leases](openspec/specs/sandbox-leases/spec.md)). The step agent
acquires its size with `acquire_sandbox`, and it can release the lease early
with `release_sandbox`. A machine is replaceable: the state of the work is the
files, the exec records of the lease, and the DBOS checkpoints. Thus the
module removes the machine of an idle or paused lease, and the next exec gets a
new one.

The two distinct lifetimes (an exec command against a sandbox machine) are in
[`CONTEXT.md`](CONTEXT.md), under `Sandbox exec`. **Do not conflate the two
lifetimes.**

**A single base image**: one `sandbox-base` image for each sandbox agent. It has
the R, Python, and Node.js runtimes and the system libraries. No R package and no
Python package is baked in. The packages are in the host package store, mounted
read-only at `/mnt/libs`, with the farm of the analysis at `/mnt/libs/farm`.

**sandbox-server**: a statically-linked Go binary at
`images/sandbox-base/server/`. Its endpoints are:

- `GET /health` — the readiness probe.
- `POST /exec` — an idempotency-keyed submit. A repeated exec id gives the
  status of the existing record and runs nothing.
- `GET /exec/{execId}?since={cursor}` — `{ status, events[], cursor, result? }`.
  `status` is `running`, `completed`, or `failed`. `result` is present when the
  exec is terminal.

sandbox-server keeps each exec record in memory, and it writes each record to
the records directory of the lease (`EXEC_RECORD_DIR`). A new machine of the
lease reads them at its start. Each exec gets its own `TMPDIR`. There is no
`kill` route. Each endpoint but `/health` needs the exec token of the machine,
which the harness mints for each machine. Confinement is the second boundary:

- On Docker, the exec port is published on `127.0.0.1` only. The root
  entrypoint installs an egress-deny firewall, and then it drops to the
  workload user that the executor fact selects.
- On K8s, a NetworkPolicy admits only Cortex to the sandbox port, and it denies
  each egress of the sandbox.

**Workspace storage**: the data and the artifacts of each analysis are in the
workspace tree of the analysis. The tree is rooted at the workspace root that the
embedder resolves — refer to Storage Layout. Each sandbox container gets a **flat
read-only mount** of the full analysis tree at `/{resourceId}`. It also gets a
**nested read-write mount** at `/{resourceId}/runs/{runId}/{stepId}` for the
artifacts of the step. The mounts confine the scripts that `execute_command`
runs. `write_file` and `edit_file` write host-side. The `resolveForWrite`
prefix check and the symlink checks confine those writes to the same step
directory.

**Auth and attribution.** These are the seams of the harness. The concrete policy
is an embedder concern.

- **Inbound** — the harness consumes a session that is built upstream, from
  whatever auth the host runs at its edge. It sees only the opaque `auth`
  capability (local: `makeLocalAuth`). Per-route authorization is a host concern,
  not a harness seam.
- **Async** — a workflow step that outlives the originating HTTP request rides the
  `RunSession` that the `RunAuthorizer` seam minted. The credential, if there is
  one, rides opaque inside the `RunSession` in the DBOS workflow input. A workflow
  body never mints it again, and it never reads it back from the DB.
- **Outbound to sandbox-server** — an idempotent submit, then a poll. Each
  request carries the exec token of the machine. The token and confinement keep
  each other peer away from the exec port
  ([harness-sandbox-exec](openspec/specs/harness-sandbox-exec/spec.md)).

### Key Components

- **Conversation Agent** (`agents/conversation-agent.ts`): the single user-facing
  agent. It has the workspace search, the two file tools
  (`write_file`, `edit_file`), `inspect_run`, `wait`, `watch`,
  `inspect_data_profile`, `remember`, `recall_memory`, `start_agent` and
  `send_to_agent` (the planner, the analogy, and the run-agent instances),
  `execute_analysis` (plan mode and ad hoc mode), `start_report_session`, and the
  tools `look` (the agent sees a view of a file) and `show` (the person gets views,
  or a stored plan). It reads the regions of a
  file with `read_file_regions`, and it draws one with `draw_file_region` when the
  person asks.
  Its bio-lookup tools and its table tools (`read_table`, `write_derived`,
  `render_chart`) are script tools (`AgentDefinition.scriptTools`). The agent
  calls them from one JavaScript script through `run_script`
  (`tools/script/run-script.ts`), and no request declares them. The loop throws
  for a script tool that asks an approval or starts a workflow, because a script
  is one durable step. A script writes only into the scratch directory of its
  conversation (`tools/script/scratch.ts`), and each script that read or wrote
  a file emits one `run-script` provenance session event.
  `createConversationAgent(deps)` is the composition root that wires the deps
  of each tool.
- **Heavy workers** (`lib/host-workers.ts`): a decode of untrusted file content
  (a table, a compressed file, the text of a PDF) runs in a decode worker. A
  decode worker is a child process with a limit on its resident memory. The VM
  of a script runs in a script worker, a child process with the V8 limits of a
  script worker as its own flags. A relay on its main thread passes the
  messages to the VM, which runs in a worker thread of that process. A heap
  flag of the host does not reach it. Each kind waits in a queue of fixed
  width for the process. A drawing runs in a decode worker of its own with a
  larger limit, and the process draws one picture at a time. A decode past
  its limit fails its call, and the host continues. A script past the heap of its VM fails alone too. A new tool that
  decodes file content adds a task to `workspace/decode-tasks.ts`, and never
  decodes in the host process. The host gives the memory of its workers
  (`hostWorkerMemoryMib` of `assembleCoreRuntime`), and the harness fits its
  slots in it. The host sizes its own heap cap beside it. Each nested result
  of a script has a JSON size
  limit before it goes into the VM
  ([host-memory-bounds](openspec/specs/host-memory-bounds/spec.md)).
- **Sub-agent roles** (`createPlannerRole`, `createAnalogyRole`): a sub-agent
  that `start_agent` starts. It runs its loop under a child session (`forSubAgent`). Inside the
  body of a workflow, the call starts a child workflow (`loop/sub-agent.ts`). Thus
  each model call and each tool call of the child is a step of the child. The
  assembly registers the workflow of each sub-agent kind one time, before DBOS
  launches.
- **The planner role** (`tools/research/generate-plan.ts`): an internal-LLM
  agent. It selects the planner outcome from the recorded results of the terminal
  tools: the last accepted plan, else the first blocker. After the run, it
  persists an accepted plan with `upsertPlan`. The planning prompt is in
  `prompts/planner.ts`. `plannerSystemPrompt` appends the catalog of the
  executors as `## Available Agents`.
- **Agent instances** (`agents/instances.ts`, `state/agent-instances.ts`): the
  planner and the analogy agent of a thread are persistent instances. An
  instance is a child thread with its own inbox, turns, and history.
  `start_agent` starts a new instance of a role with a brief, and
  `send_to_agent` sends a message to an instance by its handle
  (`tools/agents.ts`). The turn of the instance runs as the background call of
  the call. The instance can `ask` its parent and wait for the answer. Its
  report is the `call.done` item of the call. Refer to [`CONTEXT.md`](CONTEXT.md), under
  `Agent instances`.
- **`executeAnalysis` Workflow** (`workflows/execute-analysis.ts`, with the
  scheduler in `execute-analysis-scheduler.ts`): it validates the plan, gates the
  steps on their dependencies, and starts one child workflow for each step. For
  each child: the sandbox-agent loop, then `generateFileMetadata`, then
  `generateStepSummary`, then the artifact registration through
  `ArtifactRegistry`, then the index in the vector store. The metadata and the
  summary are follow-up requests (`continueLoop`) in the conversation of the step
  agent. The scheduler is deterministic code, and it never waits for a model
  between steps. It puts the events of the steps into the inbox of the run
  agent. After the end of the steps, the body waits for the outcome of the run
  agent.
- **Run agent** (`agents/run-agent.ts`, `agents/run-agent-turn.ts`): each launch
  starts one run agent, an instance thread of the type `run` with the handle
  `run-<8 hex of the run id>`. It is the only agent that talks to the steps, and
  the only agent that a chat talks to about the run. Each plan step is an
  instance of the type `step` under it. A step `ask`s the run agent, sends
  `progress`, and ends with `submit` (its summary) or `report` (its blocker).
  The run agent answers a step from its brief and its latitude, or it asks the
  person: a host answers with `runs.answerAsk`, and a chat only suggests an
  answer with `suggest_answer` (`agents/run-asks.ts`). Its `submit` is the synthesis, with the checks of
  `execution/run-synthesis.ts`: the check refuses each cited PMID that no lookup
  of the run returned. Its `report` ends the run with no synthesis. Each
  decision is a row of `cortex_run_decisions` (`state/run-decisions.ts`) and a
  count of `inflexa.run.decisions`. Refer to [`CONTEXT.md`](CONTEXT.md), under
  `Run agent`.
- **Chat turn** (`app/chat-turn-workflow.ts`, `app/chat-turn.ts`): a host uses
  `CoreRuntime.chatTurns`. `open` checks the thread, resolves the agent of the
  thread type, puts the message into the inbox of the thread, and claims the
  thread. The host names the message, and the id of the message is the id of
  its inbox item. A free thread starts the workflow of the turn. A thread with
  a turn gives `queued`: the message joins the turn that runs. A refusal comes
  back before the turn writes a row. `read` gives the frames of the turn from
  its start or from a record offset. `stop` ends the turn, and `stopCall` ends
  a background call. `answer` sends the answer of an ask to the turn, and
  `outcome` gives how the turn ended. The workflow input holds ids and
  settings, and no credential. The function
  `credentialFor({ threadId, turnId })` of the host gives the credential of a
  thread, and it can be async. A turn that a recovery runs, a wake turn, and a
  promoted sub-agent read it before each model request. The hook
  `onTurnStarted` of the host runs at the start of each turn. A turn with no
  credential pauses until a resume gives one. A
  failure that a person or time can repair pauses the turn, and
  `CoreRuntime.work` lists, stops, and resumes it. The body runs `runOpenTurn`: the
  root loop runs with a round sink that stores each round in a keyed step, and
  the turn closes with its outcome. The root loop compacts its view through the
  observation log, at a cold turn start and at the hard cap. The host wraps this in its own request handler, because
  the harness ships no HTTP route layer.
- **Thread inbox and background calls** (`inbox/`, `background/`): each item
  for a thread goes into the inbox, and the turn takes the items at a step
  boundary. A message during a model request, before its first output part,
  starts the request again with the message. A message during a tool call moves the call to the background, and
  the model reads a placeholder. The end of a background call puts an item that
  wakes a free thread. The tool `wait` (`tools/wait.ts`) blocks a turn until a
  new item arrives. A run puts its events into the inbox of the threads
  that follow it (`inbox/run-items.ts`). Refer to
  [`CONTEXT.md`](CONTEXT.md), under `Thread inbox and background calls`.
- **Thread stream** (`app/thread-stream.ts`): `ChatTurns.readThread` gives one
  stream for each thread across its turns. The stream gives the frames of each
  turn, the delivery state of each message, and each background item
  (`background/descriptor.ts`). Each event carries the cursor
  `{ turnId, frameOffset, frameIndex, shownChars, itemSeq, callSeq, partSeq }`,
  and a read continues after it. The stream also gives the parts of a promoted
  call and the attention of the thread (`app/attention.ts`).
  `ChatTurns.interrupt` stops a model request for a queued message. Refer to
  [`CONTEXT.md`](CONTEXT.md), under `Thread stream`.
- **Run-event stream**: a single DBOS-backed stream for each workflow. The
  workflow bodies produce it, and a reader of the typed run-event parts of the
  harness (`harness/src/contracts/`) consumes it. There is no standalone route file
  in the harness.
- **Workspace** (`workspace/`): the read surface (`read_file`, `grep`, semantic
  search) is sandbox-independent, and it is available to the conversation agent.
  In the mutate surface (`write_file`, `edit_file`, `execute_command`), only
  `execute_command` is sandbox-gated. The two file tools write with the host
  filesystem after the `resolveForWrite` confinement. The conversation agent
  also holds the two file tools, confined to the analysis root. Each of its
  successful writes emits one `write-file` provenance session event.
- **Composition root** (`runtime/assemble.ts`): `assembleCoreRuntime` is the
  host-neutral assembly point. It registers the durable workflows, and it builds
  the conversation agent over them. The local seam realizations that it can be
  wired with carry zero cloud deps, and `index.ts` re-exports them:
  `auth/local-run-authorizer.ts`, `auth/local-auth-context.ts`,
  `billing/noop-run-charge.ts`, and `execution/noop-artifact-registry.ts`. Refer to
  [harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md).
- **Workflow recovery**: there is no standing component. Each host supplies a
  stable `executorID`. Refer to [`CONTEXT.md`](CONTEXT.md), under
  `Workflow recovery`.
- **Shared contracts** (`harness/src/contracts/`): the chat-stream event and
  data-part types (`ChatEvent`, `ChatPart`, `ChatMessage`, and the part
  registry). `@inflexa-ai/harness` exports them for a consumer that renders the
  stream.
- **Turn references** (`TurnReference`): a host attaches typed `references` to a
  chat turn, apart from the text of the message. A reference is a file (with an
  optional selection of columns, rows, or a scope), a run, a step, a finding, or
  a quote of a report. The model gets them as structured context, never as text
  that the person typed. The app also adds one `view`: what the person has open
  (`src/contracts/view.ts`). No person attached it, thus it never refuses a
  message. Only the agent gets it: no frame and no transcript holds it. A reader
  ignores a kind that it does not know. These files hold the contract and its
  use:
  - `src/contracts/turn-references.ts` holds the wire contract: the Zod schemas
    and their bounds. It imports only `zod`, thus a browser can use it. To add a
    kind of reference, add its schema to the union here.
  - `src/app/turn-references.ts` validates and cleans the input at `open`, and
    formats the context record that the model reads. Give each new kind its
    rules here. An identity field refuses an unsafe value, and a display field
    is cleaned.
  - `src/app/open-view.ts` makes the context records after the user message:
    `turn-references` and `open-view`. Before each model request, its guard
    withholds a view whose file the person cannot read, and a list of pinned
    findings with an analysis that the person cannot read.

### Analysis Lifecycle

```
CREATE --> [chat | workflow | ...] --> ARCHIVE (deferred) --> [resume]
```

An analysis is created. Then it enters an active state, where it can handle a chat
message and trigger a workflow. It can be archived, and it can resume later. The
`runId` is minted at the workflow start, at the same point where the
`RunAuthorizer` seam issues the `RunSession`.

### Memory

The thread history and the memory module are in
[`CONTEXT.md`](CONTEXT.md), under `Memory`.

**File discovery**: an agent finds a file with `workspace_search`. Each file or
dataset of an index root is a listed file (`state/listed-files.ts`), and each file
that a step, a run, or a chat wrote is an output (`state/outputs.ts`). The two hold
facts of the host only. The words of an agent hang on the key of a file, on an output
with no key, or on a group of files (`state/file-notes.ts`), and pgvector holds their embeddings. The search matches the
words of the query in the path, the columns, and the note, and then the meaning of
a note (`state/file-search.ts`).
It gives the paths, the descriptions, and the metadata. An agent must then call `read_file` separately.

### Prompt Design Principles

The agent prompts are in `prompts/`. Each prompt obeys these conventions:

1. **No run-order assumptions.** An earlier run can have left outputs. When the
   task depends on them, the agent finds them through what it was handed (the
   seed, the briefing, the working memory) before it searches.
2. **A "Do NOT" entry names a failure that an agent showed.** Give the reason
   with each entry. State each other rule one time, as the behavior that you
   want. A prohibition against a failure that the model does not make can move
   the model toward that failure. When a failure no longer occurs, remove its
   entry.
3. **What the agent was handed is authoritative. Look further only where it is
   thin.** There is no unconditional orient-first pass. The **briefing** of a
   sandbox step is its first user message, composed at dispatch
   (`prompts/briefing.ts`). It already names its task, its working directory, the
   analysis root, the dataset, and what each completed dependency produced and
   where. The prompt tells it not to derive any of that again:
   - no filesystem hunt for its inputs
   - no second read of an upstream summary that it was handed
   - no second derivation of the organism from the raw bytes.

   The conversation agent obeys the same rule. When the tool results of a prior
   turn are still in its context, it does not do a search again. It does not orient
   again. To reach further is *targeted*:
   `inspect_data_profile` when the orientation is thin, `read_file` on an upstream
   summary whose excerpt was not enough, and `workspace_search` for a file that
   nothing named.
4. **A search hit is a description, not the data.** `workspace_search` gives the
   paths, the descriptions, and the metadata. A value comes from `read_file` or a
   script.
5. **A sandbox agent knows its tools.** The shared sandbox-agent composition is in
   `agents/sandbox/shared.ts`. It has the always-on substrate (the workspace read
   and mutate surface, plus `inspect_data_profile`) and the tools of the
   connectors and the MCP servers that the agent attaches. An environment lookup is **conditional and narrow**, and never a
   catalog dump up front: `list_available_packages` before an import of a package
   that the agent is not sure is staged. There are no assumed paths, no runtime
   installs, and no network in the sandbox. An agent that holds `download`
   downloads a missing file into the project, where it is a normal file for each
   analysis. The URL comes from the user or from a page that the agent fetched.
6. **The persisted data profile is the one record of what the data is.** No
   profile file exists on disk, because the scratch tree of the profiler is
   deleted on completion. Thus nothing hand-types a data context. The conversation
   agent reads it with `inspect_data_profile`, and the planner reads it at its
   start. The seed of a step carries a bounded projection of the same
   persisted profile, composed at dispatch (`app/data-profile-orientation.ts`). A
   vague context still produces a vague plan, but the cure is the profile, not
   prose.
7. **A per-step value rides in the seed, never in the system prompt.** The
   `systemPrompt` of a sandbox agent is a pure function of its agent type. It is
   byte-identical across each step of each run, thus the prompt cache of the
   provider can reuse the prefix. One interpolated path or id makes the prefix of
   each step unique, and each step then pays a full cache write and reads nothing
   back. The paths, the dataset, and the dependency handoffs belong in the
   briefing.
8. **A prompt names a tool. It never names data.** The prompt layer has the
   *mechanism*: which tool to reach for, and when. It states the rules that
   constrain it, for example "never assume a reference path exists and never
   hardcode one". It must not list a specific dataset and it must not promise a
   format. The prompt is a cached constant, but the environment is not. Thus a
   roll-call of what is provisioned goes stale the moment that the provisioning
   changes. A format promise is simply false for a store that ships something else.
   Describe the capability, and let the tool give the specifics.

   The `description` of a tool is prompt surface too, and it carries the same
   obligation. It must teach the caller to search by what the data *is*. Anything
   that teaches a search by location has published an installer detail as an
   interface. Invest in it: **a tool is self-describing at attach time**. Thus its
   `description` is the whole of what an agent knows about it. That is also the
   reason that nothing downstream must restate it, and what lets `skills/` name a task
   without a name for a tool. Refer to the root [`CLAUDE.md`](../CLAUDE.md).

## Storage Layout

The tree of each analysis is rooted at the host directory that the
`resolveWorkspaceRoot(resourceId)` seam of the embedder gives — the
workspace-root-resolution spec. The harness has the layout *inside* the root, and
the embedder has *where* the root lives. A host path carries no `{resourceId}`
segment, but a sandbox still sees the tree mounted at `/{resourceId}`, because a
bind mount decouples the two.

```
{resolveWorkspaceRoot(resourceId)}/
+-- data/                        # Input data (immutable, staged by the embedder)
|   +-- inputs/{fileId}/         # Per-file directories
+-- runs/{runId}/                # Workflow run directory
|   +-- synthesis.json           # Literature-grounded run synthesis
|   +-- {stepId}/                # Step artifacts
|       +-- scripts/             # Generated analysis scripts
|       +-- output/              # Analysis output files (includes summary.md)
|       +-- figures/             # Plots and visualizations
|       +-- logs/                # Execution logs
|       +-- notebooks/           # Generated notebooks
+-- reports/{reportId}/          # Report output
+-- report-sessions/{threadId}/  # The derived files of a report session
+-- conversation-sessions/{threadId}/  # The scripts of a conversation, and their derived files
+-- .sandbox/decision-records/   # The host copy of each decision record, at the path of its copy in a step (no agent writes it)
```

The file scratch of the data profiler is under `runs/data-profile/`, and it is
wiped when the profiling completes. Its durable products are the notes on the files
and the profile record, not files.

The harness uses Postgres, with `pg` directly and pgvector. The DBOS system DB
carries the workflow state, the step cache, and the durable streams. The app tables
(`cortex_runs`, `cortex_step_executions`, `cortex_listed_files`, `cortex_outputs`,
`messages`, `cortex_memory_entries`, `cortex_tool_outputs`) are thin ledgers.
`cortex_tool_outputs` holds the kept text of each cut tool result. It is
conversation data, the same as the rows of `messages`.
`cortex_file_regions` holds the named shapes that persons draw on a file. A region
belongs to a project and to the key of its file. The host gives the key
(`HostFiles.fileKeysOf`), and it stays when the file gets another path.
`cortex_unlisted_keys` holds the keys of the files that left a drive. After its listing,
each look at the drive asks the host which of them are gone (`findGoneKeys`), and it
deletes what the harness knows about a gone file.
`cortex_left_files` holds the files that left a drive after a profile wrote its words.
When a protected drive lists such a file, these words are shut until a new profile
wrote them again.
The rich data (the summaries, the findings) is in files and in the
notes of the files (`cortex_file_notes`, and `cortex_group_notes` for the groups). The connection parameters come from
`DB_PG_HOST`, `DB_PG_PORT`, `DB_PG_NAME`, `DB_PG_USER`, `DB_PG_PASSWORD`, and
`DB_PG_SSLMODE`. `lib/storage.ts:createPool()` has the app pool, and DBOS has a
separate pool
([postgres-storage-backend](openspec/specs/postgres-storage-backend/spec.md)).

## Debugging

**Harness logs**: the harness writes each diagnostic to the `Logger` that the
embedder injected. It has no sink and no level filter, thus the verbosity and the
destination belong to the host. The cli routes its pino at `LOG_LEVEL` into
`~/.inflexa/logs`, and on into OTLP when the user consents to telemetry. An
embedder that wires no logger gets `createNoopLogger()` and sees nothing. If the
harness records are absent completely, examine the composition root before you
suspect the harness.

A record carries a `[module]` prefix from `named(...)`, and it carries its
identifiers as structured fields (`runId`, `stepId`, `analysisId`, `execId`,
`sandboxId`, `agentId`). Filter on the fields, not on the message text.

A step failure logs its cause ONLY here. `failStep` scrubs the error before it
reaches `cortex_step_executions.error`, the run panel, or the re-raise of the
parent. Thus the log line is the sole account of why a step died. A body emits
again on a DBOS replay, thus dedup by `runId` and `stepId`, not by a line count.

**Sandbox failures**: sandbox-server logs a failed command with its exit code and
its stderr. The run-event stream surfaces a `step-activity` failure. For the local
Docker backend, examine it with `docker logs <container>`.

**Workflow recovery**: the in-flight workflows of a host that terminated or
crashed are recovered when a host starts again under the same stable `executorID`.
DBOS then reclaims its own `dbos.workflow_status` rows at launch
([harness-durable-runtime](openspec/specs/harness-durable-runtime/spec.md)). An
operator-facing recovery control, if there is one, belongs to the embedder.

## Error handling — neverthrow with an exception-speaking core

Failure is modeled as a `Result` or `ResultAsync` value (neverthrow). But the
durability engine underneath speaks exceptions: **DBOS records a step as failed —
and retries or fails fast — only on a thrown exception.**

A step or a workflow can return a `Result` as its value. The harness registers a
DBOS serialization recipe for `Ok` and for `Err`
(`src/runtime/result-serialization.ts`), thus a replay gets the same `Result`,
with its methods. DBOS records a step that returns an `err` as a success, and it
does not retry that step. Thus the body must use the `err`.

The harness throws an exception only at these places:

- a step or a workflow that must fail
- a step that DBOS must retry
- a tool `execute` body. The tool adapter of the loop (`loop/tool-adapter.ts`)
  changes the throw into an error tool result.
- a model call that fails after its retries. The AI SDK speaks exceptions, thus
  the retry envelope of the provider (`providers/ai-sdk.ts`) throws the
  classified `ProviderError`, and the loop throws it out of the run.

A workflow body is code that DBOS replays from its checkpoints. A change of the
operations of a body (a step, a `recv`, a stream write from the body, or a child
start) before a wait goes behind `DBOS.patch`, because a paused workflow replays
the old operations after an upgrade. A change inside a step needs nothing.

The harness catches an exception only at these places:

- a client boundary: a thin wrapper around a call to code outside the harness,
  which changes the throw into an `err`
- an API boundary: an entry point where a caller outside the harness gets the
  outcome
- a DBOS boundary: a workflow body that gets the throw of a failed step or a
  failed child workflow. Then the body runs its failure path.
- the tool adapter of the loop. A cancel of the workflow passes through it with no
  change.

An exception from DBOS, for example `DBOSWorkflowCancelledError`, reaches DBOS with
no change. A hook call has no `try` and no `catch` around it. `passGate` and
`deliverNotice` (`src/lib/hooks.ts`) take its `Result`.

The full house rules are at the top of `src/lib/result.ts`. The sanctioned bridge
is `unwrapOrThrow(result)` (`src/lib/result.ts`), the canonical bridge from Result
to throw. Use it only inside a DBOS workflow or step body, inside a tool `execute`
body (the tool adapter maps the throw to an error tool result), and at a
throw-protocol driver edge. Never use it in composable domain logic. There, keep
the `Result` flowing.

The `must-use-result` rule runs in `inflexa-typecheck` (`typecheck.config.ts`).
It recognizes a `Result` that goes directly to `unwrapOrThrow`, `passGate`,
`deliverNotice`, or `keepSuspendingRefusal` as consumed. Do not rewrite a bridge
site into an inline `.match` plus throw form. Do not add a per-site disable for
it.

## Code Comments

A comment describes the **current state** of the code, not its history. Do not
leave a comment that explains what the code *used to do*. Do not explain why the
current change was made against the prior version, and do not explain what was
removed. That context belongs in the commit message and the pull request
description. In the code it rots the moment that the next change lands.

If the only thing that a comment can say is "this used to be X, now it is Y" or
"changed from X because Y", delete the comment. If the current state is obvious
from the code, no comment is warranted. Write a comment only when a future reader
would genuinely be surprised or misled without it: a hidden constraint, a
non-obvious invariant, or a workaround for a specific bug.

## Testing

**Test the state, not the interactions.** Assert on the returned values and on the
database state. Do not assert that method X was called N times with arguments Y,
because that couples a test to an implementation detail.

**Postgres testcontainer**: a test that touches the database uses
`withSchema(testName)` from `__tests__/setup/postgres.ts`. It gives each test a
database of its own, cloned from a template with the tables of the harness and of
DBOS (`__tests__/setup/test-databases.ts`). The server is one
`pgvector/pgvector:pg18`. The cold start is about 3 seconds.

The first test file of a run makes the template, and each test file gets a clone
of it. Thus the files that run at the same time share no table and no engine. The
next run on the same server removes the databases of a run that ended.

Set `CORTEX_TEST_PG_URL` to the URL of a dedicated Postgres to skip the container
start. It points each test at that Postgres, and it gives instant feedback during
tight iteration. Use a Postgres that no host uses, and keep its `public` schema
empty. Do not use the dev database of a host. The pool of a test resolves a name
that is not in its test schema in `public`. Thus a test can read and drop the
tables of a host.

The setup refuses a database that a host uses. At the first `getTestPool()` of a
module registry, `__tests__/setup/require-dedicated-database.ts` reads `public` and
the default schema of the role. If one of them holds a relation that no extension
owns, the dedicated-database guard refuses the database. The dedicated-database
guard permits the objects of an extension, for example pgvector. It only reads.
The refusal names the safe routes:

- `unset CORTEX_TEST_PG_URL; bun run test:full`, because `bun run test:full`
  reuses a `CORTEX_TEST_PG_URL` that is set, and the refusal then occurs again
- the container fallback, with `CORTEX_TEST_PG_URL` unset
- a dedicated Postgres with an empty `public` schema

The container fallback keeps its container in the module state of `postgres.ts`.
Thus it starts one container for each Bun module registry that runs a database
test file. A registry that runs no database test file starts no container. With
the Bun that the root `.bun-version` names, the count for each test mode is:

- `bun test`: all test files share one registry, thus one container serves the
  whole run.
- `bun test --isolate`: each test file gets a fresh registry, thus each database
  test file starts one container.
- `bun test --parallel`: the option implies `--isolate`, thus each database test
  file starts one container.
- `bun test --parallel --no-isolate`: each worker keeps one registry, thus each
  worker that runs a database test file starts one container.

When `CORTEX_TEST_PG_URL` is set, each mode starts no container.

A child process removes each container when the test process ends, also after a
`--bail` or a kill (`__tests__/setup/test-container.ts`). The ryuk sidecar is the
second way, because it stops without a removal when Docker answers too late. The
fallback refuses to start a container until ryuk runs
(`__tests__/setup/require-reaper.ts`). The reaper guard has no opt-out. The refusal
names the routes below.

On a rootful podman machine, ryuk starts when it runs privileged. SELinux in the
VM blocks the runtime socket for an unprivileged ryuk. The reaper guard sets
`TESTCONTAINERS_RYUK_PRIVILEGED=true` when that variable is absent. A value that
you set stays.

On a rootless podman machine, the runtime socket in the VM is not at
`/var/run/docker.sock`. Set `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE` to that
path. If `/var/run/docker.sock` does not reach your machine, set `DOCKER_HOST`.

The reaper guard sits on the container-creation path. It is not in a `pretest` script,
because `bun test` runs no lifecycle script. It is not in a `bunfig.toml`
preload, because bun resolves bunfig from the cwd only. Thus a file that starts
no container never meets the reaper guard, and each unit test is such a file.

`bun run test:full` has three properties that the fallback does not have:

- It needs no ryuk, because its exit trap removes the container.
- It keeps one container under `--isolate` and `--parallel`.
- It matches CI, which sets `CORTEX_TEST_PG_URL` to one service container.

CI runs `src/tools/display/test/` with two workers, because a drawing uses a whole core.
Each other test runs in one of three parts with four workers. The commands are in
`.github/workflows/test.yml`. The
fastest full run on your machine is
`bun run test:full --parallel=4 --no-isolate --timings=test-timings.json`.

To use a dedicated Postgres that already runs, export `CORTEX_TEST_PG_URL` at it.

A harness module receives its `Pool` as an injected construction dep
(`createPool`). Thus a test passes the schema-scoped test pool directly into the
factory under test. There is no global pool accessor and no test-override seam.

**DBOS testcontainer**: a test that needs a launched DBOS engine uses
`setupDbosForTests` from `__tests__/setup/dbos.ts`. The rig launches lazily, shares
one DBOS engine across the test files of a module registry, and carves out a fresh
cortex schema for each test in the database of the engine. A test that needs a
second schema in that database uses `withSchemaBesideEngine()`. Use it for a workflow test or a runtime-shape test. A
pure body-level unit test needs no DBOS engine, because outside a workflow the
loop runs each call directly.

**Real-upstream integration tests** live under `src/providers/integration/test/`. There
is one file for each provider, named `<provider>.integration.test.ts`. They hit a
real external API with canonical queries. Assert on the response structure and on
field presence, not on exact values.

A block that needs an API key wraps its `describe` in
`describe.skipIf(!process.env.KEY_NAME)`. An absent key then skips the whole
block, and no test in it fails. A keyless bio provider has no key to gate on.
Such a block wraps its `describe` in
`describe.skipIf(!process.env.CORTEX_LIVE_API_TESTS)` instead. Without that gate
a keyless block runs on each clean checkout, and the suite then depends on the
network
([integration-tests-external-api](openspec/specs/integration-tests-external-api/spec.md)).

**Golden-fixture tests** guard each external-API zod schema offline. The fixtures
are raw JSON payloads under `src/tools/lib/__fixtures__/<provider>/`, and
`fixture-runner.ts` drives the table. Each schema gets one positive fixture, which
carries the observed absence encoding of its provider. It also gets one negative
`*.drift.json` twin, which carries one genuine type break.

The runner asserts three facts for each schema. The schema accepts the positive
fixture. The mapped output matches the expected record. The schema rejects the
twin. These tests run on every `bun test`, with no key and no network.

**The fixture refresh script** is `bun scripts/refresh-fixtures.ts`. It replays
each `__fixtures__/<provider>/manifest.json` against the live provider, and it
diffs the answer against the stored file. The replay is polite: the requests run
one at a time, with a gap of at least 300 ms, and an NCBI request waits 334 ms.
The default run changes no file, and it exits non-zero on drift. `--write`
rewrites each drifted fixture and sets the `capturedAt` of its entry.

A manifest entry records the method, the body, and the headers of its capture,
thus a GraphQL POST replays as a POST. An entry that holds an excerpt of a large
payload carries `replay: false`. The script then reports it as skipped, and not
as drift. The script runs on demand, never in CI. As a result the offline suite
stays offline.

## The published surface is a contract

An embedder imports the published package at its own pin, and the harness cannot
see the code of an embedder. Thus each shape that an embedder reads is a
contract. The surface has these parts:

- the front door `src/index.ts`, and the interfaces that an embedder realizes
  (see "Public interface")
- each deep subpath that an embedder imports
- the wire contracts under `src/contracts/`, which a client reads from a stream
- the provenance records under `src/provenance/`, which the artifact registry of
  an embedder translates
- the `cortex_*` tables and their accessors under `src/state/`.

When a change alters a shape of this surface, obey these steps:

- If a field becomes optional, or a value becomes absent on some path, treat the
  change as breaking. An embedder can refuse a value without the field.
- Make sure that each path that produces the value sets it. A type that lets a
  field be absent does not prove that a consumer accepts its absence.
- Do a test with the real output of the producer, not with a fixture that you
  write by hand.
- Name the change of the contract in the pull request, thus each embedder can
  find it before it moves its pin.

## References

- **Context glossary**: [`CONTEXT.md`](CONTEXT.md) — the operative domain language
  and the load-bearing patterns.
- **Specs and ADRs**: [`openspec/specs/`](openspec/specs/) — the feature
  specifications, and the source of truth for the design decisions. The ADR
  rationale is here. There is no `docs/adr` and no `docs/`.
- **Package README**: [`README.md`](README.md) — the surface that an embedder faces,
  and how the harness executes.
