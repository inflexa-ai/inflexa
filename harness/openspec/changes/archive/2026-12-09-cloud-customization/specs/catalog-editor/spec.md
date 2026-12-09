# Spec Delta

## Purpose

The catalog editor is the write interface that the harness declares and the host realizes. The chat agent changes the personal library of its thread owner, or the project of the analysis, through it.

## ADDED Requirements

### Requirement: The harness declares the catalog editor, and the host realizes it

The harness MUST declare `CatalogEditor` over two targets: `{ kind: "user", userId }` and `{ kind: "project", analysisId }`. The editor MUST list, read, write a draft, publish, copy between targets, delete or archive an item, and edit the setup of a target. Each editor call MUST take the session of the turn. The harness MUST NOT store an item. A host that gives no editor MUST give the chat agent no customization tool.

#### Scenario: No editor, no tools

- **GIVEN** a runtime with no `CatalogEditor`
- **WHEN** the tools of the chat agent are listed
- **THEN** no customization tool is in the list

#### Scenario: A host with an editor

- **GIVEN** a runtime with a `CatalogEditor`
- **WHEN** the tools of the chat agent are listed
- **THEN** the list holds the customization tools

### Requirement: The policy of the owner turns the customization tools on or off

`AgentCatalog.policy()` MUST give `selfCustomization: boolean`. The harness MUST read it from the catalog of the thread owner when it builds the chat agent. With `false`, the chat agent MUST get no customization tool at that turn.

#### Scenario: An org that turns off self-customization

- **GIVEN** a catalog of the owner whose policy gives `selfCustomization: false`
- **WHEN** a turn builds the chat agent
- **THEN** no customization tool is in the list of its tools

### Requirement: The host gives the targets of the thread owner

The editor MUST give the targets that the thread owner can change in the analysis of the turn. A customization tool MUST refuse a target that the list does not hold, before it calls a write. The host decides the list from its grants and its org policy. The harness MUST NOT read a grant.

#### Scenario: An owner with no write on the project

- **GIVEN** an editor that gives only the target `user` for the owner
- **WHEN** the chat agent calls a customization tool with the target `project`
- **THEN** the call returns an error that names the target, and the editor gets no write

#### Scenario: An owner with no target

- **GIVEN** an editor that gives no target for the owner
- **WHEN** the chat agent calls a customization tool
- **THEN** the call returns an error that says that the owner can change no setup

### Requirement: A project change asks for approval with the exact change

Each customization tool call that changes the project target MUST ask for approval before it runs. The tool MUST render the exact change as text in the `title`, the `command`, and the `detail` of the ask. The `detail` MUST be a unified diff of the files, or a list of the fields of a setup edit. An `always` answer MUST NOT cover a different change.

#### Scenario: A project skill change

- **GIVEN** a chat agent whose owner has the target `project`
- **WHEN** the agent writes a draft of a skill into the project
- **THEN** the call waits for an approval, and the `detail` of the ask is a unified diff of the files of the draft

#### Scenario: A project setup edit

- **WHEN** the agent attaches the skill `qc` to the planner of the project
- **THEN** the `detail` of the ask lists the target, the agent `planner`, the attachment kind `skill`, and the name `qc`

#### Scenario: An always answer covers only the same change

- **GIVEN** an `always` answer to a project change
- **WHEN** the agent asks for a different project change
- **THEN** the second call asks for approval again

### Requirement: A personal change runs with no approval, except an added MCP server

A customization tool call that changes the personal library of the owner MUST run with no approval. An addition of an MCP server to the personal library MUST ask for approval, and the ask MUST show the URL of the server. An `always` answer MUST cover the same URL in each analysis of the owner.

#### Scenario: A personal skill draft

- **WHEN** the chat agent writes a draft of a skill into the personal library of its owner
- **THEN** the call runs with no ask

#### Scenario: A personal MCP server

- **WHEN** the chat agent adds an MCP server to the personal library
- **THEN** the call waits for an approval, and the ask shows the URL of the server

### Requirement: The agent never signs in

No customization tool MUST start a sign-in, read a token, or set a credential value. When a change needs a sign-in or a key, the tool result MUST give the link of the setup page. The host gives that link.

#### Scenario: A new server that needs a sign-in

- **GIVEN** an MCP server that the agent added, and the server needs a sign-in
- **WHEN** the tool result returns
- **THEN** the result holds the link of the setup page, and no token is read

### Requirement: An import from the workspace goes through the shared pipeline

A customization tool that imports from a path of the analysis tree MUST read the files with the read confinement of the workspace. It MUST give the files to the shared import pipeline, and write the draft through the editor. The draft MUST record its source as text.

#### Scenario: A skill from the workspace

- **GIVEN** a skill directory that the agent wrote under `notes/my-skill/`
- **WHEN** the agent imports it into the personal library
- **THEN** the editor gets a draft with the files, the gaps of the pipeline, and the source `workspace:notes/my-skill`

#### Scenario: A path outside the analysis

- **WHEN** the agent imports from `../other/skill`
- **THEN** the call returns an error, and the editor gets no write

### Requirement: The editor refuses with a typed reason

Each editor call MUST give a result. A refusal MUST carry one reason of a closed set: `not_found`, `forbidden`, `policy`, `conflict`, `invalid`, or `unavailable`. A refusal for `policy` MUST carry the text of the host. The tool MUST give the reason and the text to the agent.

#### Scenario: A server outside the allowlist

- **GIVEN** an editor whose org policy permits only listed MCP server URLs
- **WHEN** the agent adds a server with a URL that the list does not hold
- **THEN** the tool returns the reason `policy` with the text of the host
