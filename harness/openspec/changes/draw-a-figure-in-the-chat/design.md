# Design

## Context

`deriveChart` makes the option of a chart block from the rows of its table, and it needs no report: the binding of the block only carries the labels and the meanings of the columns. `renderChartSvg` draws such an option with no DOM. `draw_chart` keeps what the agent drew in the store of the long tool outputs, which holds at most 1,048,576 characters for each entry, and `show_user` makes the card from it.

An option of a figure holds the names of renderers. ECharts draws nothing and reports nothing for a name that it does not know. Thus a client must never get the option alone.

## Goals / Non-Goals

**Goals:**

- The six figures in the chat, drawn by the code of the report.
- No client shows an empty chart.

**Non-Goals:**

- The other figure types of the report, a composition, and a second table other than a tree.
- The printed statistic of a report figure. In a report it is one cell of a pinned file. In the chat, the agent writes the value in its text.
- A figure from rows in the call. The rows come from a file, as the evidence of a report does.

## Decisions

**One tool, two forms.** `draw_chart` takes `spec` or `figure`, and exactly one of them. A second tool would need the same look, the same id, and the same rule about `show_user`. The input of a tool must be one object, thus a refinement holds the rule, and the two members are optional.

**The figure input is a union by its type.** Each type names only the columns that its figure reads, with the channel names of the report block. A column is a plain name: the order of the rows gives the order of the categories, and a transform is a column that a script makes. The channel schema of the report, with its sorts, its transforms, and its teaching text, made the schema of this tool 38,000 characters long, and each request of the chat carries it. A column that a type needs is required in its schema, thus the model reads the need before the call. The tool builds the chart block from it. The binding of the block holds the path, the display names of the columns, and a constant in place of the hash, because nothing pins a chat figure.

**A table past the limit is refused, not cut.** A `spec` chart shows the first 20,000 rows with a note. A figure computes: a cut violin has a wrong density, a cut UpSet has wrong counts, and a cut heatmap loses cells. The agent makes a smaller table with a script.

**The card is an `svg` card with one more member.** `figure` holds the type name, the option as JSON with its rows, and the size of the layout. The agreed shape is in the contract of the part. A `figure` that fails its schema becomes absent, and the part stays, because the reader of a part refuses the whole part for one bad member.

**The store keeps the finished card of a figure.** The agent saw a picture, and the person must get this picture. To draw again at `show_user` would read a file that can be different by then. An option chart keeps its form.

**The picture is the SVG of the figure, or an SVG that holds one PNG of the normal size.** The PNG is for a figure whose SVG does not fit. A fit means at most 1,048,576 bytes for the markup, and at most 1,048,576 characters for the kept card with its option. When neither form fits beside the option, the card has only the picture. When neither fits alone, the tool refuses the figure. A heatmap of 50 × 100 cells is 968 KiB as an SVG and 275 KiB as a PNG. One of 200 × 100 cells is 917 KiB as a PNG, and its option of 542 KiB does not fit beside it. A PNG of double size is sharper on a dense screen, but it fits only for a small range of sizes, and an app that knows the option does not show the picture.

**The markup has its own light ground.** The colors of a figure are for a light page, and a client can be dark. The chart runtime draws no ground, thus the tool adds a filled rectangle as the first element.

**The whole figure is made in a decode worker, as the picture of an option is.** The worker gets the block and the cells of the rows, and it gives the card and the PNG. A row as an object repeats each column name in the message, and the host makes the message. A forest plot of 20,000 rows needs more than 3 s for its option and its SVG, and in the host each other request waits for it. The memory limit of the worker and the deadline of a card end a figure that is too large, and the agent gets the reason.

## Risks / Trade-offs

- A model can write an option for a chart that a figure draws better. → The description of the tool names each figure type and says that it comes first. An eval case measures it.
- The colors in the app can differ from the picture, because an app draws the option in its own style. → The tool description already says so.
- A picture inside an SVG has no text that a person can select or search. → Only a figure past the size of an SVG has it.
