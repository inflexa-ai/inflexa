# sidebar-live Specification

## Purpose
The sidebar's live-data contract: the DATA PROFILE and RUNS sections source the harness ledger through the routes of the local server (never mocks), degrade gracefully before the runtime of the server is ready, refresh on lifecycle edges plus one bounded poll (fast with active work, slow when idle), publish the newest active run's step progress for the RUNS section's in-rail progress embed, and open details flows (profile summary dialog — carrying the keybound re-profile action; the searchable runs picker → run-detail dialog) by section click and leader keybindings. Lives in `src/tui/hooks/sidebar_live.ts`, `src/tui/layout/sidebar.tsx`, and `src/tui/components/dialog/run_detail_dialog.tsx`.

## Requirements

### Requirement: Active-run step views carry the running step's start time

The active-run progress snapshot's per-step views SHALL carry the step's ledger
`started_at` timestamp, sourced from the same step read that supplies the view
state — no additional query. The progress embed derives a compact relative age
from it for running rows at render time, so each poll tick's freshly-minted
snapshot refreshes the age with no timer of its own. A row whose ledger
timestamp is absent carries none and renders as before.

#### Scenario: A running step's age refreshes at poll cadence

- **GIVEN** the newest run is non-terminal and a step row is `running` with a
  `started_at`
- **WHEN** the bounded poll refreshes the snapshot
- **THEN** the step's view carries the start time and the embed's rendered age
  reflects it, updating on each subsequent tick while the step stays running

#### Scenario: A missing start time degrades to today's rendering

- **GIVEN** a `running` step row whose `started_at` is null
- **WHEN** the snapshot is published
- **THEN** the step's view carries no start time and the row renders without an
  age

### Requirement: A refresh that cannot complete SHALL NOT disable future refreshes

The in-flight guard that makes the poll skip a tick while a refresh is running SHALL always be
released, including when that refresh never completes normally. A refresh SHALL therefore be
bounded, and its guard released, whether it succeeds, fails, or exceeds its bound.

This is the failure mode the existing skip rule creates and does not close. The guard is claimed
before the reads and released on their completion, so a read that never settles leaves it claimed
for the lifetime of the process. That does not merely stall one tick: it disables the bounded poll
for good, and every live surface then freezes at its last value with no error anywhere, which is
indistinguishable from a run that has stopped progressing.

The bound SHALL be comfortably longer than the poll interval — long enough that a merely slow
refresh completes and writes its snapshots, which the existing cadence requirement already
promises, and short enough that a wedged one is released within a small number of ticks. It is
expressed as a multiple of the poll interval rather than an independent constant, so the two
cannot drift apart when either is tuned.

A refresh abandoned at its bound SHALL leave the previous snapshots in place rather than writing a
partial or empty one, and SHALL be reported so the condition is diagnosable rather than silent.

#### Scenario: A refresh that never settles is abandoned and the guard released

- **GIVEN** a refresh whose reads do not settle
- **WHEN** its bound elapses
- **THEN** the refresh is abandoned, the in-flight guard is released, and a subsequent tick or lifecycle edge starts a new refresh

#### Scenario: One stalled refresh does not freeze every surface

- **GIVEN** a refresh has been abandoned at its bound
- **WHEN** the next poll tick fires
- **THEN** it proceeds rather than being skipped, and the sidebar and activity panel resume updating

#### Scenario: An abandoned refresh preserves the last good snapshots

- **WHEN** a refresh is abandoned at its bound
- **THEN** the previously published snapshots remain, and no empty or partial snapshot is written in their place

### Requirement: A failed profile read carries the profile entry forward

When the read behind the profile entry fails, the refresh SHALL carry the previous entry forward
and mark it stale rather than dropping it — the same treatment a run whose step read blipped
already receives.

Without this, a transient database error would remove the profile entry entirely, because the
profile snapshot collapses to a single unavailable state on any read failure. A consumer would
then see the profile disappear and return, which is indistinguishable from the profile having
finished and a new one having started.

A carried-forward entry SHALL be marked stale so a consumer can render it as last-known rather
than current. The staleness SHALL be re-stamped on the transition into stale, so an entry that
read cleanly on the previous refresh stops advertising itself as fresh.

#### Scenario: A blip does not remove the profile entry

