## ADDED Requirements

### Requirement: A bar refuses a value column with no number
A bar, a stacked bar, and a normalized bar MUST read their categories from `x` and their values from `y` in each orientation. Where the table holds rows and no cell of the value column holds a number, the chart draws no bar. Such a chart MUST refuse with a problem that names the column, and that says that `y` names the value column in each orientation. A transform that leaves no value MUST refuse too, with a problem that names the transform and the column.

#### Scenario: Exchanged axes of a horizontal bar
- **WHEN** a horizontal bar gives the count column as `x` and the pathway column as `y`
- **THEN** the chart refuses, and the problem names the pathway column and tells the author to exchange the two channels

#### Scenario: Exchanged axes in a composition
- **WHEN** a composition holds a horizontal bar series with the count column as `x` and the pathway column as `y`
- **THEN** the chart refuses with the same problem

#### Scenario: Some cells hold no number
- **WHEN** the value column of a bar holds `NA` in one row and a number in each other row
- **THEN** the chart draws the bars of the rows with a number, on a value axis, in the quick path and in a composition

#### Scenario: A transform that leaves no value
- **WHEN** a bar plots the `log10` of a column that holds 0 and -1
- **THEN** the chart refuses, and the problem names the transform and the column

## MODIFIED Requirements

### Requirement: The rules of a publication figure
Each chart MUST obey the rules of a publication figure. One shared module holds each rule, and the shared chart path and each figure module read it. A figure module MUST NOT write an axis style of its own. The rules are these:

- The y title turns 90 degrees, and it sits in the middle beside its axis. The x title sits in the middle under its axis.
- A category axis shows a title only where the block declares one: an axes title, or the declared label of the column. A value axis always shows a title.
- A guide line is thin, gray, and dashed. Its label sits inside the plot at the far end of the line, thus it never covers a tick label.
- A guide line with no label text shows no label, because a bare constant beside a line reads as a plotted value.
- A continuous color scale shows its title and its two end values as static text, and it shows no drag control.
- The number helper formats each end of a color scale in the kind of its column, as a table cell does.
- A small number inside the chart prints as a plain decimal where its magnitude, rounded as the chart shows it, is 0.0001 or more, for example `0.0013`. Under that magnitude it prints in the scientific form of the number helper, for example `4.3e-5`, with each digit at the full text size. No text of a chart holds a superscript exponent, because its minus is not readable at the print size. An estimate of a forest keeps the decimals of its row, and this rule applies to an estimate or a bound under 0.001, which sets no decimals. This rule applies to these texts: the statistics text, the ends of a color scale, and the values of a size legend. It also applies to the p column of a forest and to the label of a p guide line. A table cell and a metric card keep the short form of the number helper, for example `1.3e-3`. A p-value zero keeps its below-resolution form.
- Eight categories or fewer take the Okabe-Ito palette. More categories take a fixed list of 24 distinct colors in a stable order, which opens with the Okabe-Ito set.
- A legend icon matches the form of its series: a line for a line and a step, a filled square for a bar and an area, and a circle for a point.
- The export text is 7 pt at the column width, which is 9.33 px at 96 px for each inch.
- Each category label of a facet panel prints, up to the upright labels that the panel width holds. A label that does not fit its part of the panel width turns 45 degrees. A label that still covers its neighbor turns 90 degrees. The rule measures the page panel at a chart body 900 px wide.
- An axis title never covers a label of its axis. The chart runtime moves a title off its labels. A grid that holds its labels stops that move by default. Thus an option with such a grid states the move on each titled axis.

The shared module also gives a figure the statistics text, the size legend, and the axis builders. The statistics text prints one line for each statistic, in the form `label = value`, at the plot corner that the figure names. Where the reference of a statistic carries a `unit`, the unit follows the value. A percent sign joins the value, for example `27.5%`, and each other unit follows a space, for example `426 days`. The size legend draws three reference circles with their values, formatted by the number helper.

#### Scenario: The y title turns upright in the middle
- **WHEN** the caller derives a bar, a line, a scatter, a box, a violin, or a histogram
- **THEN** the y axis carries its title in the middle, turned 90 degrees

#### Scenario: A category axis shows no raw column name
- **WHEN** the caller derives a bar over a `cluster` column that declares no label
- **THEN** the category axis carries no title, and the value axis carries the title of its column

#### Scenario: A declared category title shows
- **WHEN** the binding declares the label `Cell type` for the category column
- **THEN** the category axis carries the title `Cell type`

#### Scenario: A guide label sits at the far end
- **WHEN** the caller derives a volcano with the default thresholds
- **THEN** each guide line is gray and dashed, and the p guide labels inside the plot at the right end

#### Scenario: An effect guide shows no bare constant
- **WHEN** the caller derives a volcano with the default thresholds
- **THEN** the two effect guides show no label, and no label covers a tick of the x axis

