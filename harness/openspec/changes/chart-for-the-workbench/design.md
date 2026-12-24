# Design

## Context

`deriveChart` makes the option of a figure from row objects, for a report and for the picture of the agent. A named point is an object `{ value, name }`, which the large mode of the chart runtime does not draw. The app holds typed columns.

Measured with 1,000,000 points in Bun: the row objects take 58 ms, the volcano plot 919 ms, and `setOption` takes 196 ms with pairs and 24 ms with one typed list.

## Goals / Non-Goals

**Goals:**

- One derivation for the agent and the app, down to the names and the counts.
- A point finds its row, also when names repeat.

**Non-Goals:**

- The limits of the axes, chosen labels, the look, and the hidden groups. The next change draws them for the agent and the app together.
- A rewrite of the figure modules to typed columns. The row objects are not the slow part.
- A change of a report or of the card of the chat.

## Decisions

**One function under the picture and the plot.** `deriveView` filters, derives, and makes the facts. The card of the agent then draws a still picture, and `workbenchChart` makes the live form. The alternative, that the app removes parts of the option itself, is a second drawing code.

**The builder states the row of each point, and the render takes it off.** A series carries a private member with the places of its rows, the same as a figure states its body height and its groups. Then the option of a report does not change. A search by name fails, because two rows can have one name. A search by coordinates fails for equal points.

**The packing comes after the derivation.** The figure modules build pairs as before, and `workbenchChart` packs a layer into one `Float64Array`. The time of the pairs stays, but they never leave the worker of the app. The runtime reads a flat list only with `dimensions`.

**A layer packs only when each point is plain.** The large mode has one color and one size, thus a color scale or a size for each point keeps its items.

**The option holds the color of each group.** The runtime gives a color by the order of the series, and the app cannot read it back. Thus the function sets the color, and gives it beside the option. It is the base color of the design, and the style of a theme maps it, the same as for each option.

**The thresholds are beside the facts.** The app writes them into its legend. The agent gave them in the view, or it reads the lines of the picture, thus its facts stay as they are.

## Risks / Trade-offs

- A volcano plot of 1,000,000 genes takes about 1 s in the worker of the app. → A slider over so many rows waits for the end of the drag, as the app plans.
- The names of the points are gone from a packed layer. → The app reads the name from its own column, at the place that `rows` gives.
