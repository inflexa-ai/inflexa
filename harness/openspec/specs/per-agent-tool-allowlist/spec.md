# per-agent-tool-allowlist Specification

## Purpose

Every sandbox agent declares the subset of research / bio-lookup tools it needs
in its `AgentMeta.tools` (a `SandboxToolName[]`). The composition root
`createSandboxAgent` (`src/agents/sandbox/shared.ts`) resolves that allowlist
against an internal registry via the private `resolveSandboxTools(deps, tools)`
helper, then wires the resolved set alongside the always-on workspace substrate.
The `SandboxToolName` union is the closed set of names an agent may declare, so
a meta that references a tool with no implementation fails at **composition
time**, not at first LLM call.

Env-gated tools (`searchDisgenet`, `searchDrugbank`, `searchToxcast`,
`searchCtxHazard`, `searchCtxChemical`, `searchCtxExposure`, plus the NCBI
literature tools) are built **unconditionally** from `deps.bioKeys`; their key
slice may be empty. A missing key is not detected at resolution — the tool is
still present in the agent's tool array. The underlying header builder throws on
the **first call**, which the loop wraps as a `tool_result { is_error: true }`
envelope. Tools are therefore never silently omitted, and the allowlist never
collapses to an empty array because a key is unset.

## Requirements

### Requirement: Tool registry as master set

`resolveSandboxTools` SHALL build a registry mapping every `SandboxToolName` to a
concrete `Tool` (a pure leaf or a fully dep-bound factory output). The
`SandboxToolName` union SHALL be the closed set of keys the registry recognises
and the element type of `AgentMeta.tools`. The registry SHALL include the
env-gated tools (`searchDisgenet`, `searchDrugbank`, `searchToxcast`,
`searchCtxHazard`, `searchCtxChemical`, `searchCtxExposure`) unconditionally.

#### Scenario: Registry contains every named tool

- **WHEN** the resolver builds its registry
- **THEN** every `SandboxToolName` key maps to a concrete `Tool`
- **AND** the env-gated tools are present whether or not their API key is set

#### Scenario: SandboxToolName type matches registry keys

- **WHEN** a value of type `SandboxToolName` is used in a meta's `tools` array
- **THEN** TypeScript enforces it is one of the registry's key names

### Requirement: Env-gated tools are registered unconditionally

The resolver SHALL register every env-gated tool regardless of whether its API
key is present. A missing key SHALL NOT omit the tool nor shorten the resolved
array; the absence surfaces only when the tool is called, as a
`tool_result { is_error: true }` from the loop's tool-error boundary.

#### Scenario: Env-gated tool resolved when key absent

- **WHEN** an agent declares `searchToxcast` and no EPA CompTox key is configured
- **THEN** `searchToxcast` is present in the agent's resolved tool array

#### Scenario: Missing key surfaces as is_error at call time

- **WHEN** the agent calls `searchToxcast` and no EPA CompTox key is configured
- **THEN** the header builder throws on that call
- **AND** the loop wraps it as a `tool_result { is_error: true }` rather than omitting the tool

#### Scenario: Env-gated tool works when key present

- **WHEN** the agent calls `searchToxcast` with the EPA CompTox key configured
- **THEN** the call proceeds normally and returns its data result

### Requirement: Unknown tool names fail at composition time

`createSandboxAgent` MUST throw at composition time when a connector of the
registry names a `SandboxToolName` that the tool registry does not realize.
`SandboxToolName` MUST have no member for the template tool, and no connector
MUST name it. `run_template` follows the kind of the step and not the agent:
`createSandboxAgent` attaches it to the agent of a template step only (see the
knowledge-plane-tools spec).

An unknown connector id in a catalog entry is a gap, not a throw (refer to the
`agent-catalog` capability).

#### Scenario: Unknown tool name throws during agent construction

- **GIVEN** a connector that names a tool with no realization
- **WHEN** an agent that attaches the connector is built
- **THEN** construction throws and names the tool
- **AND** no agent definition is produced

#### Scenario: The template tool is not in the allowlist

- **WHEN** the connectors of the registry and the role tools are read
- **THEN** no list names a template tool

### Requirement: A built-in executor declares its default connectors

Each built-in executor MUST declare its default connectors as connector ids of
the registry. A CI test MUST make sure that each default connector exists. The
`SandboxToolName` union MUST stay the closed set of the tools that the
connectors and the role tools name.

#### Scenario: AgentMeta type requires tools

- **WHEN** the type of a built-in executor definition is inspected
- **THEN** its list of default connectors is present and non-optional

#### Scenario: Every agent meta declares tools

- **WHEN** the built-in executor definitions are inspected
- **THEN** each declares a non-empty list of default connectors

#### Scenario: A typo in a default connector fails CI

- **GIVEN** a built-in executor whose default connectors name `pubmd`
- **WHEN** the CI test runs
- **THEN** the test fails and names the executor and `pubmd`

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

### Requirement: Citation resolution is a registered sandbox tool name

`SandboxToolName` and the exhaustive shared-tool resolver SHALL include `resolve_citation`. A sandbox agent SHALL be able to declare that name in its required `AgentMeta.tools` array and receive the same resolver-backed tool used by host agents. The registry SHALL continue to reject unknown names at composition time.

#### Scenario: Sandbox metadata requests citation resolution

- **WHEN** a sandbox agent definition includes `resolve_citation` in its tool allowlist
- **THEN** composition resolves the name to the shared citation-resolution tool

#### Scenario: Registry exhaustiveness includes the new name

- **WHEN** the master `SandboxToolName` set is compared with the resolver implementation
- **THEN** `resolve_citation` is present in both and no fallback branch accepts unknown names
