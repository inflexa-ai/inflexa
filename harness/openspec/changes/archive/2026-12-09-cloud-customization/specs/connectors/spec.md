# Spec Delta

## ADDED Requirements

### Requirement: Each connector carries its presentation metadata

Each connector MUST carry a website link, a docs link, and an optional link where a person gets a key. It MUST carry a short list of what an agent can do with it.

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

## MODIFIED Requirements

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

### Requirement: A tool reads its credential when its agent is built

The harness MUST read the value of a credential through `credential(name)` of the catalog of the owner. It MUST read it when it builds the agent of a turn or a step. Thus a new value reaches the next turn or step. The harness MUST NOT keep a credential value in a workflow input, a step output or a log. One credential name can serve more than one connector.

#### Scenario: One key serves two connectors

- **GIVEN** the `pubmed` and the `citations` connectors both name the credential `ncbi`
- **WHEN** each tool runs
- **THEN** each request carries the value that `credential("ncbi")` of the catalog of the owner gives

#### Scenario: No key in the step output

- **WHEN** the step output of a keyed tool call is read
- **THEN** it holds no credential value
