# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: Step agents declare inability via report_blocker, not output inference`
- TO: `### Requirement: Step agents declare inability via report, not output inference`

## MODIFIED Requirements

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
- `list_available_packages` and `list_available_refs`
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

The file-metadata continuation MUST use the accounting agent id `file-metadata-describer` and a cap of 8 requests. Its mask MUST let `submit_file_metadata`, `read_file`, `grep`, and `read_tool_output` run. Its request is the text of the describer instructions and the list of the files.

`submit_file_metadata` MUST validate the `path` of each entry against the known artifact set. It MUST match a description to a file by path, never by array index. The result MUST be lossless: each input artifact appears exactly once, and a file with no description gets a deterministic fallback description.

The step-summary continuation MUST run after the file-metadata exchange, over the transcript and the messages of that exchange. Thus it reads the cache that the exchange wrote. It MUST use the accounting agent id `step-summary-writer` and a cap of 12 requests. Its mask MUST let `submit`, `read_file`, `grep`, and `read_tool_output` run. When the file-metadata stage gives no exchange, the summary MUST continue the transcript directly.

The summary continuation MUST return `{ stepId, agentId, markdown }` from the last accepted `submit` of the continuation, validated by `StepSummarySchema`. With no accepted `submit`, or a throw, it MUST return `undefined`, and a summary failure MUST NOT fail the step. The accepted summary is the `step.submitted` item of the run agent.

Each producer MUST stay inside its `DBOS.runStep` wrapper. The file-metadata step MUST return the messages of its exchange with its entries. Thus a replay gives the summary the same prefix. A step agent can lack `submit_file_metadata`. Then the body MUST log one warn and give the fallback description to each file, with no model call.

#### Scenario: The metadata continuation extends the prefix of the task

- **GIVEN** a step whose task ended on a text reply
- **WHEN** the file-metadata continuation sends its first request
- **THEN** the request carries the system prompt and the tools of the step agent, and its messages start with the transcript of the task, byte-identical

#### Scenario: Metadata describer is lossless

- **GIVEN** a step whose output artifacts the continuation never fully covers within its cap
- **WHEN** `generateFileMetadata` returns
- **THEN** each input artifact MUST appear exactly once, and each file with no description gets a deterministic fallback description

#### Scenario: The summary continues after the metadata exchange

- **GIVEN** a step whose file-metadata continuation recorded descriptions
- **WHEN** the summary continuation sends its request
- **THEN** its messages start with the transcript of the task and the messages of the metadata exchange, byte-identical

#### Scenario: The describer reads a file before it submits

- **GIVEN** a file-metadata continuation whose model reads a file with `read_file`, then calls `submit_file_metadata`
- **WHEN** the continuation returns
- **THEN** the read ran, and the description of that file is in the result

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
- **THEN** the body logs one warn, and each file gets the deterministic fallback description with no model call
