# catalog-editor Specification

## Purpose
The catalog editor is the write interface that the harness declares and the host realizes. The chat agent changes one of the two levels of the customization through it: the personal library of the person of the session, or the library of the analysis of the session.

## Requirements

### Requirement: The harness declares the catalog editor, and the host realizes it

The harness MUST declare `CatalogEditor` over two targets: `{ kind: "user" }` and `{ kind: "analysis" }`. A target MUST hold no id: the session of the call names the person and the analysis. Thus a target cannot name a library of a different person or of a different analysis. The editor MUST list, read, write a draft, publish, copy between targets, delete or archive an item, and edit the setup of a target. Each editor call MUST take the session of the turn. The harness MUST NOT store an item. A host that gives no editor MUST give the chat agent no customization tool.

#### Scenario: No editor, no tools

- **GIVEN** a runtime with no `CatalogEditor`
- **WHEN** the tools of the chat agent are listed
- **THEN** no customization tool is in the list

#### Scenario: A host with an editor

- **GIVEN** a runtime with a `CatalogEditor`
- **WHEN** the tools of the chat agent are listed
- **THEN** the list holds the customization tools

### Requirement: The policy of the person turns the customization tools on or off

`AgentCatalog.policy()` MUST give `selfCustomization: boolean`. The harness MUST read it from the catalog of the person of the session when it builds the chat agent. With `false`, the chat agent MUST get no customization tool at that turn.

#### Scenario: An org that turns off self-customization

- **GIVEN** a catalog of the person whose policy gives `selfCustomization: false`
- **WHEN** a turn builds the chat agent
- **THEN** no customization tool is in the list of its tools

### Requirement: The host gives the targets of the person

`targets(session)` MUST give the targets that the person of the session can change in the analysis of the session. A customization tool MUST refuse a target that the list does not hold, before it calls a write. The host decides the list from its grants and its org policy. The harness MUST NOT read a grant.

#### Scenario: A person with no write on the analysis

- **GIVEN** an editor that gives only the target `user`
- **WHEN** the chat agent calls a customization tool with the target `analysis`
- **THEN** the call returns an error that names the target, and the editor gets no write

#### Scenario: A person with no target

- **GIVEN** an editor that gives no target
- **WHEN** the chat agent calls a customization tool
- **THEN** the call returns an error that says that the person can change no setup

### Requirement: A change of the analysis asks for approval with the exact change

Each customization tool call that changes the target `analysis` MUST ask for approval before it runs. The tool MUST render the exact change as text in the `title`, the `command`, and the `detail` of the ask:

- a write: a unified diff of the files, or the URL, the approval, the auth, and the headers of an MCP server
- an import: each file with its SHA-256, or the files of the item of the other library
- a publish: each file of the draft with its SHA-256
- a setup edit: the list of its fields.

The grant key of an `always` answer MUST hold the hash of the text of the change. Thus an `always` answer MUST NOT cover a later change with a different content.

#### Scenario: A skill change of the analysis

- **GIVEN** a chat agent whose person has the target `analysis`
- **WHEN** the agent writes a draft of a skill into the analysis
- **THEN** the call waits for an approval, and the `detail` of the ask is a unified diff of the files of the draft

#### Scenario: A setup edit of the analysis

- **WHEN** the agent attaches the skill `qc` to the planner of the analysis
- **THEN** the `detail` of the ask lists the agent `planner`, the attachment kind `skill`, and the name `qc`

#### Scenario: An import whose files change after an always answer

- **GIVEN** an `always` answer to an import of the directory `notes/qc` into the analysis
- **WHEN** the files of `notes/qc` change, and the agent imports the directory again
- **THEN** the second call asks for approval again

### Requirement: A personal change runs with no approval, except an added MCP server and a path of the host

A customization tool call that changes the personal library of the person MUST run with no approval. An addition of an MCP server to the personal library MUST ask for approval, and the ask MUST show the URL of the server. An `always` answer MUST cover the same URL in each analysis of the person. An import from a path of the host MUST ask for approval for each target, with each file and its SHA-256.

#### Scenario: A personal skill draft

- **WHEN** the chat agent writes a draft of a skill into the personal library of its person
- **THEN** the call runs with no ask

#### Scenario: A personal MCP server

- **WHEN** the chat agent adds an MCP server to the personal library
- **THEN** the call waits for an approval, and the ask shows the URL of the server

### Requirement: An MCP server names its auth

An MCP server draft MUST hold its `auth`: `oauth`, `headers`, or `none`. A draft with `headers` MUST hold the map of the headers, and a value can reference a stored credential as `${cred:<name>}`. A draft with `oauth` or `none` MUST hold no headers. The input of the tool MUST take the same discriminated shape.

#### Scenario: A server with header auth

- **WHEN** the agent adds the server `lims` with the auth `headers` and the header `authorization: Bearer ${cred:lims}`
- **THEN** the editor gets a draft with the auth `headers` and that header

### Requirement: The input of a tool is a discriminated union under an object

The model provider accepts only an object at the top level of the input schema of a tool. Thus each customization tool MUST take an object, and a variant input MUST be a discriminated union in a field of that object: the `item` of a write, the `source` of an import, and the `change` of a setup edit.

#### Scenario: The input of a setup edit

- **WHEN** the agent attaches a skill
- **THEN** the input is `{ target, change: { edit: "attach", agent, attachment, name } }`

### Requirement: The agent never signs in

No customization tool MUST start a sign-in, read a token, or set a credential value. When a change needs a sign-in or a key, the tool result MUST give the link of the setup page. The host gives that link from the session of the call and the target. `ItemView.needsCredential` MUST be a boolean.

#### Scenario: A new server that needs a sign-in

- **GIVEN** an MCP server that the agent added, and the server needs a sign-in
- **WHEN** the tool result returns
- **THEN** the result holds the link of the setup page, and no token is read

### Requirement: An import goes through the shared pipeline

A customization tool that imports from a path of the analysis tree MUST read the files with the read confinement of the workspace. A host can give a reader of a path of the host (`HostItemReader`). With it, an import MUST read a path of the host through it. Without it, an import of a path of the host MUST fail. The tool MUST give the files to the shared import pipeline, and write the draft through the editor. The draft MUST record its source as text: `workspace:<path>`, `host:<path>`, or `<library>:<id>`.

#### Scenario: A skill from the workspace

- **GIVEN** a skill directory that the agent wrote under `notes/my-skill/`
- **WHEN** the agent imports it into the personal library
- **THEN** the editor gets a draft with the files, the gaps of the pipeline, and the source `workspace:notes/my-skill`

#### Scenario: A path outside the analysis

- **WHEN** the agent imports from the workspace path `../other/skill`
- **THEN** the call returns an error, and the editor gets no write

#### Scenario: A skill from the host

- **GIVEN** a host that gives a reader of a path of the host
- **WHEN** the agent imports the host path `/home/u/.claude/skills/qc`
- **THEN** the call asks with each file and its hash, and the editor gets a draft with the source `host:/home/u/.claude/skills/qc`

### Requirement: The editor refuses with a typed reason

Each editor call MUST give a result. A refusal MUST carry one reason of a closed set: `not_found`, `forbidden`, `policy`, `conflict`, `invalid`, or `unavailable`. A refusal for `policy` MUST carry the text of the host. The tool MUST give the reason and the text to the agent.

#### Scenario: A server outside the allowlist

- **GIVEN** an editor whose org policy permits only listed MCP server URLs
- **WHEN** the agent adds a server with a URL that the list does not hold
- **THEN** the tool returns the reason `policy` with the text of the host
