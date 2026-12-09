# Spec Delta

## ADDED Requirements

### Requirement: The role selects the owner of the catalog

The harness MUST read each agent from `catalogs.for(owner, session)`, with the session of the work that builds the agent. A fixed table MUST select the owner from the role. The roles `chat` and `analogy` MUST use `{ kind: "user", userId, analysisId }`, with the thread owner as the user. Each other role MUST use `{ kind: "analysis", analysisId, runId? }`. A host MUST NOT select the owner.

#### Scenario: A chat turn reads the catalog of the thread owner

- **GIVEN** a thread that `u1` owns in the analysis `a1`
- **WHEN** a turn of the thread builds the chat agent
- **THEN** the harness reads `catalogs.for({ kind: "user", userId: "u1", analysisId: "a1" }, session)` with the session of the turn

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

At the launch, the harness MUST write a snapshot of the resolved setup into the workflow input of the run. The snapshot MUST hold the identity and the attachments of each agent of the run. It MUST hold the hash of each custom template version, and the version and hash of each skill. It MUST also hold the URL and the approval of each MCP server, and the settings of each connector. Each step input MUST hold the part of its agent. The snapshot MUST NOT hold a credential value or a header value.

#### Scenario: The snapshot holds no secret

- **GIVEN** an MCP server whose headers carry a token
- **WHEN** the workflow input of the run is read
- **THEN** it holds the URL of the server and no header value

#### Scenario: A step holds the part of its agent

- **WHEN** the input of a step is read
- **THEN** it holds the identity and the attachments of the agent of the step

### Requirement: The catalog reads a skill and a template by version

The `SkillStore` and the `TemplateCatalog` MUST give a read by version id or by hash. A host that keeps no versions of an item MUST give no version id for it. A read by a hash that the host cannot give MUST give no item.

#### Scenario: A read of an older skill version

- **GIVEN** a host that keeps the versions `v3` and `v4` of the skill `qc`
- **WHEN** the harness reads `qc` at the version id `v3`
- **THEN** it gets the files of `v3`

#### Scenario: A hash that the host does not hold

- **WHEN** the harness reads a template by a hash that no version of the host has
- **THEN** the read gives no template

## MODIFIED Requirements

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

### Requirement: The harness reads the catalog when it uses it

The harness MUST read the catalog of the owner when the planner makes a plan, when a run starts, and when a chat turn starts. It MUST NOT keep catalog state between these reads. Thus a change to the catalog applies at the next read, with no restart. A run in progress MUST use its snapshot, not a new read of its content.

#### Scenario: A new executor reaches the next plan

- **GIVEN** a catalog of the analysis that gains a custom executor after the boot
- **WHEN** the planner makes the next plan
- **THEN** the planner catalog lists the new executor

### Requirement: A workflow keeps the identity of each agent

When a workflow starts an agent, the harness MUST write the identity of the agent into the workflow input: `id`, `name`, `role`, `prompt` and `promptHash`. The identity MUST NOT hold the attachments, a credential or a server config. The run snapshot holds the attachments apart from the identity. A recovery MUST use the prompt of the identity.

#### Scenario: An edit during a run does not change the prompt

- **GIVEN** a run that started with a custom executor
- **AND** the user edits the prompt of that executor during the run
- **WHEN** the run recovers after a crash
- **THEN** the step agent uses the prompt of the identity

#### Scenario: The identity holds no secret

- **WHEN** the workflow input of a run is read
- **THEN** it holds no credential value, no MCP header value and no MCP env value


### Requirement: A recovery uses the snapshot of the run

A step and the run agent MUST take the attachments, the skills, the templates, the MCP servers and the connectors of the snapshot. A recovery of either MUST do the same. They MUST read each skill and template version of the snapshot by its version id or hash. They MUST read only the credentials and the live config of each MCP server from the live catalog. An MCP server whose live config is absent, or has a different URL, MUST be unavailable. A connector that the live catalog turns off MUST be absent. A recorded call MUST replay its recorded result. A new call of an unavailable tool MUST return `unavailable`. A run without a snapshot MUST read its attachments from the catalog of the owner.

#### Scenario: An MCP server removed during a run

- **GIVEN** a step that called a tool of the MCP server `lims`, and the project removes `lims`
- **WHEN** the step recovers after a crash
- **THEN** the recorded call replays its recorded result, and the recovery completes

#### Scenario: A new call to a removed tool

- **GIVEN** a recovered step whose snapshot holds `lims`, and the catalog no longer gives `lims`
- **WHEN** the model calls a tool of `lims` after the recovery
- **THEN** the call returns `unavailable`

#### Scenario: A connector added during a run

- **GIVEN** a run whose executor gets a new connector in the project during the run
- **WHEN** a step recovers after a crash
- **THEN** the recovered step agent does not hold the new connector

#### Scenario: An org turns off a connector during a run

- **GIVEN** a run whose snapshot holds the connector `web-search`, and the host then turns off `web-search`
- **WHEN** the next step of the run builds its agent
- **THEN** the step agent does not hold `web-search`

#### Scenario: A skill edited during a run

- **GIVEN** a run whose snapshot holds version `v3` of the skill `qc`, and the project publishes `v4`
- **WHEN** the next step of the run reads `qc`
- **THEN** the step reads version `v3`

## RENAMED Requirements

- FROM: `### Requirement: A recovery uses the tools that are available`
- TO: `### Requirement: A recovery uses the snapshot of the run`