- **GIVEN** a profile entry was published on the previous refresh
- **WHEN** the profile read fails on the next refresh
- **THEN** the previous entry is carried forward and marked stale

#### Scenario: A recovered read clears staleness

- **GIVEN** a profile entry is carried forward and marked stale
- **WHEN** a later refresh reads the profile successfully
- **THEN** the entry is republished from the fresh read and is no longer marked stale

### Requirement: The sidebar reports the open session's token usage

The sidebar SHALL render a USAGE section carrying the token figures recorded for the open SESSION — every call stamped with the open thread, INCLUDING the runs that session launched. It SHALL show input and output, and beneath input the cache-write and cache-read quantities as parts of it, per the `usage-figure-rendering` capability. It SHALL NOT render a combined total.

The section SHALL use the LABELLED form. Consumption is what this section is FOR — it is the only rail section whose entire subject is a number, and it is read deliberately rather than scanned — so it can afford the words and gains nothing from terseness. The compact form is reserved for the figures DECORATING the RUNS rows, whose subject is the entity and where a labelled figure would crowd the name it annotates.

Its two arms SHALL share one row at the section's opposite edges, with the cache quantities indented beneath input, per `usage-figure-rendering`. The section SHALL NOT stack the arms: a rail row is the scarcest thing it spends, and the nesting that has to be preserved is the one BETWEEN an arm and its parts, not one between the two arms.

Runs are included deliberately. A conversation's own calls can be a small fraction of what it caused — a chat turn that launches a run may itself spend a few thousand tokens while the run spends hundreds of thousands — and a headline reporting only the former immediately after the user launched the latter understates by orders of magnitude. The rail shows the run's own figure directly above, so the containment is visible rather than concealed. This is a different reading from the session GRAIN reported by `usage-breakdown`, which excludes runs so the grains partition the analysis total; each surface SHALL make clear which reading it shows.

The section's source is the local usage ledger, read through the usage route of the local server, not the harness ledger behind the booted runtime. That route needs no harness runtime, so the figure is readable before the runtime is `ready` and after a failed boot. The section SHALL NOT gate itself on boot state.

An analysis with no open session, and a session with no recorded usage, SHALL each render a muted absence distinguished by tone from a zero. A read failure SHALL render an unavailable state and SHALL NOT crash the sidebar or suppress the sections around it, matching how every other section degrades.

#### Scenario: The two arms share a row

- **WHEN** the USAGE section renders a figure carrying cache quantities
- **THEN** input and output sit on one row at the section's two edges, with the cache quantities indented on the rows beneath

#### Scenario: The session figure includes the run it launched

- **GIVEN** a conversation whose own calls reported far less than the run it launched
- **WHEN** the USAGE section renders
- **THEN** it reports both together, not the conversation's calls alone

#### Scenario: Background work outside every session is excluded

- **GIVEN** a source of the project whose profile ran with no thread stamped on its calls
- **WHEN** the USAGE section renders
- **THEN** the profile's figures are absent from it, and no section of the sidebar shows them

#### Scenario: The figures are readable before the runtime boots

- **GIVEN** a session with recorded usage and a runtime of the local server that has not reached `ready`
- **WHEN** the sidebar renders
- **THEN** the USAGE section shows the session's figures rather than a pre-ready placeholder

#### Scenario: A session with no recorded usage is not shown as zero

- **WHEN** the open session has no ledger rows
- **THEN** the section renders a muted absence rather than a zero figure

#### Scenario: A failed read degrades to unavailable

- **GIVEN** a usage read that fails
- **WHEN** the sidebar renders
- **THEN** the USAGE section shows an unavailable state and every other section renders normally

### Requirement: The profile and run detail dialogs report usage as a property, and the run's steps report their own

The data-profile details view and the run-detail dialog SHALL each carry the entity's recorded figures as one more property line, in the same `label value` vocabulary as the timings above it and in the LABELLED form — a full-width panel being read deliberately, unlike the rail's decorations. The run-detail dialog SHALL additionally carry the run's call count beside its figures, which is the only thing distinguishing a run whose provider reported nothing from a run that made no calls at all.

Each STEP listed in the run-detail dialog SHALL carry that step's own recorded figures, in the COMPACT form, matching what the rail's live run block shows while the run is in flight — a finished run reviewed here must read the same as it did while it was running, or the reader learns two layouts for one thing.