#### Scenario: The color scale prints its ends
- **WHEN** the caller derives a heatmap whose z-score runs from −2 to 2
- **THEN** the scale shows the title with the upper end `2`, the lower end `−2`, and no drag control

#### Scenario: A chart of nine groups takes the wide palette
- **WHEN** the caller derives a line chart with nine groups
- **THEN** the option states the list of 24 colors, and a chart of eight groups keeps the theme palette

#### Scenario: The legend icon matches the series form
- **WHEN** the caller derives a grouped line, a grouped scatter, and a grouped bar
- **THEN** the legend entries carry a line icon, a circle, and a filled square

#### Scenario: A small p-value prints as a power of ten in a chart
- **WHEN** a statistic of a p-value column resolves to `0.00131`, and a table cell of the same column holds the same value
- **THEN** the chart prints `0.0013`, and the table cell prints `1.3e-3`

#### Scenario: A p-value under 0.0001 keeps a readable exponent
- **WHEN** a chart prints the p-value 0.000043
- **THEN** the chart prints `4.3e-5`

#### Scenario: A stored zero keeps the below-resolution form in a chart
- **WHEN** a statistic of a p-value column resolves to `0`
- **THEN** the chart prints `≈0`, and never a bare zero

#### Scenario: A statistic prints its unit
- **WHEN** the statistic `Median` binds a cell that holds 426, and its reference carries the unit `days`
- **THEN** the chart prints `Median = 426 days`

#### Scenario: Each facet label prints
- **WHEN** the caller derives a stacked bar with a facet of two panels over eight donors, and each donor name has twelve characters
- **THEN** each panel prints the eight names, turned 45 degrees, and no name hides

#### Scenario: A category title clears long labels
- **WHEN** the caller derives a horizontal bar over GO terms of 70 characters, and the binding declares the label `GO biological process`
- **THEN** the y axis states the move of its title, and the title in the SVG sits at the left of the longest term

#### Scenario: The export text is 7 pt
- **WHEN** the caller renders the SVG of a chart at the single column
- **THEN** the text of the SVG reads at 9.33 px, which is 7 pt at the column width

### Requirement: The GSEA running enrichment score figure
A `gsea` chart MUST draw the running enrichment score figure of the GSEA paper and of `gseaplot2`. The figure reads the `x` channel for the rank, the `y` channel for the running score, the `hit` channel, the `metric` channel, and the statistics. An optional `group` channel names the gene set of each row. Three stacked panels share one rank axis, and their heights keep the ratio 1.5 : 0.5 : 1.

