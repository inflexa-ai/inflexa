## ADDED Requirements

### Requirement: Sidebar data refreshes on lifecycle edges, source changes, and one poll of the local server

The live data of the sidebar MUST refresh at these edges:

- the runtime of the local server reaches `ready`
- the workspace analysis changes
- a chat turn completes
- a profile drive that this client asked for changes the ledger state outside these edges (each outcome of a re-profile of a source pokes the store, see `tui-harness-chat`)
- a source change of this client (an attach, a detach, or a refresh), because the server runs a pass and can trigger the profile of the source after it

The sidebar MUST also keep one poll interval while an analysis is open. The interval MUST be 5 s while the last snapshot shows active work. Otherwise it MUST be 15 s. The stream of the open thread gives its turns, thus a turn on that thread gets no fast cadence. Active work is a pending or running profile of a source of the project, a source of the project in the state `staging` or with `workPending` (work that the server holds and the ledger does not show yet), or a non-terminal run. The interval MUST arm again only when the analysis or the cadence changes.

The local server sends no event when a run, a source, or a profile changes. The idle poll is the bound on how late the sidebar shows a run or a profile that a different client started. The same bound holds for a pass or a profile that the server starts after a source change of a different client. Each tick also reads the shared state of `local-server`, "Polls take the place of the bus".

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

#### Scenario: A profile drive's consequences appear without user action

- **WHEN** the pass of a chat open, or a deliberate refresh, triggers the profile of a source
- **THEN** the sidebar shows the new state of that source and of its profile without the user touching the sidebar

#### Scenario: A source change keeps the poll fast until the profile shows

- **WHEN** this client attaches a source, and the server holds the trigger of its profile behind its debounce
- **THEN** the sidebar reads the sources at once, `workPending` of the source keeps the 5 s cadence, and the sidebar shows the profile of the source when the ledger records it

#### Scenario: Idle costs one slow tick

- **WHEN** no profile of a source of the project is running, no source is staging, and every run is terminal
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

## MODIFIED Requirements

### Requirement: Profile and runs details open from the sidebar

The DATA PROFILE and RUNS sections SHALL each open a details flow, both by mouse activation on the
section and by a leader keybinding (documented in which-key). The DATA PROFILE section lists the
sources of the project, and each source has its own profile. Its flow SHALL be a picker → detail
pair: a picker over the sources of the project, and a details view of the one source that the
person selects. The details view SHALL read the view of one source (`GET /api/v1/projects/:projectId/sources/:sourceId`) and show the path of the source (with the display rule of `project-sources`), its state,
the report of its last pass, and the ledger truth of its profile: status, timestamps, error when
failed, the profile summary, and the per-file descriptions from the profile result. A project with
one source SHALL open the details view of that source with no picker. Because a details view presents a durable, referenced record
(not a live fixed-width readout), its timestamps SHALL render as absolute local date-times
(`toLocaleString()`, the system locale), NOT relative ages: the profile details SHALL show absolute
`started` and `completed` lines plus a `duration` line (completed − started, via the shared
duration formatter) — for failed profiles too (the ledger stamps `completedAt` on failure), and a
still-running profile SHALL show its live elapsed time instead of a duration. The sidebar rail
itself keeps compact relative ages (see the rail requirement) — the absolute/relative split follows
the project's durable-record vs live-readout rule in `CLAUDE.md`.

The details view of a source SHALL additionally offer the keybound re-profile action of that source
(per `tui-harness-chat`), discoverable via the dialog's footer hint, active only when a re-profile of
that source can start (runtime ready, the source is not `refused`, and its profile is not running).

The RUNS flow SHALL be a picker → detail pair. Activating the RUNS section (click or keybind) SHALL
open a searchable runs picker — a `SelectDialog` over the analysis's runs fetched fresh at open
(newest-first, capped at 100; the cap SHALL be stated visibly when exactly 100 rows return, so
truncation is never silent). Picker rows SHALL show the run's short name, id tail, status, and
absolute started time. Selecting a run SHALL push a run-detail dialog OVER the picker (the picker
stays mounted beneath, so dismissing the detail returns to browsing). The run-detail dialog SHALL
show the run's metadata — status, absolute started/completed times, a duration via the shared
formatter (a still-running run shows elapsed time instead), and the error when failed — plus the
run's full step list (from the step ledger, fetched once at open) through the design system's run
block with no step window, including a failed-step state. Both dialogs SHALL follow the dialog
subsystem's rules (host-owned escape, cancel wiring, inert showcase) and SHALL be gallery-showcased.

#### Scenario: Profile details show the ledger truth

- **GIVEN** a project with the sources `counts` and `meta`, each with a completed profile
- **WHEN** the user activates the DATA PROFILE section (click or keybind), and selects `counts` in the picker
- **THEN** a dialog shows the path and the state of `counts`, and the status, timestamps, summary, and per-file descriptions of its profile

#### Scenario: Profile timestamps are absolute with a duration

- **WHEN** the profile details view opens on a completed (or failed) profile
- **THEN** the `started` and `completed` lines show absolute local date-times and a `duration` line shows completed − started via the shared formatter

