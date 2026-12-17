# command-palette Specification

## Purpose
The command palette of the TUI and the registry of commands behind it. The user opens the palette with its chord (Ctrl+K by default), finds a command with a fuzzy search, and runs it in place over the open chat. Each entry point runs a command through one dispatch verb, and each dialog opens on one overlay stack.

## Requirements

### Requirement: Declarative command registry

The system SHALL define commands in a flat array `commands: Command[]` in `src/tui/commands.tsx`, where adding a command is a single array entry. The `Command` type SHALL carry: a stable dotted `id` (`CommandId`), a `title`, an optional `description`, a `category` (`CommandCategory`, a string-literal union — never raw `string`), an optional display-only `keybind` hint, an optional `enabled(ws: Workspace): boolean` predicate, and a `run(ws: Workspace): void | Promise<void>` action. The `id` SHALL be decoupled from the `title` so a rename does not break dispatch. The `Command`/`CommandId`/`CommandCategory` registry types SHALL co-locate in `commands.tsx` (not `src/types/`), since they are neither persisted entities nor the event contract; the `Workspace` type they reference SHALL be imported from `src/tui/workspace.ts`.

#### Scenario: Adding a command is one entry

- **WHEN** a developer appends one `Command` entry to `commands`
- **THEN** it appears in the palette with no other code changes

#### Scenario: Contextual availability

- **WHEN** a command's `enabled(ws)` returns false for the current workspace
- **THEN** that command is hidden from the palette

#### Scenario: Category is a domain type

- **WHEN** code assigns a `category` value outside the `CommandCategory` union
- **THEN** TypeScript rejects it at compile time (not a raw `string`)

### Requirement: In-app command context

The system SHALL source every command's argument from the `WorkspaceContext` store (see the `workspace-context` capability) rather than rebuilding a per-call snapshot. The `Workspace` SHALL expose the live chat scope (`sessionId`, `workingDir`, current `analysis` or `null`, linked `project` or `null`) and the in-app capabilities: `openDialog(render)` / `closeDialog()` (the dialog stack), `openSession(sessionId, workingDir, analysis)` (in-place chat swap — keeping the scope correct when switching analyses), and `quit()` (clean `renderer.destroy()` then `shutdown`). `app.tsx` SHALL pass the same store proxy both to `runCommand` and to keybinding-triggered command actions, so a command always reads the currently-open chat. Commands SHALL act only through this surface and SHALL NOT write to stdout, since the alt-screen owns the terminal; status-line feedback SHALL go through the module-level `notify` (`src/tui/hooks/notice.ts`).

#### Scenario: Command reads live scope

- **WHEN** a command runs
- **THEN** `ws.analysis` / `ws.sessionId` / `ws.workingDir` / `ws.project` reflect the currently-open chat

#### Scenario: Feedback without stdout

- **WHEN** a command reports success or failure
- **THEN** it calls `notify(...)` (rendered in the TUI), never `console.log`

### Requirement: Single dispatch verb

The system SHALL route every command invocation through one verb `runCommand(cmd: Command, ws: Workspace): Promise<void>` that awaits the command's `run`. The palette SHALL dispatch the selected command through `runCommand`; future keybind or slash entry points SHALL reuse the same verb rather than calling `run` directly.

#### Scenario: Palette dispatches via the verb

- **WHEN** a command is selected in the palette
- **THEN** the palette calls `runCommand(cmd, ws)` with the workspace from `useWorkspace()`

#### Scenario: Async commands are awaited

- **WHEN** a command's `run` returns a promise
- **THEN** `runCommand` awaits it before resolving

### Requirement: Overlay dialog host with keyboard gating

