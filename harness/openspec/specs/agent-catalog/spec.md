# agent-catalog Specification

## Purpose
The agent catalog is the input through which a host gives the harness its agents, skills, connectors, MCP servers and credentials. It also defines the roles, the built-in agents, and the record that a workflow keeps of each agent.

## Requirements

### Requirement: The agent catalog is a required boot dependency

`bootHarness` MUST take `catalogs: AgentCatalogs`. `catalogs.for(owner, session)` MUST give an `AgentCatalog` for each owner. The session lets a host call its stores under the credential of the work. Each catalog gives the agent entries, the `SkillStore`, the MCP server configs, the connector settings and the credentials of its owner. The harness MUST NOT read a path, a file or a database of the host to get agents, skills, MCP servers or credentials.

#### Scenario: A boot without a catalog does not typecheck

- **WHEN** an embedder calls `bootHarness` with no `catalogs`
- **THEN** the typecheck refuses the call

#### Scenario: Two hosts give the same entries

- **GIVEN** a file-backed catalog and a database-backed catalog that give equal entries
- **WHEN** each catalog resolves
- **THEN** the two resolved agents are equal

#### Scenario: A host with one catalog

- **GIVEN** a host whose `catalogs.for` gives the same catalog for each owner
- **WHEN** a chat turn and a step each build their agent
- **THEN** each agent resolves from that catalog

### Requirement: Each agent has one role

Each agent MUST have exactly one role: `chat`, `planner`, `executor`, `profiler`, `run`, `analogy` or `reporter`. A custom agent can have each role. Each enabled executor is available to the plans. Each other role has one active agent at a time.

#### Scenario: The built-in agents and their roles

- **WHEN** the built-in agent definitions are listed
- **THEN** they are `inflexa` (`chat`), `planner` (`planner`), `analyst` and `drug-analyst` (`executor`), `data-profiler` (`profiler`), `runner` (`run`), `analogy` (`analogy`) and `reporter` (`reporter`)

#### Scenario: A user changes the attachments of the planner

- **GIVEN** a `builtin` entry for `planner` that adds the MCP server `lims`
- **WHEN** the planner makes a plan
- **THEN** the planner can call the tools of `lims`

#### Scenario: A custom executor gets the role tools

- **GIVEN** a custom executor that attaches no connector, no MCP server and no skill
- **WHEN** its agent is built
- **THEN** its tools hold `execute_command`, `write_file`, `read_file`, `ask`, `progress`, `report` and `submit`

#### Scenario: A custom agent of another role resolves

- **WHEN** a custom entry has the role `planner`
- **THEN** the entry is in the resolved agents, and it is not an executor

### Requirement: The host chooses the active agent of each role that one agent fills

`AgentCatalog.roles()` MUST give the agent that the host chose for each role that one agent fills, by id. The active agent of a role MUST be the chosen agent when it is enabled and has that role. Else it MUST be the built-in agent of the role, and a choice that does not resolve MUST give the gap `role_agent_unavailable`. A role whose active agent is off MUST have no active agent.

#### Scenario: A clone of the planner plans

- **GIVEN** a custom agent `lab-planner` with the role `planner`, and a choice of `lab-planner` for `planner`
- **WHEN** the planner makes a plan
- **THEN** the planner runs with the prompt and the attachments of `lab-planner`

#### Scenario: A chosen agent that is off

- **GIVEN** a choice of `lab-planner` for `planner`, and `lab-planner` is off
- **WHEN** the catalog resolves
- **THEN** the active planner is the built-in `planner`, and the gaps name `lab-planner`

### Requirement: Each built-in agent has a prompt body

Each built-in agent MUST have a prompt body. The harness MUST add the parts that each agent of the role shares around the body of the active agent, for example the identity, the skill index, and the list of the executors of the planner. A custom agent of a role MUST replace only the body.

#### Scenario: A custom planner keeps the list of the executors

- **GIVEN** an active custom planner whose body names no executor
- **WHEN** the planner makes a plan
- **THEN** its system prompt holds its body, then the enabled executors

### Requirement: The role gives the role tools

