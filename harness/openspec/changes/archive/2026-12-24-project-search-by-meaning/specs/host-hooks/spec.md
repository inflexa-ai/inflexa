## MODIFIED Requirements

### Requirement: The model request headers hook

Each provider (`ai-sdk`, `anthropic`, and `embedding`) MUST take an optional gate
`resolveRequestHeaders: (session: ResolvableSession) => ResultAsync<RequestHeaders, GateFailure>`. `RequestHeaders` is
`Readonly<Record<string, string>>`. `ResolvableSession` MUST hold the fields of the session view `HookSessionView` and the opaque
`auth`. Its scope MUST be a scope of `HookSessionView`, or a project for the embedding of a search with no analysis.

The provider MUST call the hook before each attempt of a model request. The provider MUST add the headers to the
request as the hook gives them. If the hook is absent, the provider MUST add no headers. The harness MUST NOT make an
attribution header itself.

If the hook gives an `err`, the request MUST fail at once, and the retry envelope of the provider MUST NOT retry it,
because the hook is not the model wire. The provider MUST NOT send the attempt that the hook refused. The provider MUST
give a `ProviderError`. Its message MUST name the workload and carry the reason of the host. If `suspend` is true, the error MUST have the kind `suspend`, with
the reason and with no status. If `suspend` is false and `credential` is true, the error MUST have the kind `auth`.
Each other refusal MUST give the kind `provider`, with
`retryable: true` when `transient` is true, and `retryable: false` when it is not. Each other kind has `retryable: false`.

#### Scenario: The headers reach the request as the hook gives them

- **GIVEN** a hook that gives `okAsync({ "x-attribution": "a1" })`
- **WHEN** the provider sends a model request
- **THEN** the request carries the header `x-attribution` with the value `a1`, with no change

#### Scenario: An absent hook adds no headers

- **GIVEN** a provider with no `resolveRequestHeaders`
- **WHEN** the provider sends a model request
- **THEN** the request carries no header from a hook

#### Scenario: The hook runs before each attempt

- **GIVEN** a wire that fails one time with a `503` and then succeeds
- **WHEN** the provider runs the model call
- **THEN** the provider calls the hook two times, one time before each attempt

#### Scenario: A hook err stops the request at once

- **GIVEN** a hook that gives `errAsync({ reason: "r", suspend: false })`
- **WHEN** the provider runs a model call
- **THEN** the provider sends no request, and it does not retry
- **AND** the call gives an `err` of the kind `provider` with `retryable: false`, and its message carries `r`

#### Scenario: A hook err with suspend gives a suspend error

- **GIVEN** a hook that gives `errAsync({ reason: "r", suspend: true })`
- **WHEN** the provider runs a model call
- **THEN** the call gives an `err` of the kind `suspend` with the reason `r` and with no status

#### Scenario: A hook err with credential gives an auth error

- **GIVEN** a hook that gives `errAsync({ reason: "r", suspend: false, credential: true })`
- **WHEN** the provider runs a model call
- **THEN** the provider sends no request, and the call gives an `err` of the kind `auth` whose message carries `r`
- **AND** a turn workflow that makes the call pauses with the cause `credential`

#### Scenario: A hook err on a later attempt stops the retries

- **GIVEN** a wire that fails with a `503`, and a hook that gives `ok` first and `err` second
- **WHEN** the provider runs the model call
- **THEN** the provider makes one wire call, and the call gives the `err` of the hook with no further retry

#### Scenario: A hook err with transient gives a retryable error

- **GIVEN** a hook that gives `errAsync({ reason: "r", suspend: false, transient: true })`
- **WHEN** the provider runs a model call
- **THEN** the provider sends no request, and the envelope does not retry
- **AND** the call gives an `err` of the kind `provider` with `retryable: true`, and its message carries `r`
- **AND** a loop in the body of a workflow that makes the call pauses with the cause `outage`
