# command-palette delta

## ADDED Requirements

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

## REMOVED Requirements

### Requirement: In-place session-switching commands

**Reason**: One continuous chat per analysis replaces multi-session creation, switching, renaming, removal, restoration, and deletion. Report session navigation and `session.copy-id` remain.

### Requirement: The delete-session command offers to remove the page files it orphans

**Reason**: Multi-session deletion (`session.purge`) is removed with one chat per analysis.

### Requirement: Explore plan steps command

**Reason**: Replaced by "Plan and run commands open the common detail pane".

### Requirement: Show runs command

**Reason**: Replaced by "Plan and run commands open the common detail pane".
