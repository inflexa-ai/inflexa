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
