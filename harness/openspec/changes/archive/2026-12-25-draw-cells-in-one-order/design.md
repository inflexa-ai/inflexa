# Design

## Context

The embedding gives one series for each group of each panel, and the chart runtime draws one series over the other. From 50,000 cells a series draws as one path with one color, thus the points of two groups cannot mix inside one series.

## Decisions

**The slice comes from the index of the cell only.** A hash of the index gives it, thus the order is the same for each open, each color, and each filter. The index is the place of the cell in its file. A chart of a view with a filter gives this place beside its rows.

**The turn comes from the groups of the whole file.** With the shown groups only, a filter would change which group is on top. The order is the one of the reader of the file, because the app and the harness both have it. A table has no list of categories, thus its groups have the order of their first appearance.

**A slice is thinner than the one below.** Each slice holds 0.6 times the cells of the one before. Thus the top slice at a pixel holds one or two cells there, in a thin place and in a dense place. Equal slices leave the last group on top in a dense place.

**The thresholds are a table of integers.** A logarithm can differ in its last bit between two engines, and then one cell changes its slice.

**A group is a series in each slice.** The alternative is one series with a color for each point. The fast path of the runtime reads no color of a point, thus a large map would draw an element for each cell. A slice of a group with no cell has no series.

**Each series states its color.** The runtime gives the next color of the palette to each new name. A group whose first cell is in a later slice would then change its color.

**The embedding still leaves out a cell with no group.** An app that draws such cells puts them under all slices.

**One count of all cells decides if the layers draw as paths.** The runtime draws a circle for a point and a square in a path. With a count for each layer, one map would hold both.

**More than 125 groups and panels draw with no slices.** Each layer takes an entry in each media rule of the page, thus a column with thousands of values would make an option of many megabytes. A refusal would take a picture away that draws now. The colors repeat after the palette, thus no reader tells so many groups apart.

## Risks / Trade-offs

- A picture has up to 16 paths for each group. → The points stay the same, and the picture keeps one point for each pixel of a path. Measured with 100,000 cells in 12 groups: the picture takes 1.0 s and not 0.8 s, its SVG has 5.5 MB and not 4.1 MB, and the option grows by 3%. A picture over the limit goes to the chat as a PNG, as before.
- A large map fills one path one time, thus cells of one group in two slices now read darker where they cover each other. → The app draws the same.
