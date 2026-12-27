# chart-look Specification

## MODIFIED Requirements

### Requirement: show_user shows only a drawn chart

`show_user` with `kind: "echart"` MUST take the `chartId` of a drawn chart of the same analysis, and it MUST take no option and no data path. The title is the one of the drawing, and a `title` of the `show_user` call has no effect on a chart. The card of an option MUST hold the title, the normalized option, and the data path of the drawn chart. The card of a figure MUST be the `svg` card that `draw_chart` made, with the drawn view as its live view. `show_user` MUST take the tab of the live view. A tab for a chart with no view, and the tab `open` when the open tab does not show the table of the chart, MUST give no card, and the result MUST say why. An id that names no drawn chart, and a drawn view with a file that the person of the session cannot read, MUST give `shown: false` with the reason `chart_not_drawn`, and no card. `read_tool_output` MUST answer `not_found` for the id of a drawn chart, because it decides no file of the view. `draw_chart` MUST refuse a chart that passes the limit of the store with its view, and a view with a file that the person cannot read after the drawing.

#### Scenario: The agent shows the drawn chart

- **GIVEN** a chart that `draw_chart` drew
- **WHEN** the agent calls `show_user` with its `chartId`, also in another process
- **THEN** the turn emits one card with the title, the normalized option, and the data path of that chart

#### Scenario: The agent shows a drawn figure after its file changed

- **GIVEN** a figure that `draw_chart` drew, and a CSV file that changed after it
- **WHEN** the agent calls `show_user` with its `chartId`
- **THEN** the card holds the picture that the agent saw

#### Scenario: An unknown chart

- **WHEN** the agent calls `show_user` with an id that `draw_chart` did not give in this analysis
- **THEN** the result is `shown: false` with the reason `chart_not_drawn`, and the turn emits no card

#### Scenario: A drawn view opens beside the chat

- **GIVEN** a view that `draw_chart` drew
- **WHEN** the agent calls `show_user` with its `chartId` and the tab `new`
- **THEN** the card holds the picture and the live view with the canonical path of the table

#### Scenario: A tab for a chart of an option

- **WHEN** the agent gives a tab for a chart that it drew from an option
- **THEN** no card shows, and the result says that the chart has no view

#### Scenario: The person cannot read the file of a drawn chart

- **GIVEN** a view that `draw_chart` drew for one person
- **WHEN** the agent of a person with no right to its table calls `show_user` with its `chartId`
- **THEN** the result is `shown: false` with the reason `chart_not_drawn`, and the turn emits no card
