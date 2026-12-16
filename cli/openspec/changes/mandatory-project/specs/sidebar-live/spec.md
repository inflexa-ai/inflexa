## ADDED Requirements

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

## MODIFIED Requirements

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

## REMOVED Requirements

### Requirement: The sidebar renders live ledger data with graceful degradation

**Reason**: The TUI hides the data profile (a decision of the user). Requirement "The sidebar renders the runs from the ledger with graceful degradation" replaces it.

**Migration**: None.

### Requirement: Live subjects are published in an order that never displaces a run

**Reason**: The TUI hides the data profile (a decision of the user). Requirement "Live subjects are the runs, then the background calls" replaces it.

**Migration**: None.

### Requirement: Sidebar data refreshes on lifecycle edges and one poll of the local server

**Reason**: An analysis has no input change, and the profile belongs to each source of the project. Requirement "Sidebar data refreshes on lifecycle edges, source changes, and one poll of the local server" replaces it.

**Migration**: None.

### Requirement: Profile and runs details open from the sidebar

**Reason**: The TUI hides the data profile (a decision of the user). Requirement "The runs details open from the sidebar" replaces it.

**Migration**: None.

### Requirement: The store publishes the data profile as live progress

**Reason**: The TUI hides the data profile (a decision of the user), thus the store publishes no profile entry.

**Migration**: None.

### Requirement: The data profile and each run report their own token usage

**Reason**: The TUI hides the data profile (a decision of the user). Requirement "Each run reports its own token usage" keeps the figures of the runs.

**Migration**: None.
