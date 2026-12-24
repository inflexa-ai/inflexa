# Design

## Context

`ViewSchema` describes a tab. `draw_chart` has `figure`, which holds a chart of the view with a path and labels. The host reads the file in one decode worker, sends the rows back, and draws them in a second task. The app reads the file itself, with its own rule for a cell, and it filters in typed columns.

## Goals / Non-Goals

**Goals:**

- The agent looks at the chart of the person with the same rows and the same counts.
- One description. The agent never translates a view into another form.
- A limit that an analysis table seldom reaches, and an honest answer above it.

**Non-Goals:**

- The limits of the axes, the labels of chosen points, and the look of the view, with its hidden groups. The next change draws them. Until then the result names each one that the view sets.
- A view that goes into an open tab, and the drawing of the app with this builder.
- A picture of the cells, the images, and the genome.
- A change of `spec`. A web client reads the CSV file of a `spec` itself, thus its rules stay.

## Decisions

**`view` replaces `figure`.** Two forms of one thing let them drift. The input is the table kind of the view, whole, because the agent copies it from the message and a strict object refuses a member that is not there.

**One task in the worker reads, filters, and draws.** The host gives the bytes of the files and the view, and it gets the card and the facts. The rows never pass through the host. The alternative, two tasks, sends 500,000 cells through the host two times. The slot of the worker is held before the first read, the same as for each table read.

**A cell has one reader, in `contracts/`.** The rule is the one of the web client: seven words are missing, a numeral with a leading zero is text, `Inf` is an infinite number, and a numeral that is too small for a double is the smallest double. A column is a column of numbers when each cell that is not missing is a number. The module imports nothing, thus a browser can load it, and one odd file with the expected cells is the test of both sides.

**A number of a JSON file is a double.** A JSON parser rounds a longer integer before the reader sees it, in the harness and in a browser. A Parquet reader gives the exact integer, thus only there it stays text.

**A range has both ends in it.** A person who asks for 20 to 50 expects the 20 and the 50. The range, the box, and the table of the app take the one function `isInRange`. A range with one end is the number test `greaterThanOrEqual` or `lessThanOrEqual`, thus an end is never null.

**The files of a view share one budget.** The host holds the bytes of the table and of the trees at the same time, and one worker decodes them. The host adds the bytes on the disk, and the worker adds the decompressed bytes and the cells.

**A missing cell passes only the filter `blank`.** This is the rule of the grid in the app. `exclude` removes the rows that match, thus a row with a missing cell stays there.

**The corners of a lasso meet straight lines on the drawn axes.** The volcano and the Manhattan plot draw `-log10` of the column, and the MA plot draws `log10`. Thus the test takes the same logarithm for the corners and for the rows.

**The filters come before the figure.** Then each count, each median, and each scale belongs to the rows that show. A hidden group is no filter: the legend removes its marks, and the other groups keep their colors.

**A picture above 10,000 points keeps one point for each pixel, and the points at the ends of each axis.** This is the rule of a report, thus the axes keep their range. The layout that finds the pixels reads only the points at the ends, because an element for each point takes most of the memory of the draw. The option of the card never loses a point, because a client zooms into it. An option that is too long for the card stays out, and the card then holds only the picture.

**The decode worker gets a small young generation.** V8 keeps up to 200 MiB of garbage there by default, and the memory limit of the worker counts it. With 8 MiB, the same as a script worker, the draw of 60,000 genes peaks at 332 MiB in place of 516 MiB, in the same time.

**A thinned layer is one path.** A circle for each point takes most of the memory of the runtime and of the SVG reader. One path has one look, thus a layer whose points have their own looks keeps its circles. The app draws its large layers in the same mode.

**The facts are one member of the result.** A drawn view gives `facts`:

```ts
{
    rows: { file: number; shown: number };
    groups: { name: string; rows: number }[]; // at most 50, the largest first
    names: string[]; // the points that the picture names
    leftOut: ("axes" | "labels" | "look" | "selection")[]; // what the view sets and the picture does not show
}
```

The volcano plot and the MA plot state their own groups, because no column holds them. Each other chart counts the rows of its `group` column.

**A path means the same as for each other read.** The read access of the workspace decides a path of the analysis and a `/project/...` path, the same as for `read_table`.

**Above a limit there is no picture and no `chartId`.** The reason gives the size and says that nothing was drawn, thus the agent cannot claim that it looked.

**A member with a default is optional in the schema of a tool.** `z.toJSONSchema` describes the output of a parse, where each default is present. The model writes the input. The function belongs to all tools, and a rule for one tool would leave the same fault in the others. Only the list `required` changes, and a call that names each member stays correct.

## Risks / Trade-offs

- The schema of `draw_chart` grows by about 9,000 characters. → It is in the cached prefix, and a sort, a selection, and a filter come back to the app in the next step.
- A draw can pass the memory of the worker under the limit of the cells. A volcano plot of 60,000 genes draws under Node and under Bun. A cloud of 160,000 points does not, because the builder holds an object for each row. → The answer names the cause and asks for fewer points. The next step gives typed columns to the builder.
- The web client keeps its own reader until it takes this one. → The odd file is a fixture, and the client can test against it now.
