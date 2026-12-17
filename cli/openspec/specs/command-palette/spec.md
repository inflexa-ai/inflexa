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

### Requirement: Plan and run commands open the common detail pane

`plan.explore-steps` (`ctrl+g`) MUST open the latest plan in the common detail pane with layered step rows, open-step goals, template details when available, collapsed grounding/caveats, and direct plan approval (`Run plan` / `Open run`). `runs.show` (`<leader>r`) MUST open the analysis runs list in the detail pane.

#### Scenario: Opening plan steps from palette or chord

- **GIVEN** a transcript containing a plan card
- **WHEN** the user runs `plan.explore-steps` (`ctrl+g`)
- **THEN** the detail pane opens on that plan with steps grouped in topological layers

#### Scenario: Opening runs from palette or chord

- **GIVEN** a ready server runtime and an open analysis
- **WHEN** the user runs `runs.show` (`<leader>r`)
- **THEN** the detail pane opens on the analysis runs list

### Requirement: Usage breakdown command in palette

The command palette MUST expose a `view.usage` command that opens `UsageDialog` for the open analysis conversation, replacing the removed sidebar USAGE section.

#### Scenario: Opening usage from command palette

- **GIVEN** an open analysis
- **WHEN** the user runs `view.usage` from the command palette
- **THEN** `UsageDialog` opens for the active conversation
