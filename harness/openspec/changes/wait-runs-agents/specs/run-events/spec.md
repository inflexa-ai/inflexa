# Spec Delta

## Purpose

A run and a data profile tell the threads that follow them how they progress and how they end. Each event is an item of the inbox of each subscribed thread.

## ADDED Requirements

### Requirement: The thread that launches a run subscribes to it

The harness MUST keep the subscriptions of a run in `cortex_run_subscriptions (run_id, thread_id, mode)`. The mode is `wake` or `observe`. `execute_analysis` MUST insert the thread of its turn with the mode `wake` when it launches a run. A second insert of the same run and thread MUST make no row. A launch that gives an existing run MUST insert the subscription too.

#### Scenario: The launch adds the subscription

- **WHEN** a turn of a thread launches a run with `execute_analysis`
- **THEN** `cortex_run_subscriptions` holds one row with the run, the thread, and the mode `wake`

#### Scenario: A second launch of the same plan adds no row

- **GIVEN** a running run of a plan, launched from a thread
- **WHEN** the same thread launches the same plan again
- **THEN** the call gives the existing run, and the run has one subscription of the thread

### Requirement: A run puts its events into the inbox of each subscribed thread

The run workflow MUST put these items into each subscribed inbox, each one in a step after the ledger write, behind `DBOS.patch`:

- `run.step.done` for each step that completes, with no wake, and the coalesce key `run:<runId>:steps`.
- `run.step.blocked` for each step that ends with a blocker, with the wake flag.
- `run.done` when the run completes, with the wake flag.
- `run.failed` when the run fails, with the wake flag.

#### Scenario: Three steps give one item

- **GIVEN** a run with three steps that complete before a turn takes the inbox
- **WHEN** the thread takes its inbox
- **THEN** the request holds one `run.step.done` item with the count 3, and no turn started for it

#### Scenario: The end of a run wakes the thread

- **GIVEN** a free thread that subscribed to a run
- **WHEN** the run completes
- **THEN** the inbox holds one `run.done` item, and a wake turn starts that reads it

#### Scenario: A blocked step wakes the thread

- **WHEN** a step of a subscribed run ends with a blocker
- **THEN** the inbox of the thread holds one `run.step.blocked` item with the step and the reason

### Requirement: A run item has a stable id and a detail

The id of each run item MUST derive from the kind, the run, and the step when one exists, thus a replay of the step makes no second item. A `run.done` item MUST carry the reference of the run, and the summary of the synthesis as its detail when one exists. The mode `observe` MUST put the same items with no wake.

#### Scenario: A replay makes no second item

- **GIVEN** a run whose step put its `run.done` item and then crashed
- **WHEN** the step runs again
- **THEN** the inbox of the thread holds one `run.done` item of the run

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

The kind registry MUST hold an entry for `run.step.done`, `run.step.blocked`, `run.done`, `run.failed`, and `profile.ended`. Each entry gives the model text and the display. The model text MUST name the run, the step when one exists, and what happened.

#### Scenario: The text of a blocked step

- **WHEN** a `run.step.blocked` item enters a request
- **THEN** the text names the run, the step, and the reason of the blocker, after the envelope of a notification