A step's figure SHALL join that row's other facts in the one separated sequence the row already reads in — the owning agent, the elapsed age, the retry count — on EVERY mount, and SHALL NOT be flushed to the row's trailing edge or given a line of its own.

Not flushed, because flushing aligns a comparable column only while the row's left side is stable, and it is not: a running step gains an age, a retried one a count, an expanded one its agent. The gap then breathes as the run progresses and the figure reads as detached from the step it belongs to — worst while the run is being watched live. Comparing steps against each other belongs to the surfaces built for it; this row reports ONE step's facts.

No line of its own either, and no narrow-rail exception. That exception existed, justified by a measurement that a trailing figure soft-wraps the rail's row — a measurement taken against short identifier-shaped labels. Real plan step labels are sentences, so the row wraps whether or not it carries a figure, and the separate line was not preventing a wrap: it was adding a third line to a row already taking two.

#### Scenario: A step's figure stays with the step's other facts

- **GIVEN** two steps whose labels differ in length, each carrying a figure
- **WHEN** the step list renders
- **THEN** each figure follows its own step's facts rather than aligning to a shared trailing column

#### Scenario: A wrapping label costs the same rows with a figure as without

- **GIVEN** a step whose label is long enough to wrap the rail's width
- **WHEN** it renders with a figure and without one
- **THEN** it occupies the same number of rows in both cases

The step figures SHALL be read once for the OPENED run rather than batched across every row the picker drew: a picker lists many runs and the reader opens one, so batching would query every listed run's steps to serve the one that gets picked. The read SHALL be handed to the dialog as data, keeping it pure and drivable offline by the design gallery.

A step the ledger has nothing for SHALL carry no figure — never a zeroed one — and SHALL still render its row. A failed usage read SHALL leave the dialog fully rendered without figures; a missing decoration SHALL never remove the record it decorates.

The steps' figures SHALL NOT be presented as summing to the run's own figure. A run spends tokens outside any step (planning, synthesis dispatch), so the step rows are a partial view of the run's total by construction.

#### Scenario: The profile's spend reads as one of its properties

- **WHEN** the data-profile details view opens on a profile whose calls were recorded
- **THEN** it carries a `usage` line in the labelled form, among the status and timing lines

#### Scenario: A run's steps each report their own spend

- **GIVEN** an opened run whose steps have recorded calls
- **WHEN** the run-detail dialog renders its step list
- **THEN** each step carries its own compact figure, beneath its own row

#### Scenario: A step the ledger has nothing for keeps its row

- **GIVEN** a run one of whose steps made no calls, and another whose calls reported no quantity
- **WHEN** the step list renders
- **THEN** both steps render without a figure, and neither shows a zero

### Requirement: Active-run step views carry each step's recorded usage

The active-run progress the store publishes SHALL carry, per step, that step's recorded figures, fetched inside the same generation-token guard as the step read it accompanies and keyed by the same run id.

The figure SHALL be threaded onto the published step view rather than looked up by the renderer, so the run block stays a pure renderer of what it is handed and remains drivable offline by the design gallery and by tests. A step whose calls reported nothing SHALL carry no figure rather than a zeroed one.

When no run is active, no step usage read SHALL run, preserving the idle-costs-nothing property this capability already holds for the step read itself.

#### Scenario: A running step shows what it has spent so far

- **GIVEN** a non-terminal run whose first step has recorded calls
- **WHEN** the progress entry is published
- **THEN** that step's view carries its figures

#### Scenario: Steps of other runs do not appear

- **GIVEN** two active runs with recorded step usage
- **WHEN** each run's progress is published
- **THEN** each step view carries only its own run's figures

#### Scenario: An idle rail issues no step usage read

- **GIVEN** no active run
- **WHEN** a refresh runs
- **THEN** no step usage query is issued

### Requirement: The usage figure refreshes on turn completion and at each poll tick

The USAGE section MUST read the usage again when the chat status leaves its busy state, at the completion of a turn. It MUST also read the usage one time at each tick of the poll that finds the server. It MUST NOT depend on the message count of the conversation.

The message count is not a signal of turn completion. The assistant message goes into the store when the turn STARTS, thus a read at that edge comes before the turn records its calls. The count also stops at the message cap of the store, and a memo on it then never fires again. The move of the chat status out of busy states the completion directly.

