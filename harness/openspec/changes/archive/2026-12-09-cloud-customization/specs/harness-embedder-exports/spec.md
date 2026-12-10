# Spec Delta

## ADDED Requirements

### Requirement: The import pipeline has a contracts export for a browser

The harness MUST export the shared import pipeline through `@inflexa-ai/harness/contracts/customization-import`. The runtime import graph of that module MUST hold no Node built-in module. Its only packages MUST be `zod`, `js-yaml`, and `neverthrow`, and it MUST import `zod` as the other contracts do. The root barrel MUST also export the pipeline.

#### Scenario: Lumen imports the pipeline

- **WHEN** a web client imports `@inflexa-ai/harness/contracts/customization-import`
- **THEN** the bundle holds the pipeline, and no module of the bundle imports `node:`

#### Scenario: A Node import reaches the pipeline

- **WHEN** a change makes a module in the import graph of the pipeline import `node:fs`
- **THEN** the export test of the harness fails

### Requirement: The built-in agents have a contracts export for a browser

The harness MUST export the built-in agents without their prompts through `@inflexa-ai/harness/contracts/builtins`, as `BUILTIN_AGENT_INFO`. Each entry MUST give the id, the name, the role, the description, `canDisable`, and the default attachments. `BUILTIN_AGENTS` MUST derive from `BUILTIN_AGENT_INFO`, thus the two lists cannot disagree. The runtime import graph of the module MUST hold no Node built-in module and no package.

#### Scenario: Lumen shows the built-in agents

- **WHEN** a web client imports `BUILTIN_AGENT_INFO` from `@inflexa-ai/harness/contracts/builtins`
- **THEN** it gets each built-in agent of the harness with its default attachments, and the bundle holds no prompt

#### Scenario: A built-in agent changes

- **WHEN** a change adds a skill to the default attachments of a built-in agent
- **THEN** `BUILTIN_AGENTS` and `BUILTIN_AGENT_INFO` give the same skill

## MODIFIED Requirements

### Requirement: The catalog types are importable from the root

The harness MUST export these names from `src/index.ts`: `AgentCatalogs`, `CatalogOwner`, `AgentCatalog`, `AgentEntry`, `CustomAgent`, `AgentAttachments`, `BuiltinAgentId`, `SkillStore`, `SkillInfo`, `McpServerConfig` and `ConnectorSettings`. It MUST also export `CatalogEditor`, `CatalogTarget`, `CatalogPolicy`, the shared import pipeline, and the error that a host gives for a credential that needs a sign-in. It MUST also export the list of the connector ids and the release defaults of each built-in agent. It MUST also export `TemplateNotShared` and `templateNotSharedMessage`, and `renderTemplateFiles` with its result type `TemplateFilesRender`. Thus a host can build its catalogs and its editor, and show the defaults, without a deep import.

#### Scenario: An embedder builds a catalog from the root

- **GIVEN** an embedder that implements `AgentCatalogs` and `CatalogEditor`
- **WHEN** it names each type of the catalog and of the editor
- **THEN** it imports each name from `@inflexa-ai/harness`

#### Scenario: A host lists the connectors

- **WHEN** a host shows the connectors that a user can attach
- **THEN** it reads the connector ids and descriptions from `@inflexa-ai/harness`
