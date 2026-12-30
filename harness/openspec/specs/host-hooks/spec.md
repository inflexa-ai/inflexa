# host-hooks Specification

## Purpose

Define the hooks that a host gives to the harness. Each hook is a gate or a notice, and its type shows its
kind. A gate gives a value that an operation must have. A notice reports a fact after an operation. The harness
calls each hook through one helper for each kind, with no `try` and no `catch` around the call.

## Requirements

### Requirement: A host hook is a gate or a notice

Each host hook MUST be a gate or a notice, and the type of the hook MUST show its kind. A gate gives a value or a permission that is necessary before the harness can continue an operation. A notice reports a fact after the operation.

```ts
type GateFailure = {
    readonly reason: string;
    readonly suspend: boolean;
    readonly credential?: boolean;
    readonly transient?: boolean;
    readonly code?: string;
}
type NoticeFailure = { readonly reason: string }

// A gate.
(input) => ResultAsync<T, GateFailure>
// A notice.
(input) => ResultAsync<void, NoticeFailure>
```

If a gate gives an `err`, the operation MUST fail with the reason of the host. If `suspend` is also true, and the gate runs inside a workflow, the work MUST pause in place of the failure. The `work-pause` capability describes the pause.

If `credential` is true and `suspend` is false, the host refuses the credential of the caller: it is expired, revoked, or absent. The gate helper MUST give a refusal of the kind `credential`. The request headers hook gives it as an `auth` error. The gate `confirmAccess` pauses the work with the cause `credential`. Each other gate MUST treat it as a failure.

If `transient` is true, the host reports a failure that time can repair. Examples are an outage of a service and a failed write of the host. The flags `suspend` and `credential` win over it. Thus, when `suspend` and `credential` are false, the gate helper MUST give a refusal of the kind `failed` with `transient: true`.

Each refusal of the kind `failed` MUST carry `transient`. It is false when the host did not set the flag. The launch of a stored plan gives the flag to the host, as the `plan-approval` capability describes. The request headers hook gives a retryable error, thus the work pauses with the cause `host` and the code. The gates `resolveSandboxLabels` and `resolveReadVolume` make the start of the machine wait with the same cause, as the `sandbox-leases` capability describes. The gate `ArtifactRegistry.register` makes the step wait, as the `artifact-manifest` capability describes. The gate `confirmAccess` waits for the end of the outage, as the same capability describes. Each other gate MUST treat a transient failure as a failure, with no other change.

`code` names the outage for an app, for example `storage_unavailable`. It is a machine code: at most 64 letters, digits, `_`, `.`, and `-`. The harness MUST carry it unread, and it MUST use `service_unavailable` when a transient refusal has none, or has another text. The harness MUST read no code on a refusal that is not transient. The reason stays the text for the log, and it MUST NOT go to a person as the reason of an outage.

If a notice gives an `err`, the harness MUST log the reason at the error level. The outcome of the operation MUST NOT change, because the work is complete.

The harness MUST call each hook through one of two internal helpers, one for each kind. Thus no call site selects its own failure policy. A call site MUST NOT put a `try` or a `catch` around a hook.

A hook MUST give a failure as an `err`, not as a throw or a rejected promise. If the promise inside a hook rejects, that is a defect of the host. The harness MUST NOT catch the rejection.

#### Scenario: A gate err fails the operation

- **GIVEN** a gate that gives `errAsync({ reason: "r", suspend: false })`
- **WHEN** the harness calls the gate through the gate helper
- **THEN** the operation fails, and the failure carries the reason `r`
- **AND** the refusal has the kind `failed` and `transient: false`

#### Scenario: A gate err with transient gives a transient failure

- **GIVEN** a gate that gives `errAsync({ reason: "r", suspend: false, transient: true })`
- **WHEN** the harness calls the gate through the gate helper
- **THEN** the refusal has the kind `failed`, the reason `r`, `transient: true`, and the code `service_unavailable`

#### Scenario: The credential flag wins over the transient flag

- **GIVEN** a gate that gives `errAsync({ reason: "r", suspend: false, credential: true, transient: true })`
- **WHEN** the harness calls the gate through the gate helper
- **THEN** the refusal has the kind `credential` and the reason `r`

#### Scenario: The suspend flag wins over the transient flag

- **GIVEN** a gate that gives `errAsync({ reason: "r", suspend: true, transient: true })`
- **WHEN** the harness calls the gate through the gate helper
- **THEN** the refusal has the kind `suspended` and the reason `r`

#### Scenario: A gate err with suspend suspends the operation

- **GIVEN** a gate inside a workflow that gives `errAsync({ reason: "r", suspend: true })`
- **WHEN** the harness calls the gate through the gate helper
- **THEN** the work pauses with the cause `host` and the reason `r`, and it does not fail