The role MUST give the role tools, and an agent definition MUST NOT name a role tool. Each role tool keeps the condition of its own capability. For example, `link_packages` exists only when the embedder binds the farm extension. The role tools of an executor are listed in the `harness-sandbox-agents` capability. The role tools of the `run` role are listed in the run-agent capability.

#### Scenario: The role tools of an executor

- **WHEN** a custom executor is built
- **THEN** it holds the workspace tools, the lease tools, `inspect_data_profile`, `ask`, `progress`, `report`, `submit`, `list_available_packages` and the skill tools

#### Scenario: The role tools of the run role

- **WHEN** the built-in `runner` is built
- **THEN** it holds `send_to_agent`, `ask`, `progress`, `report`, `submit`, the read tools of the workspace, and the lookups of its connectors

### Requirement: An agent entry is a built-in agent or a custom agent

`AgentCatalog.agents()` MUST give a list of `AgentEntry` values. A `builtin` entry MUST name a `BuiltinAgentId` and MUST carry `enabled`, `add` and `remove`. It MUST NOT carry a prompt. A `custom` entry MUST carry `enabled` and a whole `CustomAgent`: `id`, `name`, `role`, `description`, `prompt`, `connectors`, `mcp` and `skills`.

A built-in agent with no entry MUST resolve to its release defaults. The attachments of a built-in agent MUST be its release defaults plus `add` minus `remove`.

#### Scenario: A built-in agent with no entry keeps its defaults

- **WHEN** the catalog gives no entry for `drug-analyst`
- **THEN** `drug-analyst` resolves with its release default connectors and skills

#### Scenario: A release default reaches a user who changed other attachments

- **GIVEN** a `builtin` entry for `analyst` that adds the MCP server `lab-lims`
- **AND** a release that adds a connector to the defaults of `analyst`
- **WHEN** the catalog resolves
- **THEN** `analyst` holds the new connector and `lab-lims`

#### Scenario: A removed default stays removed

- **GIVEN** a `builtin` entry for `analyst` whose `remove.connectors` names `pubmed`
- **WHEN** the catalog resolves
- **THEN** `analyst` does not hold the `pubmed` connector

### Requirement: Some built-in agents cannot be turned off

Only `drug-analyst`, `analogy` and each custom executor MUST obey `enabled: false`. Each other built-in agent MUST stay enabled. An entry that sets `enabled: false` for such an agent MUST give a gap.

#### Scenario: The analyst stays on

- **WHEN** a `builtin` entry sets `enabled: false` for `analyst`
- **THEN** `analyst` is in the resolved executors, and the gaps name the entry

#### Scenario: A disabled executor is absent

- **WHEN** a `builtin` entry sets `enabled: false` for `drug-analyst`
- **THEN** `drug-analyst` is absent from the resolved executors

#### Scenario: The analogy agent can be turned off

- **WHEN** a `builtin` entry sets `enabled: false` for `analogy`
- **THEN** the chat agent has no analogy report tool

#### Scenario: The planner stays on

- **WHEN** a `builtin` entry sets `enabled: false` for `planner`
- **THEN** the planner still makes plans, and the gaps name the entry

### Requirement: A reference that does not resolve is a gap, never an error

The resolution MUST check each attachment against the catalog: each connector against the connector registry, each MCP server against `mcpServers()`, and each skill against the `SkillStore`. A reference that does not resolve MUST become a gap that names the agent and the reference. The agent MUST resolve without that reference. A custom id that equals a built-in id or another custom id MUST become a gap, and that entry MUST be absent. A gap MUST NOT stop the boot, a plan or a run.

#### Scenario: An unknown skill is a gap

- **GIVEN** a custom executor that attaches the skill `lipidomics`, which the `SkillStore` does not list
- **WHEN** the catalog resolves
- **THEN** the executor resolves without `lipidomics`, and the gaps name the executor and `lipidomics`

#### Scenario: A custom agent cannot take a built-in id

- **WHEN** a custom entry has the id `analyst`
- **THEN** the gaps name the entry, and the built-in `analyst` is unchanged

### Requirement: The harness reads the catalog when it uses it

