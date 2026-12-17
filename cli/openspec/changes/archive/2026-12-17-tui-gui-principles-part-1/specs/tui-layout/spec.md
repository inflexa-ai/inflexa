# tui-layout delta

## ADDED Requirements

### Requirement: Common responsive detail pane with focus restoration

The chat shell MUST provide one keyboard-accessible detail pane for plans, runs, steps, and templates. At wide widths (`>= size.breakpointWide`) it opens beside chat replacing the right-side rail slot; at narrow widths it opens at full width while keeping chat mounted. Closing it restores focus to the widget that opened it.

#### Scenario: Detail pane opens beside chat on wide terminals and restores focus on close

- **GIVEN** a terminal of width 120 or greater with focus on the chat scroll pane
- **WHEN** a plan or run opens in the detail pane and the user closes it with `esc`
- **THEN** the detail pane renders beside chat while open, and focus returns to the scroll pane on close

#### Scenario: Detail pane opens at full width on narrow terminals

- **GIVEN** a terminal narrower than 120 columns
- **WHEN** a plan or run opens in the detail pane
- **THEN** the detail pane renders at full terminal width while the chat remains mounted

### Requirement: One-action reference into the composer draft

Pressing `@` on a selected object in the detail pane or clicking the reference action on a chat file card MUST append its reference to the composer draft without erasing unsent text and move focus to the composer.

#### Scenario: Adding a reference preserves unsent composer text

- **GIVEN** unsent text `"Check outliers in"` in the composer and a selected run or step in the detail pane
- **WHEN** the user presses `@`
- **THEN** the reference is appended after a space without erasing `"Check outliers in"` and focus moves to the composer

### Requirement: Focused analysis rail sidebar

The toggleable sidebar MUST show `ANALYSIS` (name, project, Local files, report-parent note when applicable), `ATTENTION` (hidden when empty; actionable items needing user input), `RUNS` (compact semantic rows opening the detail pane, without an embedded step list), and active `TRANSFERS`, `PACKAGES`, or `AGENTS` only when non-empty. It MUST NOT render `SESSION`, `USAGE`, `MODELS`, or data-profile sections.

#### Scenario: Analysis rail omits session, usage, models, and profile sections

- **WHEN** the sidebar renders for an open analysis
- **THEN** it shows `ANALYSIS` and `RUNS` (plus `ATTENTION`, `TRANSFERS`, `PACKAGES`, `AGENTS` only when populated) and never renders `SESSION`, `USAGE`, `MODELS`, or `PROFILE`

## REMOVED Requirements

### Requirement: Toggleable four-section sidebar

**Reason**: Replaced by "Focused analysis rail sidebar" after moving Usage and Models to the palette and removing the Session section.
