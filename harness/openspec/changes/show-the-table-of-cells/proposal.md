# Proposal

## Why

The app shows the cells of a dataset as a map, as a table, or as both, and a person filters them by a column, for example by the count of genes. The view of a message can hold only the map and the regions of a map. Thus the agent does not know which cells the person sees.

## What Changes

- The view of cells holds the form (`chart`, `both`, `table`) and the state of the table (`sort`, `hidden`, `search`), with the names and the defaults of the view of a table.
- The filters of cells also take a filter of one column: a number, a range, a text, a blank, or a set of values. A filter of a region takes the kind `region`, and it can leave the kind out.
- A column of the table and of a filter can be a gene, thus a person sorts and filters the cells by its values.
- A selection of cells also takes one row of the table.
- The limit of a view cuts the hidden columns and the names of a selection of cells, the same as for a table, before it cuts the open tab.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the view of cells holds a table, and its filters name columns.

## Impact

- `harness/src/contracts/view.ts` and `harness/src/contracts/turn-references.ts`. The change is additive: each earlier view of cells stays correct, and its parse gives the new members with their defaults, and the kind `region` on each region filter.
- The web client writes and reads the new members.