The harness MUST read the catalog of the owner when the planner makes a plan, when a run starts, and when a chat turn starts. It MUST NOT keep catalog state between these reads. Thus a change to the catalog applies at the next read, with no restart. A run in progress MUST use its snapshot, not a new read of its content.

#### Scenario: A new executor reaches the next plan

- **GIVEN** a catalog of the analysis that gains a custom executor after the boot
- **WHEN** the planner makes the next plan
- **THEN** the planner catalog lists the new executor

### Requirement: A workflow keeps the identity of each agent

When a workflow starts an agent, the harness MUST write the identity of the agent into the setup of the run: `id`, `name`, `role`, `prompt` and `promptHash`. The identity MUST NOT hold the attachments, a credential or a server config. The setup holds the attachments apart from the identity. A recovery MUST use the prompt of the identity.

#### Scenario: An edit during a run does not change the prompt

- **GIVEN** a run that started with a custom executor
- **AND** the user edits the prompt of that executor during the run
- **WHEN** the run recovers after a crash
- **THEN** the step agent uses the prompt of the identity

#### Scenario: The identity holds no secret

- **WHEN** the workflow input of a run is read
- **THEN** it holds no credential value, no MCP header value and no MCP env value

### Requirement: A recovery uses the snapshot of the run

A step and the run agent MUST take the identity, the attachments, the skill versions, and the model of their setup in the snapshot. A recovery of either MUST do the same. They MUST read each pinned skill and each pinned template by its version reference. They MUST read the MCP servers, the connector settings, and the credentials from the live catalog at each build. Thus an MCP server that the live catalog does not give is absent, and a connector that the live catalog turns off is absent. A recorded call MUST replay its recorded result. A new call of an unavailable tool MUST return `unavailable`.

#### Scenario: An MCP server removed during a run

- **GIVEN** a step that called a tool of the MCP server `lims`, and the analysis removes `lims`
- **WHEN** the step recovers after a crash
- **THEN** the recorded call replays its recorded result, and the recovery completes

#### Scenario: A new call to a removed tool

- **GIVEN** a recovered step whose setup attaches `lims`, and the catalog no longer gives `lims`
- **WHEN** the model calls a tool of `lims` after the recovery
- **THEN** the call returns `unavailable`

#### Scenario: A connector added during a run

- **GIVEN** a run whose executor gets a new connector in the analysis during the run
- **WHEN** a step recovers after a crash
- **THEN** the recovered step agent does not hold the new connector

#### Scenario: An org turns off a connector during a run

- **GIVEN** a run whose setup attaches the connector `web-search`, and the host then turns off `web-search`
- **WHEN** the next step of the run builds its agent
- **THEN** the step agent does not hold `web-search`

#### Scenario: A skill edited during a run

- **GIVEN** a run whose setup pins version `v3` of the skill `qc`, and the analysis publishes `v4`
- **WHEN** the next step of the run reads `qc`
- **THEN** the step reads version `v3`

#### Scenario: A change of the model of the host during a run

- **GIVEN** a run whose setup holds the model `m1` for its executors, and the host then serves `m2`
- **WHEN** a step of the run recovers after a crash
- **THEN** the step runs on `m1`

### Requirement: A launch refuses a step whose agent is not available

A step whose agent is absent, disabled or unknown when the run starts MUST refuse the launch. The refusal MUST name the step and the agent. No step of the run MUST start.

#### Scenario: A removed executor refuses the launch

- **GIVEN** an approved plan whose step names `lipid-analyst`
- **AND** the catalog no longer holds `lipid-analyst`
- **WHEN** the run launches
- **THEN** the launch is refused, and the reason names the step and `lipid-analyst`

### Requirement: Each step records the identity of its agent

Each step MUST record the agent id, the agent name and the SHA-256 hash of the prompt of its identity. The step row and the `step_completed` provenance event MUST carry them.

#### Scenario: Two runs with one prompt record one hash

- **GIVEN** two runs whose steps use the same executor with the same prompt
- **WHEN** the step rows are read
- **THEN** the two rows hold the same prompt hash

#### Scenario: A prompt edit changes the hash

