# Proposal

## Why

The run detail shows the work of a run but omits its findings. A person needs to read a finding and reach the step that produced it within the same pane.

## What Changes

- Show the high-confidence findings of the selected run with their source steps and citations.
- Give limitations their own disclosure, closed by default.
- Distinguish pending, loading, empty, skipped, failed, and unreadable results. Let the person retry a failed read.
- Add local fixtures to the design gallery and cover navigation at narrow and wide widths.

## Capabilities

### Modified Capabilities

- `tui-layout`: Show findings and their sources in the common run detail pane.

## Impact

The CLI client reads the existing run synthesis route. The run detail, its render tests, and the design gallery consume the response.
