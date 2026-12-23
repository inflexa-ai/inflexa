# Spec Delta

## ADDED Requirements

### Requirement: The run kinds have entries in the registry

The kind registry MUST hold an entry for `run.failed`, and for the run agent kinds `step.submitted`, `step.reported`, `step.failed`, and `run.steps.ended`. Each entry gives the model text and the display. The model text MUST name the run, the step when one exists, and what happened.

#### Scenario: The text of a step report

- **WHEN** a `step.reported` item enters a request of the run agent
- **THEN** the text names the step and the reason of the blocker, after the envelope of a notification

## REMOVED Requirements

### Requirement: The run and profile kinds have entries in the registry
**Reason**: The kind of a profile goes.
**Migration**: See "The run kinds have entries in the registry".

### Requirement: The end of a data profile is an item of the thread that started it
**Reason**: The profile of an analysis is gone.
**Migration**: None. No thread starts a profile.
