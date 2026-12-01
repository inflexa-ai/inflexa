## Purpose

Defines the discipline that keeps the run synthesizer from ending a run at
`report` on rich, valid step summaries. `report` is a genuine
terminal for a run that produced nothing synthesizable — but a run with
non-empty summaries that yield no individually notable findings is a valid,
lean synthesis (overview + conclusions with an empty `findings[]`), not a
blocker. This spec governs the advertised warranting conditions of the blocker
tool and the synthesizer prompt so "nothing worth a finding" routes to
`submit`, not to a skip. It does not weaken the invariant that a
genuine synthesis failure re-throws and fails the run.

## Requirements

### Requirement: The report of the run agent is scoped to empty or incoherent inputs

The description of the run agent's `report` SHALL scope a run with no synthesis to step summaries that are empty or incoherent. The description SHALL NOT present "no findings worth surfacing", or an equivalent phrase, as a reason to report. A run with non-empty summaries and no notable findings is a valid `submit`. The report stays a genuine end for empty or incoherent inputs. A genuine synthesis failure still fails the run.

#### Scenario: Blocker description does not invite an empty-findings exit

- **WHEN** the run agent builds its `report` tool
- **THEN** the description scopes a run with no synthesis to empty or incoherent step summaries
- **AND** it does not list "no findings worth surfacing" (or equivalent) as a reason

#### Scenario: Blocker remains available for genuinely empty inputs

- **WHEN** the step summaries of the run are empty or incoherent and the run agent calls `report`
- **THEN** the run ends with the synthesis outcome `skipped_blocker` and the carried reason

### Requirement: An empty findings list is a valid submission

The prompt of the run agent SHALL state that `findings[]` is selective and MAY be empty. A run whose summaries give no notable finding is still completed through `submit`, with an overview and conclusions grounded in the step summaries. The prompt SHALL NOT direct the run agent to call `report` when it only judges that no finding is worth surfacing.

#### Scenario: Prompt directs no-findings runs to submit

- **WHEN** the prompt of the run agent is composed
- **THEN** it states that an empty `findings[]` is a valid `submit` payload
- **AND** it states that "no findings worth surfacing" is not a reason to call `report`
