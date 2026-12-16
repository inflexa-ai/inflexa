## MODIFIED Requirements

### Requirement: Toggleable four-section sidebar

`Sidebar` MUST render its sections in a fixed order: SESSION, ANALYSIS, RUNS. It MUST render no DATA PROFILE section: the TUI hides the data profile, the same as the graphical clients. It is a fixed-width, full-height column with a divider against the chat column. The order is the order of the work: the analysis and the Local files of its project feed the runs. The width MUST come from `size.railWidth` (the design-tokens layer), NOT an inline integer, and the rail is NOT mouse-resizable.

SESSION MUST show the short session id (`S·` + the first 4 hex of the id), the absolute created time of the session (`toLocaleString()`, the durable-record rendering), and the message count from live data. A click on the id chip MUST copy the full id, per `report-session-identity`. A report child MUST carry the context line, per the same capability.

ANALYSIS MUST show the analysis name and the name of its project. It MUST show the anchor path, with a ✓/⚠ badge from the `markerWritten` of the anchor. ANALYSIS MUST show the Local files of the project per the `sidebar-live` capability. RUNS MUST render live ledger data per the `sidebar-live` capability (states, refresh, details views, the active-run progress embed). The sidebar MUST NOT display mock fixtures, and it MUST NOT display values fabricated inline at the render site. The data of the sidebar MUST update when the open analysis or session changes (an in-place `openSession` swap).

The section stack of the rail MUST be vertically scrollable. When the sections outgrow the height of the rail, the rail scrolls, and it does not clip or squeeze a section. (The progress embed of the RUNS section makes the height variable.) The scroll container MUST NOT take focus on mount, because the rail is not a focus target and mouse-wheel scrolling suffices. It MUST introduce no scroll keybinding.

The ANALYSIS anchor-path line MUST render only when the terminal is below the breakpoint (`size.breakpointWide`). At or above it, the path moves to the status bar (see the status bar requirement). The ✓/⚠ badge then MUST join the ANALYSIS meta line (project). The badge reports anchor-marker health, not the path, and it never moves to the header.

Section headers MUST use vertical space responsively. A section whose value is one short string (the short id of SESSION, the name of ANALYSIS) MUST render `LABEL <flex gap> value` on one row. The condition is that the label, a gap, and the value fit the usable width of the rail. When they do not fit, the section MUST fall back to the stacked layout: the label above a full-width value line. Thus a long analysis name is never truncated, and it never wraps inside a right-hand cell. A row-list section (RUNS) keeps the stacked layout. The merge models a single plain value, not a styled composite. The fit decision counts cells (one character for each cell) against the rail width minus its padding and border.

#### Scenario: Sidebar renders live sections for an open analysis

- **WHEN** the sidebar renders for an open analysis
- **THEN** SESSION/ANALYSIS show live SQLite-backed data and RUNS shows live ledger-backed states per `sidebar-live` — nothing rendered is mock

#### Scenario: Sections render in pipeline order

- **WHEN** the sidebar renders
- **THEN** the sections appear top-to-bottom as SESSION, ANALYSIS, RUNS, and no DATA PROFILE section renders

#### Scenario: The session time is absolute

- **WHEN** the SESSION section renders for a session with a created time
- **THEN** the line shows the absolute local date-time, not a relative age

#### Scenario: Anchor badge reflects marker state

- **WHEN** the analysis's anchor has `markerWritten = false`
- **THEN** the ANALYSIS section shows the ⚠ badge rather than ✓

#### Scenario: Sidebar width comes from a token

- **WHEN** the sidebar is rendered
- **THEN** its column width is `size.railWidth`, not a raw integer literal

#### Scenario: Sidebar follows an in-place swap

- **WHEN** `openSession` swaps the analysis or session
- **THEN** every section re-renders from the new scope's data

#### Scenario: Overflowing rail scrolls instead of clipping

- **WHEN** the sections (for example RUNS with the active-run progress embed) outgrow the height of the rail
- **THEN** the rail scrolls vertically — no section is clipped or squeezed away — and the scroll container has not stolen focus from the chat

#### Scenario: Short value shares the label row

- **WHEN** a section's label, gap, and value fit the rail's usable width
- **THEN** they render on one row — label left, value pushed right by a flex gap — saving a vertical row

#### Scenario: Long value falls back to stacked

- **WHEN** an analysis name is too long to share the ANALYSIS label row
- **THEN** the section renders the stacked layout (label above the full-width name), never a name wrapped inside a right-hand cell

#### Scenario: Path yields to the header on wide terminals

- **WHEN** the terminal is at or above `size.breakpointWide` columns
- **THEN** the ANALYSIS section shows no path line, the ✓/⚠ badge joins the meta line, and the status bar carries the path