No second timer MUST exist. The section reads the count of the poll ticks, not the snapshots of the ledger. A tick writes the snapshots two times, and a tick whose ledger read a newer refresh superseded writes them zero times. The poll runs at its idle cadence when no work is active. Thus a turn of a different client shows at the next tick, at most 15 s later.

#### Scenario: A completed turn advances the figure

- **WHEN** a turn completes and its calls are recorded
- **THEN** the section's figures reflect them without any timer elapsing

#### Scenario: A long-running turn advances the figure before it ends

- **GIVEN** a turn that has been running long enough for the poll to tick
- **WHEN** the poll fires
- **THEN** the section reflects the calls recorded so far

#### Scenario: The figure keeps refreshing past the message cap

- **GIVEN** a conversation whose stored message count has reached its cap and stopped changing
- **WHEN** a further turn completes
- **THEN** the section's figures still advance

#### Scenario: An idle rail reads the usage once for each tick

- **GIVEN** no active run, no pending profile, and no turn in flight
- **WHEN** the idle poll ticks
- **THEN** the section reads the usage one time for that tick

#### Scenario: The turn of a different client shows in the figure

- **GIVEN** a different client that completes a turn on the open session
- **WHEN** the next tick of the poll finds the server
- **THEN** the section shows the calls of that turn

### Requirement: The sidebar shows the agent instances of the open thread

The rail MUST show an AGENTS section when the open thread has an agent instance. Each row MUST give the state glyph, the handle, the state word (`works`, `waits for answer`, or `idle`), and the generation. A thread with no instance MUST show no AGENTS section. The section MUST fold each idle agent whose last activity is more than a day older than the newest activity of the agents of the thread, and it MUST show the count of the folded agents. The picker of the agents MUST still list each agent.

Each tick of the poll MUST read the agent list of the open thread (`GET {T}/agents`) beside the row of the thread. An `item` event from an instance, and a change of a background call to an instance, MUST read the list again at once. Thus an ask shows before the next tick. A failed read MUST keep the list that the rail shows. A swap of the open thread MUST clear the list, and a read of the old thread MUST NOT write it.

#### Scenario: A planner that asks

- **GIVEN** an open conversation whose planner works
- **WHEN** the planner asks its question
- **THEN** the planner row shows `waits for answer` without the wait for the next tick

#### Scenario: An old idle planner folds

- **GIVEN** an open conversation with an idle planner-1 from three days ago, and a planner-2 that reported today
- **WHEN** the rail shows the AGENTS section
- **THEN** the section shows planner-2 and the line `+ 1 earlier`, and the picker lists both planners

### Requirement: The sidebar renders the runs from the ledger with graceful degradation

The sidebar MUST source its RUNS section from the harness ledger, through the run routes of the local server: the newest runs of the analysis, never mock fixtures. Before the runtime of the server is `ready`, the section MUST render a muted placeholder, and no request goes out. A read failure renders an unavailable state. None of these states can crash or block the sidebar. Every state distinguishes itself by glyph and tone from the design system.

The RUNS section MUST render **every active run**, not only the newest. An active (non-terminal) run MUST render its own run block directly under its run row: the progress meter, `done/total`, and the bounded step window (the narrow windowed mount, `maxSteps` capped). The block does not show the name or tag heading again, because the run row above is the heading. A terminal run MUST render as a plain one-line row, and the terminal rows stay capped as before. The run id of the row keys the block. Thus the progress of one run under the row of a different run is not representable. The rail scrolls, thus its length tracks live work rather than history.

Live work MUST NOT come from a windowed listing. The runs listing caps at the newest few rows, ordered by start time, and it drops the OLDEST running run first. That run is exactly the long analysis that these surfaces keep visible. Thus the set of active runs MUST come from a separate, uncapped read. The two reads merge, thus a run outside the listing window is still listed and still tracked. The uncapped read is bounded by live concurrency, not by history. Its failure MUST degrade to the view of the listing alone, and it removes no run that the listing sees.

Runs and steps MUST carry a name rather than an opaque id wherever a name exists. A run MUST take the title of its plan, from the persisted plan. The fallback is the workflow name, then the id tail. The stored workflow name is identical on every row, and it identifies nothing. A step MUST take its plan-assigned name, with its step id as the fallback, and it MUST show the agent that owns it.

