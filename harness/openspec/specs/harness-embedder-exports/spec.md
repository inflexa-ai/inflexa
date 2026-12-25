# harness-embedder-exports Specification

## Purpose

Define the curated root barrel of `@inflexa-ai/harness` — which names it carries, and the one rule that decides whether a new name belongs there. The harness is a library with two embedders, the CLI and the bench, and each one wires its own composition root. A name that an embedder cannot write without a deep import is a hole in that front door, not a matter of taste. This capability holds the rule and the families of names that it admits. Every deep subpath stays importable: the barrel is additive, and it is not a wall.

## Requirements

### Requirement: The root barrel carries each name that an embedder cannot otherwise write

`src/index.ts` is the curated front door of `@inflexa-ai/harness`. A name MUST
be on the front door when an embedder cannot write its own composition root
without that name. Two conditions make a name necessary:

- The name types a field of a dependency object that the barrel exports already.
  An embedder that cannot name the field cannot build the object.
- The name types a value that an exported function gives back. An embedder
  that cannot name the value cannot hold it or pass it on.

Each deep subpath MUST stay importable. The barrel is additive, and it is not a
wall. But an embedder MUST reach every name above through the package root, and
it MUST take no deep import to do so.

#### Scenario: A field type of an exported dependency object is on the front door

- **GIVEN** a dependency type that the root barrel exports
- **WHEN** an embedder writes a literal of that type
- **THEN** it names the type of every field through the package root

#### Scenario: A return type of an exported function is on the front door

- **GIVEN** a function that the root barrel exports
- **WHEN** an embedder holds the value that the function gives back
- **THEN** it names that value's type through the package root

#### Scenario: A deep subpath stays importable

- **WHEN** a consumer imports `@inflexa-ai/harness/<subpath>.js`
- **THEN** the import resolves, and the front door removes no deep subpath

### Requirement: The root barrel carries one factory for a chat provider

The root barrel MUST carry `createConfiguredAiSdkProvider` as the only factory for a chat provider. The barrel MUST NOT
carry `createAnthropicProvider` or `AnthropicProviderDeps`. The `anthropic` arm of `AiSdkProviderConfig` makes the same
provider. Thus no embedder needs the wrapper to write its composition root, and the rule of this capability does not
admit it.

The harness MUST NOT keep the module `providers/anthropic.ts`. Thus the deep subpath of that module goes away too. The
removal is a breaking change of the public surface, and the release notes MUST name the two removed names.

#### Scenario: An embedder builds an Anthropic provider from the root

- **WHEN** an embedder calls `createConfiguredAiSdkProvider` from `@inflexa-ai/harness` with `{ kind: "anthropic", baseURL, apiKey, model }`
- **THEN** it receives a `ChatProvider` for that endpoint and that model, with no other factory

#### Scenario: The removed names do not resolve

- **WHEN** an embedder imports `createAnthropicProvider` or `AnthropicProviderDeps` from `@inflexa-ai/harness`
- **THEN** the import fails to compile

### Requirement: The loop internals are not on the root barrel

The root barrel MUST NOT carry `runAgent`, `RunStep`, `passthroughStep`, `durableStep`, `createStreamingChat`, or `AgentChat`. No embedder drives the loop. An embedder opens and runs a chat turn, renders the frames of the wire contract, and defines host tools. The release notes MUST name each removed name.

#### Scenario: A removed name does not resolve

- **WHEN** an embedder imports `runAgent` from `@inflexa-ai/harness`
- **THEN** the import fails to compile

### Requirement: The root barrel carries the surface of an embedder

The root barrel MUST carry the opening and the run of a chat turn, and the wire contracts of the chat frames. It MUST also carry `defineTool`, `ToolContext`, and the model factory of the composition root. A host tool that `defineTool` makes MUST NOT import a type of the AI SDK.

#### Scenario: A host tool needs no AI SDK type

- **WHEN** an embedder defines a host tool with `defineTool` from `@inflexa-ai/harness`
- **THEN** its code imports no name from `ai`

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

### Requirement: The contracts load no other module of the harness

A module of `src/contracts/` MUST NOT load a module of the harness outside `src/contracts/`. It MAY import a type from outside. The shared import pipeline, `contracts/customization-import`, is the one exception. Another contract MUST NOT load it.

#### Scenario: A web app loads a contract

- **WHEN** a web app loads each contract but the import pipeline
- **THEN** it loads no module of the harness outside `contracts/`
