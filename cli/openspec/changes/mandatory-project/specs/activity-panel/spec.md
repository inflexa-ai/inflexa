## ADDED Requirements

### Requirement: A sticky panel shows the frontier of the focused run, and no data profile

The chat shell SHALL carry a activity panel between the message stream and the input,
showing exactly one **subject** at a time at the chat column's width. A subject is an analysis
run or a background call of the open thread, and the panel SHALL render only what is true of the
subject it is showing. The panel SHALL show no data profile: the TUI hides the data profile, the
same as the graphical clients.

For a **run**, the panel's content SHALL be the run's **frontier** — the run's name, its
completion count and elapsed time, and for the step (or steps) currently running: the step's
human name, its owning agent, a live activity label, and how long it has been running.

The panel SHALL NOT render the run's full step list. The sidebar RUNS section owns that,
and duplicating it would put the same widget on screen twice. The panel exists to carry
what the sidebar's rail width cannot: at the rail's fixed column budget a step row cannot
hold a name, an agent, and an activity label, so those live here.

The activity label SHALL be derived from the harness's run-event stream for the focused
run — the current step-activity the running step reports — which the harness emits on every
tool call the subject's agent makes and which already reads as a human phrase.
The panel SHALL NOT derive the label from the durability engine's step records. Those
records describe only *completed* steps, so a label taken from them names whatever finished
last rather than what is happening, and during the longest operations in a run it names an
instantaneous internal checkpoint; the engine's own stream-write bookkeeping also lands in
the same records and would be shown verbatim as the run's activity.

The panel SHALL NOT filter or key a subject's activity by the identifier carried on the part.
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

#### Scenario: A running data profile is not a subject

- **WHEN** the profile of the Local files source of the project runs
- **THEN** the panel shows no subject for it, and takes no rows when no run and no background call is active

#### Scenario: Engine internals never reach the label

- **WHEN** the panel resolves its activity label
- **THEN** the value comes from the run-event stream, and no durability-engine step name or bookkeeping identifier is displayed

#### Scenario: An unresolved activity is omitted

- **WHEN** no activity has been reported for the running step
- **THEN** the panel renders the step's name, agent, and elapsed time with no activity line

#### Scenario: The panel is absent when nothing is running

- **WHEN** no run and no background call is active
- **THEN** the panel occupies no rows and the stream and input compose as they do today

#### Scenario: The panel does not repeat the rail's step list

- **WHEN** the panel is showing a run whose steps are listed in the sidebar
- **THEN** the panel shows the frontier only, and the step list appears exactly once on screen

### Requirement: The panel is opaque fixed chrome, with no data profile

The panel SHALL render as a full-width box painted with its own background and SHALL NOT
shrink below its own height. It sits directly beneath the message stream's scroll region, and
a fixed row in that position that paints only its own glyphs lets scrolled content bleed
through the gaps between them.

The panel SHALL be visually distinguishable from the transcript above it. It SHALL paint the
raised surface the application uses for docked chrome — the same surface as the status bar,
the sidebar, the ask prompt, and dialog panels — and SHALL cap itself against the stream with
a single rule along its top edge carrying the region's legend.

**The legend carries region state and region actions; the content rows carry the subject.** The
panel's position within the active set, and the chords that act on the panel itself, are facts
about the *view* rather than about the subject — so they belong to the frame, and the content rows
SHALL carry only what is true of the subject (its name, counts where it has them, elapsed time,
frontier where it has one, activity). The panel SHALL NOT spend a content row on chord hints, and
SHALL NOT place its position indicator on a row otherwise describing the subject.

The legend's region name SHALL be derived from the focused subject's kind, so the frame states
which kind of work is on screen. The name SHALL degrade by the same ladder as the rest of the
legend: because a border title is dropped silently rather than truncated when it does not fit,
each region name's fitting width SHALL be measured rather than inferred from another's.

The rule is required, not decorative: the raised surface separates from the stream background
by as little as 1.06:1 on the lightest built-in theme, which is a tint rather than an edge, so
the surface alone cannot carry the distinction. The panel SHALL NOT draw a rule along its
bottom edge, because the input's own top border already supplies that edge one row below and a
second rule would place two parallel hairlines around an empty row.

The panel's frame colour SHALL NOT vary with subject state. The input's border colour is its
focus and mode signal, and a state-coloured frame directly above it would read as a second
focus ring; subject state belongs to the panel's marker glyph and its words.

A subject's marker SHALL match the marker the sidebar uses for that same work, so one piece of
work is recognisable as itself across both surfaces.

Its layout SHALL be verified across a range of terminal heights, because this class of defect
is size-dependent and a single height hides it.

#### Scenario: Stream content does not bleed into the panel

- **WHEN** the stream is scrolled so content sits at the boundary with the panel
- **THEN** the panel's rows, including its rule, render their own background across the full width, with no stream content visible through them

#### Scenario: A short terminal does not collapse the panel

- **WHEN** the terminal is short enough to squeeze the layout
- **THEN** the panel keeps its rows and the scroll region absorbs the reduction