- The top panel draws the running score of each set as a line in the color of the set.
- The top panel also draws a line at zero, and a dashed mark from zero to the maximum deviation of each set.
- The middle panel draws one thin tick at each hit of each set. Each set has one row in the color of the set.
- The bottom panel draws the ranked metric as a gray area, with a line at zero.
- The three panels share one left edge, one right edge, and one rank range: the smallest and the largest rank of the table.
- Only the bottom panel shows the tick labels and the title of the rank axis.
- The statistics print inside the top panel. They print at the top right when the first set peaks above zero, and at the bottom left when it dips under zero.
- The legend names each set, with one set on each line, under the rank axis. A figure of one set draws no legend.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x`, `y`, `hit`, or `metric` channel
- a channel with a transform or an order
- a hit cell that is not 1 or 0
- two metric values at one rank, because the sets of one figure share one ranked list
- two rows of one set at one rank.

The figure computes these summaries from the rows of the bound table:

- The maximum deviation of each set: the first vertex of the largest absolute running score.
- The drawn vertices of each curve. A curve of 1000 vertices or fewer draws each vertex.

A longer curve keeps the first and the last vertex, and each vertex at a stride of `ceil(n / 1000)` places. It also keeps each turn of the curve, each vertex beside a crossing of zero, each hit, and the maximum deviation. The curve drops each other vertex. A running score falls in a straight line between two hits, thus the kept vertices hold each corner of the curve. The figure never drops a hit tick. Thus a figure of three sets over a ranked list of about ten thousand genes stays under the coordinate bound of the SVG export.

#### Scenario: Three panels share the rank axis
- **WHEN** the caller derives a `gsea` chart over the running scores of two sets
- **THEN** the option holds three grids with one left edge and the heights 1.5 : 0.5 : 1
- **AND** the three x axes share one rank range, and only the bottom axis shows its labels and its title

#### Scenario: The top panel draws the running score of each set
- **WHEN** the caller derives a `gsea` chart over two sets
- **THEN** the top panel holds one line for each set in the palette color, and a line at zero
- **AND** each set carries a dashed mark from zero to its maximum deviation

#### Scenario: The middle panel draws a tick at each hit
- **WHEN** a set holds ten rows with a hit of 1
- **THEN** the middle panel draws ten ticks in the row and the color of that set

#### Scenario: The bottom panel draws the metric as an area
- **WHEN** the caller derives a `gsea` chart
- **THEN** the bottom panel draws the ranked metric one time as a gray area, with a line at zero

#### Scenario: The statistics print inside the top panel
- **WHEN** the block binds the statistics `NES` and `FDR`, and the first set peaks above zero
- **THEN** the top right of the top panel prints `NES = 2.22` and `FDR = 0.0016`

#### Scenario: A long ranked list thins its drawn vertices
- **WHEN** the caller derives a `gsea` chart of three sets over 9790 ranks
- **THEN** each line keeps each hit, each turn, and the maximum deviation of its set
- **AND** the middle panel keeps each hit tick, and the SVG export draws the figure

#### Scenario: A hit that is not 1 or 0 refuses
- **WHEN** a hit cell holds `True`
- **THEN** the render returns a `RenderProblem` that names the hit column, the value, and the rank

#### Scenario: Two metric values at one rank refuse
- **WHEN** two sets hold different metric values at one rank
- **THEN** the render returns a `RenderProblem` that states that the sets of one figure share one ranked list

### Requirement: The Kaplan-Meier figure
A `km` chart MUST draw the Kaplan-Meier figure of `survminer` and of the KMunicate study. The figure reads the `x` channel for the time, the `y` channel for the survival, and the statistics. It also reads the optional channels `group`, `low`, `high`, `censor`, and `risk`. The figure plots the survival of the table, and it fits no curve.

- Each group draws a step line in the color of the group. The line starts at 1 at time 0, and it holds its value until the next row.
- The band between `low` and `high` draws as a step band in the color of the group, under the line.
- Each row with a `censor` count above zero carries a thin upright tick on its curve.
- The number-at-risk table draws under the plot, with one row for each group. Each group name takes the color of its curve. The table prints one count at each tick of the time axis.
- A dashed gray line marks the survival 0.5 from time 0 to the largest median. A dashed drop line goes from 0.5 to the time axis at the median of each curve.
- The statistics print at the top right of the plot.
- The survival axis holds 0 to 1. The time axis starts at 0 and ends at the last time of the table.
- The tick step of the time axis is the smallest nice step at or over one fifth of the last time. Thus the span from 0 to the last time holds five steps at most. A nice step is 1, 2, 2.5, or 5 times a power of ten. For example, a last time of 1,022 days gives the step 250 and the ticks 0, 250, 500, 750, and 1,000.
- The legend names each group at the top of the chart. A figure of one curve draws no legend.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` channel or no `y` channel
- a channel with a transform or an order
- a survival under 0 or over 1, because the axis holds 0 to 1
- a bound on the wrong side of its survival.

The figure computes these summaries from the rows of one group:

- The number at risk at a tick: the `risk` value of the first row at or after the tick. Past the last row of the group, the count is 0.
- The median: the time of the first row whose survival is 0.5 or less. A curve that stays above 0.5 has no median and no drop line.

#### Scenario: Each group draws a step line from 1
- **WHEN** the caller derives a `km` chart whose first row of a group sits at time 5
- **THEN** the line of that group starts at time 0 at the survival 1, and it steps at each row

#### Scenario: The band draws as a step band
- **WHEN** the block names `low` and `high`
- **THEN** each group draws its band as two stacked step series in its color, and the band takes no legend entry of its own

#### Scenario: A censored row carries a tick
- **WHEN** a row holds a `censor` count of 3
- **THEN** a thin upright tick sits on the curve at the time and the survival of that row

#### Scenario: The risk table reads the counts at the axis ticks
- **WHEN** the time axis ticks at 0, 200, 400, 600, and 800, and the last row of a group sits at 765
- **THEN** the table row of that group prints the risk of the first row at or after each tick, and 0 at 800

#### Scenario: The median lines reach each curve that crosses 0.5
- **WHEN** one curve falls to 0.489 at time 426, and the other curve falls to 0.494 at time 270
- **THEN** a line at 0.5 runs from 0 to 426, and two drop lines sit at 270 and at 426

#### Scenario: The statistics print at the top right
- **WHEN** the block binds the statistic `Log-rank p` to a p-value cell that holds 0.00131
- **THEN** the top right of the plot prints `Log-rank p = 0.0013`

#### Scenario: A survival outside 0 to 1 refuses
- **WHEN** a row holds the survival 100
- **THEN** the render returns a `RenderProblem` that names the row, the value, and the survival column

### Requirement: The forest figure
A `forest` chart MUST draw the forest figure of `forestplot` and of `forestploter`. The figure reads the `y` channel for the term and the `x` channel for the estimate. It also reads the optional channels `low`, `high`, `p`, and `size`.

