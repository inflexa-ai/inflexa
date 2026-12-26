# custom-agents Specification

## Purpose
Custom agents let a user add an agent of each role as Markdown files under `~/.config/inflexa/agents/`. The CLI reads each file, keeps a file that does not resolve as a draft, and converts agent files of other harnesses on import.

## Requirements

### Requirement: A custom agent is one Markdown file

The CLI MUST read each custom agent from `~/.config/inflexa/agents/<id>.md`. The file MUST hold YAML frontmatter and a prompt body. The frontmatter MUST hold `name` and `description`, and `name` MUST equal `<id>`. The frontmatter can hold `role`, `connectors`, `mcpServers` and `skills`. `role` can name each role of the harness, and the default `role` is `executor`.

#### Scenario: A valid file becomes a custom entry

- **GIVEN** the file `agents/lipid-analyst.md` with `name: lipid-analyst`, a description, the connector `pubmed` and a prompt
- **WHEN** the CLI builds the catalog
- **THEN** the catalog holds a custom entry for `lipid-analyst` with that prompt and the connector `pubmed`

#### Scenario: An edit applies at the next read

- **GIVEN** a running server and the file of a custom agent
- **WHEN** the user edits the prompt in a text editor
- **THEN** the next plan uses the new prompt, with no restart

### Requirement: A file that does not resolve is a draft

The CLI MUST keep a file as a draft when one of these conditions is true:

- Its frontmatter does not parse.
- It has no `name` or no `description`.
- Its `name` does not equal its file name.
- Its id is a built-in id or the id of another file.
- Its `role` names no role of the harness.
- It names an unknown connector, MCP server or skill.
- It declares an MCP server inside the file, in place of the name of a server.
- It names a tool under `tools`.

A draft MUST NOT reach the harness. A draft MUST NOT stop the boot.

#### Scenario: A file with an unknown MCP server

- **GIVEN** an agent file whose `mcpServers` names `lipidmaps`, which `config.json` does not define
- **WHEN** the CLI builds the catalog
- **THEN** the agent is a draft whose gap names `lipidmaps`, and the catalog does not hold it

#### Scenario: A broken file does not stop the boot

- **GIVEN** an agent file whose frontmatter does not parse
- **WHEN** the server boots
- **THEN** the boot completes, and `inflexa agent ls` shows the file as a draft with the parse error

### Requirement: The model field is ignored

The CLI MUST ignore a `model` field in an agent file. The role models of the CLI MUST choose the model of each agent.

#### Scenario: A file with a model field

- **GIVEN** an agent file with `model: opus`
- **WHEN** the agent runs a step
- **THEN** the step uses the sandbox model of the config

### Requirement: Import converts a foreign agent file

`inflexa agent import <file>` MUST read a foreign agent file and write `agents/<id>.md`. The import MUST always write a file. It MUST keep `name`, `description` and the prompt, and it MUST drop `model` and the fields that Inflexa does not use. It MUST drop each foreign tool that an executor gets from its role. It MUST map each MCP tool reference to a server name, in each supported naming form.

#### Scenario: Import from Claude Code

- **GIVEN** a Claude Code agent file with `tools: Read, Bash, mcp__github__search_code` and `model: sonnet`
- **WHEN** the user imports it
- **THEN** the new file has `mcpServers: [github]` and no `model`, and it lists neither `Read` nor `Bash`

#### Scenario: An unknown tool makes a draft

- **GIVEN** a foreign agent file whose `tools` names `NotebookEdit`
- **WHEN** the user imports it
- **THEN** the new file lists `NotebookEdit` under `tools`, and the agent is a draft whose gap names `NotebookEdit`

#### Scenario: Each MCP naming form maps to a server

- **WHEN** an imported file names `mcp__lims__query`, `lims/query`, `mcp_lims_*` or `lims_query` with a server `lims` in `config.json`
- **THEN** the new file lists `lims` under `mcpServers`

### Requirement: Import gives the role that the user chooses

An imported agent MUST get the role that the user chooses with `--role`. With no choice, it MUST get the role `executor`.

#### Scenario: The user chooses the role

- **WHEN** the user imports a foreign agent file with `--role reporter`
- **THEN** the new file has the role `reporter`, and an unknown role is refused with the list of the roles

### Requirement: Find lists the agent files of other harnesses

`inflexa agent find` MUST list the Markdown agent files in the user agent folders of other harnesses: `~/.claude/agents`, `~/.config/opencode/agents`, `~/.cursor/agents`, `~/.copilot/agents` and `~/.gemini/agents`. Each item MUST give the id that an import gives, the description, the harness and the path. An item whose id an agent has already MUST carry a conflict. A file that does not convert MUST show as a problem. The find MUST NOT write.

#### Scenario: A taken id

- **GIVEN** `~/.gemini/agents/planner.md`
- **WHEN** the user runs `inflexa agent find`
- **THEN** the list has `planner` from Gemini CLI with a conflict, because the built-in planner has the id

### Requirement: Clone copies an agent of each role