#### Scenario: The panel reads as chrome, not as a message

- **WHEN** the panel renders beneath a transcript in any built-in theme
- **THEN** it is painted on the docked-chrome surface and capped by a labelled rule, so it is distinguishable from the blocks above it

#### Scenario: Region state and actions ride the legend

- **WHEN** several subjects are active and the panel is showing one of them
- **THEN** the legend names the region, states which subject of how many is shown, and names the chords that advance and dismiss the panel
- **AND** no content row carries the position indicator, and no row is spent on chord hints

#### Scenario: The legend names the focused subject's kind

- **WHEN** the panel is showing a background call
- **THEN** the legend's region name identifies it as the background region, not as the run region

#### Scenario: The legend degrades rather than vanishing when the panel is narrow

- **GIVEN** a legend too long to fit the panel's width
- **WHEN** the panel renders
- **THEN** it drops the least essential part of the legend and still renders the region's name, rather than rendering an unlabelled rule

#### Scenario: Each region name has its own measured fitting width

- **GIVEN** two region names of different lengths
- **WHEN** the panel narrows past the point where the longer name's full legend fits
- **THEN** that region degrades at its own measured boundary and still renders its region name

#### Scenario: Only one rule meets the input

- **WHEN** the panel renders directly above the input
- **THEN** exactly one horizontal rule separates them — the input's own top border

#### Scenario: The frame does not signal state

- **WHEN** the focused subject changes state, including becoming degraded
- **THEN** the panel's frame colour is unchanged and the state is conveyed by its marker and text

#### Scenario: A run's marker matches the rail's

- **WHEN** a running run is shown in the panel and in the sidebar at the same time
- **THEN** both use the same marker glyph and colour role for it

### Requirement: Every panel behaviour applies to every subject kind, with no data profile

The panel's navigation, auto-advance, dismissal, and degradation behaviours SHALL apply
uniformly to every subject kind. None of them SHALL be run-specific.

This is stated explicitly rather than left to be inferred from each requirement's wording,
because each was written when a run was the only subject and a reader cannot otherwise tell
whether "run" in those requirements is the general case or the only case. It is the general case.

Concretely: navigation SHALL cycle through runs and background calls alike, wrapping past the last
back to the first; a subject that reaches a terminal state SHALL yield the panel to another
active subject, and the panel SHALL empty itself when none remains; dismissal SHALL hide the
panel regardless of which kind is focused and SHALL NOT stop, alter, or hide the underlying
work; and a failed read behind any subject SHALL leave that subject showing its last known
state in a muted unavailable form rather than removing it, blanking it, or presenting it as
finished.

#### Scenario: Navigation reaches a background call beside a run

- **GIVEN** one run and one background call are both active
- **WHEN** the user advances the panel
- **THEN** the panel moves between the run and the call, and the legend's position indicator reflects a set of two

#### Scenario: Dismissing the panel does not touch the work

- **WHEN** the user dismisses the panel while a run is focused
- **THEN** the panel hides, the run keeps running, and the sidebar continues to show it

### Requirement: The panel aborts the focused run behind a confirmation, with no data profile

The panel MUST give an abort action for the run that it shows. The action MUST be live only while the panel is visible and its focused subject is a run.

The action MUST first open a confirmation in the danger tone. The confirmation MUST name the run, and its default choice MUST be the choice that keeps the run. A declined or dismissed confirmation MUST change nothing.

A confirmed abort MUST cancel the run that the confirmation named. The panel focus can move while the confirmation is open, for example when that run ends and the panel advances. The abort MUST NOT go to the subject that the panel shows at the time of the confirmation.

The panel MUST report what the cancel really did:

- When the cancel changed the run to `canceled`, the run-completion notice MUST announce it. The TUI MUST read the runs again at once. When those reads succeed, the notice and the panel advance do not wait for the next poll. When a read fails, a later read gives the notice, per `run-completion-notice`. The run-completion notice announces the run also when the runs that the TUI reads again do not hold it. Thus the TUI MUST NOT announce the cancel itself.
- When the cancel changed the run to `canceled` and each ledger settled, the TUI MUST NOT show a second notice for the same abort.
- When the cancel changed the run to `canceled` but a ledger did not settle, the TUI MUST also show a warning notice. The notice MUST name each ledger that did not settle (the step rows, the charge, or the mandate).
- When the run reached a terminal status before the cancel, the TUI MUST show a notice that the run already finished, with that status. It MUST NOT claim an abort.
- When the cancel stopped the workflow but the run row did not change to a terminal status, the TUI MUST show an error notice that says that the run row did not settle. It MUST NOT say that the run already finished.
- When the cancel request fails, the TUI MUST show an error notice that gives the cause. Then the TUI MUST read the runs again, because the cancel can take effect before the failure.

While the cancel request of a run is open, the action MUST NOT open a second confirmation for that run. This rule applies to each run separately: an open request for one run does not stop the abort of a different run.

While the panel shows a run, its legend MUST name the abort chord with the chords that advance and dismiss the panel. The legend sheds the abort chord together with the other chords, as the legend ladder sets.