- The rows read top-down in the order of the table. An `orderBy` on the `y` channel sorts them.
- The x axis is logarithmic when each estimate and each bound is above zero. Each end of the axis sits at a nice ratio: 1, 2, 2.5, 4, or 5 times a power of ten. The lower end is the largest nice ratio at or under the data and 1. The upper end is the smallest nice ratio at or over the data and 1.
- A table with a value at or under zero holds differences. Its x axis is linear.
- A thin solid gray line marks no effect: 1 on a log axis, and 0 on a linear axis.
- Each estimate draws as a dark square. The `size` channel sets the area of each square, thus the side grows with the square root of the value.
- The interval of each row draws as a line with a cap at each bound.
- A text column at the right prints each estimate with its interval, for example `0.53 (0.38–0.75)`. The title of the column is the title of the x axis.
- The estimate and its two bounds print with the same count of decimals. The count is 2 when each value that is not zero is 0.1 or more in magnitude. Else the count gives two significant digits to the smallest value of the row, for example `0.052 (0.012–0.230)`.
- A negative value prints the typographic minus. A negative bound joins the interval with the word `to`, for example `−0.40 (−0.90 to 0.10)`. A dash beside a minus reads as a range of the wrong sign.
- A second text column prints the `p` value as each number of a chart prints, where the block names the channel. The `p` channel names a p-value column whatever its name, thus each cell takes the kind of a p-value. A stored zero prints the bound under the smallest positive value of the column, for example `<0.0002`. A column with no positive value prints `≈0`.
- A term name breaks at its spaces into lines of 18 characters, and it holds 2 lines at most. A longer name ends with an ellipsis. The square of each row names the whole term in its tooltip.
- The term column draws no axis line and no tick. The chart holds the terms and the two text columns inside its edges, at the page width and at each export width. Each export scales the offset of a text column with its text size.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` channel or no `y` channel
- a transform on a channel, or an order on a channel other than `y`
- a term that holds two rows, because the two squares would share one line
- a bound on the wrong side of its estimate.

The figure computes one summary: the two nice ratios at the ends of the log axis.

#### Scenario: The rows read in table order
- **WHEN** the caller derives a `forest` chart over five Cox terms
- **THEN** the first term of the table sits at the top, and the y axis runs top-down

#### Scenario: The log axis ends at nice ratios
- **WHEN** the smallest bound is 0.376 and the largest bound is 3.05
- **THEN** the x axis is logarithmic from 0.25 to 4, with a solid gray line at 1

#### Scenario: The text columns print the estimate and the p value
- **WHEN** a row holds the estimate 0.5318, the bounds 0.3758 and 0.7526, and the p value 0.000364
- **THEN** the estimate column prints `0.53 (0.38–0.75)`, and the p column prints `0.00036`

#### Scenario: The p column formats as a p-value whatever its name
- **WHEN** the `p` channel names the column `wald`, one row holds 0, and the smallest positive value of the column is 0.000109
- **THEN** the p column prints `<0.0002` for the zero, and never a bare `0`

#### Scenario: A ratio near 1 prints two decimals
- **WHEN** a row holds the estimate 1.0153, and the bounds 0.9960 and 1.0349
- **THEN** the estimate column prints `1.02 (1.00–1.03)`

#### Scenario: A long term fits the single column
- **WHEN** the caller exports a `forest` chart with the term `Karnofsky score (physician)` at the single column
- **THEN** the term prints on two lines, and the terms, the estimate column, and the p column show whole inside the file

#### Scenario: The size channel sets the area of a square
- **WHEN** two rows hold the sizes 100 and 25
- **THEN** the side of the first square is two times the side of the second square

#### Scenario: A term of two rows refuses
- **WHEN** two rows name the term `Age (per year)`
- **THEN** the render returns a `RenderProblem` that names the term

### Requirement: The Manhattan figure
A `manhattan` chart MUST draw the Manhattan figure of qqman and of GWAS papers. The figure reads the `x` channel for the cumulative position, the `y` channel for the p-value, and the `group` channel for the chromosome. It also reads the optional `label` channel. The figure applies `neg_log10` to the p-value.

- Each chromosome draws one series. The chromosomes alternate between the blue of the palette and the muted gray.
- The chromosomes read in genome order, whatever the order of the rows. The numbered chromosomes come first in numeric order, then X, Y, and MT, then each other name in text order. A `chr` prefix takes no part in the order. The alternate colors, the printed names, and the lead names read this order.
- A stored p-value of 0 draws an upward triangle at the largest finite −log10 p of the table, in the color of its chromosome. Where no finite p passes the genome-wide line, the triangle draws one unit over the line.
- The name of a chromosome sits under the middle of its points. The position axis shows no tick labels, and no legend draws.
- The derivation measures the chromosome names in the frame of each render, as the volcano measures its names. Each text centers under the middle of its chromosome. The width of a text is 0.6 of the text size for each character.
- A name prints only when its text starts half of the text size or more past the end of the last printed name. The first name always prints. Thus two names never print on top of each other at any size. On a page narrower than its frame, the runtime also hides a name that overlaps another.
- A guide line marks the genome-wide threshold 5e-8. Its label `p 5e-8` sits over the line at the right end, inside the plot. Thus it stays clear of the axis and of the chromosome names. The box of the label is kept free when the lead names find their places, thus no lead name covers it. A second guide line marks the suggestive threshold 1e-5 with no label.
- The ten most significant lead variants can show the text of the `label` column, one for each chromosome at most. A render tries these leads in the order of their p-value while the summed width of their text fits the width of its frame. Thus a narrow export tries fewer names, and each name keeps room beside its peak.
- The derivation places each name as the volcano places its names, over its peak first, then at the right and at the left. A name over a peak near a side edge moves along the position axis until it fits inside the plot.
- The lead names and the chromosome names place again for each render. Each export takes the names of its size, as for the volcano names. The box of the guide label is measured in the frame of each render. On a page narrower than its frame, the runtime also hides a lead name that overlaps another name.
- The position axis spans the drawn positions. The p axis starts at zero, and it holds the genome-wide line.

The figure computes these summaries from the rows of each chromosome:

- The middle: the mean of the smallest and the largest drawn position.
- The lead variant: the row with the smallest p-value under 5e-8 that carries a name. A stored zero is the smallest p-value. A tie keeps the row at the smaller position.
- The labeled leads: the ten leads with the smallest p-value over the genome. A tie keeps the lead at the smaller position.
- The tried leads of each render: the labeled leads in order, while the summed width of their text fits the width of the frame.
- The place of each tried lead name in each frame, by the rule of the volcano names.
- The printed chromosome names of each frame.

The figure MUST refuse a block with no `x`, `y`, or `group` channel. The problem names the channel.

#### Scenario: The chromosomes alternate their colors
- **WHEN** the caller derives a `manhattan` over three chromosomes
- **THEN** the three series take the blue, the gray, and the blue

#### Scenario: The row order does not change the figure
- **WHEN** the caller derives a `manhattan` over one table sorted by position, and over the same table sorted by p-value
- **THEN** the two options give the same color to each chromosome, the same chromosome names, the same lead names, and the same axes

#### Scenario: The chromosomes read in genome order
- **WHEN** the rows name the chromosomes `MT`, `10`, `X`, `2`, `Un`, `1`, and `Y` in this order
- **THEN** the names read `1`, `2`, `10`, `X`, `Y`, `MT`, and `Un`, and the colors alternate in that order from the blue

#### Scenario: A stored zero leads its chromosome
- **WHEN** a variant of chromosome 2 holds the stored p-value 0
- **THEN** an upward triangle in the color of chromosome 2 draws at the largest finite −log10 p of the table
- **AND** the variant shows its name first

#### Scenario: The chromosome names sit under their points
- **WHEN** the drawn positions of chromosome 1 run from 1,082,207 to 248,900,000
- **THEN** the name `1` sits under the position 124,991,103.5 at the x axis

#### Scenario: The lead variants show their names
- **WHEN** chromosome 1 holds two rows under 5e-8, chromosome 2 holds one row under 5e-8 and one row at 3e-6, and chromosome 3 holds none
- **THEN** the row with the smaller p-value of chromosome 1 and the row under 5e-8 of chromosome 2 show their names, and no other row does

#### Scenario: Ten leads show their names
- **WHEN** each of twelve chromosomes holds one lead under 5e-8
- **THEN** the ten leads with the smallest p-values show their names, and the two weakest leads show none

#### Scenario: A lead name keeps clear of the guide label
- **WHEN** a lead variant just over the genome-wide line sits at the right end of the position axis
- **THEN** the label of the line sits over the right end of the line
- **AND** the name of the lead sits outside the box of that label

#### Scenario: A crowded chromosome name does not print
- **WHEN** in the page frame, the text of chromosome 2 starts 4.2 px after the end of the text of chromosome 1, and the text size is 12 px
- **THEN** the names `1` and `3` print, and the name `2` does not

#### Scenario: No name covers a name at any size
- **WHEN** the caller derives a `manhattan` over an excerpt of the BMI GWAS, and makes the export option of each export size
- **THEN** in the frame of the page and of each export size, no two lead-name boxes overlap
- **AND** each chromosome name starts at least half of the text size past the end of the name before it

#### Scenario: The 89 mm file prints fewer names
- **WHEN** the caller exports the Manhattan plot of the BMI excerpt at 89 mm and at 183 mm
- **THEN** the 89 mm file prints fewer lead names and fewer chromosome names than the 183 mm file

#### Scenario: A manhattan with no chromosome refuses
- **WHEN** the block names no `group` channel
- **THEN** the render returns a `RenderProblem` that states that the `manhattan` chart needs a column for the `group` channel

### Requirement: The registry of the figure modules
A chart type MUST derive through its figure module where one registers. The registry maps a chart type to its module, and the derivation asks the registry before every other path. A base type with no module MUST keep its fixed rule. A preset with no module MUST refuse, and the problem names the preset. This rule applies to each figure preset, and to the `volcano`, the `ma`, the `manhattan`, and the `km`. Each of these draws elements that no composition holds. The heatmap has no fixed rule beside its module, because no fixed rule draws its annotation strips. Thus a heatmap with no module refuses as a preset does.

A module MUST state the members of the block that it reads: the channels, the statistics, the track, the trees, and the focus. The derivation MUST refuse each other member before the module runs, and the problem names the member. A module is a pure function of the block, the rows, and its context, and its option holds no function.

The context MUST give the module the declarations of the bound table, the statistics, and the track. It MUST also give the tree of each axis and the page text size. Each statistic comes with its label, its value, and its shown text. The number helper formats the shown text in the kind of its locator column. The context MUST also give the composition machinery.

A chart type with no module MUST refuse the members of the canonical figures: `shape`, `p`, `censor`, `risk`, `hit`, `metric`, `tracks`, the statistics, the track, and the trees. The refusal names the chart types that read the member. A composition MUST refuse the statistics, the track, and the trees, because it draws one grid over one table. A value entry that lacks a statistic, the track, or a tree that the block declares MUST give a `missing-value` problem.

The layout discipline and the figure rules MUST apply to the option of a module, as to each other chart.

#### Scenario: A registered preset takes its module
- **WHEN** a module registers for the `volcano` type
- **THEN** the derivation draws the option of the module, and the layout discipline applies to it

#### Scenario: An unregistered volcano refuses
- **WHEN** no module registers for the `volcano` type
- **THEN** the render returns a `RenderProblem` that states that the `volcano` figure is not available yet

#### Scenario: A figure preset with no module refuses
- **WHEN** the caller derives a `pca` chart and no module registers for it
- **THEN** the render returns a `RenderProblem` that states that the `pca` figure is not available yet

#### Scenario: A module refuses a member that it does not read
- **WHEN** a module reads `x` and `y`, and the block names a `group` channel
- **THEN** the render returns a `RenderProblem` that names the chart type and the `group` channel

#### Scenario: A channel of the canonical figures refuses on a base type
- **WHEN** the caller derives a line with a `shape` channel
- **THEN** the render returns a `RenderProblem` that names the `shape` channel, and the `pca` and `scatter` charts

#### Scenario: A statistic reaches the module with its shown text
- **WHEN** a module reads the statistics, and a statistic of a p-value column resolves to `0.00123`
- **THEN** the context gives the statistic with the label of the block and the shown text `0.0012`

#### Scenario: A composition refuses the statistics
- **WHEN** a composition block carries one statistic
- **THEN** the render returns a `RenderProblem` that states that a composition reads no statistics

#### Scenario: A tree reaches the module with its columns
- **WHEN** a module reads the trees, and the block binds a tree on each axis
- **THEN** the context gives the rows of each tree with its parent, child, and height columns

#### Scenario: A tree refuses on a chart that draws none
- **WHEN** the caller derives a bar with a tree of `x`
- **THEN** the render returns a `RenderProblem` that names the tree and the `heatmap` chart

### Requirement: The volcano plot figure
A `volcano` chart MUST draw the volcano figure of DESeq2 papers and of EnhancedVolcano. The figure reads the `x` channel for the effect, the `y` channel for the p-value, the optional `label` channel, and the thresholds. The figure applies `neg_log10` to the p-value.

- The figure splits the rows into three categories at the thresholds: down, up, and below a threshold. The third category holds each row that does not pass the two thresholds, thus its name MUST NOT say that a row is not significant. The thresholds default to `0.05` and `1`. The guide lines read the same two values, thus the split lands on the lines.
- The null points draw under the signal points, in the muted gray and smaller. The down points take the blue of the palette, and the up points take its vermilion.
- The legend names each category with the count of its points, for example `Up (118)`.
- The ten most significant signal points that carry a name show the text of the `label` column. The derivation places each name, and a thin leader line joins the name to its point. A name tries the right side, the left side, and the top of its point, then one line further away at each step.
- A name MUST NOT cover another name, a leader line, or a point, and a leader line MUST NOT cross a name or a point. Where no place is free, the name takes the place that covers the fewest points and no name. A name that finds no place clear of the other names draws nothing.
- The derivation places the names one time for each render: the page and each export size. A render measures each place in its frame, that is, a plot size in pixels and the text size of the render. Each frame is a little smaller than the plot that the runtime draws at that size. Thus a name that is clear in the frame is clear in the drawn plot.
- The frames are these:
  - the page: 760 × 285 px at the 12 px text.
  - the 89 mm export: 260 × 160 px at the 9.33 px text.
  - the 183 mm export: 580 × 245 px at the 9.33 px text.
  - the slide: 1600 × 760 px at the 24 px text.
- The page draws the names of the page frame. The option also holds the names of each export size under the export width. The export option takes the names of its width in place of the page names. Thus each SVG file and each PNG file print the names of their own size. No two names print on top of each other at any size.
- The page frame reads a window 1280 px wide. On a narrower window, the plot is smaller than its frame. Thus the runtime also hides a name that overlaps another name.
- The names ride one series after the points. Thus the names draw over the points.
- The effect axis is symmetric around zero. Each end is the round number at or past the largest effect and the effect threshold.
- The p axis starts at zero.
- A row with no p-value draws no point, and it counts in no category.
- A stored p-value of 0 states that the true p sits under the resolution of the test, and `neg_log10` gives it no value. Such a row draws an upward triangle at the largest finite −log10 p of the table. Where no finite p passes the significance line, the triangle draws one unit over the line. The effect of the row selects its category, as for each other row. The row counts in that category, and it can show its name.
- The label of the p guide prints the threshold as each number of a chart prints, for example `p 1e-7`.

The figure computes these summaries from the rows:

- The count of each category: the count of the rows that the split puts in it.
- The labeled rows: the signal rows with a name, in the order of the p-value, at most ten. A stored zero comes first. A tie keeps the order of the rows.
- The place of each name in each frame: the first free place in the order of the sides and the steps, in the order of the labeled rows.

The figure MUST refuse a block with no `x` channel or no `y` channel, and a `group` channel. The problem names the channel.

#### Scenario: The null points draw under the signal points
- **WHEN** the caller derives a `volcano` over the pasilla table
- **THEN** the null series is gray, its points are smaller, and it draws under the down series and the up series

#### Scenario: The legend counts each category
- **WHEN** the table holds 107 down rows, 118 up rows, 8,541 null rows, and some rows with no p-value
- **THEN** the legend reads `Down (107)`, `Up (118)`, and `Below a threshold (8,541)`

#### Scenario: Ten signal points show their names
- **WHEN** the most significant signal row carries no name, and the eleventh signal row carries a name
- **THEN** the ten signal rows after the first show their names, and the null rows show none

#### Scenario: No name covers a name or a point
- **WHEN** the caller derives a `volcano` over the pasilla table
- **THEN** the box of each name overlaps no other box and holds no point, and each name carries a leader line to its point

#### Scenario: No name covers a name at any size
- **WHEN** the caller derives a `volcano` over the pasilla excerpt, and makes the export option of each export size
- **THEN** in the frame of the page and of each export size, the box of each name overlaps no other box
- **AND** the export option holds no member that is not a field of the chart runtime

#### Scenario: A narrow page hides an overlapped name
- **WHEN** the caller derives a `volcano`
- **THEN** the series of the point names tells the runtime to hide a name that overlaps another name

#### Scenario: A stored zero draws at the top as a triangle
- **WHEN** a gene with the effect −2.5 holds the stored p-value 0
- **THEN** an upward triangle in the down color draws at the largest finite −log10 p of the table
- **AND** the gene counts in the down category, and it shows its name first

#### Scenario: A significant gene with a small effect
- **WHEN** a gene holds the adjusted p-value 1e-9 and the effect 0.4, and the thresholds are the defaults
- **THEN** the gene counts in the category `Below a threshold`, and no text of the legend calls it not significant

#### Scenario: The p guide prints a power of ten
- **WHEN** the block declares the significance threshold 1e-7
- **THEN** the label of the p guide reads `p 1e-7`, and the default guide reads `p 0.05`

#### Scenario: The effect axis is symmetric
- **WHEN** the largest effect is 5.93
- **THEN** the effect axis spans from −6 to 6

### Requirement: The regional association plot figure
A `locuszoom` chart MUST draw the regional association plot of LocusZoom. The figure reads these channels:

- `x`: the position in base pairs on one chromosome.
- `y`: the p-value. The figure applies `neg_log10` to it.
- `color`: the r² of each variant with the lead variant.
- `label`: the name of each variant. This channel is optional.
- `metric`: the recombination rate in cM/Mb. This channel is optional.
- `group`: the chromosome of each row. This channel is optional.
- `track`: the genes of the region. The track is optional.

The figure draws these elements:

- Each point takes the color of its r² bin: navy for 0 to 0.2, sky blue for 0.2 to 0.4, green for 0.4 to 0.6, orange for 0.6 to 0.8, and red for 0.8 to 1. A bin holds its lower end, and the highest bin also holds 1. A point with a higher r² draws on top.
- A point with no r² draws in gray under the colored points.
- One legend over the plot gives the title `r²`, the five bins, and the gray entry `No r²`. A click on the legend hides no point. Each export keeps the icons of the legend at their size.
- The lead variant draws as a purple diamond over its point, and its name sits on top of the diamond.
- The recombination rate draws as a blue line on a right axis, from the rows in position order. The right axis starts at 0, and it ends at the round number at or past the largest rate. Its title is the declared label of the column, else `Recombination rate (cM/Mb)`.
- A guide line marks the genome-wide threshold 5e-8. The p axis starts at 0, and it holds the guide line and the lead.
- The label `p 5e-8` of the guide line sits over the line, inside the plot. It starts at the first free spot from the left end. In a free spot, no variant and no part of the recombination line meets the box of the label. Thus the label stays clear of the right axis and of the recombination line.
- If no spot is free, the label starts at the first spot where the fewest marks meet its box. A halo of the page color around each letter keeps the label clear of those marks.
- The position axis reads in megabases. The chart runtime takes no function in the option. Thus the axis hides its own labels, and a series of named points prints each tick name.
- The axis ends at the smallest and the largest position. The tick step is the smallest round step that gives 5 steps or fewer across them. A tick sits at each multiple of the step. Each tick name has the decimals of the step, for example `54.0` for a step of 0.1 Mb.
- The title of the position axis is the declared label of the column with the unit `(Mb)`. A declared unit in parentheses changes to `(Mb)`. With no label, the title names the chromosome of the `group` column, for example `Position on chr16 (Mb)`. With no chromosome, the title is `Position (Mb)`.
- Each gene of the track draws as a line under the plot, with its name in italics under the line. The window clips each gene, and a gene outside the window draws nothing. The name of a gene stays inside the window.
- The track gives no strand column to the figure, thus a gene draws no strand arrow.
- A stored p-value of 0 draws an upward triangle, as the Manhattan figure draws it. The triangle takes the color of its r² bin.

The figure computes these summaries from the rows:

- The lead variant: the row with the largest −log10 p. A stored zero is the largest. A tie keeps the row at the smaller position, then the first row.
- The window: the smallest and the largest position, and the tick step.
- The start of the guide label. The box of the label reads the single-column export, because there the label takes the largest share of the plot. Thus a spot that is free at that size is free at each size.
- The lane of each gene. The genes take the lanes in the order of their starts. A gene takes the first lane where its line and its name overlap no earlier gene. The width of a name is its width at the single-column export. A band of more than 3 lanes makes the chart body taller.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x`, `y`, or `color` channel
- a transform or an order on the `x`, `color`, `metric`, or `group` channel
- a position that is not a number. The problem names the row and the cell.
- a `group` column with 2 chromosomes or more. The problem names 2 of them.
- an r² less than 0 or more than 1. The problem names the row and the value.
- a track that does not hold a named column

