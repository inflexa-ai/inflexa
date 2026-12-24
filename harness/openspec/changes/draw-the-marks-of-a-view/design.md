# Design

## Context

`deriveChart` makes the chart of a report block, and `deriveView` makes a block from a view and uses the same function. A point series carries the rows of its points beside its data (`SERIES_ROWS_MEMBER`). A mark of many rows carries none. The report draws only the cells of its table, thus its bar chart computes no mean, and each number of a report has its cell.

## Decisions

**A mark carries its rows the way a point does.** The member of the series holds one place for each point, or one list of places for each mark. The whisker of a bar carries the rows of its bar. Thus the groups, the hidden groups, and the rows of the app read one member for each type of chart. The alternative is a second member for marks, and then each reader asks two members which one is there.

**The bins give the range of their values, not their edges.** A bin holds its lower edge and not its upper edge, and the range of a filter holds both ends. With the edges, "Keep only" on a bin of counts would also keep the first value of the next bin. The least and the greatest value in the bin select exactly its rows.

**A click selects a category or a bin, and not one group in it.** The rules `values` and `range` name one column. A rule for a part would need a second column in each rule.

**The means come from the rows, with no member in the view.** The view says that a bar has a category, a value, and a group. When each bar has one row, its mean is its value, and nothing changes. A member that asks for the mean would give a chart with bars over each other to each view without it. The title of the axis says that the bars are means with the standard deviation, thus the person and the agent both read it.

**Only a view draws means and stacked groups.** The derivation gets the settings of the marks as an input. A report gives none, and its chart stays as it is. The two callers use one set of values, thus the code has no question about who calls it.

**`arrangement` is optional, and its absence is `stacked`.** The app starts with it. A chart that comes from a report writes `overlaid`.

**`samples` is null, true, or false.** Null keeps the rule of the box plot: it draws the points when each category has at most 200 rows. The app can then show them for a large category, or hide them for a small one. The points of a large category take their places from the fixed sequence that a grouped box plot uses. The other way moves a point aside where it covers an earlier one, and its time grows with the square of the count.

**A setting that a type cannot draw stays in `leftOut`.** A log scale of the values of a histogram would need other bins. A box with a value of 0 has no place for its whisker on a log axis. The radius does nothing on a chart with no points. No bar can start at 0 on a log axis, and thus the length of a bar would say nothing. The agent and the app read this in the facts.

**200 bins in a view, and 1,000 in a report.** The rule of Freedman and Diaconis takes the width from the middle half of the values. One far value then gives millions of bins. A bin of a chart of the page is 3 pixels wide at 200. A person picks any column in the app. A report draws the table that an agent made for it, thus its limit only stops a chart that no page can hold.

**A series states its group.** The rows of a series give its group, but a median line and an empty whisker have no row. Their name is the text of the legend, and two groups can have one text there. Thus the builder writes the value of the group beside the rows.

**Values that are too large give a reason.** The span or the mean of values near the largest double is infinite. The chart then draws nothing and says nothing, thus the derivation refuses it. An exact algorithm would serve no measured value.

## Risks

- A bar chart of a view with two rows in one category changes from two bars in one place to a mean. No released app draws it.
- The chart runtime has its own path for large layers of bars. The bars of a chart stay below it, because a chart holds a limited count of slots and bins.