#### Scenario: A confirmed abort cancels the run

- **GIVEN** the panel shows a running run
- **WHEN** the user pushes the abort chord and confirms
- **THEN** the TUI cancels that run, and the run-completion notice announces it as canceled
- **AND** the panel advances to a different active subject, or takes no rows when none remains

#### Scenario: A declined confirmation changes nothing

- **WHEN** the user pushes the abort chord and then chooses to keep the run, or dismisses the confirmation
- **THEN** no cancel is sent, and the run continues

#### Scenario: The safe choice is the default

- **WHEN** the confirmation opens
- **THEN** it renders in the danger tone, names the run, and the active choice keeps the run

#### Scenario: A run that finished during the confirmation is reported as finished

- **GIVEN** the user opened the confirmation for a run
- **WHEN** the run completes before the user confirms, and the user then confirms
- **THEN** the TUI shows a notice that the run already finished, with its status
- **AND** no notice says that the run was aborted

#### Scenario: The abort goes to the named run

- **GIVEN** two runs are active and the user opened the confirmation for the first
- **WHEN** the panel advances to the second run before the user confirms
- **THEN** the confirmed abort cancels the first run, and the second run continues

#### Scenario: A failed cancel is reported

- **WHEN** the cancel request fails
- **THEN** the TUI shows an error notice that gives the cause
- **AND** the TUI reads the runs again, thus the panel and the rail show the real status of the run

#### Scenario: A ledger that did not settle is reported

- **WHEN** the cancel changes the run to `canceled`, but the result shows that the step rows did not settle
- **THEN** the run-completion notice announces the run as canceled
- **AND** the TUI shows a warning notice that names the step rows as not settled

#### Scenario: A run row that did not settle is not reported as finished

- **WHEN** the cancel result has `outcome: "canceled"` and the status `running`, because the write of the run row failed
- **THEN** the TUI shows an error notice that says that the run row did not settle
- **AND** no notice says that the run already finished

#### Scenario: A canceled run outside the refreshed list is still announced

- **GIVEN** the canceled run is not in the runs that the TUI reads again, because newer runs fill the list
- **WHEN** the cancel changes the run to `canceled`
- **THEN** the run-completion notice announces that the run was canceled
- **AND** the abort raises no notice of its own

#### Scenario: The legend names the abort chord for a run only

- **WHEN** the panel shows a run at a width that fits the full legend
- **THEN** the legend names the abort chord beside the chords that advance and dismiss the panel

#### Scenario: A pending abort does not open a second confirmation

- **GIVEN** the user confirmed the abort of a run, and the cancel request is still open
- **WHEN** the user pushes the abort chord again for that run
- **THEN** no second confirmation opens

### Requirement: A background call of the open thread is a subject of the panel, with no data profile

Each background call of the open thread that runs MUST be a subject of the panel, after the runs. The stream of the thread gives the calls: their list at the open, then each change. The header of the subject MUST give the name of the tool, the words `runs in the background`, and the elapsed time. The legend MUST name the region `BACKGROUND`, and it MUST offer the stop on the abort chord of a run. The stop MUST send `POST {A}/work/:workId/stop`, with no confirmation, and the turn of the call runs on. A call that ended MUST leave the set of subjects. The header of the chat MUST give the count of the background calls that run while no turn runs.

#### Scenario: A background call shows in the panel

- **GIVEN** a message that moved a tool call of the turn to the background
- **WHEN** the stream gives the background item of the call
- **THEN** the panel shows the call with its tool and its elapsed time, and the legend offers the stop

#### Scenario: The stop of a background call

- **GIVEN** the panel shows a background call
- **WHEN** the user pushes the stop chord
- **THEN** the call ends as `canceled`, it leaves the panel, and its turn runs on

## REMOVED Requirements

### Requirement: A sticky panel shows the focused run's frontier

**Reason**: The TUI hides the data profile (a decision of the user). Requirement "A sticky panel shows the frontier of the focused run, and no data profile" replaces it.

**Migration**: None.

### Requirement: The panel is opaque fixed chrome

**Reason**: The TUI shows no data profile (a decision of the user, 2026-12-17).

**Migration**: The requirement "The panel is opaque fixed chrome, with no data profile" holds the same rule with no profile subject.

### Requirement: Every panel behaviour applies to every subject kind

**Reason**: The TUI shows no data profile (a decision of the user, 2026-12-17).

**Migration**: The requirement "Every panel behaviour applies to every subject kind, with no data profile" holds the same rule with no profile subject.

### Requirement: The panel aborts the focused run behind a confirmation

**Reason**: The TUI shows no data profile (a decision of the user, 2026-12-17).

**Migration**: The requirement "The panel aborts the focused run behind a confirmation, with no data profile" holds the same rule with no profile subject.

### Requirement: A background call of the open thread is a subject of the panel

**Reason**: The TUI shows no data profile (a decision of the user, 2026-12-17).

**Migration**: The requirement "A background call of the open thread is a subject of the panel, with no data profile" holds the same rule with no profile subject.
