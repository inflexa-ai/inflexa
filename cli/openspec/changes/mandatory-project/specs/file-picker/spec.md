## ADDED Requirements

### Requirement: Picker wiring into the analysis and source flows

The new-analysis flow SHALL open `FilePicker` seeded empty with `requireSelection` (items are user-driven — `createAnalysis` adds none by default, so the picker gathers them explicitly). The confirmed paths SHALL become items of the Local files source of the project that the analysis joins. The add-sources flow SHALL open the picker seeded with the canonical paths of the items of the Local files source of the project of the open analysis (clearing all is legitimate). The add-sources confirm SHALL apply the diff adds-first: one add request for the added paths (`POST /api/v1/projects/:projectId/sources`), which is all-or-nothing, and the removes of the unchecked items run ONLY when the add succeeded — a failed add batch must not still remove the unchecked items. A remove takes the item from the source of this project only, and the files of the person stay. After the confirm, the TUI SHALL read the sidebar again, per `tui-harness-chat`, so the sidebar shows the change without a reload.

#### Scenario: New analysis requires an explicit selection

- **WHEN** the user creates an analysis through the TUI flow
- **THEN** the picker opens with nothing pre-selected and refuses an empty confirm

#### Scenario: Add sources seeds the sources of the project

- **WHEN** the user opens add-sources on an analysis whose project has items
- **THEN** those items render pre-checked, and confirming a changed set adds and removes items accordingly, and the sidebar shows the new items

#### Scenario: A failed add batch leaves the items intact

- **WHEN** the user unchecks an item and adds a path that the server refuses (deleted between pick and confirm, or refused by the source rules)
- **THEN** nothing is removed and nothing is added — the items of the source are exactly what they were before the confirm

## MODIFIED Requirements

### Requirement: Directory listing semantics

The listing MUST come from the shared folder listing of the CLI. The folder list route of the local server uses the same listing.

The listing MUST read the current directory one time, with `withFileTypes` dirents. The sort MUST use the kind from that read: directories first, then each other entry. Each group MUST be in case-insensitive alphabetical order. A symlink entry MUST sort with the files, because the sort takes no `stat`.

A symlink whose target is a directory MUST still render with the trailing `/`, and it MUST open as a directory. A broken symlink degrades to a file row. The listing MUST canonicalize the cwd on descent.

The row value of a symlink entry MUST be its canonical (realpath) target. The selection space is canonical, because an item stores its canonical real path. An uncanonical row value would thus render an added item unchecked.

An unreadable directory MUST NOT crash the picker. The picker renders the error as the empty-state text, and the user ascends.

A synthetic `..` row MUST come first when the filter is empty. It MUST be hidden while a filter query is active. It MUST NOT be toggleable. It MUST render no selection gutter, even when the parent directory that it points at is in the selection.

#### Scenario: Dirs-first ordering

- **WHEN** a folder holds files and subfolders
- **THEN** subfolders list first, each group alphabetically (case-insensitive)

#### Scenario: A symlink to a folder sorts with the files and still opens

- **GIVEN** a folder that holds the subfolder `beta`, the files `alpha.txt` and `zeta.txt`, and a symlink `ext` to a folder
- **WHEN** the picker lists it
- **THEN** the rows are `beta/`, `alpha.txt`, `ext/`, and `zeta.txt`, in this order
- **AND** enter on `ext/` descends into the target folder

#### Scenario: Unreadable folder degrades

- **WHEN** the user descends into a directory that cannot be read
- **THEN** the picker shows the read error as the list's empty-state line and remains usable

#### Scenario: Dot-dot is navigation-only

- **WHEN** the user presses space on the `..` row
- **THEN** nothing is selected; enter on `..` ascends to the parent

#### Scenario: Symlink rows honor a canonical seed

- **WHEN** an added item is reachable in the listing only through a symlink entry
- **THEN** the symlink's row renders ● because its value is the canonical target the seed holds

#### Scenario: Dot-dot never looks selected

- **WHEN** the user toggles `./data` and descends into `./data/ml`
- **THEN** the `..` row (whose value is `./data`) renders a blank gutter, not ●

### Requirement: INSERT/NORMAL keyboard model

The picker SHALL run the app's INSERT/NORMAL pattern: INSERT (filter input focused) passes keys to the input, with ↑/↓ and ctrl+p/n still moving the cursor and esc blurring to NORMAL; NORMAL (input blurred, the mount default) enables space (toggle), enter (descend/confirm), `c` (confirm the batch regardless of the cursor row — enter is overloaded by row kind, so a listing whose every visible row is a directory would otherwise offer no confirm path), ← (ascend to the parent) / → (descend into the cursor directory), `i` (focus input), `a` (toggle hidden dot-entries), `s` (review current selection for quick deselection), `o` (reveal the cursor row's folder with the reveal of `artifact-open`, which runs nothing, also for a package folder such as `Tool.app` — a missing opener degrades to an error notice, never a crash), and esc (cancel). The multi-list's space binding SHALL be gated off while the input is focused so space types a space. The footer SHALL show the mode word, the NORMAL/INSERT key hints, and the selection count.

#### Scenario: Space is mode-dependent

- **WHEN** the user presses space in INSERT mode
- **THEN** a space character enters the filter; in NORMAL mode the cursor row toggles

#### Scenario: Review mode lists the selection

- **WHEN** the user presses `s` in NORMAL mode with a non-empty selection
- **THEN** a list of the selected paths (root-relative when under the root) opens for deselection, returning to browsing when dismissed or emptied

#### Scenario: Confirm from a directory-only listing

- **WHEN** every visible row is a directory (or `..`), the user has toggled entries, and presses `c`
- **THEN** the batch confirms — enter on the same cursor row would have descended instead

#### Scenario: Confirm with an empty filter result

- **WHEN** a filter matches nothing but the accumulated selection is non-empty and the user presses enter
- **THEN** the batch confirms (the multi list hands back its selection even with zero visible rows)

## REMOVED Requirements

### Requirement: Picker wiring into analysis flows

**Reason**: An analysis has no inputs, and `applyInputsDiff` and the input-change bus events go. Requirement "Picker wiring into the analysis and source flows" replaces it.

**Migration**: The add-inputs flow becomes the add-sources flow of the project.
