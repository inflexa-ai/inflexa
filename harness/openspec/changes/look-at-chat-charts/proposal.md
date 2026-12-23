# Proposal

## Why

The chat agent shows a chart that it never saw. A chart with labels that overlap, or with no marks, thus gets to the person. The report agent has a look at its charts before it records them, and the harness has the function that draws the picture.

## What Changes

- A new tool `draw_chart` draws a chart, gives the agent the picture and a chart id, and shows nothing to the person.
- **BREAKING** for the agent, not for a host: `show_user` with `kind: "echart"` takes the `chartId` of a drawn chart, and no longer a spec or a data path. Thus no chart shows before the agent saw it.
- The look names each column that an `encode` of the chart names and that its data does not have. Such a chart can draw with wrong data.
- The id of a presentation card covers its whole content. Today two charts with one title and different specs have one id.
- The texts that tell of a card that a reload rebuilds go. A reload shows the stored card.

The card of a chart stays as it is. Thus no host changes, and an old chat keeps its charts.

## Capabilities

### New Capabilities

- `chart-look`: the draw, the look, and the show of a chart of the chat agent.

### Modified Capabilities

- `echart-layout`: the card is built one time.
- `structure-presentation`: the card is built one time.
- `display-cards`: the id of a presentation card.
- `tool-call-values`: the view of `draw_chart`.

## Impact

- `src/tools/display/`, `src/memory/card-builders.ts`, `src/agents/conversation-agent.ts`, and the prompt of the chat agent.
- `evals/cases/conversation.ts`: a case of a chart with a defect.
- No new table: the drawn chart is a text in `cortex_tool_outputs`.
