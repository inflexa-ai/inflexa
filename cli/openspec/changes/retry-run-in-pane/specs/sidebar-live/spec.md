# sidebar-live Specification

## MODIFIED Requirements

### Requirement: Live run detail view with step groups, step inspector, and recovery

The Run detail view MUST join `detail.plan.steps` and `detail.steps` by `stepId`, show semantic names and elapsed time, keep `Active` and `Failed & blocked` groups open and `Completed` collapsed by default, preserve step selection across live updates, inspect blocker/methods/files with logs and usage under disclosure (never step summaries), and provide direct `Resume`/`Hold`, `Answer`, `Cancel`, and `Retry`, and draft `Diagnose in chat` recovery actions.

#### Scenario: Run detail joins plan and step rows and preserves selection on live refresh

- **GIVEN** a running run with planned steps `s1` (completed), `s2` (running), and `s3` (pending)
- **WHEN** the user selects `s2` in the Run detail view and a live update marks `s2` completed and `s3` running
- **THEN** `s2` remains the selected step and all three steps display their semantic names and updated states

#### Scenario: Run detail hides step summaries and keeps logs and usage under disclosure

- **GIVEN** a loaded run detail with step outputs, activity logs, and token usage
- **WHEN** the Run detail view opens on a selected step
- **THEN** the view shows status, blocker/error, methods, and files first, keeps logs and usage collapsed until toggled, and never renders a step summary
