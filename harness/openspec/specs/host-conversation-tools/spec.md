# host-conversation-tools Specification

## Purpose

Define how a host gives its own tools to the conversation agent. A factory gives the tools of each turn, and they come after the built-in tools. The harness dispatches them as built-in tools, and it learns nothing about what they do. Thus a host gives a capability of its own, for example its CLI or the change of its customization data. The harness does not depend on the host.

## Requirements

### Requirement: The conversation agent gets the host tools of each turn

`ConversationAgentDeps` MUST take an optional factory `hostTools: (turn: HostToolTurn) => readonly Tool[] | Promise<readonly Tool[]>`. `HostToolTurn` MUST be `{ session: CatalogSession, owners: { user: UserOwner, analysis: AnalysisOwner } }`. The harness MUST make the two owners from the session with `ownersOf`, thus a host never builds an owner. The harness MUST call the factory one time for each turn, and it MUST put the tools after the built-in tools. With no factory, the tools MUST be the built-in tools only. The harness MUST NOT branch on what a host tool does.

A different list at a later turn changes the tools of the conversation. Then the prompt cache of the provider misses at that turn. Thus a host MUST change its list only for a cause that the person can see, for example an org policy.

#### Scenario: A host tool joins the tools

- **GIVEN** a factory that gives one tool
- **WHEN** a turn builds the conversation agent
- **THEN** that tool is in the tools of the agent, after each built-in tool

#### Scenario: The factory gets the owners of the turn

- **GIVEN** a turn of the person `user-7` in the analysis `analysis-7`
- **WHEN** the turn builds the conversation agent
- **THEN** the factory gets the session of the turn, the owner `{ kind: "user", userId: "user-7", analysisId: "analysis-7" }`, and the owner `{ kind: "analysis", analysisId: "analysis-7" }`

#### Scenario: No factory leaves the built-in tools

- **GIVEN** a `ConversationAgentDeps` with no `hostTools`
- **WHEN** a turn builds the conversation agent
- **THEN** the tools of the agent are the built-in tools only

### Requirement: The harness exports the parts of a host tool that changes stored content

The harness MUST export these parts, thus the ask and the grant of a host tool behave the same in each host:

- `contentAsk(title, command, detail, grantScope)`: an ask whose grant key holds the SHA-256 of the command and the detail. Thus an `always` answer covers only the same change.
- `unifiedDiff(path, before, after)`: one hunk between the common head and the common tail of a file.
- `fileListOf(files)`: each path with the SHA-256 of its content, in path order.
- `readWorkspaceItem(fs, session, kind, path)`: the files of an item in the analysis of the session, read with the confinement of the workspace and inside the limits of an item.
- `knownReferencesOf(catalog)`: the built-in agents, the connectors, the MCP servers, and the skills of a catalog, for the gaps of an agent draft.

The harness MUST NOT declare a customization tool, an editor of a library, or a policy that turns the customization on or off. Each host defines its customization tools.

#### Scenario: An always answer of a different change

- **GIVEN** an `always` answer to a `contentAsk` with the detail `one`
- **WHEN** a host tool asks with the same command and the detail `two`
- **THEN** the grant key is different, and the person gets the ask again

#### Scenario: A path outside the analysis

- **WHEN** a host tool reads the item `../other/skill` with `readWorkspaceItem`
- **THEN** the read gives an error, and it reads no file

### Requirement: Host tools are dispatched identically to built-in tools

A host tool SHALL be constructed with the same `defineTool` primitive as any built-in and SHALL receive the same `ToolContext` at `execute`. It declares an approval through the same `approval` hook as a built-in. The context carries no durability seam. The agent loop SHALL dispatch a host tool through the same path and the same error contract as a built-in: expected outcomes are `ok` data variants, unexpected failures are `err(ToolError)` or a throw the loop maps to a model-visible error result. The harness SHALL NOT grant a host tool any capability a built-in conversation tool lacks, and SHALL NOT add a host tool to any sandbox agent's tool set.

#### Scenario: A host tool raises an approval through the shared hook

- **GIVEN** a host tool whose `approval` hook gives a request
- **WHEN** the tool is dispatched on an interactive turn
- **THEN** the ask is surfaced and resolved through the same approval path that a built-in tool uses, before `execute` runs

#### Scenario: A host tool is denied by default off an interactive surface

- **GIVEN** a host tool whose `approval` hook gives a request, on a turn with no approver
- **WHEN** the tool is dispatched
- **THEN** the loop denies the call rather than leaving it waiting, and `execute` does not run

#### Scenario: Host tools do not reach sandbox agents

- **GIVEN** an embedder that supplies `hostTools` to the conversation agent
- **WHEN** a sandbox agent is constructed
- **THEN** no host tool appears in the sandbox agent's tool set
