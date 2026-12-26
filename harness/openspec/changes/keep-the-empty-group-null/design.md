# Design

The chart rules read the category and the group from one row. The name of an empty category stands in the row, because the axis, the pairs, and the order all need it. Thus the split into groups must know this name: `groupOf` gives no group for it. The name is never one of the column (`No group (empty)` stands beside a real `No group`), thus a real group stays apart.

A second copy of each row with the group cell as it was costs memory for each row of a large file, thus it is no option. A repair in `groupsOfSeries` alone leaves the name of the series, and an app reads that name.

A stacked bar, a radar, a pie, and a violin name each part in the legend, thus their rows with no group keep the name.
