# Design

## Context

The heatmap of a view names its trees in other files, with a path and the names of the columns. The tool reads them with the access of the session, and the guard of the messages decides them too. The points of a grouped chart have their places on a hidden axis over the categories.

## Decisions

**The view names the file and its columns, and holds no p value.** A p value in the view would be a number that no file proves. The members are `dataPath`, `first`, `second`, `p`, and `category`, in the form of the trees of a heatmap.

**One row for each test.** `first` and `second` hold two values of X. With `category`, they hold two values of `group` inside that value of X. Common test tools write this form. A table of another form needs a step that writes this one.

**The file is of a step of a run.** The user decided that the plot shows only the tests of a run. The tool refuses another path, thus an agent cannot give a number that it wrote itself.

**The filters of the view pick the tests.** A results table often holds the tests of each gene. When the person filters the plot to one gene, the same filter on the column of the same name picks the tests of this gene. When the table has no such column, or the filter names rows or a region, the tests saw other rows than the plot shows. Then no p value draws.

**Two tests for one pair draw nothing.** The plot cannot know which one is meant, for example when no filter picks the gene.

**The app removes the tests when X, Y, or the group changes.** The harness cannot see from a file which columns a test read.

**The brackets draw in the units of the axis, over the highest value of the groups between their ends.** Then the axis makes the room for them itself. On a log axis, the steps are equal in the logarithm. The alternative is a renderer in pixels, and the axis does not know its room.

**The settings of the view draw the brackets.** They know the size of the chart, the scale of the axis, and the hidden groups. Thus the builder of the reports stays as it is. The brackets take their steps from the height of the text in the plot. When they would fill more than half of the plot, none draws. Each export has its own steps, as the names of a volcano plot have.

**The table of tests is read whole.** A filter can name a column that the chart does not read, and only the file says if the tests have it. Thus each column of this file counts for the limit of the cells.

**Bars of one row draw no bracket.** Such a bar is a cell and not a set of observations. `leftOut` says so.

## Risks

- A table of a run can hold the p values of an older version of the data. The app shows the file and its step, and the person decides.
