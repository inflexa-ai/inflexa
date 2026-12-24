## Why

The name in the marker `fromAnalysis` of a file card is optional in the harness contract. The TUI shows a mark only when a name is there. A card with no name would show a file of another analysis as an own file.

## What Changes

- The TUI marks each file with `fromAnalysis`. With no name, the mark is "from another analysis".

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-view`: the mark of a file reference with no name.

## Impact

- `src/types/session.ts` and `src/tui/layout/message_block.tsx`.
