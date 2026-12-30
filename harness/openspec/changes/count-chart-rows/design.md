## Context

`deriveView` gives the live chart and the picture of the agent. Its filtered row positions are the source for mark selection.

## Goals / Non-Goals

Count from filtered rows in the shared builder. Keep the rendering rules for a supplied Value column.

## Decisions

- An absent Value column selects row counts. Reduce the rows by the mark's category or position and optional class, and use the existing renderer for the totals.
- A count stem keeps its first nonempty label in file order. A count heatmap validates annotation values across the contributing source rows.
- A blank required group cell in a stacked or normalized bar contributes neither a part nor a row to the denominator. A blank optional group cell has its own mark.
- Map each rendered mark to its contributing filtered rows. Give the calculation totals separately from the table row totals.
- Limit the shared count builder to 200,000 filtered rows. Apply the picture's mark limits after aggregation.
- Build press rules from the source cells of count marks. Skip nonnumeric Position cells in a lollipop. Use original cell text for a position stored in a text column.
- Refuse an identical Kaplan-Meier time and event column. Check matching endpoints and patient identifiers in the assistant evals.
