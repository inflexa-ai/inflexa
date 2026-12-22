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

- **GIVEN** the settings of `context7` turn off `query_docs`
- **WHEN** the tools of `inflexa` are listed
- **THEN** the list holds the other tools of `context7` and no `query_docs`
