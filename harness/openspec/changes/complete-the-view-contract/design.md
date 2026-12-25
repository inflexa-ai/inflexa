# Design

## Context

`contracts/view.ts` holds the view. The harness draws only the view of a table, and it applies only filters. A selection, a view of cells, and the views of a volume, a genome, and a file are text for the agent. The volcano figure splits its rows by the change, and it draws a stored p value of 0 in a series of its own, because the logarithm drops it.

## Goals / Non-Goals

**Goals:**

- Each member has the name and the schema that the same thing has elsewhere in the view.
- Each list has a bound.

**Non-Goals:**

- Named groups of cells, and the zoom of a map of cells. They come with a later version.
- Named regions of an image.

## Decisions

**The group of a selection rule is absent and not null.** An app copies the rule of a range into a filter, and the filter refuses a member that it does not know. A default of null puts the member on each rule, and then no copy is correct. Two filters say the same only when they keep the rows. Filters join with AND, thus two filters that remove rows also remove the other groups of the bar. For this reason, a filter of a range and a filter of values take the same group, and a filter of a range can remove its rows.

**The value of a group can be null.** A chart draws the rows with no group, and a person can select them. The hidden groups name them with null too.

**The change selects the names of a volcano plot, also when a column gives the colors.** The cut-off lines stay, and the names go to the most significant genes past them. A person changes the color and keeps the names.

**One split for each color of a volcano plot.** The composition splits the rows by a classification already. The values of a group column are one more classification, whose categories have a color, a name, and the value of the group. The words for a null category are the ones of the scatter plot. Thus the points and the triangles of p = 0 take one path. The alternative, the group channel of the composition, drops each row with no group, and a person does not see that a gene is gone.

**A row with no color of its own draws in gray, under the others.** It has no group, or no number in the color column. A person who selects a color must not lose a significant gene and its name with no word. The composition drops a row with no number, thus the figure draws these rows itself, as it draws the p values of 0.

**A layer of points always states its drawing order.** The runtime reads an undefined order as 0, thus the null points of a volcano plot and of an MA plot drew over the others. More gray points come with a group and a color, thus the repair is part of this change.

**The refusal of a color column with no number is in the composition.** Each point figure resolves its color there, thus a scatter plot, a map, and a volcano plot give the same reason. Today they draw a scale and no point.

**A limit of 500 groups.** Each group is a layer, and a person can select the column of the gene names. A histogram has the same limit.

**The figure takes the two channels in a report too.** The view and the report draw one figure. A refusal for one of them needs a second rule for the same columns.

**The names of the cells are a column with a name.** The file gives the name of its index, and `cell` stands for an index with no name. A column of the cells wins over the index, and the index wins over a gene. A new member for this column would give each sort and each filter two forms.

**The slice of a volume counts only with no place.** A place in mm is exact and does not depend on the order of the slices, thus it wins when a view has both.

## Risks / Trade-offs

- [A selection of 100 rows with long names passes the limit of a view] → The check removes the selection as a whole, and names it in `cut`.
