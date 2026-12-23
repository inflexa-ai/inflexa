# Design

## Context

`show_user` takes a chart as an ECharts option, with its rows in the option or in a CSV file of the analysis (`dataPath`). The host reads the file when it draws the card. The report agent looks at its charts with `look_at_block`, over `renderChartSvg` (`report-render/chart-export.ts`) and `createDrawSvg` (`report-render/picture.ts`). `render_chart` of the scripts writes an SVG file for a document, and a script result carries no picture.

## Decisions

**Two calls, and the second one names the first.** `draw_chart` takes the title, the option, and the data path, and gives the picture. `show_user` takes the id that it gave. Thus the harness makes sure that a look comes before a chart, and the prompt does not have to ask for it. The agent writes the option one time. An alternative is a repeat of the option in `show_user`. It costs the tokens of the option again, and the two can differ.

**The chart draws with the drawing code of the report, without the fit of an export.** `renderChartSvg` turns the names of an axis and moves a legend until they fit the size of a file. A host draws the option of a card as it is. Thus a look through the fit hides a label that the person sees cut. `renderCardSvg` shares the runtime, the theme, the font, and the PNG with the report, and draws the normalized option of the card. The picture has the theme of a report page and not the theme of the app, thus colors differ. The layout, the labels, and the marks are what the look is for. The size is 600 by 320 pixels: the apps draw a chart of a chat 320 pixels high, and 600 is the width of a chart of a report page.

**The drawn chart is a text in `cortex_tool_outputs`.** A turn can continue in another process between the two calls, thus the memory of the process cannot hold it. The table holds texts by an analysis and a reference, and the purge of an analysis removes them. The reference is a hash of the chart, thus the same chart has one row.

**The draw runs in a decode worker.** An option of a model can ask for any amount of work: many points, many series over one dataset, or a chain of transforms. A count of points misses some of them. The decode worker has a limit of memory and a deadline, thus the host process continues for each option. Measured: the host blocks for 21 ms at 60,000 inline points, against 0.5 s for a draw in the host.

**The order of the nested members counts for an id.** The members of a row object give the columns of a chart in their order. Two options that differ only in this order can draw two different pictures, thus one id for the two can show a chart that the agent did not look at.

**The rows of `dataPath` come through `readTableRows`.** It asks the read access, reads in a worker, and has a limit for the bytes and for the cells. The picture takes the first 20,000 rows, and the result says when the file has more. Measured: a scatter of 30,000 rows draws in the memory of a decode worker, and one of 40,000 can fail. The apps read the first 2 MiB of the file, thus they cut too. Only a CSV file is permitted, because the apps read only CSV.

**The look names the missing columns.** The runtime ignores a column name of an `encode` that the data does not have, and it draws the default columns. The picture then looks right and shows other data. The check covers a chart with one dataset. A chart with a transform has a second dataset, and that one can have new columns, thus the check says nothing there. The chart still gets an id, because the agent can have a reason that the check does not know.

**A chart that does not draw has no id.** The result gives the message of the runtime, and the agent corrects the option.

**The id of a card is a hash of the whole input.** The code gave the names of the top-level members to `JSON.stringify` as a filter, and the filter also removes the nested members.

## Risks

- Each chart costs one more call and one picture in the conversation. A picture of 600 by 320 pixels is small for a model.
- A model with no image input sees no picture. The look then still gives the errors and the missing columns.
- The hosts draw with their own code. A defect that only one host makes does not show in the look.

## Not in this change

A chart as a view of a file, with settings and filters that a person can change. Its state is not decided.
