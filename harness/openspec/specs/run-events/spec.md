# run-events Specification

## Purpose
A run and a data profile tell the threads that follow them how they progress and how they end. Each event is an item of the inbox of each subscribed thread.

## Requirements

### Requirement: The thread that launches a run subscribes to it

The harness MUST keep the subscriptions of a run in `cortex_run_subscriptions (run_id, thread_id, mode)`. The mode is `wake` or `observe`. `execute_analysis` MUST insert the thread of its turn with the mode `wake` when it launches a run. A second insert of the same run and thread MUST make no row. A launch that gives an existing run MUST insert the subscription too.

#### Scenario: The launch adds the subscription

- **WHEN** a turn of a thread launches a run with `execute_analysis`
- **THEN** `cortex_run_subscriptions` holds one row with the run, the thread, and the mode `wake`

#### Scenario: A second launch of the same plan adds no row

- **GIVEN** a running run of a plan, launched from a thread
- **WHEN** the same thread launches the same plan again
- **THEN** the call gives the existing run, and the run has one subscription of the thread

### Requirement: The end of a data profile is an item of the thread that started it

The trigger of a data profile MUST take an optional thread id, and the profile workflow MUST keep it in its input. When the profile settles, a profile with a thread id MUST put one `profile.ended` item into the inbox of that thread, in a step behind `DBOS.patch`. The item MUST wake the thread, and it MUST carry the outcome. A profile with no thread id puts no item.

#### Scenario: A profile with no thread

- **GIVEN** a profile whose trigger gave no thread id
- **WHEN** the profile settles
- **THEN** no inbox holds a `profile.ended` item of the profile

#### Scenario: A profile ends

- **GIVEN** a profile whose trigger gave a thread id
- **WHEN** the profile settles as ready
- **THEN** the inbox of the thread holds one `profile.ended` item with the outcome, and a wake turn starts

### Requirement: The run and profile kinds have entries in the registry

The kind registry MUST hold an entry for `run.failed` and `profile.ended`, and for the run agent kinds `step.submitted`, `step.reported`, `step.failed`, and `run.steps.ended`. Each entry gives the model text and the display. The model text MUST name the run, the step when one exists, and what happened.

#### Scenario: The text of a step report

- **WHEN** a `step.reported` item enters a request of the run agent
- **THEN** the text names the step and the reason of the blocker, after the envelope of a notification

### Requirement: The run puts run.failed into each subscribed thread

The run body MUST put one `run.failed` item into each subscribed thread when the run ends `failed` or `canceled`, in a step behind `DBOS.patch`. The item MUST wake a `wake` subscriber. Its id MUST derive from the kind, the run, and the thread, thus a replay makes no second item. Its text MUST name the run, the handle of the run agent, and the error.

#### Scenario: A canceled run

- **GIVEN** a free thread that launched a run
- **WHEN** a host stops the run
- **THEN** the thread holds one `run.failed` item that names `run-3f9a1c2e`, and a wake turn starts