`inflexa agent clone <id> <new-id>` MUST write `agents/<new-id>.md` with the role, the prompt body, the description and the resolved attachments of the agent `<id>`. The clone MUST have no link to its source: a change of the source never changes the clone. A clone of a built-in agent MUST record the id of its source in the frontmatter field `clonedFrom`, and the agent view MUST give it as `clonedFrom`. A clone of a custom agent MUST have no `clonedFrom`. The agent view MUST give no `clonedFrom` for a value that names no built-in agent. A user can clone a built-in agent of each role and a custom agent.

#### Scenario: A clone of the chat agent

- **WHEN** the user clones `inflexa` to `terse-chat`
- **THEN** `agents/terse-chat.md` has the role `chat` and the prompt body of `inflexa`, and the chat agent stays `inflexa` until the user chooses `terse-chat`

#### Scenario: A clone keeps the attachments

- **GIVEN** a `builtin` change that adds the MCP server `lims` to `analyst`
- **WHEN** the user clones `analyst` to `my-analyst`
- **THEN** `agents/my-analyst.md` holds the prompt of `analyst`, its connectors, its skills and `lims`

#### Scenario: A clone records its built-in source

- **WHEN** the user clones `analyst` to `my-analyst`, and then clones `my-analyst` to `my-second`
- **THEN** the view of `my-analyst` gives `clonedFrom: "analyst"`, and the view of `my-second` gives no `clonedFrom`

#### Scenario: A release does not change a clone

- **GIVEN** a clone of `analyst`
- **WHEN** a release changes the prompt of `analyst`
- **THEN** the file of the clone is unchanged

### Requirement: Each agent view names the model role of the agent

The view of each agent MUST give `modelRole`: the model role whose model the agent runs on. The role of the agent selects it, as the runtime wires the backends:

- `chat`, `planner`, `analogy` and `reporter` run on `conversation`.
- `executor`, `run` and `profiler` run on `sandbox`.

#### Scenario: A custom reporter runs on the conversation model

- **GIVEN** a custom agent file with the role `reporter`
- **WHEN** a client lists the agents
- **THEN** the view of the agent gives `modelRole: "conversation"`, and the view of `analyst` gives `modelRole: "sandbox"`

### Requirement: The user chooses the agent of a role

`inflexa agent use <id>` MUST make the agent `<id>` the active agent of its role, through `PUT /api/v1/catalog/roles/<role>`. The config MUST hold the choice as `roles.<role>`. A choice of the built-in agent of the role MUST clear the entry. The removal of a chosen agent MUST clear its entry. An executor needs no choice, because each enabled executor is available to the plans.

#### Scenario: A clone becomes the planner

- **GIVEN** a clone `lab-planner` of `planner`
- **WHEN** the user runs `inflexa agent use lab-planner`
- **THEN** `config.json` holds `roles.planner: "lab-planner"`, and the next plan uses the prompt of `lab-planner`

### Requirement: The description and the prompt of a custom agent are editable

`PATCH /api/v1/catalog/agents/<id>` with a `prompt` MUST replace the body of the file of a custom agent and keep its frontmatter. The same request with a `description` MUST replace the description in the frontmatter and keep the body. `inflexa agent set <id> --description <text> --prompt <text>` MUST send the same request. The request MUST name the file that it builds on in `baseDigest`, the `digest` of the agent, never `null`. A request with no `baseDigest` MUST get 400 `validation_error`, and a `baseDigest` that is not the file on the disk MUST get 409 `stale_revision`. In both cases the server MUST change nothing, also not the other fields of the request. The answer MUST carry the new `digest`. `inflexa agent set --base-digest <digest>` MUST send that digest. Without the option, the command MUST read the agent and send the digest that it has now, thus the change goes over it. The command MUST print the new digest. A change of only `enabled`, `attach`, or `detach` needs no `baseDigest`. A request for a built-in agent MUST be refused, because a built-in agent is read-only.

#### Scenario: The GUI edits a clone

- **GIVEN** a clone `lab-planner`
- **WHEN** a client sends a new prompt for `lab-planner`
- **THEN** the file holds the new body under the same frontmatter

#### Scenario: The chat agent describes a new executor

- **GIVEN** a clone `lipidomics-analyst` of `analyst`
- **WHEN** the chat agent runs `inflexa agent set lipidomics-analyst --description "Lipidomics." --base-digest <digest>`, with the digest that `agent show` printed
- **THEN** the file holds the new description with the same body, and the next plan reads it

#### Scenario: Two windows change the prompt of one agent

- **GIVEN** two clients that read the agent `lab-planner`
- **WHEN** each client sends a new prompt with the digest that it read
- **THEN** the first request changes the file, the second one gets 409 `stale_revision`, and the file holds the first prompt

#### Scenario: A command with a stale digest

- **GIVEN** the chat read `lab-planner` with `agent show`, and then the page changed its prompt
- **WHEN** the chat runs `inflexa agent set lab-planner --prompt-file <path> --base-digest <digest>` with the digest that it read
- **THEN** the command fails, and the file holds the prompt of the page

