# Spec Delta

## REMOVED Requirements

### Requirement: A run puts its events into the inbox of each subscribed thread

**Reason**: The run agent sits between the steps and the threads. The run workflow puts the step events into the inbox of the run agent, and the run agent sends `progress`, `ask`, and its report to the subscribed threads (see the run-agent capability). `run.failed` stays (see the requirement below).

**Migration**: A host reads the items of the run agent from the thread stream. A run that started before the change keeps its items.

### Requirement: A run item has a stable id and a detail

**Reason**: The run items of the steps and of the end of a run are gone, and the requirement below gives the id of `run.failed`.

**Migration**: None.

## ADDED Requirements

### Requirement: The run puts run.failed into each subscribed thread

The run body MUST put one `run.failed` item into each subscribed thread when the run ends `failed` or `canceled`, in a step behind `DBOS.patch`. The item MUST wake a `wake` subscriber. Its id MUST derive from the kind, the run, and the thread, thus a replay makes no second item. Its text MUST name the run, the handle of the run agent, and the error.

#### Scenario: A canceled run

- **GIVEN** a free thread that launched a run
- **WHEN** a host stops the run
- **THEN** the thread holds one `run.failed` item that names `run-3f9a1c2e`, and a wake turn starts

## MODIFIED Requirements

### Requirement: The run and profile kinds have entries in the registry

The kind registry MUST hold an entry for `run.failed` and `profile.ended`, and for the run agent kinds `step.submitted`, `step.reported`, `step.failed`, and `run.steps.ended`. Each entry gives the model text and the display. The model text MUST name the run, the step when one exists, and what happened.

#### Scenario: The text of a step report

- **WHEN** a `step.reported` item enters a request of the run agent
- **THEN** the text names the step and the reason of the blocker, after the envelope of a notification