- **GIVEN** a custom executor whose prompt changes between two runs
- **WHEN** the step rows of the two runs are read
- **THEN** the prompt hashes differ

### Requirement: The role selects the owner of the catalog

The customization has two levels: the person (`user`) and the analysis (`analysis`). The harness MUST read each agent from `catalogs.for(owner, session)`, with the session of the work that builds the agent. `ownerOf(role, session)` MUST select the owner from the role and build it from the session. The roles `chat` and `analogy` MUST use `{ kind: "user", orgId, userId, analysisId }`, with the person and the organization of the session. A session that names no organization MUST give no owner of a person, and the work MUST pause with the cause `credential`. Each other role MUST use `{ kind: "analysis", analysisId, runId? }`, with the run of the session when the session has a run. A host and a caller MUST NOT name the ids of an owner.

#### Scenario: A chat turn reads the catalog of the person

- **GIVEN** a thread that `u1` owns in the analysis `a1` of the organization `org-1`
- **WHEN** a turn of the thread builds the chat agent
- **THEN** the harness reads `catalogs.for({ kind: "user", orgId: "org-1", userId: "u1", analysisId: "a1" }, session)` with the session of the turn

#### Scenario: The planner reads the catalog of the analysis

- **GIVEN** a chat turn of `u1` in the analysis `a1`
- **WHEN** the chat agent starts the planner
- **THEN** the planner reads `catalogs.for({ kind: "analysis", analysisId: "a1" }, session)` with the session of the planner

#### Scenario: A step reads the catalog of the run

- **WHEN** a step of the run `r1` in the analysis `a1` builds its agent
- **THEN** the harness reads `catalogs.for({ kind: "analysis", analysisId: "a1", runId: "r1" }, session)` with the run session of the step

### Requirement: A credential comes from the catalog of the owner

The harness MUST read each credential value through `credential(name)` of the catalog of the owner of the agent that uses it. The harness MUST NOT read a credential at boot. The harness MUST NOT use the credential of one owner for the agent of a different owner.

#### Scenario: Two owners with two keys

- **GIVEN** a catalog of `u1` that gives the `ncbi` value `k1`, and a catalog of the analysis that gives `k2`
- **WHEN** the chat agent of `u1` and a step of the analysis each call PubMed
- **THEN** the request of the chat agent carries `k1`, and the request of the step carries `k2`

### Requirement: A run keeps a snapshot of its setup

At the launch, the harness MUST write the setup of the run into the workflow input. The setup MUST hold what is mutable and defines an agent, and it MUST reference each content that is immutable for each version:

- each executor of the plan and the run agent: the identity, the attachments, and the model that the host serves at the launch
- each attached skill that the host versions, as a version reference: the version id, else the content hash
- each custom template of the plan that the host versions, as the version id of its `custom/<id>@<version>`.

The setup MUST NOT hold an unversioned skill, an MCP server, a connector setting, a credential value, or a header value. `ExecuteAnalysisInput.setup` and `SandboxStepInput.setup` MUST be required. A step input MUST hold the setup of its agent. A step of an agent that the setup does not hold MUST fail.

#### Scenario: The snapshot holds no secret and no server

- **GIVEN** an MCP server whose headers carry a token
- **WHEN** the workflow input of the run is read
- **THEN** it holds no URL of the server and no header value

#### Scenario: A step holds the setup of its agent

- **WHEN** the input of a step is read
- **THEN** it holds the identity, the attachments, the skill versions, and the model of the agent of the step

### Requirement: The catalog reads a skill and a template by version

The `SkillStore` and the `TemplateCatalog` MUST give a read by a `VersionRef`: `{ versionId }` or `{ hash }`. A host that keeps no versions of an item MUST give no version id and no hash for it. A read by a reference that the host cannot give MUST give no item.

#### Scenario: A read of an older skill version

- **GIVEN** a host that keeps the versions `v3` and `v4` of the skill `qc`
- **WHEN** the harness reads `qc` at the version id `v3`
- **THEN** it gets the files of `v3`

#### Scenario: A hash that the host does not hold

- **WHEN** the harness reads a template by a hash that no version of the host has
- **THEN** the read gives no template
