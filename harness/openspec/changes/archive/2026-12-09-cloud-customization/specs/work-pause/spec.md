# Spec Delta

## MODIFIED Requirements

### Requirement: A failure that a person or time can repair pauses the work

Durable work MUST pause, and it MUST NOT fail, for these causes and only for these:

- `outage`: a model request fails with a `provider` error with `retryable: true`, after the retries of the envelope.
- `host`: a model request fails with a `suspend` error, or a gate inside a workflow gives an `err` with `suspend: true`. The cause carries the reason of the host.
- `credential`: a model request fails with an `auth` error, or a chat turn has no credential before a model request.
- `credential` with a target and an owner: the build of an agent with no person finds an attached MCP server that needs a sign-in. The target is `{ kind: "mcp", url }`. The owner is `user` or `project`, from the owner of the catalog.

Durable work is a chat turn, a sub-agent of a turn, a run with its steps and its synthesis, and the data profile. Each other failure MUST fail the work as before. The harness MUST select a cause from the kind of the error or from the `suspend` flag. It MUST NOT select a cause from the text of an error message, and it MUST NOT read the reason of the host.

#### Scenario: A suspend error pauses a sandbox step

- **GIVEN** a provider whose `suspendOn` map is `{ 402: "payment_required" }`
- **WHEN** a model request of a sandbox step fails with the status `402`
- **THEN** the step pauses with the cause `{ kind: "host", reason: "payment_required" }`, and the step does not fail

#### Scenario: A refused request does not pause

- **GIVEN** a model request of a chat turn that fails with a `provider` error with the status `400`
- **WHEN** the turn gets the failure
- **THEN** the turn fails as before, and no pause starts

#### Scenario: The text of an error message does not start a pause

- **GIVEN** a model request that fails with the status `400` and a response body with the text `budget exceeded`
- **WHEN** the harness examines the failure
- **THEN** no pause starts

#### Scenario: An MCP server that needs a sign-in pauses a step

- **GIVEN** a step whose executor attaches the HTTP server `lims`, and the host has no token for `lims`
- **WHEN** the step builds its agent
- **THEN** the step pauses with the cause `{ kind: "credential", target: { kind: "mcp", url: <the URL of lims> }, owner: "project" }`