#### Scenario: The points take the LD bins
- **WHEN** the caller derives a `locuszoom` whose rows hold the r² values 0.05, 0.3, 0.5, 0.7, and 0.93
- **THEN** the legend gives the five bins from red to navy and the gray entry `No r²`
- **AND** each point takes the color of its bin

#### Scenario: A variant with no r² draws gray
- **WHEN** a variant holds a p-value and an empty r² cell
- **THEN** the variant draws in gray under the colored points

#### Scenario: The lead variant is a purple diamond
- **WHEN** the variant `rs1558902` holds the smallest p-value of the rows
- **THEN** a purple diamond draws at its point, and the name `rs1558902` sits on top of it

#### Scenario: The recombination line reads the right axis
- **WHEN** the rows hold the rates 0.1 to 31 cM/Mb in no order of position
- **THEN** a blue line joins the rates in position order on a right axis from 0 to 40

#### Scenario: The position axis reads in megabases
- **WHEN** the positions of chromosome 16 run from 53,650,000 to 54,080,000
- **THEN** the axis runs from 53.65 to 54.08 Mb, with the tick names `53.7`, `53.8`, `53.9`, and `54.0`
- **AND** the axis title is `Position on chr16 (Mb)`

#### Scenario: The genes take lanes that do not overlap
- **WHEN** the track holds `RPGRIP1L` and `MIR1972`, whose spans overlap, and `AKTIP` outside the window
- **THEN** `RPGRIP1L` and `MIR1972` draw in two lanes
- **AND** `AKTIP` draws nothing

#### Scenario: The guide label starts at the left end
- **WHEN** no variant and no part of the recombination line meets the box of the label at the left end
- **THEN** the label `p 5e-8` sits over the guide line at the left end of the plot, far from the right axis

#### Scenario: The guide label moves past the recombination line
- **WHEN** the recombination line crosses the box of the label in the first 200 kb of the window
- **THEN** the label starts after those 200 kb

#### Scenario: The guide label takes the spot of the fewest crossings
- **WHEN** the recombination line crosses the box of the label at each spot of the window
- **THEN** the label starts at the first spot of the fewest crossings, and a halo of the page color surrounds each letter

#### Scenario: Two chromosomes refuse
- **WHEN** the `group` column holds `16` and `17`
- **THEN** the render returns a `RenderProblem` that names the two chromosomes

#### Scenario: An r² outside 0 to 1 refuses
- **WHEN** row 9 holds the r² 1.2
- **THEN** the render returns a `RenderProblem` that names the row and the value
