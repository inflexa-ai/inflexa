# run-retry delta

## MODIFIED Requirements

### Requirement: A claimed run takes no dispatch write
After the claim, a renewal, a reopen, and a fail of a dispatch MUST refuse the run under the row lock. The boot repair MUST refuse it too, except when its workflow ended before the workflow recorded its own claim.

#### Scenario: A dispatch write in flight decides the claim
- **GIVEN** a renewal, a fail, or a reopen of the run that holds the row lock and did not commit
- **WHEN** the workflow claims the run
- **THEN** the claim waits for the commit, and the workflow does no work

#### Scenario: A claimed run takes no dispatch write
- **GIVEN** a run that its workflow claimed
- **WHEN** a renewal, a fail, a reopen, or the boot repair meets the run
- **THEN** each one leaves the run as it is

### Requirement: The boot repair ends a run whose workflow did no work
The boot repair MUST fail a `running` run that holds a dispatch token, when its workflow ended before the workflow recorded its own claim of the run. A claim that the boot set for the workflow, and a launch intent that stays, MUST NOT keep such a run. A run whose workflow recorded its claim MUST stay.

#### Scenario: A workflow that ended before its claim
- **GIVEN** an unclaimed `running` run with a token, whose workflow ended with an error
- **WHEN** the host boots
- **THEN** the run is `failed`, and its plan slot is free

#### Scenario: A workflow of a boot start that ended before its claim
- **GIVEN** a `running` run that the boot claimed from its launch intent, whose workflow ended with an error before it recorded its claim
- **WHEN** the repair runs
- **THEN** the run is `failed`, and its plan slot is free

#### Scenario: A workflow that ended after its claim
- **GIVEN** a `running` run whose workflow recorded its claim and then ended
- **WHEN** the repair runs
- **THEN** the run stays `running`
