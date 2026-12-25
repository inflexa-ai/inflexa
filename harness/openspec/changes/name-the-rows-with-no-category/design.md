# Design

## Decisions

- **The rows get the name before a chart rule reads them.** Each base rule then sees a category like each other one: on its axis, in its pairs, and in its series names. A repair of each axis alone would leave the pairs of a bar without a category.
- **The name is not the name of another category.** The chart runtime finds the category of a pair by its text. Thus with a category `No group` in the column, the name is `No group (empty)`, and each further match adds ` (empty)` again. A legend joins two series with one shown text, thus the shown text of a category counts too.
- **The rows with no category take no part in an `orderBy`.** This is the rule of today for a bar and a box: the order skips them, thus an empty order cell of such a row must not refuse the chart.
- **The group of a chart that places its groups side by side stays null.** This is the form of today. Its series state the group as null, and the app reads that.
- **A composition draws no row with no category, as today.** Its axis thus lists no category for them.
- **A column that the table lacks still refuses.** The name stands for an empty cell and never for a column.
- **A row object has no prototype,** because a column can have the name of a member of each object, for example `constructor`.
- **An outlier stands on the hidden axis of the slots,** as the samples do. The place is the one of the box in the chart runtime (`boxSlot`).
