# Design

## Context

The view of a table has `form`, `table`, and seven kinds of filters. The view of cells has filters with a region of a map and no kind. No released app writes a view of cells yet, and one app has a draft.

## Decisions

**The members have the names and the schemas of the view of a table.** One schema serves the two kinds, thus the app has one table for both, and the two cannot drift apart.

**One list of filters, a union by the kind.** The alternative is a second list beside the regions. Then the limit of 32 counts two times, and each reader joins the lists. In one list, a reader has one switch over the kind.

**The kind of a region filter can be absent.** The draft of the app writes none. The parse always gives `region`, thus a reader never sees a filter with no kind.

**A gene is a column by its name.** A person adds a gene to the table, and sorts and filters by it. A member that tells a gene from a column would give two forms for each sort and each filter. The column wins, because a reader knows the columns of the cells before it reads a gene.

**No `rows` and no `region` of two columns.** A cell has its place on a map, and the region of a map selects it. A list of rows of a table of 200,000 cells says nothing to an agent.

**The steps that shorten a view also shorten the view of cells.** A dataset can have hundreds of columns. Without the step for the hidden columns, a view of cells over the limit loses its open tab.
