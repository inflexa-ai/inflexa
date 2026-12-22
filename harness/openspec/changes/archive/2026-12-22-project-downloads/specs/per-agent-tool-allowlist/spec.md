## MODIFIED Requirements

### Requirement: createSandboxAgent wires the connector tools plus the role tools

`createSandboxAgent(deps, agent, opts?)` MUST resolve the tools of each
connector of the resolved agent through `resolveSandboxTools`. It MUST add them to the
tools of the agent, beside the role tools. The role tools of an executor are
these tools:

- the workspace read tools
- the workspace mutate tools, omitted in read-only mode
- `read_tool_output` when a tool output store is supplied, directly after the workspace tools
- `list_available_packages`
- `download` when the host binds `projectDownloads`
- the skill tools of the agent
- the instance tools `ask`, `progress`, `report`, and `submit` when the agent runs as a step instance of a run agent
- `submit_file_metadata` when a file-metadata cell is supplied, as the last tool of the agent

No connector names a role tool.

#### Scenario: Agent with only the base set receives base plus substrate

- **GIVEN** a resolved agent that attaches no connector and no MCP server
- **WHEN** `createSandboxAgent(deps, agent)` is invoked
- **THEN** the tool array of the agent contains only the role tools
- **AND** no research or bio-lookup tool is present

#### Scenario: Agent with extra declared tools receives them all

- **GIVEN** a resolved agent that attaches the `chembl` connector
- **WHEN** `createSandboxAgent(deps, agent)` is invoked
- **THEN** the tool array of the agent contains the tools of `chembl` plus the role tools

#### Scenario: A file-metadata cell adds submit_file_metadata as the last tool

- **GIVEN** deps that carry a file-metadata cell
- **WHEN** `createSandboxAgent(deps, agent)` is invoked
- **THEN** the last tool of the agent is `submit_file_metadata`
- **AND** the same deps with no cell give the same tool array without `submit_file_metadata`

#### Scenario: A tool output store adds read_tool_output after the workspace tools

- **GIVEN** deps that carry a tool output store
- **WHEN** `createSandboxAgent(deps, agent)` is invoked
- **THEN** `read_tool_output` directly follows the last workspace tool
- **AND** the same deps with no store give the same tool array without `read_tool_output`
