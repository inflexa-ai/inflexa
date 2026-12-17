# sidebar-live delta

## ADDED Requirements

### Requirement: Sidebar runs open the common detail pane

Clicking a run row in the sidebar `RUNS` section MUST open that run directly in the common detail pane. Clicking the `RUNS` section header MUST open the analysis runs list in the detail pane. Active runs in the rail MUST render compact summary rows without an embedded `RunBlock` step list.

#### Scenario: Clicking a run row opens that run in the detail pane

- **GIVEN** the sidebar renders a row for run `run-7`
- **WHEN** the user clicks that row
- **THEN** the detail pane opens on `run-7`

### Requirement: Live run detail view with step groups, step inspector, and recovery

The Run detail view MUST join `detail.plan.steps` and `detail.steps` by `stepId`, show semantic names and elapsed time, keep `Active` and `Failed & blocked` groups open and `Completed` collapsed by default, preserve step selection across live updates, inspect blocker/methods/files with logs and usage under disclosure (never step summaries), and provide direct `Resume`/`Hold`, `Answer`, `Cancel`, and draft `Diagnose / Retry in chat` recovery actions.

#### Scenario: Run detail joins plan and step rows and preserves selection on live refresh

- **GIVEN** a running run with planned steps `s1` (completed), `s2` (running), and `s3` (pending)
- **WHEN** the user selects `s2` in the Run detail view and a live update marks `s2` completed and `s3` running
- **THEN** `s2` remains the selected step and all three steps display their semantic names and updated states

#### Scenario: Run detail hides step summaries and keeps logs and usage under disclosure

- **GIVEN** a loaded run detail with step outputs, activity logs, and token usage
- **WHEN** the Run detail view opens on a selected step
- **THEN** the view shows status, blocker/error, methods, and files first, keeps logs and usage collapsed until toggled, and never renders a step summary

## REMOVED Requirements

### Requirement: The runs details open from the sidebar

**Reason**: Replaced by "Sidebar runs open the common detail pane".

### Requirement: The profile and run detail dialogs report usage as a property, and the run's steps report their own

**Reason**: Replaced by "Live run detail view with step groups, step inspector, and recovery".

### Requirement: The sidebar reports the open session's token usage

**Reason**: Token usage moved out of the sidebar to the command palette (`view.usage`).

### Requirement: The usage figure refreshes on turn completion and at each poll tick

**Reason**: Usage is read on demand when opening `UsageDialog` from the command palette rather than polled by the sidebar.
