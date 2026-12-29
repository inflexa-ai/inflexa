## Why

The agent had four tools to show something: `draw_chart`, `show_user`, `show_file`, and `show_plan`. Each one had its own names for the same view. The agent also had to know which tab was open, and it could not see a picture that a run made.

## What Changes

- **BREAKING** `look` gives a picture and its facts to the agent. `show` gives a view, a gallery, or a plan to the person, and a chart also to the agent. The four old tools go.
- Both tools take the view of the contract, the same one that a message of the app carries.
- **BREAKING** A live view holds the `update` of the agent in place of a `tab`. The app decides where a view opens.
- `look` sees a picture file of a run.
- An oncoprint of more genes than fit keeps the most altered ones, and it says so.
- A bar chart of a view can be horizontal, thus a long name of a category shows whole.
- The free ECharts option and the free SVG of the chat go. A script writes such a file.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `agent-view`, `chart-look`, `display-cards`, `structure-presentation`, `plan-reads`, `workbench-view`, `workbench-chart`, `echart-layout`, `report-render`, `tool-call-values`, `alphafold-tools`, `script-tools`, `planning-enhancements`, `chat-frame-translation`

## Impact

- The tools of the conversation agent, its prompt, and the contract `contracts/view`.
- The clients: the app reads `update` in place of `tab`. A client of an older version shows the card with no live view.
- Each stored card stays readable.
