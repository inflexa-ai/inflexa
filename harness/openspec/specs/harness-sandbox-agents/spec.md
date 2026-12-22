# harness-sandbox-agents Specification

## Purpose

Define the code-defined sandbox-agent layer: the directory under
`harness/src/agents/sandbox/`, the per-agent `AgentMeta`, the planner-facing
catalog, and per-agent tool resolution through a central registry. Each sandbox
agent is a plain `AgentDefinition` built by `createSandboxAgent(deps, meta, body,
opts?)` and run by the harness `runLoop` loop — there is no agent framework and
no request-time processor pipeline; the system prompt is a frozen static
composition (SOUL kernel + the agent's prompt body + sandbox standards).

**Honesty is structural, not inferred.** A staging incident produced
green runs in which agents computed results via ephemeral inline commands,
printed to stdout, ended on prose, and persisted nothing — and the post-step
summarizer laundered that stdout into authoritative-looking output. The tempting
fix (flag a step that "ran code but wrote no files") was rejected as a brittle
heuristic that mislabels legitimately-empty inspection steps. Instead a step
agent's deliverable is its persisted files; a clean end-of-turn after writing
them is the implicit success, and an agent that cannot fulfil its step calls a
terminal `report` tool. The harness records the real outcome and surfaces
genuine errors but runs no output-count "wrongness" heuristic. Because the
deliverables contract plus the blocker make inline-narrate-and-stop the wrong
move, the post-step summarizers keep drawing on the agent's transcript and also
gain a scoped `read_file` to ground every claim in the actual persisted outputs.

## Requirements

### Requirement: Code-defined sandbox agents in a directory structure

The harness MUST define each built-in sandbox agent under
`harness/src/agents/sandbox/`. The directory MUST contain these files:

- `shared.ts`: the composition root, the tool registry and `createSandboxAgent`.
- `types.ts`: the built-in definition type, the `SandboxToolName` union and `SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS`.
- `index.ts`: the built-in definitions and the builder of an agent from its resolved definition.
- One file for each built-in agent.

The built-in sandbox agents MUST be the data profiler, the analyst and the drug
analyst. The set MUST NOT contain a special ephemeral executor. A custom
executor MUST be built from its resolved definition by the same composition root. Each
`AgentDefinition` MUST carry the five fields that `runLoop` reads: `id`,
`systemPrompt`, `model`, `tools`, and `maxIterations`.

#### Scenario: Catalog covers every agent

- **WHEN** each built-in sandbox agent is built from its resolved definition
- **THEN** each id resolves to an `AgentDefinition` built by `createSandboxAgent`

#### Scenario: A custom executor builds from its resolved definition

- **GIVEN** the resolved definition of a custom executor
- **WHEN** the step agent is built
- **THEN** `createSandboxAgent` builds it with its prompt and the role tools

#### Scenario: Each definition is fully populated

- **WHEN** any sandbox `AgentDefinition` is inspected
- **THEN** its `id`, `systemPrompt`, `model`, `tools`, and `maxIterations` MUST all be populated

#### Scenario: Ephemeral executor is absent

- **WHEN** the sandbox-agent source files and catalog are inspected
- **THEN** no `ephemeral-executor` definition, prompt, metadata entry, or factory entry exists

### Requirement: Composition root resolves each agent's tools from a central registry

`createSandboxAgent` MUST give each executor three tool sets: the role tools,
the tools of each connector that it attaches, and the tools of each MCP server that it attaches. The
connector tools MUST resolve against the central registry in
`resolveSandboxTools`. The role tools of an executor are these tools:

- the sandbox surface: `acquire_sandbox` and `release_sandbox`
- the mutate surface: `execute_command`, `write_file`, and `edit_file`
- the read surface: `read_file`, `list_files`, `file_stat`, `grep`, and `workspace_search` when an embedding provider is wired
- `read_tool_output` when a tool output store is supplied, after the workspace tools
- `inspect_data_profile`
- `list_available_packages`
- `download` when the host binds `projectDownloads`
- the skill tools
- the instance tools `ask`, `progress`, `report`, and `submit` when the agent runs as a step instance of a run agent
- `submit_file_metadata` when a file-metadata cell is supplied

`inspect_data_profile` is always on, because the persisted profile is the only record of what the input dataset of the analysis is. No file on disk carries it, because the profiler deletes its scratch tree on completion. Thus an agent that cannot read the profile must derive the organism, the dimensions, and the format again from the raw bytes. Under `readOnly`, the agent MUST NOT get `write_file` and `edit_file`. It MUST keep the sandbox surface, `execute_command`, the read tools, and `inspect_data_profile`. A lease and a read of the profile are not a mutation of the analysis.

`read_tool_output` reads the kept text of a tool result that the loop cut (refer to the harness-tools capability). `SandboxAgentDeps.toolOutputStore` supplies the store, and the step body gives the same store to the loop of the agent. Under `readOnly`, the agent MUST keep `read_tool_output`, because a read of a kept text is not a mutation.

A tool with a dependency (the sandbox module, `WorkspaceFilesystem`, `ChatProvider`, `Pool`, the tool output store, the catalog credentials) MUST get it through its factory closure at the root, never through `ToolContext` or ambient state.

A sandbox agent MUST NOT get a tool that reads the state of a run. A question about the run goes to the run agent with `ask`. The briefing names the path of each completed dependency.

#### Scenario: Compute-pipeline agent receives only its allowlisted tools

- **GIVEN** an executor that attaches the `pubmed` and the `geo` connectors
- **WHEN** the resolved tool list is inspected
- **THEN** it MUST contain the tools of those connectors plus the role tools
- **AND** it MUST NOT contain `chembl`, `search_faers`, or any tool of another connector

#### Scenario: No sandbox agent inspects a run

- **WHEN** the resolved tool list of any sandbox agent is inspected
- **THEN** it does not contain `inspect_run`

#### Scenario: inspect_data_profile is wired without any meta declaring it

- **GIVEN** an executor that attaches no connector
- **WHEN** its resolved tool list is inspected
- **THEN** it MUST contain `inspect_data_profile`
- **AND** it MUST still contain it when the agent is built `readOnly`

#### Scenario: The lease tools are wired without any meta declaring them

- **GIVEN** an executor that attaches no connector
- **WHEN** its resolved tool list is inspected
- **THEN** it MUST contain `acquire_sandbox` and `release_sandbox`
- **AND** it MUST still contain them when the agent is built `readOnly`

#### Scenario: Unknown tool name fails at composition time

- **GIVEN** a connector that names a `SandboxToolName` with no registry entry
- **WHEN** `createSandboxAgent` builds an agent that attaches the connector
- **THEN** it MUST throw at composition time, not at the first LLM call

#### Scenario: No SandboxClient on ToolContext

- **GIVEN** the harness `ToolContext` type
- **WHEN** the `execute` of a sandbox-agent tool is typed against it
- **THEN** the sandbox module and the `SandboxClient` MUST NOT be reachable through `ToolContext`, because the factory closure of the tool captures the module

#### Scenario: A step instance gets the instance tools

- **GIVEN** an executor that runs a step of a run with a run agent
- **WHEN** its resolved tool list is inspected
- **THEN** it contains `ask`, `progress`, `report`, and `submit`, and it does not contain `report_blocker`
- **AND** the data profiler contains none of them

#### Scenario: A file-metadata cell adds the output tool

- **GIVEN** a sandbox agent built with a file-metadata cell
- **WHEN** its resolved tool list is inspected
- **THEN** it contains `submit_file_metadata`
- **AND** an agent built with no cell, for example the data profiler, does not contain it

#### Scenario: A tool output store adds the read tool

- **GIVEN** a sandbox agent built with a tool output store
- **WHEN** its resolved tool list is inspected
- **THEN** it contains `read_tool_output` directly after the workspace tools, also when the agent is built `readOnly`
- **AND** the same deps with no store give the same tool list without `read_tool_output`

### Requirement: A built-in executor declares its planner metadata and default attachments

Each built-in executor MUST declare an `id`, a `name`, a `description`, its
default connectors, its default skills and an optional `defaultMaxSteps`. The
runaway cap of an executor MUST be `defaultMaxSteps ??
SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS` (50). A custom executor MUST use
`SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS`.

#### Scenario: Every meta has a non-empty tools field

- **WHEN** the built-in executor definitions are inspected
- **THEN** each has a non-empty list of default connectors

#### Scenario: defaultMaxSteps overrides the runaway cap

- **GIVEN** a built-in executor that sets `defaultMaxSteps: 35`
- **WHEN** its `AgentDefinition` is built
- **THEN** `maxIterations` MUST be `35`
- **AND** an agent with no `defaultMaxSteps` MUST use `SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS` (50)

### Requirement: The link_packages tool exists only when the seam is bound

The `ExtendAnalysisFarm` seam MUST ride as an optional field of the sandbox
agent deps. When the embedder binds the seam, the composition MUST add a
`link_packages` tool to the always-on substrate of every sandbox agent. No
`meta.tools` allowlist names the tool, because an allowlist entry would break
an embedder that binds no seam. Without the seam, the tool MUST NOT exist.
The seam MUST NOT change the system prompt. Thus a bound seam does not split
the prompt cache.

The tool MUST take `packages` as an array of strings in the one grammar
of the `package-identity` capability, and it MUST parse each with
`parseQuery`. An entry that does not parse MUST refuse the call with the
parse issue and the entry, before any link. The tool holds no `ecosystem`
field, because the prefix carries the track, and one agent learns one
grammar.

The tool links what the host staged, and it MUST NOT install, download, or
acquire anything. It MUST return one outcome per query: `linked`,
`present`, `absent` with `acquisitionPossible`, `collision`, or
`unavailable`. An outcome MUST echo the spelling of its query. A
`collision` MUST carry the two store directories. Its detail MUST name
the packages that pull each side. For one spelling in two tracks, the
detail MUST name the two prefixed forms instead. An `unavailable` outcome MUST
carry the reason that the link pass cannot answer. It MUST NOT render as
an absence, because a false absence sends the agent after packages the
pool holds. A realization throw MUST read as `unavailable` with the thrown
reason, at each call site of the seam. A link MUST be live in the running
sandbox, with no restart.

With the seam bound, the description of `list_available_packages` MUST NOT
state that only its own report is importable. The reason: the link tool can
extend the farm from the pool.

#### Scenario: A bound seam adds the tool

- **GIVEN** sandbox agent deps with `extendAnalysisFarm` bound
- **WHEN** the resolved tool list of any sandbox agent is inspected
- **THEN** it contains `link_packages`, and no `meta.tools` entry names it

#### Scenario: An unbound seam means no tool

- **GIVEN** sandbox agent deps without the seam
- **WHEN** the resolved tool list is inspected
- **THEN** `link_packages` is absent, and the composition does not throw

#### Scenario: The seam does not change the system prompt

- **GIVEN** two compositions of one agent, one with the seam bound and one without
- **WHEN** the two system prompts are compared
- **THEN** they are byte-identical

#### Scenario: A refusal tells the agent whether an acquisition can help

- **GIVEN** a request for a package that the pool does not hold
- **WHEN** `link_packages` returns
- **THEN** the outcome is `absent`, and `acquisitionPossible` states whether the host can acquire that ecosystem

#### Scenario: A link pass that cannot answer says why

- **GIVEN** a store whose dependency graph the realization cannot read
- **WHEN** `link_packages` returns
- **THEN** each outcome is `unavailable` with the graph reason, and no outcome is `absent`

#### Scenario: A realization throw reads as unavailable

- **GIVEN** a realization that throws at the link call
- **WHEN** `link_packages` returns
- **THEN** each outcome is `unavailable` with the thrown reason, and the loop sees no raw error

#### Scenario: A prefixed entry reaches the seam as a qualified query

- **WHEN** the agent calls `link_packages` with `["r:Seurat"]`
- **THEN** the seam receives one query with the spelling `Seurat` and the track `r`

#### Scenario: An entry that does not parse refuses the call

- **WHEN** the agent calls `link_packages` with `["bioc:fgsea"]`
- **THEN** the tool refuses with an issue that names the entry and the two permitted prefixes, and no link lands

#### Scenario: A collision result names the prefixed retry

- **WHEN** `link_packages` answers a two-track `collision`
- **THEN** its result directs the agent to call the tool again with `python:<name>` or `r:<name>`

### Requirement: Sandbox agent system prompt is a pure function of the agent type and the kind of the step

Each sandbox `AgentDefinition.systemPrompt` MUST be assembled at construction
time by `composeSystemPrompt` (with the conversational style disabled). The
composition concatenates the prompt of the agent identity, the skill index of
its attached skills, the orient core, and `sandboxAnalysisStepStandardsPrompt`
(the last omitted under `appendAnalysisStepStandards: false`). The agent of a
template step also gets the template-step section after them. The composed
string MUST be a pure function of the agent identity, its attached skills, the
declared `toolchainSource`, and the kind of the step. From `SandboxStepCoords`,
only the presence of a step template MUST reach it: no path, no
`analysisId`/`runId`/`stepId`, no template reference, and no placeholder for
one. Two steps of one kind with one agent identity send a byte-identical prefix.

This is a **prompt-cache** invariant, not a style rule. The cache keys on an
exact prefix. A single interpolated id or path makes the system string of each
step unique. Then each step pays a full cache write and reads nothing back.
The per-step values belong in the step's seed
(`harness/src/prompts/briefing.ts`), which names the working directory, the
analysis root, the dataset, and the summary and the work directory of each
dependency. The prompt MUST be a frozen string by the time `runLoop` sees it —
there is no request-time processor pipeline.

The orient core MUST key its text on the `toolchainSource` of the sandbox
client, and on no field of the agent deps. With `"store"`, it is
`sandboxOrientCorePrompt` unchanged.

#### Scenario: System prompt is a single composed string

- **GIVEN** any sandbox `AgentDefinition`
- **WHEN** `definition.systemPrompt` is read
- **THEN** it is a `string` that holds the prompt of the identity, the orient core, and `sandboxAnalysisStepStandardsPrompt` unless the agent opts out

#### Scenario: The prompt is byte-identical across steps and leaks no per-step value

- **GIVEN** one agent identity built twice for two open steps with different `SandboxStepCoords` (different run, step, and write prefix)
- **WHEN** the two `systemPrompt` strings are compared
- **THEN** they are byte-identical
- **AND** neither contains a step path, a `runId`/`stepId`/`analysisId`, or an unsubstituted `{{…}}` placeholder

#### Scenario: A template step adds one section

- **GIVEN** the same sandbox agent built for an open step and for a template step
- **WHEN** the two `systemPrompt` strings are compared
- **THEN** the prompt of the template step holds the template-step section, and the prompt of the open step does not
- **AND** neither holds a template reference

#### Scenario: The legacy embedder keeps its prefix

- **GIVEN** a sandbox client composed with no `toolchainSource`
- **WHEN** the system prompt is composed
- **THEN** it contains `sandboxOrientCorePrompt` unchanged

### Requirement: Planner catalog derives from the resolved catalog

The planner catalog MUST derive from the resolved `AgentCatalog` when the
planner makes a plan (refer to the `agent-catalog` capability). It MUST project
`{ id, description, liveSources }` for each enabled executor. `generatePlan`
MUST read the rendered markdown of that catalog. The catalog MUST exclude the
data profiler and each agent of another role.

#### Scenario: Planner catalog excludes non-plannable agents

- **WHEN** the planner catalog is rendered
- **THEN** it MUST list each enabled executor with its `description`
- **AND** `data-profiler` MUST NOT appear

### Requirement: Step agents declare inability via report, not output inference

A step agent MUST get a terminal `report({ reason })` tool when it runs as a step instance. Its `submit` gives the step summary in the summary continuation only. The task masks `submit`, because the deliverable of a step is its persisted files. A clean end of the turn after the agent writes the files is the implicit success. The `submit_file_metadata` output tool does not end a task: the task masks it, and only the file-metadata continuation lets it run.

A call of `report` MUST give back `{ kind: "blocker", reason }` in its result, and a blocker result MUST end the run. After `runLoop`, the workflow body MUST select the blocker from the recorded calls of the run (`blockerOf`): the reason of the first `report` call whose result is ok. A durable replay returns the recorded result of the tool step and runs no `execute`. Thus a replay selects the same blocker as the first run.

`blocked` MUST be a distinct terminal step status, separate from `failed` and `completed`. It carries the reason to the `cortex_step_executions.blocked_reason` column, to a `data-step-blocked` run-event part, and to the step return.

A blocker is final. The run agent gets the `step.reported` item, and it sends the step no retry. The parent scheduler MUST treat a blocker exactly like a step failure: only the transitive dependents of the blocked step become unreachable. In-flight siblings and independent ready steps continue (refer to the harness-durable-runtime capability). The harness MUST NOT infer a failure from output or artifact counts for a step that finished on its own initiative. A step that is empty for a valid reason (no files, no blocker, a clean finish before the iteration cap) MUST stay `completed`.

The exception is narrow. If the loop hits its iteration cap, the artifact
manifest is empty, and no blocker exists, the step MUST terminate `blocked`.
The reason MUST be deterministic, and it MUST name the cap and the empty
manifest. A capped-out step with artifacts stays `completed`, because partial
output is real output.

A template step is the second exception: it is done only after a successful run
of its template (see the knowledge-plane-tools spec). A template step that ends
with no such run and no blocker MUST terminate `blocked` with a deterministic
reason.

#### Scenario: Blocker yields a distinct blocked status

- **GIVEN** a step agent that calls `report({ reason })` and stops
- **WHEN** the workflow body reads the blocker after the loop
- **THEN** the step MUST end with the status `blocked`, persist the reason to `blocked_reason`, and emit a `data-step-blocked` part
- **AND** the in-flight siblings MUST continue, and only the transitive dependents of the blocked step are never dispatched

#### Scenario: A replayed blocker keeps the blocked status

- **GIVEN** a durable step whose agent called `report`, and a recovery that replays the step
- **WHEN** the replay returns the cached result of the tool step, and the cell stays empty
- **THEN** the body reads the blocker from the transcript, and the step ends `blocked` with the same reason

#### Scenario: Empty step is not auto-failed

- **GIVEN** an open step that writes no artifacts, calls no blocker, and ends cleanly before its iteration cap
- **WHEN** the step ends
- **THEN** its status MUST be `completed` (with `artifactCount: 0`), not failed or blocked

#### Scenario: Capped-out step with no deliverables is blocked

- **GIVEN** a step whose loop hits the iteration cap, with an empty artifact manifest and no blocker
- **WHEN** the workflow body reads the manifest after the loop
- **THEN** the step MUST terminate `blocked`, with a deterministic reason in `blocked_reason` and a `data-step-blocked` part
- **AND** the transitive dependents of the step are never dispatched

#### Scenario: Capped-out step with artifacts stays completed

- **GIVEN** a step whose loop hits the iteration cap, with a non-empty artifact manifest
- **WHEN** the step terminates
- **THEN** its status MUST be `completed`, with `hitMaxSteps` persisted

#### Scenario: The task cannot use the output tool

- **GIVEN** a step agent that calls `submit_file_metadata` during its task
- **WHEN** the loop dispatches the call
- **THEN** the call gets the error result of the mask, and the file-metadata cell records no description

### Requirement: Post-step interpretation continues the conversation of the step agent

The post-step producers `generateFileMetadata` and `generateStepSummary` MUST each run as a continuation of the conversation of the step agent (refer to the harness-agent-loop capability). Each continuation MUST use the agent definition, the transcript, the provider, and the session of the task. Thus each request extends the prefix that the task cached, and each thinking block of the task stays valid. The producers live at `harness/src/execution/artifact-metadata.ts` and `harness/src/execution/step-summary.ts`.

Workflow loops keep no `messages` table. The workflow body holds the transcript in memory, and a reconstruction from `operation_outputs` is read-side only.

Both masks MUST let the read-only tools `read_file`, `grep`, and `read_tool_output` run. Thus the summary can back each number with a persisted file, and the describer can read a file when its path is not enough. A `read_file` result that is longer than the cap of the loop comes back as an excerpt, and `read_tool_output` reads the rest. A mask does not change the prefix of a request.

Each continuation MUST run with the tool output store of the task. Thus the loop of a continuation keeps the text of a long result, and a reference of the task stays readable.

The file-metadata continuation MUST use the accounting agent id `file-metadata-describer` and a cap of 8 requests. Its mask MUST let `submit_file_metadata`, `read_file`, `grep`, and `read_tool_output` run. Its request is the text of the describer instructions, the kinds, and the output files of the step: each set of equal files on one line, and each other file by its path.

`submit_file_metadata` MUST take the notes of the file-notes capability, and it MUST resolve each target against the output files of the step. The request MUST ask for a note on each deliverable and on the data that a later step or a person will open, and for one note on equal files. The tool MUST NOT ask for a note on each file. No format is out. The last accepted submission is the result, a submission that was not accepted gives no note, and a file with no note keeps its facts only.

The step-summary continuation MUST run after the file-metadata exchange, over the transcript and the messages of that exchange. Thus it reads the cache that the exchange wrote. It MUST use the accounting agent id `step-summary-writer` and a cap of 12 requests. Its mask MUST let `submit`, `read_file`, `grep`, and `read_tool_output` run. When the file-metadata stage gives no exchange, the summary MUST continue the transcript directly.

The summary continuation MUST return `{ stepId, agentId, markdown }` from the last accepted `submit` of the continuation, validated by `StepSummarySchema`. With no accepted `submit`, or a throw, it MUST return `undefined`, and a summary failure MUST NOT fail the step. The accepted summary is the `step.submitted` item of the run agent.

Each producer MUST stay inside its `DBOS.runStep` wrapper. The file-metadata step MUST return the messages of its exchange with its notes. Thus a replay gives the summary the same prefix. A step agent can lack `submit_file_metadata`. Then the body MUST log one warn and give no note, with no model call.

#### Scenario: The metadata continuation extends the prefix of the task

- **GIVEN** a step whose task ended on a text reply
- **WHEN** the file-metadata continuation sends its first request
- **THEN** the request carries the system prompt and the tools of the step agent, and its messages start with the transcript of the task, byte-identical

#### Scenario: Metadata describer is lossless

- **GIVEN** a step whose continuation gives a note for one of its three outputs
- **WHEN** the step completes
- **THEN** each of the three outputs is registered and indexed with its facts, and one of them has a note

#### Scenario: Equal plots get one note

- **GIVEN** a step that wrote 40 plots of one name pattern, a table, and an `.h5ad` object
- **WHEN** the step agent submits a note on the set of the plots, on the table, and on the object
- **THEN** the submission is accepted, and the note of the set speaks for each of the 40 plots

#### Scenario: The summary continues after the metadata exchange

- **GIVEN** a step whose file-metadata continuation recorded descriptions
- **WHEN** the summary continuation sends its request
- **THEN** its messages start with the transcript of the task and the messages of the metadata exchange, byte-identical

#### Scenario: The describer reads a file before it submits

- **GIVEN** a file-metadata continuation whose model reads a file with `read_file`, then calls `submit_file_metadata`
- **WHEN** the continuation returns
- **THEN** the read ran, and the note of that file is in the result

#### Scenario: The summary continuation runs only the read tools

- **GIVEN** a summary continuation whose model calls `read_file` and `write_file` in one reply
- **WHEN** the loop dispatches the calls
- **THEN** `read_file` runs, and `write_file` gets the error result of the mask
- **AND** a later `submit` of the summary runs

#### Scenario: Summary loop grounds claims via read_file

- **GIVEN** a summary continuation over the transcript of the step, whose mask lets `read_file` run
- **WHEN** the continuation writes the summary
- **THEN** it can read the persisted output files to ground its claims, and it does not depend on the stdout of a command

#### Scenario: A continuation reads the rest of a long read

- **GIVEN** a summary continuation whose `read_file` result has 90,000 characters
- **WHEN** the model calls `read_tool_output` with the reference of the excerpt
- **THEN** the call runs, and it gives a page of the kept text

#### Scenario: Empty or failed summary is non-fatal

- **WHEN** the summary continuation returns an empty final text or throws
- **THEN** `generateStepSummary` MUST return `undefined`
- **AND** the workflow body MUST continue, and the step does not fail

#### Scenario: An agent with no output tool falls back

- **GIVEN** an embedder whose `buildAgent` does not give the file-metadata cell to the agent
- **WHEN** the post-step pipeline runs
- **THEN** the body logs one warn, and no file gets a note, with no model call
