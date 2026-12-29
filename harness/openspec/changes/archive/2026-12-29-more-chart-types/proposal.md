# More types of charts for relations and for trials

## Why

Five figures of papers have no type: a network, a chord diagram, a waterfall plot, a swimmer plot, and a beeswarm. An agent then makes a picture in a script, and a person can neither select a mark nor find its rows.

## What Changes

- **BREAKING** for a reader that has a case for each type: the list of the types has `network`, `chord`, `waterfall`, `swimmer`, and `beeswarm`. A report and a view both draw them.
- Each type reads one table. A network takes the look of a node from a row of the same table.
- A derived chart gives the rows of each link of a network and of a chord diagram, because the chart runtime counts the links apart from the nodes.
- The figures compute each place. Thus the picture of an agent and the live chart of an app are the same.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `report-block-model`: the types, and the channels that they read
- `report-render`: the five figures
- `workbench-chart`: the rows of the marks and of the links
- `view-look`: the settings that the new types draw

## Impact

- `src/contracts/chart-types.ts`, `src/contracts/view.ts`, `src/contracts/report-blocks.ts`
- `src/report-render/figures/`, the renderer of a period, and the live chart
- An app registers the graph and the chord series of the chart runtime. It reads the rows of a link by the `edge` data type of an event.