#### Scenario: A running profile shows live elapsed time

- **WHEN** the profile details view opens while the profile is still running
- **THEN** the view shows the absolute `started` time and the elapsed time since it, with no `completed`/`duration` lines

#### Scenario: Re-profile fires from the details dialog

- **WHEN** the user presses the re-profile key in the details dialog of a source with a completed profile
- **THEN** the re-profile of that source starts and the dialog closes — the notice and the DATA PROFILE section carry the live outcome (the dialog is a point-in-time snapshot and does not track the ledger while open)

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

- **WHEN** a details flow is opened before the runtime is ready
- **THEN** it renders the same muted not-ready state instead of querying

### Requirement: Live subjects are published in an order that never displaces a run

The store SHALL expose the active runs, the background calls of the open thread that run, and the
active profile as one ordered set of subjects: the runs, then the calls, then the profile. Run order
within the set SHALL remain the existing newest-first order.

Ordering by kind is a deliberate departure from the recency ordering used everywhere else in this
module, and the reason is provenance rather than recency: a profile is auto-triggered when a chat
opens on a changed source, so it can enter the set without the user having asked for anything. A
recency-ordered set would routinely place such a profile first and displace a run the user launched
deliberately on whichever surface reads the set's head as its default focus.

The ordered set SHALL be derived from the published entries rather than written independently, so
it introduces no additional writer and no additional staleness rule.

#### Scenario: A profile sorts behind a run

- **GIVEN** one run and one profile are active
- **WHEN** the subject set is read
- **THEN** the run precedes the profile

#### Scenario: A profile triggered after a run does not take the head

- **GIVEN** a run is active
- **WHEN** a profile is triggered afterwards and becomes active
- **THEN** the run remains at the head of the subject set

#### Scenario: A profile alone is the only subject

- **GIVEN** no run is active and a profile is running
- **WHEN** the subject set is read
- **THEN** it contains the profile as its only entry

#### Scenario: Runs keep their newest-first order

- **GIVEN** two runs are active
- **WHEN** the subject set is read
- **THEN** they appear in the same newest-first order the run entries are published in, ahead of any profile

### Requirement: The sidebar renders live ledger data with graceful degradation

The sidebar MUST source its DATA PROFILE and RUNS sections from the harness ledger, through the source and run routes of the local server. The data is the state of the profile of each source of the project of the analysis, from the source view (`project-sources`), and the newest runs of the analysis, never mock fixtures. Before the runtime of the server is `ready`, the sections MUST render a muted placeholder, and no request goes out. A source with no profile renders "not profiled". A read failure renders an unavailable state. None of these states can crash or block the sidebar. Every state distinguishes itself by glyph and tone from the design system.

The RUNS section MUST render **every active run**, not only the newest. An active (non-terminal) run MUST render its own run block directly under its run row: the progress meter, `done/total`, and the bounded step window (the narrow windowed mount, `maxSteps` capped). The block does not show the name or tag heading again, because the run row above is the heading. A terminal run MUST render as a plain one-line row, and the terminal rows stay capped as before. The run id of the row keys the block. Thus the progress of one run under the row of a different run is not representable. The rail scrolls, thus its length tracks live work rather than history.

Live work MUST NOT come from a windowed listing. The runs listing caps at the newest few rows, ordered by start time, and it drops the OLDEST running run first. That run is exactly the long analysis that these surfaces keep visible. Thus the set of active runs MUST come from a separate, uncapped read. The two reads merge, thus a run outside the listing window is still listed and still tracked. The uncapped read is bounded by live concurrency, not by history. Its failure MUST degrade to the view of the listing alone, and it removes no run that the listing sees.

Runs and steps MUST carry a name rather than an opaque id wherever a name exists. A run MUST take the title of its plan, from the persisted plan. The fallback is the workflow name, then the id tail. The stored workflow name is identical on every row, and it identifies nothing. A step MUST take its plan-assigned name, with its step id as the fallback, and it MUST show the agent that owns it.

The rendered state of a step MUST keep the distinctions that the ledger records. A skipped step MUST be distinguishable from one that waits to start. A blocked step MUST surface the recorded reason, and it does not read as an ordinary failure. A retried step MUST show the retry.

The completed-profile line MUST show the absolute completed time (`toLocaleString()`, matching the details dialog), not a relative age. A profile is a durable record, referenced long after it ran. A bare `8h` forces the reader to do date arithmetic that the absolute time answers directly. The RUNS rows keep compact relative ages. An absolute timestamp on every run row would exceed the usable width of the rail, and each row would wrap. The SESSION created time is absolute for the same durable-record reason, per the sidebar requirement of `tui-layout`.

#### Scenario: A long-running run outside the listing window stays observable

- **WHEN** a run is still active but older than the newest N runs the listing returns
- **THEN** it is still listed, still tracked for progress, and still announces when it terminates

#### Scenario: A failed active read never subtracts coverage

- **WHEN** the uncapped active read fails while the listing succeeds
- **THEN** the section renders exactly what the listing alone would have shown

