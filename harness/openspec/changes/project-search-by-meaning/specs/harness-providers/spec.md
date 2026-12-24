## ADDED Requirements

### Requirement: An embedding provider gives the lowest similarity of its model

`EmbeddingProvider` SHALL have the optional field `minSimilarity`, the lowest cosine similarity at which a note is a hit by meaning. The value SHALL come from a measurement of the model. A provider of a model that nobody measured SHALL leave it absent. `createEmbeddingProvider` SHALL give the value of its deps. With no value there, it SHALL give the measured value 0.30 for `text-embedding-3-small`, and none for each other model.

#### Scenario: A host names a model and its value

- **WHEN** a host calls `createEmbeddingProvider` with `model`, `dimensions`, and `minSimilarity`
- **THEN** the provider gives the same `dimensions` and `minSimilarity`

#### Scenario: A model with no measurement

- **WHEN** a host calls `createEmbeddingProvider` with a model that is not `text-embedding-3-small`, and no `minSimilarity`
- **THEN** the provider has no `minSimilarity`

#### Scenario: The default model
- **WHEN** a host calls `createEmbeddingProvider` with no `minSimilarity`, and with no model or with `text-embedding-3-small`
- **THEN** the provider has the `minSimilarity` 0.30

## MODIFIED Requirements

### Requirement: Every provider call requires a Session

AI SDK chat/model calls SHALL each require an `AgentSession` parameter, so the same provider runtime serves a live request and a durable workflow run. `EmbeddingProvider.embed` SHALL require a `ResolvableSession`: an `AgentSession`, or a session whose scope names a project and no analysis, for the search of a person. No call SHALL name an analysis that its work does not belong to. No code path SHALL issue an LLM or embedding call without a session. The session MUST NOT carry request headers. The provider MUST get them at the call site from the optional `resolveRequestHeaders` hook, as the host-hooks capability describes.

#### Scenario: A provider call without a session does not type-check

- **GIVEN** the provider interface
- **WHEN** a caller invokes a model call without an `AgentSession` argument
- **THEN** the code fails to compile

#### Scenario: Either bundle satisfies the provider seam

- **GIVEN** the provider interface taking an `AgentSession`
- **WHEN** a `RequestSession` or a `RunSession` is passed
- **THEN** both type-check, and run/step attribution is available only when the session carries a `RunFrame`

#### Scenario: A provider is made with an optional headers hook

- **GIVEN** the provider factory
- **WHEN** a caller makes a provider without `resolveRequestHeaders`
- **THEN** the code type-checks, and the requests of the provider carry no header from a hook

#### Scenario: A test gives a fake headers hook

- **GIVEN** a provider with a fake `resolveRequestHeaders` that gives `okAsync` of a static map
- **WHEN** the provider sends a request
- **THEN** the request carries that static map

#### Scenario: A person embeds a search of a project

- **GIVEN** an embedding provider with a `resolveRequestHeaders` hook
- **WHEN** a host embeds a text with a session of the scope `{ kind: "project", projectId: "P" }`
- **THEN** the hook gets that scope, and the request carries the headers of the hook
- **AND** the message of a failure names the workload `project:P`
