## MODIFIED Requirements

### Requirement: A pause of a profile is an outage only

A model request of the profiler that fails for an outage SHALL pause the profile in `retrying`, its row SHALL stay `running`, and the timer SHALL send the request again. A transient refusal at the start of its machine SHALL make that start wait in `retrying`, with the row of the profile `running`. Each other cause of a pause SHALL fail the profile with the reason, and no pause row SHALL wait for a person. Each other refused spawn SHALL reach the agent as the error of its call, and it SHALL NOT end the profile.

#### Scenario: An outage of the model

- **GIVEN** a profile whose model request fails with an outage
- **WHEN** the timer ends the wait
- **THEN** the body sends the request again, and the row stayed `running`

#### Scenario: A refused sandbox does not end the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: false`
- **WHEN** the profiler agent calls `acquire_sandbox`, and then submits a profile from the files that the host read
- **THEN** the call gives the reason of the host, and the profile completes
