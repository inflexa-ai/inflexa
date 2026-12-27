# Proposal

## Why

A workbook has more than one sheet. A view of a table names only its file, thus a link, an open tab, and a stored tab cannot say which sheet shows.

## What Changes

- The view of a table gets the member `sheet`: the name of a sheet, or null for the first one.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the view of a table names its sheet.

## Impact

- `src/contracts/view.ts`. An app writes the member after its parse, and the schema refuses a member that it does not know. Thus a host takes this version before its app.