#### Scenario: A command with no digest

- **WHEN** a person runs `inflexa agent set lab-planner --description "Plans the assays."`
- **THEN** the agent gets the new description, whatever its digest is

### Requirement: A clone takes a description

`inflexa agent clone <id> <new-id> --description <text>` MUST write the new agent with that description in place of the description of the source.

#### Scenario: A clone with a description

- **WHEN** the user clones `analyst` to `lipid-analyst` with `--description "Lipidomics."`
- **THEN** `agents/lipid-analyst.md` has the description `Lipidomics.` and the prompt body of `analyst`

### Requirement: A chat edits a custom agent with no file outside its workspace

`inflexa agent show` MUST print the prompt body and, for a custom agent, the digest of its file. `inflexa agent set --prompt-file <path>` MUST read the prompt body from a file. With `--analysis`, a relative path MUST read inside the workspace of that analysis, and a linked file or a file larger than 256 KiB MUST be refused. `inflexa agent clone --use` MUST make the new agent the active agent of its role. In a chat, `run_inflexa` MUST add `--base-digest` to each call of `agent set` that has none, with the digest that the last successful `agent show` or `agent set` of that agent printed in the same thread. A digest in the description or the prompt of the agent MUST NOT count, and an `agent show` whose output is cut is no read. The digest needs no approval, given by the chat or added by the tool. If the thread read no digest of the agent, the tool MUST refuse the call, name `agent show`, and run nothing. A call that asks for approval for another reason, for example a file outside the workspace, MUST ask in each case.

#### Scenario: The chat adds a rule to a copy of the chat agent

- **WHEN** the chat clones `inflexa` with `--use`, reads the prompt with `agent show`, writes it with one more rule to `prompts/sketch.md`, and runs `agent set inflexa-sketch --prompt-file prompts/sketch.md`
- **THEN** no call asks for approval, the tool sends the digest that `agent show` printed, and the next message uses the new prompt

#### Scenario: The page changes an agent after the chat read it

- **GIVEN** the chat read `lab-planner` with `agent show`, and then the page changed its prompt
- **WHEN** the chat runs `agent set lab-planner --prompt-file prompts/planner.md`
- **THEN** the command fails, and the file holds the prompt of the page

#### Scenario: The chat changes an agent that it did not read

- **WHEN** the chat runs `agent set lab-planner --description "Plans."` and did not read `lab-planner`
- **THEN** the tool refuses the call and names `agent show`, and the file does not change

### Requirement: Export copies the file of a custom agent

`inflexa agent export <id> <file>` and `POST /api/v1/catalog/agents/<id>/export` MUST copy the file of a custom agent or a draft to `<file>`. With `--analysis`, a relative path MUST write inside the workspace of that analysis. An existing file MUST be refused, and `--replace` MUST overwrite it. A built-in agent MUST be refused, because it has no file.

#### Scenario: The chat edits the frontmatter and the prompt of a custom agent

- **WHEN** the chat exports `lipid-analyst` to `agents/lipid-analyst.md`, changes the copy, and imports it with `--replace`
- **THEN** the custom agent holds the change, and no call asks for approval

### Requirement: A client reads and writes the whole file of a custom agent

`GET /api/v1/catalog/agents/<id>/file` MUST give the text of the file of a custom agent or a draft, as it is on disk. `PUT /api/v1/catalog/agents/<id>/file` MUST write the whole file, and MUST make the file when no agent has the id. A file that does not resolve MUST stay as a draft with its gaps. A built-in id MUST be refused, and a file larger than 256 KiB MUST be refused.

The read, and the detail of a custom agent, MUST also give `digest`, the SHA-256 of the bytes of the file in lowercase hex. The write MUST carry `baseDigest`: the `digest` that the change builds on, or `null` for a new file. A body with no `baseDigest` MUST get 400 `validation_error`. Directly before the write, the server MUST compare `baseDigest` with the file on the disk. If they differ, the server MUST answer 409 `stale_revision` and write nothing. They also differ when the file is gone, and when `baseDigest` is `null` and the file exists. A write of an agent MUST answer with the new digest.

#### Scenario: The GUI saves a file with a parse error

- **WHEN** a client writes text with no frontmatter to `plate-runner`
- **THEN** the response is the draft `plate-runner` with the gap `no_frontmatter`, and a later read gives the same text

#### Scenario: A text editor changed the agent file

- **GIVEN** a client that read the file of `plate-runner`
- **WHEN** a text editor changes the file, and then the client writes with the digest that it read
- **THEN** the server answers 409 `stale_revision`, and the file holds the text of the editor

#### Scenario: A new agent whose id is taken

- **WHEN** a client writes the file of an existing agent with `baseDigest` `null`
- **THEN** the server answers 409 `stale_revision`, and the file does not change

#### Scenario: A write that names no base

- **WHEN** a client writes the file of an agent with no `baseDigest`
- **THEN** the server answers 400 `validation_error`, and the file does not change
