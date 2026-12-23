# Design

## Context

`show_user` takes a chart as an ECharts option, with its rows in the option or in a CSV file of the analysis (`dataPath`). The host reads the file when it draws the card. The report agent looks at its charts with `look_at_block`, over `chartPng` (`report-render/block-picture.ts`) and `createDrawSvg` (`report-render/picture.ts`). `render_chart` of the scripts writes an SVG file for a document, and a script result carries no picture.

## Decisions

**Two calls, and the second one names the first.** `draw_chart` takes the title, the option, and the data path, and gives the picture. `show_user` takes the id that it gave. Thus the harness makes sure that a look comes before a chart, and the prompt does not have to ask for it. The agent writes the option one time. An alternative is a repeat of the option in `show_user`. It costs the tokens of the option again, and the two can differ.

**The chart draws with `chartPng`, after `normalizeEchartSpec`.** The card gets the same normalized option. The picture has the theme of a report page and not the theme of the app, thus colors differ. The layout, the labels, and the marks are what the look is for. The size is the size of a chart in a chat: 600 by 320 pixels.

**The drawn chart is a text in `cortex_tool_outputs`.** A turn can continue in another process between the two calls, thus the memory of the process cannot hold it. The table holds texts by an analysis and a reference, and the purge of an analysis removes them. The reference is a hash of the chart, thus the same chart has one row.

**The rows of `dataPath` come through `readTableRows`.** It asks the read access, reads in a worker, and has a limit for the bytes and for the cells. The picture takes the first 50,000 rows, and the result says when the file has more. Measured: 60,000 points block the process for 0.5 s. The apps read the first 2 MiB of the file, thus they cut too. Only a CSV file is permitted, because the apps read only CSV.

**The look names the missing columns.** The runtime ignores a column name of an `encode` that the data does not have, and it draws the default columns. The picture then looks right and shows other data. The check covers a chart with one dataset and no transform. A dataset with a transform can have new columns, thus the check says nothing there.

**A chart that does not draw has no id.** The result gives the message of the runtime, and the agent corrects the option.

**The id of a card is a hash of the whole input.** The code gave the names of the top-level members to `JSON.stringify` as a filter, and the filter also removes the nested members.

## Risks

- Each chart costs one more call and one picture in the conversation. A picture of 600 by 320 pixels is small for a model.
- A model with no image input sees no picture. The look then still gives the errors and the missing columns.
- The hosts draw with their own code. A defect that only one host makes does not show in the look.

## Not in this change

A chart as a view of a file, with settings and filters that a person can change. Its state is not decided.
