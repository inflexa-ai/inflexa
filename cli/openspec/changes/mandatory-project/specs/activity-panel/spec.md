## MODIFIED Requirements

### Requirement: A sticky panel shows the focused run's frontier

The chat shell SHALL carry a activity panel between the message stream and the input,
showing exactly one **subject** at a time at the chat column's width. A subject is either an
analysis run or the profile of a source of its project — the two kinds of long-running work a user waits
on — and the panel SHALL render only what is true of the subject it is showing.

For a **run**, the panel's content SHALL be the run's **frontier** — the run's name, its
completion count and elapsed time, and for the step (or steps) currently running: the step's
human name, its owning agent, a live activity label, and how long it has been running.

For a **data profile**, the panel's content SHALL be the name `Data profile`, its elapsed time,
and its live activity label. The name is a constant, not a resolved value: each profile is the
same operation, and it matches the sidebar's `DATA PROFILE`
section label so the two surfaces name the same work identically.

The panel SHALL NOT render a completion count or any step rows for a
profile: a profile is a single agent loop with no step decomposition, so it has no frontier and
no denominator. A fabricated count SHALL NOT be substituted — the panel's numbers are the
ledger's, and an invented denominator is worse than none.

The panel SHALL NOT render the run's full step list. The sidebar RUNS section owns that,
and duplicating it would put the same widget on screen twice. The panel exists to carry
what the sidebar's rail width cannot: at the rail's fixed column budget a step row cannot
hold a name, an agent, and an activity label, so those live here.

The activity label SHALL be derived from the harness's run-event stream for the focused
subject — for a run, the current step-activity the running step reports; for a profile, the
current activity the profile reports — which the harness emits on every tool call the subject's
agent makes and which already reads as a human phrase.
The panel SHALL NOT derive the label from the durability engine's step records. Those
records describe only *completed* steps, so a label taken from them names whatever finished
last rather than what is happening, and during the longest operations in a run it names an
instantaneous internal checkpoint; the engine's own stream-write bookkeeping also lands in
the same records and would be shown verbatim as the run's activity.

The panel SHALL resolve a profile's stream from the workflow id its ledger row records, and
SHALL NOT reconstruct that id by pattern-matching the durability engine's workflow table. A
profile whose row records no id yet SHALL render as a subject with no activity label.

A profile's activity parts carry a constant synthetic run identifier rather than a real one, so
the panel SHALL NOT filter or key a subject's activity by the identifier carried on the part.
The subscription is scoped to one workflow, which is what makes the identifier redundant.

When no activity can be resolved — before the first one arrives, or when the stream is
unavailable — the panel SHALL omit the label and render the rest of the subject rather
than substituting a placeholder.

The panel SHALL be present only while at least one subject is active, and SHALL take no rows
when none is active.

#### Scenario: A running step is named, attributed, and described

- **WHEN** a run has a step executing
- **THEN** the panel shows that step's human name, the agent that owns it, an activity label, and its elapsed time

#### Scenario: The label follows the agent's work

- **GIVEN** the panel is showing a step whose agent is running commands
- **WHEN** that agent begins a different tool call
- **THEN** the panel's activity label changes to describe the new call, without waiting for the step to finish

#### Scenario: A running profile reports what it is doing

- **WHEN** a data profile is running and its agent begins a tool call
- **THEN** the panel shows `Data profile`, its elapsed time, and an activity label describing that call

#### Scenario: A profile carries no count and no step rows

- **WHEN** the panel is showing a data profile
- **THEN** it renders no completion count and no step rows, and shows only the profile's name, elapsed time, and activity

#### Scenario: A profile's wait for its sandbox is reported

- **WHEN** a profile is provisioning its sandbox, before its agent loop has started
- **THEN** the panel shows the activity the profile reported for that phase, rather than showing the profile with no activity

#### Scenario: A profile with no recorded workflow id renders without activity

- **WHEN** a profile is running but its ledger row records no workflow id yet
- **THEN** the panel shows `Data profile` and its elapsed time with no activity line, and no error is surfaced

#### Scenario: Engine internals never reach the label

- **WHEN** the panel resolves its activity label
- **THEN** the value comes from the run-event stream, and no durability-engine step name or bookkeeping identifier is displayed

#### Scenario: An unresolved activity is omitted

- **WHEN** no activity has been reported for the running step
- **THEN** the panel renders the step's name, agent, and elapsed time with no activity line

#### Scenario: The panel is absent when nothing is running

- **WHEN** no run and no profile is active
- **THEN** the panel occupies no rows and the stream and input compose as they do today

#### Scenario: The panel does not repeat the rail's step list

- **WHEN** the panel is showing a run whose steps are listed in the sidebar
- **THEN** the panel shows the frontier only, and the step list appears exactly once on screen
