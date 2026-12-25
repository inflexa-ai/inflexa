# Design

## Decisions

- **One module holds the words, the colors, and the order.** `change-column.ts` imports only the design source and the rule of a missing cell, thus an app loads it in a browser. The plain volcano plot takes its side colors from the same module.
- **The column decides, not the value.** A value `down` in a column with other values, for example `down` and `strange`, names no change of a gene. Thus each value must be a word of the list, and one of them must be a direction. A column of `ns` and `not changed` alone keeps the rule of the null category.
- **The words are closed.** The compare ignores the case, spaces, `-`, and `_`. The words are `up`, `upregulated`, `down`, `downregulated`, `notchanged`, `nochange`, `unchanged`, `notsignificant`, `notsig`, and `ns`. An app uses the same words, thus a form that is not in the list must change here and not in one chart.
- **The whole file decides.** The rows of a view are the ones after its filters. If they decided, a filter on one value could turn the colors of the others. The chart asks the file for the values of a named column, because a composition can split two series by two columns. A report has no filter, thus its rows are the whole file.
- **A missing cell is not a value.** It takes no part in the decision. In a change column it draws in gray after the other groups, because it states no finding, as on a volcano plot.
- **Each group of a change column states its color.** The chart runtime gives the first color of the palette to the first series that states none, and this color is the one of `Down`.
- **A focus still sets the colors.** The author names the finding there. The order stays the one of the change.
- **The series take the order when the rows split,** because the slot of a bar and of a box comes from the place of its series. A sort of the finished series would move the colors and leave the marks.
- **An embedding keeps the turns of its groups.** Its groups draw in turn in each slice of the cells, in the order of the file, and an app draws its cells by the same rule (`contracts/cell-draw-order.ts`). Another order here would make two different maps.
- **A figure with a palette rule of its own stays as it is:** a survival curve, a ROC curve, a GSEA plot, a lollipop plot, and a Sankey diagram color curves, sets, positions, and flows, and not the change of a gene.
