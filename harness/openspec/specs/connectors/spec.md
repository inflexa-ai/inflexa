# connectors Specification

## Purpose
A connector is a bundle of shipped tools that reach one outside service, with an optional endpoint and named credentials. A user attaches connectors to agents, never single tools.

## Requirements

### Requirement: Each connector has a category

Each connector of the registry MUST have a category, for example `literature` or `chemistry-and-drugs`. `describeConnectors()` MUST give the category, thus a host can group the connectors in a list for a person.

#### Scenario: The categories of two connectors

- **WHEN** a host lists the connectors
- **THEN** `pubmed` has the category `literature`, and `chembl` has the category `chemistry-and-drugs`

### Requirement: A connector bundles the shipped tools of an outside service

The harness MUST define each connector with `defineConnector`. A connector MUST have an `id`, a `description`, its tools, its credential slots and an optional default endpoint. The connector registry MUST be closed: a host MUST NOT define a connector. Each shipped tool that reaches an outside service MUST belong to exactly one connector.

#### Scenario: Each outside-service tool has a connector

- **WHEN** the tools of the harness that reach an outside service are compared with the connector registry
- **THEN** each such tool is in exactly one connector

#### Scenario: A host cannot add a connector

- **WHEN** a host gives settings for the connector id `my-service`, which the registry does not hold
- **THEN** the resolution reports a gap, and no tool is added

### Requirement: A user attaches connectors, never single tools

An agent MUST get each tool of each connector in its resolved `connectors` attachments. The catalog types MUST NOT let a host attach a single tool.

#### Scenario: A connector gives all its tools

- **GIVEN** a connector with two tools
- **WHEN** an executor attaches the connector
- **THEN** the executor holds both tools

### Requirement: The host gives the settings of each connector

For each connector, the host MUST be able to give `enabled`, an endpoint, and the credential name of each slot. It MUST also be able to turn off a tool of the connector. A connector with `enabled: false` MUST be absent for each agent. A tool that the host turns off MUST be absent for each agent, and the other tools of the connector MUST stay. A connector with no settings MUST be enabled with its default endpoint and no credential.

#### Scenario: A disabled connector is absent everywhere

- **GIVEN** the `pubmed` connector with `enabled: false`
- **WHEN** the tools of `analyst`, of `inflexa` and of the planner are listed
- **THEN** no list holds `pubmed`

#### Scenario: An endpoint override

- **GIVEN** the settings of the `web-search` connector name an endpoint
- **WHEN** an agent calls `web_search`
- **THEN** the request goes to that endpoint

#### Scenario: One tool turned off

- **GIVEN** the settings of `github` turn off `clone_github_repo`
- **WHEN** the tools of `inflexa` are listed
- **THEN** the list holds `search_github_repos` and no `clone_github_repo`

### Requirement: A tool reads its credential at each call

Each tool of a connector MUST read the value of its credential slot at each call, through `credential(name)` of the catalog of the owner. `ConnectorContext.credential(slot)` MUST give a promise of the value. The build of an agent MUST read no credential. Thus a key that the owner sets or changes reaches the next call. The harness MUST NOT keep a credential value in a workflow input, a step output, a log, or the definition of an agent. One credential name can serve more than one connector.

#### Scenario: No read at the build

- **WHEN** the harness builds the tools of the `comptox` connector
- **THEN** no credential is read, and the first call of the tool reads the credential of its slot

#### Scenario: One key serves two connectors

- **GIVEN** the `pubmed` and the `citations` connectors both name the credential `ncbi`
- **WHEN** each tool runs
- **THEN** each request carries the value that `credential("ncbi")` of the catalog of the owner gives

#### Scenario: No key in the step output

- **WHEN** the step output of a keyed tool call is read
- **THEN** it holds no credential value

### Requirement: A missing required key pauses the work

A tool whose required credential has no value MUST stay attached. Its call MUST throw `CredentialRefused`. The loop MUST then end the series as failed, and the work MUST pause with the cause `credential` until a resume. A missing optional credential MUST NOT cause an error. For a tool that queries many sources, a missing optional credential MUST mark only its source as `unavailable`.

#### Scenario: A required key is missing

- **GIVEN** the `comptox` connector with no value for its credential
- **WHEN** an agent of a step calls the tool
- **THEN** the step pauses with the cause `credential`, and a resume calls the model again

#### Scenario: One source of a tool needs a key

- **GIVEN** the `drug-gene-interactions` connector with no DrugBank credential
- **WHEN** an agent calls the tool
- **THEN** DGIdb and PharmGKB answer, and DrugBank is `unavailable`

### Requirement: The built-in agents attach their tool sets of today as connectors

The default connectors of each built-in agent MUST give it the outside-service tools that it holds before this change. This rule includes the planner, the synthesizer, the analogy agent and the data profiler.

#### Scenario: The drug analyst keeps its lookups

- **WHEN** `drug-analyst` resolves with no entry
- **THEN** it holds `chembl`, `pubchem`, `opentargets`, `search_faers` and `search_clinical_trials`

### Requirement: Each connector carries its presentation metadata

Each connector MUST carry a name for a person, a website link, a docs link, and an optional link where a person gets a key. No two connectors have the same name. It MUST carry a short list of what an agent can do with it.

#### Scenario: A client shows the name of a connector

- **WHEN** a host reads the metadata of the `chembl` connector
- **THEN** its name is `ChEMBL`, not its id

#### Scenario: The github slot reads a token

- **WHEN** a host reads the metadata of the `github` connector
- **THEN** its slot `github` is optional, and the key link names the token page of GitHub

#### Scenario: A keyed connector names where to get the key

- **WHEN** a host reads the metadata of the `comptox` connector
- **THEN** it holds a website link, a docs link, a key link, and its capabilities

### Requirement: The connector metadata has its own export with no tool code

The harness MUST export the metadata of each connector through `@inflexa-ai/harness/contracts/connectors`. The module MUST NOT import a tool, a Node built-in module, or a module of the loop. The registry of the tools MUST read its metadata from that module, thus the two never differ.

#### Scenario: A web client reads the metadata

- **WHEN** a web client imports `@inflexa-ai/harness/contracts/connectors`
- **THEN** the bundle holds the metadata of each connector and no tool code
