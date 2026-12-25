# Design

## Decisions

**The stored order of the texts is the order of the categories.** A Parquet file stores the distinct values of a column in a dictionary before its rows. A writer that has categories stores all of them there, in their order. For a column with no categories, the same read gives the first appearance. Thus one rule serves both, and nothing parses the metadata of a writer. The alternative, the schema that Arrow embeds in the file, tells only that a column has categories, and not their order.

**The decode of a table reads the stored texts too.** The Parquet reader gives the rows with the texts in place, and it has no name for the dictionary. Thus the decode reads the one column a second time and builds no row from it. The footer check, the range, and the budget of the decode hold for this read. It takes a few milliseconds for a file of 100,000 cells. Only a map with a group does it, because no other chart draws in turns.

**A missing category is no group.** A category `NA` has only missing cells, and a missing cell draws no point.

**A value that the stored texts do not hold comes after them, in the order of its first cell.** A column of booleans or of dates stores no text. An app can also give categories that miss a value. Each value of the column thus has a turn.