#### Scenario: Sections degrade before the runtime is ready

- **WHEN** the sidebar renders while the runtime of the local server is still booting
- **THEN** the DATA PROFILE and RUNS sections show muted placeholders and no request for them goes out

#### Scenario: Profile states render truthfully

- **WHEN** the profile of a source of the project is absent, running, completed, or failed
- **THEN** the DATA PROFILE section shows the matching state for that source (not-profiled / profiling / completed with file count and the absolute completed time / failed with a one-line error)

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

### Requirement: The store publishes the data profile as live progress

The store MUST publish a live-progress entry for each **running** profile of a source of the project, beside the entries of each run that it already publishes. The entry MUST carry what a profile has: an identity, its start time, the workflow id that its ledger row records, and if the entry is stale. It MUST NOT carry completion counts or step views, because a profile has no steps. Its identity MUST be the id of its source. It MUST NOT carry a display name. Each profile is the same operation, thus the name is a constant of the render.

The refresh MUST stay the single writer. The profile entry MUST come from the profile row that the refresh already reads, inside the same generation-token guard as the run entries. Thus no second reader and no second staleness rule exist.

A `pending` profile MUST NOT be published. The ledger writes the start time of the profile only on the move into `running`, thus a pending row carries none. A pending profile has no workflow, thus it has no stream and nothing to report. `pending` means seeded and queued, and this entry describes work in flight.

This MUST NOT change the cadence of the poll, which counts a pending profile as active work. The cadence decides how often to look, not if there is something to show. A profile that reaches a terminal state MUST lose its entry at the next refresh.

The entry MUST NOT replace or change the entries of the runs that the RUNS section reads. The data of the rail does not change with this requirement.

#### Scenario: A running profile publishes an entry

- **WHEN** a refresh reads a profile row in the `running` state
- **THEN** a profile progress entry is published carrying its start time and recorded workflow id

#### Scenario: A pending profile publishes no entry

- **WHEN** a refresh reads a profile row in the `pending` state
- **THEN** no profile progress entry is published
- **AND** the poll stays at its fast cadence, because a pending profile is still active work

#### Scenario: A terminal profile's entry clears

- **WHEN** a profile reaches `completed` or `failed`
- **THEN** the next refresh removes its progress entry

#### Scenario: A profile with no recorded workflow id still publishes

- **WHEN** a refresh reads a running profile row whose workflow id is not yet recorded
- **THEN** an entry is published with no workflow id, rather than being withheld

#### Scenario: The rail's run data is unaffected

- **WHEN** a profile entry is published
- **THEN** the per-run progress entries the RUNS section reads are unchanged

### Requirement: The sidebar reports the open session's token usage

The sidebar SHALL render a USAGE section carrying the token figures recorded for the open SESSION — every call stamped with the open thread, INCLUDING the runs that session launched. It SHALL show input and output, and beneath input the cache-write and cache-read quantities as parts of it, per the `usage-figure-rendering` capability. It SHALL NOT render a combined total.

The section SHALL use the LABELLED form. Consumption is what this section is FOR — it is the only rail section whose entire subject is a number, and it is read deliberately rather than scanned — so it can afford the words and gains nothing from terseness. The compact form is reserved for the figures DECORATING the DATA PROFILE and RUNS rows, whose subject is the entity and where a labelled figure would crowd the name it annotates.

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
- **THEN** the profile's figures are absent from it, and the DATA PROFILE section carries them instead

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

### Requirement: The data profile and each run report their own token usage

The DATA PROFILE section SHALL carry the recorded figures of the profile of each source, from the model cost of its source view (`project-sources`), and each run row in the RUNS section SHALL carry that run's. Each SHALL use the COMPACT form: the figure decorates a row whose subject is the entity, so it must annotate without competing with the name it sits under.

The figure SHALL join the facts its row already carries, separated in the same vocabulary — never on a line of its own. It had one, justified by a measurement that appending ~13 cells soft-wraps a rail row; the row wraps regardless, because a plan title is a sentence and already spans two or three rail rows, so the separate line was adding a further one rather than preventing a wrap. Inline, a run's spend reads beside its age, which is where a reader looks for it.

The profile's figures have no other home: its calls carry no thread and belong to its source, so they appear in no session figure and in no usage of the analysis. Rendering them on the section that names the profile is what keeps recorded consumption from being invisible in the rail.

An entity whose calls reported nothing SHALL render a muted absence rather than a zero, and a failed usage read SHALL leave the section's other content intact — a missing figure SHALL never remove the entity it decorates.

#### Scenario: The profile's spend is visible where the profile is named

- **GIVEN** a completed profile of a source of the project, whose calls were recorded
- **WHEN** the sidebar renders
- **THEN** the DATA PROFILE section carries its figures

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

## REMOVED Requirements

### Requirement: Sidebar data refreshes on lifecycle edges and one poll of the local server

**Reason**: An analysis has no input change, and the profile belongs to each source of the project. Requirement "Sidebar data refreshes on lifecycle edges, source changes, and one poll of the local server" replaces it.

**Migration**: None.
