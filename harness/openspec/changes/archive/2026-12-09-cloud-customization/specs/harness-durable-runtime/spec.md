# Spec Delta

## MODIFIED Requirements

### Requirement: The runtime assembles one shared CitationResolver

`assembleCoreRuntime` SHALL construct one host-agnostic `CitationResolver` from injected configuration and source clients and SHALL thread that same service to every tool and workflow surface that uses citation resolution. Resolver source enablement, timeouts, pacing, cache bounds, and optional Crossref contact identity SHALL be construction-time dependencies and SHALL NOT be read from ambient environment variables. A durable workflow SHALL call the service inside its own named durable step and SHALL NOT construct a `ToolContext` to invoke the agent-facing tool. The API keys of the sources MUST NOT be construction-time dependencies. Each call MUST give the keys that the catalog of its owner gives at the time of the call.

#### Scenario: Agent surfaces share pacing state

- **WHEN** the conversation agent and the run synthesizer resolve citations in the same runtime
- **THEN** both tool instances close over the same resolver service and per-source limiter state

#### Scenario: Workflow uses the service boundary

- **WHEN** a deterministic workflow performs a citation-resolution batch
- **THEN** it invokes `CitationResolver.resolveMany` inside a named durable step
- **AND** it does not call `resolve_citation` or synthesize a tool session

#### Scenario: Crossref identity is injected

- **WHEN** an embedder supplies no Crossref contact identity
- **THEN** the resolver uses public Crossref access without reading an environment variable or hardcoded maintainer address

#### Scenario: Two owners give two NCBI keys

- **GIVEN** a catalog of `u1` that gives the `ncbi` value `k1`, and a catalog of an analysis that gives `k2`
- **WHEN** the chat agent of `u1` and a step of the analysis each resolve a PubMed citation
- **THEN** the PubMed request of the chat agent carries `k1`, and the request of the step carries `k2`

#### Scenario: A new key applies with no restart

- **GIVEN** a runtime that booted with no `ncbi` value
- **WHEN** the host sets the `ncbi` value, and an agent then resolves a PubMed citation
- **THEN** the request carries the new value