`app.tsx` SHALL host a dialog stack rendered as a full-screen, absolutely-positioned overlay above the chat with `zIndex` 100 — a direct child of the root box, NOT a `<Portal>` (a Portal's wrapper box has no intrinsic size, so the `top/left/right/bottom=0` insets collapse it to the bottom of the layout). While the stack is non-empty (`dialogOpen()` is true), the chat screen's background `useKeyboard` handlers SHALL early-return so the top dialog owns the keyboard, and only the top dialog SHALL render. The in-flight chat abort (Ctrl+C while busy) SHALL remain active even with a dialog open, so a streaming response can still be cancelled. Pressing Esc SHALL pop the top dialog. Because `useKeyboard` is a global, focus-agnostic bus, gating SHALL be by the `dialogOpen()` signal — not by relying on `stopPropagation()` ordering between subscriptions.

#### Scenario: Modal owns the keyboard

- **WHEN** a dialog is open and the user types
- **THEN** the chat textarea and background shortcuts (other than the in-flight Ctrl+C abort) do not act on those keys

#### Scenario: Esc closes the top dialog

- **WHEN** Esc is pressed with a dialog open
- **THEN** the top dialog is popped and focus returns to the chat input

#### Scenario: Overlay floats above the chat

- **WHEN** a dialog is open
- **THEN** it renders over the chat via an absolutely-positioned overlay box (a direct child of the root box, `zIndex` 100), not inline in the chat layout

#### Scenario: Streaming abort still works with a dialog open

- **WHEN** a response is streaming and the user presses Ctrl+C while a dialog is open
- **THEN** the in-flight request is aborted

### Requirement: Command palette invocation and navigation

The chat TUI SHALL open the command palette on **Ctrl+K**, calling `key.preventDefault()` so the textarea does not also consume the key. The palette SHALL render a focused single-line search `<input>`, a grouped, scrollable result list (`<scrollbox>`) with the highlighted row scrolled into view, and a per-row keybind hint when a command declares one. The invocation hint and the per-row keybind hints SHALL be rendered through the central keymap (`src/tui/keymap.ts`) as platform-neutral, lowercase labels (e.g. `ctrl+k`, `ctrl+c`); the bound chord (Ctrl+K) SHALL be unchanged. Navigation SHALL be Up/Down (and Ctrl+P / Ctrl+N); Enter SHALL dispatch the highlighted command through `runCommand` and close the palette; Esc SHALL close it without acting.

#### Scenario: Open with Ctrl+K

- **WHEN** Ctrl+K is pressed in the chat
- **THEN** the palette opens with the search input focused and the textarea does not receive a `k` character

#### Scenario: Filter and run

- **WHEN** the user types a query and presses Enter
- **THEN** the highlighted matching command runs via `runCommand` and the palette closes

#### Scenario: Cancel

- **WHEN** Esc is pressed in the palette
- **THEN** the palette closes and no command runs

#### Scenario: Keybind hints come from the keymap

- **WHEN** a command declares a keybind hint and the palette renders its row
- **THEN** the hint shows the platform-neutral lowercase label (e.g. `ctrl+c`) resolved from the central keymap

### Requirement: Inline fuzzy ranking without new dependencies

Palette filtering SHALL use a small subsequence scorer — the shared `subsequenceScore` in `src/lib/fuzzy.ts` — that ranks `title` matches above `category` matches; an empty query SHALL list all enabled commands grouped by category. The feature SHALL add no new dependencies — neither a fuzzy-search library nor `@opentui/keymap`.

#### Scenario: Subsequence match ranks by title

- **WHEN** the query is a subsequence of a command's title
- **THEN** that command appears, ranked above commands matched only on category

#### Scenario: Empty query lists all grouped

- **WHEN** the query is empty
- **THEN** every enabled command is shown, grouped by category

### Requirement: Phase-1 commands run in-app over shared cores

The palette SHALL ship the command set that needs no chat swap: Settings (embed the existing config screen as a dialog), Change theme (apply `setTheme` and persist via `writeConfig`), Open output folder (ask the local server to make sure that the output folder of the current analysis exists, then reveal the path that the server gives with the reveal of `artifact-open`, which on Windows and WSL only shows the path — the route that `inflexa open` uses), Show status (render the context description that the resolve route of the server gives for the chat's working directory, in a results dialog), List analyses (render the analyses that the server lists, in a results dialog), New project (a prompt dialog that makes the project through the server, with `Str256` validation at the boundary), and Quit (`ctx.quit()`). These commands SHALL reach the state of the analyses through the same routes of the local server that the matching text commands use, never through the database or a module that holds state, and SHALL surface results via dialogs or `ctx.notify`, never stdout.

#### Scenario: Open output folder reuses the core

- **WHEN** "Open output folder" runs with an analysis open
- **THEN** the server makes sure that the folder exists and gives its path, the TUI reveals that path, and a notice names it — the same route that the `inflexa open` command uses

#### Scenario: Read-only result renders in a dialog

- **WHEN** "List analyses" runs
- **THEN** the analyses that the server lists render in a dialog, not to stdout

#### Scenario: New project over the shared core

- **WHEN** "New project" is submitted with a valid name
- **THEN** the server makes the project and the outcome is shown via `ctx.notify`

#### Scenario: Open output folder disabled without an analysis

- **WHEN** no analysis is open in the chat
- **THEN** "Open output folder" is not offered (its `enabled` returns false)

#### Scenario: Empty results render an empty state

- **WHEN** "List analyses" runs and there are no analyses
- **THEN** the results dialog shows an empty-state message, not a blank list

### Requirement: In-place session-switching commands

Building on the reactive chat screen (see the `chat-wiring` capability), the palette SHALL provide Switch analysis, Switch session, New analysis, and New session commands that swap the open chat in place via `ctx.openSession(threadId, workingDir, analysis)` without relaunching the process. Switch analysis SHALL present a picker over the analyses that the local server lists. Switch session SHALL present a picker over the live conversation threads that the server lists for the analysis with the `conversation` type, most-recently-active first, and SHALL be offered only when an analysis is open and the boot state is `ready` (the server reads thread metadata from Postgres, which has no pre-`ready` source). The narrowing to the `conversation` type keeps one population in this picker; a report child reaches the user through the report-session navigation instead. New analysis SHALL prompt for a name, make the analysis through the server, and open it (a deliberate action, so minting its anchor marker is allowed); opening it resolves no existing thread, so a fresh thread id is minted and the row is created by the first turn. New session SHALL mint a fresh thread id inline and swap the open chat onto it in place — no row is written until the first turn creates it, typed `conversation` by the harness default with its title seeded from the message — and SHALL be offered under the same gate as Switch session; a dispatch by id while the boot state is not `ready` SHALL raise a notice (warn on `failed`, an in-progress notice otherwise) and leave the scope unchanged. The Switch session picker SHALL carry a pinned "Start a new session" row that stays present under any filter query and when the analysis has no listed threads; selecting it SHALL act exactly as New session. A New session invoked during a streaming turn SHALL behave as any same-analysis session swap: the reactive chat reset on the `sessionId` change aborts the in-flight turn. Any picker over an empty set SHALL show an empty-state message rather than a blank list.

#### Scenario: Switch analysis in place

- **WHEN** the user picks a different analysis from the palette
- **THEN** the chat swaps to that analysis's most-recent live thread (or an empty chat when it has none) without a process restart

#### Scenario: Switch session lists pg threads

- **WHEN** the user opens "Switch session" with the runtime `ready`
- **THEN** the picker lists the analysis's live conversation threads that the server reads from the thread store, most-recently-active first

#### Scenario: The switch picker holds no report session

- **WHEN** the analysis holds a report child and the user opens "Switch session"
- **THEN** the picker lists no report session, because the listing narrows to the conversation type

#### Scenario: New analysis from the palette

- **WHEN** "New analysis" is submitted with a name
- **THEN** a new analysis is created and opened in place, with no thread row until the first message

#### Scenario: New session from the palette

- **WHEN** "New session" runs with an analysis open and the runtime `ready`
- **THEN** the chat swaps in place onto a freshly minted thread id under the same analysis, no row exists until the first message, and the sidebar shows the fresh-conversation placeholder

#### Scenario: New session cannot produce a non-conversation thread

- **WHEN** the first message is sent on a thread id minted by "New session"
- **THEN** the harness creates the row with its default `conversation` type, because no call on this path accepts a thread type — a construction property the `openSession` signature and the chat request enforce at compile time, carrying no runtime check for a test to cover

#### Scenario: The switch picker offers creation

- **WHEN** the user opens "Switch session", including when the analysis has no listed threads or the filter query matches nothing
- **THEN** a pinned "Start a new session" row is present, and selecting it swaps the chat onto a fresh mint

#### Scenario: Switch session requires an analysis and a ready runtime

- **WHEN** no analysis is open in the chat, or the boot state is not `ready`
- **THEN** "Switch session" and "New session" are not offered (their `enabled` returns false)

#### Scenario: New session dispatched by id before ready

- **WHEN** "New session" is dispatched by id — a path that skips `enabled`, live for tests today and for any future chord or keybind remap — while the boot state is not `ready`
- **THEN** a notice speaks the refusal (warn on `failed`, "still booting" otherwise) and the open scope is unchanged

#### Scenario: Empty picker shows an empty state

- **WHEN** "Switch analysis" runs and there are no other analyses
- **THEN** the picker shows an empty-state message rather than a blank list

### Requirement: Verify provenance command in palette

The system SHALL add a "Verify provenance (internal)" entry to the command palette with `id: "prov.verify"`, `category: "Analysis"`, enabled when `ctx.analysis !== null`. The action SHALL ask the local server to verify the provenance chain of the analysis, format the result with the provenance kernel, which it loads lazily, and display it via `notify`. A request that fails SHALL raise an error notice.

#### Scenario: Verify command appears when analysis is open

- **WHEN** the command palette is opened with an analysis active
- **THEN** "Verify provenance (internal)" is listed in the Analysis category

#### Scenario: Verify command is hidden without an analysis

- **WHEN** the command palette is opened with no analysis active
- **THEN** "Verify provenance (internal)" does not appear

#### Scenario: Verify result is shown as a notice

- **WHEN** the user selects "Verify provenance (internal)"
- **THEN** a notice is displayed: info for valid/unsigned/empty, warn for no-key, error for tampered

#### Scenario: A failed request gives an error notice

- **WHEN** the user selects "Verify provenance (internal)" and the request to the server fails
- **THEN** an error notice says that the provenance data could not be read

### Requirement: Explore plan steps command

The palette SHALL offer an "Explore plan steps…" command that opens a `SelectDialog` over the steps
of the most recent plan card in the transcript and, on selection, opens a step-detail dialog. The
command SHALL be a single `Command` registry entry with a stable dotted id (remappable via
`config.keybinds`), and its `enabled(ctx)` predicate SHALL return false when the transcript holds no
plan card, so an empty selection is unreachable. The picker rows SHALL show each step's `id`, `name`,
and `agent`; the step-detail dialog SHALL render the step's `question`, `acceptance_criteria`,
`constraints`, `caveats`, `resources`, `agent`, and `depends_on` from the primitive fields the
plan-card part already carries — no harness round-trip. Both dialogs SHALL act only through the
`CommandContext` surface (`openDialog`/`closeDialog`) and SHALL NOT write to stdout.

For a grounded step, the step-detail dialog MUST also show the grounding of the step. The grounding gives the status, the knowledge release, the template, and the reason of the planner. It also gives the rules with their strength and their title, the settings with their sources, and the sources of the rules. The dialog MUST list at most `MAX_GROUNDING_ITEMS` rules and sources, with a count of the rest. A rule with no claim view MUST show its claim id. A step with no grounding MUST show no grounding section.

The dialog MUST list each departure of a grounded step from its rules, after the settings. A departure gives its rule, its setting, the value of the plan, and the reason. A departure that does not apply its setting MUST show `not applied` in place of the value. A step with no departure MUST show no departure section.

#### Scenario: The command lists the latest plan's steps

- **WHEN** the transcript contains a plan card and the user runs "Explore plan steps…"
- **THEN** a `SelectDialog` lists that plan's steps by `id`, `name`, and `agent`

#### Scenario: Selecting a step opens its detail

- **WHEN** the user selects a step from the picker
- **THEN** a step-detail dialog shows that step's `question`, `acceptance_criteria`, `constraints`, `caveats`, `resources`, `agent`, and `depends_on`

#### Scenario: The command is hidden without a plan

- **WHEN** the transcript contains no plan card
- **THEN** "Explore plan steps…" is disabled and does not appear in the palette

#### Scenario: A grounded step shows its grounding

- **GIVEN** a plan card whose step cites `R-0028@d560`, and whose claim views hold the title and a DOI of that claim
- **WHEN** the user opens the step-detail dialog of that step
- **THEN** the dialog shows the status, the knowledge release, the template, and the reason
- **AND** the dialog shows `R-0028@d560` with its strength and its title, and the DOI in the sources

#### Scenario: A grounded step shows its departures

- **GIVEN** a plan card whose step departs from `R-0001@e7d0` with `n_top_genes_pca = 364`
- **WHEN** the user opens the step-detail dialog of that step
- **THEN** the dialog lists the departure with `R-0001@e7d0`, `n_top_genes_pca`, the value 364, and the reason

### Requirement: Show runs command

The palette SHALL offer a "Show runs" command that opens the searchable runs picker defined by
`sidebar-live`'s picker → detail flow: a `SelectDialog` over the analysis's runs fetched fresh at
open (newest-first, capped at 100 with the cap stated when reached), whose selection pushes the
run-detail dialog over the still-mounted picker. The command SHALL be a single `Command` registry
entry with a stable dotted id (remappable via `config.keybinds`), and its `enabled(ctx)` predicate
SHALL gate on the harness runtime being ready (the fetch needs the booted pool). The RUNS sidebar
section's mouse activation and its existing leader chord SHALL route through the same open path as
the command, so all three entry points show one identical picker. The dialogs SHALL act only
through the command/dialog surface (`openDialog`/`closeDialog`/dialog host) and SHALL NOT write to
stdout.

#### Scenario: The command opens the runs picker

- **WHEN** the runtime is ready and the user runs "Show runs" from the palette
- **THEN** the searchable runs picker opens listing the analysis's runs newest-first

#### Scenario: All entry points share one picker

- **WHEN** the user opens runs via the palette command, the RUNS section click, or the leader chord
- **THEN** the same picker (same fetch, rows, and selection behavior) appears in each case

#### Scenario: The command is disabled before the runtime is ready

- **WHEN** the harness runtime has not reached ready
- **THEN** "Show runs" is disabled in the palette and no ledger query fires

### Requirement: The Switch analysis picker carries each analysis's recorded total

The Switch analysis picker's rows SHALL each carry that analysis's total recorded token figures, in the shared notation, alongside the identity the row already shows.

This is the one aggregate the interface keeps. Every other surface reports the entity it names or the open working context; the picker is where analyses are compared, which is the only question a whole-analysis total answers. Placing it here is also what lets the chat rail hold no summed figure at all, so a rail section can never be read as a total whose parts fail to add up.

The totals SHALL be read in ONE query over the listed analyses rather than one query per row, and SHALL come from the CLI's own local ledger, so the picker opens with the harness runtime stopped exactly as it does today.

An analysis with no recorded usage SHALL render its row without a figure rather than with a zero, and a failed usage read SHALL leave every row rendered and selectable without figures — a picker that cannot switch analyses because a bookkeeping read failed is a worse outcome than a picker with no figures.

#### Scenario: Analyses are comparable by what they cost

- **GIVEN** several analyses of differing recorded consumption
- **WHEN** the Switch analysis picker opens
- **THEN** each row carries its own analysis's totals

#### Scenario: The picker opens with the runtime stopped

- **GIVEN** recorded usage and no running harness runtime
- **WHEN** the picker opens
- **THEN** the rows render with their figures

#### Scenario: An analysis with no usage shows no figure

- **GIVEN** an analysis with no ledger rows
- **WHEN** the picker renders it
- **THEN** its row carries no figure rather than a zero

#### Scenario: A failed usage read still lets the user switch

- **GIVEN** a usage read that fails
- **WHEN** the picker opens
- **THEN** every analysis is listed and selectable, without figures

### Requirement: The delete-session command offers to remove the page files it orphans

The delete-session command MUST offer to remove the page files that its erase orphans. It erases a thread and every descendant of it. A report session owns a page directory on disk, named by its thread id. That id is gone after the erase, thus no surface can name the directory again.

The flow MUST ask in the same ritual as the name confirmation. Thus the user answers once, and nothing runs before that.

The flow MUST ask on every delete, and it MUST test no directory first. The delete is irreversible, thus the user meets one ritual and never two shapes of it. A subtree with no page on disk answers a question about nothing, and that costs one keystroke.

The two answers MUST be "remove" and "keep". Nothing archives a page, thus the two-way choice of the analysis delete does not carry here.

The erase and the removal MUST be one request to the local server, which carries the answer. The server MUST remove the pages only after the erase succeeds. The flow MUST unbind the scope after that request and before the landing. The landing is a server round trip, and a bound scope that names an erased thread across it lets a turn mint the row back.

One notice MUST report both the erase and the fate of the files, in place of the success line that the flow raises today. Two notices for one action are two claims about one event.

A refused erase and a failed erase each leave every file, because the rows that name those pages survive.

The set of directories MUST come from the ids that the purge gives back. A listing before the erase and the erase itself are two operations. A spawn between them makes a child that the erase removes and the listing never saw.

The server MUST name each directory through the helper that the harness exports. It MUST spell no directory name of its own, because the layout of a workspace belongs to the harness.

The removal MUST be best-effort. The rows are gone when it runs, thus a directory that survives MUST NOT read as a failed delete. An absent directory MUST NOT read as a failure either. The outcome notice MUST name what stayed.

A workspace root that does not resolve MUST remove nothing, and the notice MUST tell its two causes apart. A tree that was never written holds no page, thus the notice MUST report that no page remains. A tree that the server cannot locate can hold one, thus the notice MUST warn and MUST give that cause. One line for both would send the user to the anchor for a page that never existed.

The flow MUST keep the gate that it has on a running chat turn of this client. A render of a page runs inside a turn, thus that one gate covers a delete that would race a write into the same directory.

#### Scenario: A delete with a report child asks about the files

- **GIVEN** an open conversation with one report session that rendered its page
- **WHEN** the user runs the delete-session command and confirms the name
- **THEN** the flow asks whether to remove the page files before it erases anything

#### Scenario: A delete with no page on disk asks the same question

- **GIVEN** an open conversation with no report child
- **WHEN** the user runs the delete-session command and confirms the name
- **THEN** the flow asks the same file question, and the removal that follows finds nothing and reports no failure

#### Scenario: The answer reaches every erased session

- **GIVEN** an open conversation with two report sessions, each with a page on disk
- **WHEN** the user confirms the delete and accepts the removal
- **THEN** both page directories are gone

#### Scenario: A delete from inside a report session removes its own page

- **GIVEN** the user opened a report session and reads its page
- **WHEN** the user runs the delete-session command, confirms the name, and accepts the removal
- **THEN** that one thread is erased, its page directory is gone, and the parent conversation is unchanged

#### Scenario: A declined removal keeps each file

- **WHEN** the user confirms the delete and declines the removal
- **THEN** the rows are erased, and each page directory stays on disk

#### Scenario: A failed erase leaves each file

- **GIVEN** a delete that the store refuses
- **WHEN** the failure is observed
- **THEN** no page directory is removed, and the notice reports the failed delete

#### Scenario: A directory that resists removal does not fail the delete

- **GIVEN** a confirmed delete whose rows are erased
- **WHEN** one page directory cannot be removed
- **THEN** the delete reports its success, and the notice names the directory that stayed

#### Scenario: An analysis with no workspace tree reports that no page remains

- **GIVEN** an analysis that ran nothing, thus it has no workspace tree on disk
- **WHEN** the user confirms the delete and accepts the removal
- **THEN** the notice reports that no report page remains, and it raises no warning

#### Scenario: A workspace that the host cannot locate warns

- **GIVEN** an analysis whose workspace tree the server cannot locate
- **WHEN** the user confirms the delete and accepts the removal
- **THEN** the notice warns that the pages stayed, and it gives that cause

### Requirement: The Switch analysis picker groups its rows by anchor

The picker MUST group its rows on the anchor id of the analysis, and MUST title each
group with the anchor folder. The path MUST render in its contracted form, through
`contractHome`.

The group key MUST be the anchor id, and never the path. Two live anchors can hold one
cached path: a user deletes a `.inflexa/id` marker and makes a new one in that folder.
Keyed on the path the two groups merge, and a dead anchor's analyses mix with the current
ones.

The anchor paths MUST come from ONE `listAnchors()` query over the local database, and
never one query for each drawn row. This matches the batched read of the token totals,
and it keeps the picker open with the harness runtime stopped.

The read MUST use the cached path directly, with no reconciliation, because the picker is
a read-only display. An anchor that the database no longer holds MUST degrade to the
wording that the provenance surface uses for an unknown folder.

Group order MUST be the first appearance in ranked order. `listRecentAnalyses` is already
sorted by recency. Thus a group carries the position of its newest analysis.

#### Scenario: Two analyses of one name are distinguishable

- **GIVEN** two analyses that carry the name `A1` in two different folders
- **WHEN** the Switch analysis picker opens
- **THEN** each row renders under the header of its own anchor folder

#### Scenario: The folder is searchable

- **WHEN** the user types part of an anchor folder into the filter
- **THEN** the analyses of that folder survive the filter, and the header stays above them

#### Scenario: One query reads every anchor

- **WHEN** the picker opens over 20 analyses
- **THEN** exactly one `listAnchors()` query runs, and no query runs for each row

#### Scenario: A missing anchor degrades

- **GIVEN** an analysis whose anchor row is gone from the database
- **WHEN** the picker opens
- **THEN** its group header reports an unknown folder, and the row stays selectable

### Requirement: The Switch analysis picker renders an absolute local date

Each row MUST carry the creation date of its analysis as an absolute local time, through
the native `toLocaleString`. A row MUST NOT carry a relative age.

The row MUST use the compact form of that call, with a short date style and a short time
style. The picker is a record listing, thus the time rule puts it on the absolute side.

The picker MUST carry a cursor detail line with the analysis id, the slug, and the full
creation date. This line is the one place that gives an unambiguous handle for the row.

#### Scenario: The row shows a date, not an age

- **WHEN** the picker renders an analysis created on 24 July 2026
- **THEN** the row shows that local date and time, and never a text such as `12d`

#### Scenario: The cursor row gives its id

- **WHEN** the cursor moves to an analysis row
- **THEN** the detail line shows that analysis's id, its slug, and its full creation date

### Requirement: The Switch analysis picker copies the analysis id

The picker MUST bind `ctrl+y` to copy the analysis id of the cursor row to the clipboard.
The copy MUST go through the shared `writeClipboard`, which emits an OSC 52 escape AND
runs the native tool. Thus the copy reaches a terminal over SSH and a graphical clipboard.

The picker MUST report the copy with a notice, as the chat surface does.

The chord MUST carry the control key, and MUST NOT be a bare printable key. The filter
input of this picker holds the focus for the whole life of the dialog, because a
single-mode dialog has no NORMAL state. Thus a bare key would enter the filter as text.

The binding MUST declare a description and a group. The WhichKey overlay reads those, thus
the key is discoverable without a footer of its own.

#### Scenario: The id reaches the clipboard

- **WHEN** the cursor is on an analysis row and the user pushes `ctrl+y`
- **THEN** that analysis's id is written to the clipboard and a notice reports the copy

#### Scenario: The filter still receives a typed `y`

- **WHEN** the filter input holds the focus and the user types `y`
- **THEN** the character enters the filter, and no copy happens