#### Scenario: A notice err does not change the outcome

- **GIVEN** an operation that succeeded, and a notice that gives `errAsync({ reason: "r" })`
- **WHEN** the harness calls the notice through the notice helper
- **THEN** the harness logs the reason `r` at the error level
- **AND** the operation stays a success

#### Scenario: A rejected hook promise is a defect of the host

- **GIVEN** a hook whose promise rejects
- **WHEN** the harness calls the hook through its helper
- **THEN** the helper does not catch the rejection, and it does not change the rejection into an `err`

### Requirement: The kind of each hook

Each hook MUST have the kind that this table gives. A gate that succeeds MUST give the value in the `Value` column. If
the table gives no value, the `ok` of the hook MUST carry `void`.

| Hook | Kind | Value |
|-|-|-|
| `RunAuthorizer.authorize` | gate | `RunSession` |
| `RunAuthorizer.revoke`, `RunAuthorizer.revokeByMandateId`, `RunAuthorizer.suspend` | notice | none |
| `RunAuthorizer.renew` | gate | none |
| `resolveRequestHeaders` | gate | `RequestHeaders` |
| `resolveSandboxLabels` | gate | `SandboxLabels` |
| `listPinnedFindings` | gate | `readonly PinnedFinding[]` |
| `resolveReadVolume` | gate | `SandboxReadVolume` |
| `confirmStart` | gate | none |
| `confirmAccess` | gate | none |
| `canMakeRegion` | gate | `boolean` |
| `RunCharge.open` | gate | none |
| `RunCharge.close` | notice | none |
| `ArtifactRegistry.register` | gate | `ExternalRegistrationResult` |
| `ArtifactRegistry.versionsRead` | gate | `readonly VersionRead[]` |
| `ArtifactRegistry.readsOf` | gate | `ReadsRecord` |
| `ArtifactRegistry.resultsOf` | gate | `StepResults` |
| `ArtifactRegistry.sync` | notice | none |
| `UsageRecorder.record` | notice | none |

`RunCharge.open` gives no value, but a run MUST NOT start if `RunCharge.open` fails. Thus `RunCharge.open` is a gate.
`ArtifactRegistry.sync` gives no value, and `queryUnsyncedStepArtifacts` selects each row again after a failure. Thus
`ArtifactRegistry.sync` is a notice.

`UsageRecorder.record` stays off the path of the loop. The loop MUST NOT wait for the result of `record`. When the
result arrives, the loop MUST log an `err`.

#### Scenario: The type of a gate carries its value

- **WHEN** a host writes a realization of `RunAuthorizer.authorize`
- **THEN** the realization returns `ResultAsync<RunSession, GateFailure>`

#### Scenario: The type of a notice carries no value

- **WHEN** a host writes a realization of `RunCharge.close`
- **THEN** the realization returns `ResultAsync<void, NoticeFailure>`

#### Scenario: A realization of the old contract does not compile

- **GIVEN** a realization of `UsageRecorder.record` that returns `void`
- **WHEN** the embedder compiles its composition root
- **THEN** the compilation fails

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

Each refusal of the kind `provider` MUST set `refusedByHost: true` on the error. When the refusal is not transient, a
turn that fails with it MUST give the text `The model request was not permitted.`, and a step MUST give
`the host refused the model request`. A data profile MUST give the text of a step for each refusal that fails it.
No text MUST carry the reason of the host.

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
- **AND** a loop in the body of a workflow that makes the call pauses in `retrying` with the cause `{ kind: "host", reason: "service_unavailable" }`

#### Scenario: A request that the host refuses with no flag has its own text

- **GIVEN** a hook that gives `errAsync({ reason: "r", suspend: false })`
- **WHEN** a chat turn and a sandbox step each make a model request
- **THEN** the turn fails with the text `The model request was not permitted.` and the code `provider`
- **AND** the step fails with the text `Step failed: the host refused the model request.`
- **AND** no text holds `r`

### Requirement: The harness carries hook values and host reasons unread

The harness MUST NOT read the content of a request header or a sandbox label that a hook gives. It MUST NOT parse such
a value, do a check of it, or rewrite it.

The harness MUST carry the reason of a `GateFailure` or a `NoticeFailure` as an opaque string. It MUST NOT branch on
the reason or parse it. A branch on the flag `suspend` is permitted, because the flag is part of the contract.

#### Scenario: Two host reasons give the same outcome

- **GIVEN** two gate failures that differ only in `reason`
- **WHEN** the same operation gets each failure
- **THEN** the two outcomes differ only in the reason that they carry

#### Scenario: A header that no harness code names reaches the wire

- **GIVEN** a request headers hook that gives a key that no harness code names
- **WHEN** the provider sends the request
- **THEN** the request carries the key and its value exactly as the hook gave them
