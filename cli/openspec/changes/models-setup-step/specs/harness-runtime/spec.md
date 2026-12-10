## ADDED Requirements

### Requirement: Local realizations for each conversation dependency

The composition MUST realize the dependency surface of the conversation agent
from deliberate local wiring. It MUST use again the shared realizations of the
pool, the embedding, the workspace filesystem, the session tree, the bio keys,
the authorizer, and the launcher. It MUST supply these values:

- the conversation provider and model, resolved under the `conversation` role, for
  the chat agent and its conversation sub-agents
- a skills path that the config can override, with the release and development
  defaults and the pre-flight gate
- an empty local Chrome config
- the `run_inflexa` host tool, through the `hostTools` factory. The factory MUST give
  the same list for each turn, thus the tools of a conversation do not change.

The CLI MUST NOT supply routing prompts,
candidate agent ids, or selection decisions.

#### Scenario: The conversation deps resolve to their role

- **WHEN** the runtime composes a conversation model distinct from sandbox
- **THEN** chat/sub-agent traffic uses conversation and the run engine uses sandbox over the same configured connection

#### Scenario: Report preview degrades visibly, report building does not

- **WHEN** a report session previews its page under a runtime that binds no session-page publisher
- **THEN** the result carries the page path alone, and report iteration and recording still work

#### Scenario: A report preview under the server carries the URL of the page

- **WHEN** a report session previews its page under the runtime of the local server
- **THEN** the result carries the page path and the URL of the page on the local server, and report iteration and recording still work

#### Scenario: The conversation agent carries the inflexa CLI host tool

- **WHEN** runtime composes the conversation agent
- **THEN** `run_inflexa` is present through `hostTools`

## REMOVED Requirements

### Requirement: Local realizations for every conversation dependency

**Reason**: The `utility` role does not exist, thus no utility provider is a dependency.

**Migration**: Refer to "Local realizations for each conversation dependency".
