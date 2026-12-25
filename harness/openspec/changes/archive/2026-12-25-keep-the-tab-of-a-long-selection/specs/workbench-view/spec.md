# Delta: workbench-view

## ADDED Requirements

### Requirement: The selection goes before the open tab

Above the limit of a view, the check MUST remove the selection of the open tab as a whole before it removes the open tab. It MUST NOT remove corners of a lasso, because the count of the selection belongs to all of them.

#### Scenario: A long lasso beside long filters

- **GIVEN** a view with a lasso of 64 corners, and a filter whose 100 values fill most of the limit
- **WHEN** the host checks it
- **THEN** the file, the chart, and the filter stay, the selection is gone, and `cut` says `the selection`