The rendered state of a step MUST keep the distinctions that the ledger records. A skipped step MUST be distinguishable from one that waits to start. A blocked step MUST surface the recorded reason, and it does not read as an ordinary failure. A retried step MUST show the retry.

The RUNS rows keep compact relative ages. An absolute timestamp on every run row would exceed the usable width of the rail, and each row would wrap. The SESSION created time is absolute for the same durable-record reason, per the sidebar requirement of `tui-layout`.

#### Scenario: A long-running run outside the listing window stays observable

- **WHEN** a run is still active but older than the newest N runs the listing returns
- **THEN** it is still listed, still tracked for progress, and still announces when it terminates

#### Scenario: A failed active read never subtracts coverage

- **WHEN** the uncapped active read fails while the listing succeeds
- **THEN** the section renders exactly what the listing alone would have shown

#### Scenario: Sections degrade before the runtime is ready

- **WHEN** the sidebar renders while the runtime of the local server is still booting
- **THEN** the RUNS section shows a muted placeholder and no request for it goes out

#### Scenario: Real runs replace the mocks

- **WHEN** the analysis has runs in the ledger
- **THEN** the RUNS section lists the runs with their real status, name, and relative start time — and shows "no runs" when none exist

#### Scenario: Every active run shows its own progress

- **WHEN** two runs are active at once
- **THEN** each renders its own progress meter, `done/total`, and bounded step window under its own run row, with no repeated run name

#### Scenario: A finished run collapses to a row

- **WHEN** an active run reaches a terminal status
- **THEN** its block is replaced by a plain one-line row and the remaining active runs keep their blocks

#### Scenario: Runs and steps are named

- **WHEN** a run's plan carries a title and its steps carry names
- **THEN** the run row shows the plan title, and each step row shows its plan name and owning agent
- **AND** no row falls back to an id tail or a step slug while the name exists

#### Scenario: Blocked and skipped states stay distinct

- **WHEN** the step ledger holds a blocked step, a skipped step, and a pending step for a rendered run
- **THEN** the blocked step surfaces its recorded reason, and the skipped step is distinguishable from the pending one

### Requirement: Live subjects are the runs, then the background calls

The store SHALL expose the active runs and the background calls of the open thread that run as one
ordered set of subjects: the runs, then the calls. Run order within the set SHALL remain the
existing newest-first order. The set SHALL hold no data profile: the TUI hides the data profile.

The ordered set SHALL be derived from the published entries rather than written independently, so
it introduces no additional writer and no additional staleness rule.

#### Scenario: A call sorts behind a run

- **GIVEN** one run is active and one background call runs
- **WHEN** the subject set is read
- **THEN** the run precedes the call

#### Scenario: A running profile is not a subject

- **GIVEN** no run is active, no call runs, and the profile of the Local files source runs
- **WHEN** the subject set is read
- **THEN** the set is empty

#### Scenario: Runs keep their newest-first order

- **GIVEN** two runs are active
- **WHEN** the subject set is read
- **THEN** they appear in the same newest-first order the run entries are published in, ahead of any call

### Requirement: Sidebar data refreshes on lifecycle edges, source changes, and one poll of the local server

The live data of the sidebar MUST refresh at these edges:

- the runtime of the local server reaches `ready`
- the workspace analysis changes
- a chat turn completes
- a refresh of the Local files that this client asked for (each outcome pokes the store, see `tui-harness-chat`)
- a change of the Local files of this client (an add, a remove, or a refresh), because the server runs a pass after it

The sidebar MUST also keep one poll interval while an analysis is open. The interval MUST be 5 s while the last snapshot shows active work. Otherwise it MUST be 15 s. The stream of the open thread gives its turns, thus a turn on that thread gets no fast cadence. Active work is a source of the project in the state `staging` or with `workPending` (work that the server holds and does not show yet), or a non-terminal run. The interval MUST arm again only when the analysis or the cadence changes.

The local server sends no event when a run or a source changes. The idle poll is the bound on how late the sidebar shows a run that a different client started. The same bound holds for a pass that the server starts after a change of the Local files of a different client. Each tick also reads the shared state of `local-server`, "Polls take the place of the bus".

