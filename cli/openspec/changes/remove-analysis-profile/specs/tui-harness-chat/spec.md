# Spec Delta

## MODIFIED Requirements

### Requirement: The TUI shows the paused work of the open analysis

At the open of an analysis and at each poll tick, the TUI MUST read the paused work of the analysis. The sidebar MUST mark a paused run, and its detail dialog MUST give the cause. A palette command MUST list the paused work of the analysis in a select dialog, and it MUST resume the item that the user selects.

The stream of the open thread gives the frames of a paused turn, also of a turn that a recovery runs after a restart. Thus its `data-pause` frame docks the pause prompt.

#### Scenario: A paused run after a restart

- **GIVEN** a run whose step waits in `paused`, and a TUI that starts
- **WHEN** the TUI opens the analysis
- **THEN** the sidebar marks the run as paused, and the palette command lists it

#### Scenario: A paused turn after a restart

- **GIVEN** a turn of the open thread that waits in `paused`
- **WHEN** the TUI opens the thread
- **THEN** the stream gives the frames of the turn, and the TUI docks the pause prompt
