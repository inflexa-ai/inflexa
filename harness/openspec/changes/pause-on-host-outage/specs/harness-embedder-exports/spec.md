## MODIFIED Requirements

### Requirement: The catalog types are importable from the root

The harness MUST export these names from `src/index.ts`: `AgentCatalogs`, `CatalogOwner`, `UserOwner`, `AnalysisOwner`, `ownerOf`, `ownersOf`, `AgentCatalog`, `AgentEntry`, `CustomAgent`, `AgentAttachments`, `BuiltinAgentId`, `SkillStore`, `SkillInfo`, `McpServerConfig` and `ConnectorSettings`. It MUST also export `HostToolTurn`. It MUST also export `AgentBuild` and the snapshot types: `AgentSetup`, `RunSetupSnapshot`, `StepSetupSnapshot`, and `RunModels`. It MUST also export the shared import pipeline, and the errors that a host throws: `SignInRequired`, `CredentialRefused`, and `HostOutage`. It MUST also export the list of the connector ids and the release defaults of each built-in agent. It MUST also export `TemplateNotShared` and `templateNotSharedMessage`, and `renderTemplateFiles` with its result type `TemplateFilesRender`. Thus a host can build its catalogs and its host tools, and show the defaults, without a deep import.

#### Scenario: An embedder builds a catalog from the root

- **GIVEN** an embedder that implements `AgentCatalogs` and gives host tools
- **WHEN** it names each type of the catalog and `HostToolTurn`
- **THEN** it imports each name from `@inflexa-ai/harness`

#### Scenario: A host lists the connectors

- **WHEN** a host shows the connectors that a user can attach
- **THEN** it reads the connector ids and descriptions from `@inflexa-ai/harness`

#### Scenario: A host names an outage

- **GIVEN** a host whose catalog service does not answer
- **WHEN** a read of its catalog throws `HostOutage`
- **THEN** the host imports the class from `@inflexa-ai/harness`