A refresh MUST claim a monotonic generation token at entry and check it again after each read. Thus only the newest refresh writes. That token makes a newer refresh *cancel* an older one, thus the **poll** MUST skip its tick while a refresh is in flight. The read of the analysis of a tick MUST also hold the in-flight guard until it settles, also when a different read of the tick fails. That read can search the disk for a missing anchor folder, thus a slow read must not start again at each tick. Without that skip, reads slower than the interval leave each tick superseded by the next, and the store never gets a write. An `unavailable` snapshot also keeps the fast cadence, thus a degraded server would get a read at each tick behind a frozen section.

A refresh at a lifecycle edge MUST NOT skip: it carries new information, and it must supersede.

For **each** non-terminal run in the new snapshot, the refresh MUST also read the detail of that run from the run route of the local server. That read runs inside the same generation-token guard. The detail gives the steps, the plan name of each step, and the usage of each step. The refresh MUST publish an active-run progress entry, keyed by the run id. The entry carries the run label, the done/total counts, and the view state of each step. Each step view carries its name, its agent, and the recorded blocked reason and attempt count.

A run that reaches a terminal status MUST lose its entry. When no run is active, no entry MUST be published, and no run detail MUST be read. A runs page MUST resolve each distinct plan at most one time.

The map from a step status to a view state MUST be defined one time in the sidebar-live module. The run-detail dialog and the run-activity panel MUST share it, thus no surface makes its own reading of a ledger status.

#### Scenario: A run launched from chat appears without user action

- **WHEN** the agent launches a run during a turn
- **THEN** the RUNS section shows the new run after the turn completes, and its status keeps updating while the run is active

#### Scenario: A run of a different client shows at the next tick

- **GIVEN** an idle sidebar
- **WHEN** a different client of the same server starts a run on the open analysis
- **THEN** the RUNS section shows the run at the next tick of the poll, at most 15 s later

#### Scenario: A pass shows without user action

- **WHEN** the pass of a chat open, or a deliberate refresh, stages the Local files
- **THEN** the sidebar shows the new state of the source and of its items without the user touching the sidebar

#### Scenario: An add keeps the poll fast until the pass ends

- **WHEN** this client adds an item, and the server queues the pass of the source
- **THEN** the sidebar reads the sources at once, `workPending` or `staging` of the source keeps the 5 s cadence, and the sidebar shows the state of the item when the pass ends

#### Scenario: Idle costs one slow tick

- **WHEN** no source of the project is staging, and every run is terminal
- **THEN** the poll ticks each 15 s, and no run detail is read

#### Scenario: A slow read degrades cadence, not liveness

- **WHEN** a refresh's reads take longer than the poll interval
- **THEN** the ticks between them are skipped, and they do not supersede the refresh in flight
- **AND** that refresh completes and writes its snapshots

#### Scenario: A recovering server self-heals

- **WHEN** the reads fail (an `unavailable` snapshot keeps the fast cadence) and then begin to succeed, while each read is slower than the interval
- **THEN** a refresh completes, and the sections leave the `unavailable` state

#### Scenario: Every active run publishes live progress

- **WHEN** two runs are non-terminal during a refresh
- **THEN** a progress entry is published for each, keyed by its run id, carrying its label, done/total, and per-step states

#### Scenario: Progress entry clears on completion

- **WHEN** an active run reaches a terminal status
- **THEN** the next refresh removes that run's progress entry, leaves other active runs' entries intact, and stops reading that run's detail

#### Scenario: Several runs of one plan on one page read the plan once

- **WHEN** two runs on one runs page share a plan
- **THEN** the local server resolves that plan's title once for the page and labels both runs from it

#### Scenario: Seeded pending steps render as queued

- **WHEN** the run detail returns `pending` (or `skipped`) steps for an active run
- **THEN** the progress entry shows them in the step window with the queued (hollow) view state and counts them in the `done/total` denominator

### Requirement: The sidebar shows the Local files of the project

The ANALYSIS section MUST show the Local files source of the project of the analysis, from the source view (`project-sources`): the state of the source (`staging` with its progress `{ done, total }`, or `ready`), the staged count and size, the size alert when `sizeAlert` is true, and the copy warning when the view gives `copyWarning`. Under it, the section MUST show one row for each item, with its entry, its kind, and its state from the last pass: `ready` with the counts of its last pass, `unreachable` with its reason, or `refused` with its rule. Each path and each entry MUST show with the display rule of `project-sources`. A project with no source MUST show a muted "no files" row. The section MUST show no data profile: no profile state, no profile figure, and no re-profile action. Each new block (the item row with its states, the size alert, and the copy warning) MUST be in the design gallery.

