## ADDED Requirements

### Requirement: The CLI realizes the report-asset lookup

The composition root MUST bind the asset lookup that `assembleCoreRuntime` accepts, in a release build alone. The lookup MUST map a manifest specifier onto the materialized file under the assets directory. The manifest that the harness exports MUST be the one source of that mapping, thus the composition restates no file name. The lookup MUST throw for a specifier that the manifest does not carry, because the throw is the contract of the lookup.

A development build MUST bind nothing. A checkout holds the installation of the harness, thus the default lookup of the harness resolves each specifier there.

#### Scenario: A release build binds the materialized report assets

- **WHEN** a compiled binary composes the harness runtime after the content materializes
- **THEN** the composition binds a lookup that gives the path of each manifest entry under the assets directory

#### Scenario: An unknown specifier

- **WHEN** the lookup receives a specifier that the manifest does not carry
- **THEN** it throws, and the message names the specifier

#### Scenario: A development build binds no report-asset lookup

- **WHEN** a development build composes the harness runtime
- **THEN** it passes no lookup, and the harness resolves each specifier against its own installation

### Requirement: Local realizations for each conversation dependency, with no browser

The composition MUST realize the dependency surface of the conversation agent
from deliberate local wiring. It MUST use again the shared realizations of the
pool, the embedding, the workspace filesystem, the session tree, the bio keys,
the authorizer, and the launcher. It MUST supply these values:

- the conversation provider and model, resolved under the `conversation` role, for
  the chat agent and its conversation sub-agents
- a skills path that the config can override, with the release and development
  defaults and the pre-flight gate
- the `run_inflexa` host tool, through the `hostTools` factory. The factory MUST give
  the same list for each turn, thus the tools of a conversation do not change.

The CLI MUST NOT supply routing prompts,
candidate agent ids, or selection decisions.

#### Scenario: The conversation deps resolve to their role

- **WHEN** the runtime composes a conversation model distinct from sandbox
- **THEN** chat/sub-agent traffic uses conversation and the run engine uses sandbox over the same configured connection

#### Scenario: The conversation agent carries the inflexa CLI host tool

- **WHEN** runtime composes the conversation agent
- **THEN** `run_inflexa` is present through `hostTools`

## REMOVED Requirements

### Requirement: The CLI realizes the report page-asset lookup
**Reason**: The assets are the fonts and the picture library, and no page stages them.
**Migration**: Refer to "The CLI realizes the report-asset lookup".

### Requirement: The CLI realizes the eyes of a report session
**Reason**: The harness opens no browser.
**Migration**: None. The image of the browser can go from the container engine.

### Requirement: The CLI realizes the session-page publisher
**Reason**: No page is served.
**Migration**: None.

### Requirement: Local realizations for each conversation dependency
**Reason**: The composition gives no browser config, and a preview gives no page.
**Migration**: Refer to "Local realizations for each conversation dependency, with no browser".
