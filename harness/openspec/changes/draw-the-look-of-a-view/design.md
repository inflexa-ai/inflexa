# Design

## Context

`deriveView` derives the chart of a view for the picture of the agent and for the plot of the app. The contract has `axes`, `labels`, and `look` already, and the facts name them in `leftOut`. `placeLeaderNames` places the names of a volcano plot in a frame of the page, and it takes boxes that no name can cover. The volcano plot gives it none.

Probed with the chart runtime:

- A group that the legend turns off takes its cut-off lines with it. A series with no points keeps them.
- `min: 100` over data that ends at 4.9 gives an axis from 4.9 to 100.
- A log axis drops a value of 0 or less, and it draws the others.

## Goals / Non-Goals

**Goals:**

- One place applies the settings, for the agent and for the app.
- The view with no settings gives the chart of today.

**Non-Goals:**

- The selection. The picture still leaves it out.
- The settings on a bar chart, a line chart, a histogram, and a box plot (the next change), and on a UMAP.
- A new place of the names during a zoom. The names have their places in the values of the axes, thus a zoom moves them apart.

## Decisions

**The settings apply to the derived option, not in each figure module.** A scatter plot has no figure module, and the settings mean the same for each chart of points. The alternative, one more input for each module, writes the same rules many times.

**A closed list of the types that draw the settings.** Volcano, MA, and scatter are charts of points on one pair of axes. A type outside the list keeps the members in `leftOut`. A silent part draw is worse than none.

**A hidden group is a series with no points.** The series stays, thus the other groups keep their colors and the lines stay. The legend of the picture drops the name, and the facts keep the count.

**Limits with no point between them are a refusal.** One rule covers a limit past the data, two limits in a gap, and a log axis over values of 0 or less.

**The volcano plot states its ranked rows.** The rank needs the p values and the thresholds, which only the figure knows. It states the rows in a private member, as it states its groups. The view takes the chosen points first, then the top of the rank. An MA plot and a scatter plot have no rank, thus a count of the top names stays in `leftOut` there.

**The names are placed again after the settings.** The limits, the hidden groups, the text size, and the size of the plot each change the free places. The cut-off lines and their labels are boxes that no name covers. The report uses the same boxes. A name whose place lies on such a box goes to the far side of it, and the volcano plot states the end of its p axis, thus a name can use the room over the highest point. Without these two, a crowded plot lost half of its names. Measured over 40 plots of each kind, with ten names each: names on a line in 40 crowded plots and 5 plots of 8,000 genes before, and in none after. The count of the names goes from 351 to 399, and from 383 to 386.

**The app gives the size of its chart, with the labels of its axes.** A name that is clear on the page can cover another one on a smaller chart. The size is not optional, because the app always has one. The inside of the axes is not asked for, because the app knows it only after the first draw. The function takes the room around the plot of the page from the size. An app draws fewer parts there, thus its plot is larger, and the names stay clear.

**The text sizes are 10, 12, and 15 pixels.** 12 is the size of the page.

## Risks / Trade-offs

- The width of a text is an estimate, and the font of the app is another one. → The estimate has a share for a capital, a wide character, and each other one, because one share made a gene name up to a third too narrow. The runtime also hides a name that covers another one. A test measures the real layout.
- A chosen name can find no free place. → It is placed first, and the facts give only the names that draw.