#### Scenario: The items of the project show with their states

- **GIVEN** a Local files source with the items `counts.csv` (ready), `y/counts.csv` (refused by the dot rule), and `raw` (unreachable, the disk is absent)
- **WHEN** the sidebar renders
- **THEN** the ANALYSIS section shows three item rows with those states, the rule, and the reason, and shows no profile state

#### Scenario: A copied file shows the warning

- **GIVEN** a source whose last pass report counts a copy
- **WHEN** the sidebar renders
- **THEN** the ANALYSIS section shows the copy warning of the source

#### Scenario: A large source shows the alert

- **GIVEN** a source whose view gives `sizeAlert: true`
- **WHEN** the sidebar renders
- **THEN** the ANALYSIS section shows the size alert on the source

### Requirement: The runs details open from the sidebar

The RUNS section SHALL open a details flow, both by mouse activation on the section and by a leader keybinding (documented in which-key). The flow SHALL be a picker → detail pair. Activating the RUNS section (click or keybind) SHALL
open a searchable runs picker — a `SelectDialog` over the analysis's runs fetched fresh at open
(newest-first, capped at 100; the cap SHALL be stated visibly when exactly 100 rows return, so
truncation is never silent). Picker rows SHALL show the run's short name, id tail, status, and
absolute started time. Selecting a run SHALL push a run-detail dialog OVER the picker (the picker
stays mounted beneath, so dismissing the detail returns to browsing). The run-detail dialog SHALL
show the run's metadata — status, absolute started/completed times, a duration via the shared
formatter (a still-running run shows elapsed time instead), and the error when failed — plus the
run's full step list (from the step ledger, fetched once at open) through the design system's run
block with no step window, including a failed-step state. Because a details view presents a durable, referenced record, its timestamps SHALL render as absolute local date-times. Both dialogs SHALL follow the dialog
subsystem's rules (host-owned escape, cancel wiring, inert showcase) and SHALL be gallery-showcased. No section and no key SHALL open a data profile view.

#### Scenario: Activating RUNS opens the searchable picker

- **WHEN** the user activates the RUNS section (click or keybind) on an analysis with runs
- **THEN** a `SelectDialog` lists the analysis's runs newest-first (fetched fresh, capped at 100) with short name, id tail, status, and absolute started time, filterable by typing

#### Scenario: Selecting a run opens its detail over the picker

- **WHEN** the user selects a run in the picker
- **THEN** a run-detail dialog opens showing status, absolute started/completed times, a duration (or elapsed for a running run), the error when failed, and the full step list with per-step state (done / running / failed / queued)
- **AND** dismissing the detail returns to the still-mounted picker

#### Scenario: The cap is visible, never silent

- **WHEN** the picker's fresh fetch returns exactly 100 runs
- **THEN** the picker states that only the newest 100 are listed

#### Scenario: Details views degrade pre-ready

- **WHEN** the runs flow is opened before the runtime is ready
- **THEN** it renders the same muted not-ready state instead of querying

#### Scenario: No key opens a data profile

- **WHEN** the user presses the leader key and then `d`
- **THEN** no data profile view opens, and which-key lists no data profile entry

### Requirement: Each run reports its own token usage

Each run row in the RUNS section SHALL carry the recorded figures of its run, in the COMPACT form: the figure decorates a row whose subject is the entity, so it must annotate without competing with the name it sits under. The figure SHALL join the facts its row already carries, separated in the same vocabulary — never on a line of its own. An entity whose calls reported nothing SHALL render a muted absence rather than a zero, and a failed usage read SHALL leave the row intact — a missing figure SHALL never remove the entity it decorates. The sidebar SHALL show no figure of a data profile.

#### Scenario: A run's spend reads beside its age

- **WHEN** a run row renders with recorded figures
- **THEN** the figure sits on that row after the run's age, separated in the row's own vocabulary, not on a line beneath it

#### Scenario: A run row carries its own figures

- **GIVEN** an analysis with two runs of differing consumption
- **WHEN** the RUNS section renders
- **THEN** each row carries its own run's figures

#### Scenario: A failed usage read leaves the entity rendered

- **GIVEN** a usage read that fails for a run
- **WHEN** the RUNS section renders
- **THEN** the run row still renders with its status and progress, without its figure
