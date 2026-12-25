## MODIFIED Requirements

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

### Requirement: A chat edits a custom agent with no file outside its workspace

`inflexa agent show` MUST print the prompt body and, for a custom agent, the digest of its file. `inflexa agent set --prompt-file <path>` MUST read the prompt body from a file. With `--analysis`, a relative path MUST read inside the workspace of that analysis, and a linked file or a file larger than 256 KiB MUST be refused. `inflexa agent clone --use` MUST make the new agent the active agent of its role. In a chat, a call of `agent set` with `--base-digest` MUST ask for approval.

#### Scenario: The chat adds a rule to a copy of the chat agent

- **WHEN** the chat clones `inflexa` with `--use`, reads the prompt and the digest with `agent show`, writes it with one more rule to `prompts/sketch.md`, and runs `agent set inflexa-sketch --prompt-file prompts/sketch.md --base-digest <digest>`
- **THEN** only the call of `agent set` asks for approval, and the next message uses the new prompt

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
