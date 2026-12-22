# Spec Delta

## MODIFIED Requirements

### Requirement: The profile pauses in place

The data-profile body MUST pause for each cause of the `work-pause` capability that a model request of the profiler gives. During the pause, the profile row MUST stay `running`, and after the resume, the body MUST send the request again.

A refused spawn with the suspend flag MUST pause the start of the machine, under the work of the profile. The `acquire_sandbox` call of the agent MUST continue to wait, and the profile row MUST stay `running`. A refused spawn with no suspend flag MUST reach the agent as the error of its call with the reason of the host, and it MUST NOT end the profile.

The body MUST NOT mark the analysis for a pause, and it MUST NOT revoke the run authorization for a pause. A failure
with no cause of a pause takes the failure path of the profile.

#### Scenario: A suspend error from the profiler model pauses the profile

- **GIVEN** a model request of the profiler agent that fails with a provider error of kind `suspend` and the reason `"budget_exceeded"`
- **WHEN** the body gets the error
- **THEN** the body waits in `paused` with the cause `host` and the reason `"budget_exceeded"`
- **AND** the profile row stays `running`, and the workflow stays active

#### Scenario: A refused spawn with a suspension pauses the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: true`
- **WHEN** the profiler agent calls `acquire_sandbox`
- **THEN** no sandbox starts, and the start of the machine waits in `paused` under the profile with the reason of the host
- **AND** the call waits, and the profile row stays `running`

#### Scenario: A failure without a suspension fails the profile

- **GIVEN** a model request of the profiler agent that fails with an error that is no cause of a pause
- **WHEN** the body gets the error
- **THEN** the profile row reaches `failed`, and no pause starts

#### Scenario: A refused sandbox does not end the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: false`
- **WHEN** the profiler agent calls `acquire_sandbox`, and then submits a profile from the files that the host read
- **THEN** the call gives the reason of the host, no sandbox and no pause starts, and the profile completes

