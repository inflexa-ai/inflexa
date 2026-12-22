## MODIFIED Requirements

### Requirement: A dense category axis prints the labels that its plot holds
The renderer MUST thin the upright x labels of a report chart after the layout discipline. One label takes 1.3 times the text size. The plot holds `fit = floor(width / line)` labels. An axis with more categories than `fit` MUST take the interval `ceil(count / fit) − 1`. The width is the page body of 600 px less the side margins of the grid. A facet panel uses its own width. A thinned chart with no tooltip MUST get the axis tooltip, thus a reader can name each bar. The export MUST calculate the interval again at 0.8 times its width and at its text size. The chat display keeps the interval 0.

#### Scenario: A bar of 200 samples thins its labels
- **WHEN** the caller derives a bar over 200 samples
- **THEN** the labels turn 90 degrees, and the axis prints 29 labels

#### Scenario: Each facet panel thins its labels
- **WHEN** the same bar has a facet of two panels
- **THEN** each panel prints 17 labels

#### Scenario: The single column thins again
- **WHEN** the export draws that bar at the single column
- **THEN** the axis prints 20 labels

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
- Each category label of a facet panel prints, up to the upright labels that the panel width holds. A label that does not fit its part of the panel width turns 45 degrees. A label that still covers its neighbor turns 90 degrees. The rule measures the page panel at a chart body 600 px wide.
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

#### Scenario: A small p-value prints as a plain decimal in a chart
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

### Requirement: The navigation of the file
The page MUST hold a left-side navigation with one anchor for each top-level section. Each anchor MUST target its section by the section block id, with a prefix that keeps it apart from the anchor of a source.

The links MUST need no script.

#### Scenario: The navigation lists the top-level sections
- **WHEN** the caller renders a document with three top-level sections
- **THEN** the navigation holds three anchors, and each anchor targets its section id

### Requirement: The citation card is a bibliography entry
The citation card MUST render the short citation of its pinned record, the note of the block, and the external id as a person writes it, for example `PMID 26997480`. A card with a short citation MUST link it to the address of the paper: PubMed, the DOI resolver, or arXiv, built from the id. The link is a navigation and it loads nothing, thus the stand-alone rule holds. A key with no pinned record renders the id and the note alone, because absence is a normal condition. The marker of the card joins the one reference ladder, and the entry of the key joins the References appendix.

#### Scenario: The card renders the bibliography
- **WHEN** a citation block binds `pmid:26997480` and the pinned record carries `Hugo et al. 2016`
- **THEN** the card shows the bracket marker, the short citation, the note, and a PubMed link for the id

#### Scenario: A record-less key still renders
- **WHEN** a citation block binds a key that the record map does not hold
- **THEN** the card shows the bracket marker, the id, and the note, with no link

### Requirement: Each evidentiary binding joins the References appendix
The binding of each evidentiary block MUST join the ladder: the metric value, the table, the chart, and the figure beside the claim and the citation. The card shows the marker, and the appendix entry names the path in its entry form.

A chart MUST also mark its track and each of its statistics. The caption line of the chart carries one marker for each reference, in block order: the binding, the track, then each statistic. The appendix lists each one, and a statistic lists with its path and its locator.

#### Scenario: A bound table gains its appendix entry
- **WHEN** the caller renders a table block over a pinned artifact
- **THEN** the card carries a marker, and the appendix names the path

#### Scenario: A chart marks its track and its statistics
- **WHEN** the caller renders a chart with a track and two statistics
- **THEN** the caption line carries four markers in block order, and the appendix holds four entries

### Requirement: The zoom of a chart in the file
A chart of a dense cartesian type MUST carry a zoom control, an undo control, and a restore control at the top right of its body: `scatter`, `embedding`, `volcano`, `ma`, `manhattan`, `qq`, and `locuszoom`. Each other chart MUST carry no control. A chart narrower than 560 px MUST show no control, because the legend of a figure can reach that place. The controls MUST lie in the free band of the chart body, and the still picture MUST hold no control.

A track under the plot, for example the genes of a `locuszoom`, MUST follow the x range of the plot through the zoom, the undo, and the restore.

#### Scenario: The genes follow the plot
- **WHEN** a reader zooms a `locuszoom` to 1.4 to 1.6 Mb
- **THEN** the gene track shows 1.4 to 1.6 Mb, and a gene from 1.1 to 1.5 Mb shows its part from 1.4 Mb
- **AND** the undo gives the two their full range

#### Scenario: A bar gets no zoom
- **WHEN** a reader opens a file with a bar chart
- **THEN** the chart shows no control
