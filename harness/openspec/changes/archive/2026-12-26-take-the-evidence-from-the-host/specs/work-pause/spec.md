## MODIFIED Requirements

### Requirement: A gate refusal with the suspend flag pauses the work at the gate

When a gate inside a workflow gives an `err` with `suspend: true`, the work MUST pause with the cause `host` and the reason of the gate. After the resume, the work MUST call the gate again. These gates are inside a workflow:

- `RunCharge.open` of a run
- the label gate of a sandbox spawn, in the `start` method of the lease
- `ArtifactRegistry.resultsOf`, `ArtifactRegistry.versionsRead`, and `ArtifactRegistry.register` in a sandbox step

The `start` method of a lease waits under the work of the consumer of the lease, thus the resume of that work reaches it. After the resume, the method calls the gate again. The `acquire` of the consumer waits during the pause.

The gate `confirmAccess` of a sandbox command is inside a tool call. Its refusal ends the command, and the work pauses with the same cause. After the resume, the call has the result that it did not run, and the next command asks the gate again.

A gate that runs before the work starts MUST NOT pause. Its refusal stays a refusal.

#### Scenario: A refused spawn pauses the step

- **GIVEN** a `resolveSandboxLabels` hook that gives `err({ reason: "account_frozen", suspend: true })` and then `ok`
- **WHEN** a sandbox step acquires a lease, and the user resumes the run
- **THEN** the `start` method of the lease waits under the run before the first spawn makes a machine, and the `acquire` of the step waits
- **AND** the second spawn makes the sandbox, and the `acquire` of the step returns

#### Scenario: A refused question for the results pauses the step

- **GIVEN** a registry that gives `err({ reason: "r", suspend: true })` for `resultsOf` and then the results
- **WHEN** a sandbox step ends its agent, and the user resumes the run
- **THEN** the step waits, and it asks again after the resume and completes
