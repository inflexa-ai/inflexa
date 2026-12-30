# Proposal

## Why

The agent can set limits, an opacity, or a log axis on a chart that does not draw it. The chart then shows without the setting, and nobody hears of it. The rules of the chart types live in some places of the harness and of the app, thus the two sides do not agree.

## What Changes

- One table in the contract says for each chart type its roles with their kinds of columns, its settings, and its selection. The schema, the checks, and the text for the agent come from it.
- The agent gets a refusal for a setting that the chart does not draw, and for a column of texts in a role of numbers.
- Each axis has a title that a person and the agent can set. The view keeps who set a column.
- A Kaplan-Meier chart refuses a column that rises over the time of a group, for example a column of events. Its default title is "Event-free probability".
- More chart types draw the basic settings: the embedding, the PCA, the Manhattan plot, the QQ plot, the locus plot, the lollipop, the violin plot, the dot plot, and the swimmer plot. A stored view of one of them that holds such a setting now draws it.
- Another type of a chart ends the settings that the new type does not draw.
- The facts count the points that a log scale leaves out.
- `show` can open two views beside each other. It links their filters only when the person asked for the link.

## Capabilities

### New Capabilities
- `chart-settings`: the table of the chart types: the roles, the settings, and the selection of each one

### Modified Capabilities
- `view-look`: which charts draw a setting, the camera of an embedding, the count of a log scale, and the reason for a column of texts
- `report-render`: the default title and the refusal of a Kaplan-Meier chart
- `agent-view`: two views beside each other, the access to both files, and what another chart type ends

## Impact

- `src/contracts/`: the table, the view, and the ends of a view. `LiveView` gets the optional `beside`. The change is additive.
- `src/report-render/`: the settings of a view. `src/tools/display/`: `look` and `show`. `src/app/open-view.ts`: the access decision.
- Lumen and Flamme read the table and `beside` in their next change. Cortex and the CLI need no change.
