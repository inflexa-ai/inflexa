# report-render Specification

## Purpose

Define the deterministic renderer of a report document. A block document becomes
one HTML page through a pure function, and no agent writes markup. The inputs are
the valid `ReportDocument` and the values that resolution gives, keyed by block
id. The output is one string.

The renderer removes a class of defect by construction. An empty page, an
unrendered marker, and a local asset reference that does not resolve each exist
only when an agent can write bad markup, and here it cannot. The renderer makes
each layout decision, and it owns the escaping.

The caller adapts each `ResolvedValue` of the `report-snapshot` resolution model
into the render value union, and the caller computes the figure source. Thus the
renderer holds no policy about where image bytes live. The chart derivation obeys
the layout discipline of the `echart-layout` capability through
`normalizeEchartSpec`.

## Requirements

### Requirement: A pure and deterministic render function
The renderer MUST turn a report view into one HTML string. It MUST read no file, write no file, and use no clock, no random value, and no locale formatting. The same view MUST give the same bytes.

#### Scenario: The same inputs give the same bytes
- **WHEN** the caller renders the same view two times
- **THEN** the two HTML strings are identical byte for byte

#### Scenario: The render needs only in-memory inputs
- **WHEN** the caller renders a view built in memory
- **THEN** the render completes with no directory and no file on disk

### Requirement: The value-map contract
The build of the report view MUST take the values keyed by block id, as a closed union: a scalar, a table, a figure source string, and a citation echo. The caller adapts each `ResolvedValue`, and the caller computes the figure source. A claim MUST take no value entry, because a claim renders from its references alone.

#### Scenario: A missing value is a typed problem
- **WHEN** the caller builds the view of a document with a metric block and no value entry for it
- **THEN** the build returns a `RenderProblem` that names the block id, and no view

#### Scenario: A wrong value shape is a typed problem
- **WHEN** the caller builds the view of a chart block whose value entry is a scalar
- **THEN** the build returns a `RenderProblem` that names the block id and the expected shape

#### Scenario: The problems collect
- **WHEN** two blocks lack their value entries
- **THEN** the build returns both problems in one result

### Requirement: The number format of a resolved value
The renderer MUST format each numeric value that it shows, through one number helper and its closed set of kinds. The kinds are `scientific`, `compact`, `compact-scientific`, `identifier`, and `below-resolution`. The helper applies to the metric value and to each numeric table cell. The renderer picks the kind by magnitude and by column meaning, and no block carries a format field.

A zero in a column whose meaning is a p-value MUST NOT render as a bare `0`. In a table, the cell MUST render `<` the smallest positive value of the same column, rounded up to one significant digit. A stored zero means that the true value sits under the resolution of the estimator, and the smallest positive neighbor bounds that resolution from above. Thus the shown claim is always true. When the column holds no positive value, and on a metric, the form MUST be `≈0`. The raw stored cell MUST ride in the `title` attribute. A zero outside a p-value column keeps its `0`, because a zero count and a zero effect are real values. The bound reads in the notation of its column: plain from the scientific floor up, and exponential below it.

A negative shown form MUST print the typographic minus, and the raw stored cell keeps its own text. Thus a card and an axis title read one glyph.

The chart option rides as inline JSON, thus no function can format an axis tick. The derivation MUST bound an axis only where a static option field can state the bound. The count axis of a histogram holds whole ticks. Every other axis keeps the tick algorithm of the chart runtime.

When the shown form hides digits, the element MUST carry the full digits in its `title` attribute. When the shown form hides no digit, the element carries no `title` attribute. The helper MUST be deterministic: it reads no locale, thus the same value gives the same text on every host.

The kind resolution MUST read a declared column meaning first, and the name guess is the fallback for an undeclared column. A declared meaning replaces the name test alone, and the magnitude arms stay. Thus a declared column renders byte-identically to a name-matched column of the same nature.

#### Scenario: A p-value renders in the scientific kind
- **WHEN** the caller renders a metric whose value resolves to `0.0000427777663038`
- **THEN** the card shows a scientific form such as `4.3e-5`, and the `title` attribute holds the full digits

#### Scenario: A long float renders with few significant digits
- **WHEN** the caller renders a table cell that holds `-3.089028528355109`
- **THEN** the cell shows a short form with the typographic minus, and the `title` attribute holds the full digits

#### Scenario: A negative card reads the minus glyph
- **WHEN** the caller renders a metric whose value resolves to a negative number
- **THEN** the shown form carries the typographic minus, and the raw text stays in the `title` attribute

#### Scenario: A count renders in the compact kind
- **WHEN** the caller renders a value that is a large integer count such as `14201`
- **THEN** the text shows the grouped form `14,201`, and the `title` attribute holds the full digits only when the shown form hides a digit

#### Scenario: A short value carries no tooltip
- **WHEN** the caller renders a value whose full form already shows every digit, such as `42`
- **THEN** the text shows `42`, and the element carries no `title` attribute

#### Scenario: A non-numeric cell passes through
- **WHEN** the caller renders a table cell that holds the text `up`
- **THEN** the cell shows `up` unchanged

#### Scenario: A count axis holds whole ticks
- **WHEN** the caller derives a histogram option
- **THEN** the count axis carries a whole-tick bound, thus no count tick shows a fraction

#### Scenario: A declared meaning beats the name guess
- **WHEN** the caller renders a small numeric cell of a column declared `p-value`, whose name matches no token
- **THEN** the cell renders in the scientific kind, and the `title` attribute holds the full digits

#### Scenario: The magnitude arms survive a declaration
- **WHEN** the caller renders `0.536` in a column declared `p-value`
- **THEN** the cell shows `0.536`, exactly as a token-matched p-value column shows it

#### Scenario: A zero FDR renders as a data-derived bound
- **WHEN** the table view renders a `0` in an FDR column whose smallest positive value is `0.00036`
- **THEN** the cell shows `<4e-4`, and the `title` attribute holds the raw stored cell

#### Scenario: A zero with no positive neighbor renders as near-zero
- **WHEN** the table view renders a `0` in a p-value column whose other values are all zero
- **THEN** the cell shows `≈0`, and the `title` attribute holds the raw stored cell

#### Scenario: A zero count keeps its zero
- **WHEN** the table view renders a `0` in a column declared `count`
- **THEN** the cell shows `0`, exactly as before

### Requirement: A declared display label names the column

The table header MUST show the declared label of a column, with the raw column name in the `title` attribute of the header. An axis whose channel reads a labeled column MUST carry the label as its axis title. An axis whose channel applies a transform to a labeled column MUST carry the label inside the transform, for example `log10(Normalized count)`. A figure that applies its own transform keeps its semantic title, for example `−log10(p)` on a volcano. An undeclared header MUST prettify as the fallback: underscores become spaces, with the raw name on hover when the two differ. An undeclared value axis keeps the raw name. An undeclared category axis carries no title, because its category names state what it holds.

#### Scenario: The header shows the label with the raw name on hover

- **WHEN** the table view renders a column declared with a display label
- **THEN** the header shows the label, and the `title` attribute of the header holds the raw name

#### Scenario: The axis carries the label

- **WHEN** the chart derivation names an axis for a channel whose column carries a declared label
- **THEN** the axis title is the label, and the derivation stays deterministic

#### Scenario: A transformed axis carries the label inside the transform

- **WHEN** a box plots `y` with the `log10` transform over the column `normalized_count`, and the binding declares the label `Normalized count`
- **THEN** the y axis title is `log10(Normalized count)`, and a column with no label keeps the title `log10(normalized_count)`

#### Scenario: An undeclared header prettifies

- **WHEN** the table view renders the column `gene_symbol` with no declared label
- **THEN** the header shows `gene symbol`, and the `title` attribute of the header holds the raw name

#### Scenario: An undeclared category axis carries no title

- **WHEN** the chart derivation draws a category axis over a column with no declared label
- **THEN** the axis carries no title, and the value axis of the chart keeps the raw name of its column

### Requirement: Escaping is always on
The renderer MUST escape every interpolated string through the markup runtime, which escapes each child and each attribute value by default. A raw insertion of serialized document data MUST occur only at a JSON script sink. Each serialized JSON MUST replace every `<` with `\u003c` before the insertion. A raw insertion is otherwise legal only for a trusted page constant, and for sibling markup that the runtime escaped already. Markup inside agent prose MUST reach the page as text, and never as an element.

#### Scenario: Hostile prose stays text
- **WHEN** the caller renders a text block whose prose holds a script tag
- **THEN** the page shows the tag as escaped text, and the page holds no script element from the prose

#### Scenario: A raw sink stays hardened
- **WHEN** the caller renders a chart whose data holds a `</script>` sequence in a cell
- **THEN** the inline JSON holds the replaced form, and the script element does not close early

### Requirement: The chart option derives, and the layout discipline applies
The renderer MUST derive the ECharts option object from the chart type, the encoding, and the resolved rows. The derived option MUST pass through `normalizeEchartSpec` before it goes into the view.

The derived option MUST carry no toolbox. The derivation removes the toolbox that the layout discipline injects, and each other rule of the discipline stays. An app that shows a toolbox adds its own.

#### Scenario: A bar chart derives its axes from the encoding
- **WHEN** the caller renders a bar chart with `x` and `y` in the encoding and resolved rows
- **THEN** the option holds the category axis from `x` and the values from `y`

#### Scenario: The normalize discipline applies
- **WHEN** the caller renders a chart block
- **THEN** the option carries the normalized layout, and it carries no in-spec title

#### Scenario: The report chart carries no toolbox
- **WHEN** the caller derives a chart block
- **THEN** the derived option holds no toolbox member, and the legend and the axis rules of the discipline stay

### Requirement: A dense category axis prints the labels that its plot holds
The renderer MUST thin the upright x labels of a report chart after the layout discipline. One label takes 1.3 times the text size. The plot holds `fit = floor(width / line)` labels. An axis with more categories than `fit` MUST take the interval `ceil(count / fit) − 1`. The width is the page body of 600 px less the side margins of the grid. A facet panel uses its own width. A thinned chart with no tooltip MUST get the axis tooltip, thus a reader can name each bar. The export MUST calculate the interval again at 0.8 times its width and at its text size. The chat display keeps the interval 0.

An export and the picture of a view MUST also thin the names of a y axis, and the names around a radar, when more than two of them stand on one line of text. They MUST then print at most the names that 0.8 times the height holds. A y axis MUST keep its first and its last name, and the text columns of a forest plot MUST keep the same rows as its names. Names that stand closer than a line and that a person can still read all print. An axis whose overlapping names the runtime hides, as on a heatmap, does not change.

#### Scenario: Names that cover each other
- **WHEN** a swimmer plot of 5,000 patients draws as a picture
- **THEN** the picture has fewer than 80 names, and the first and the last patient are two of them

#### Scenario: A bar of 200 samples thins its labels
- **WHEN** the caller derives a bar over 200 samples
- **THEN** the labels turn 90 degrees, and the axis prints 29 labels

#### Scenario: Each facet panel thins its labels
- **WHEN** the same bar has a facet of two panels
- **THEN** each panel prints 17 labels

#### Scenario: The single column thins again
- **WHEN** the export draws that bar at the single column
- **THEN** the axis prints 20 labels

### Requirement: The composition derivation
The renderer MUST derive one option from a chart composition: one runtime series for each declared series, over the resolved rows of the one bound table. A transform applies per row, and `rank` ranks the column deterministically with shared ranks on ties. The label column rides each data item, and a static template formatter shows the name with the values. A reference line and a reference band derive as static mark members. Point labels show on the declared top-N subset alone. The label flags MUST survive a series split: when a group channel or a preset classification splits the rows, each flagged row carries its label in the series that holds it. An axis title replaces the raw column name where the author gives one, and a `log` scale maps onto the static axis type.

A dense figure module MUST build its points through the composition, with the semantic axis titles of its preset and its per-row classification. No preset expands into a composition in place of its module. A `volcano` with no `group` and no `color` MUST classify each row against its thresholds, per row and with no aggregate. It emits three series: the two signal categories on the palette, and the null category on the muted chart color by construction. The classification and the guide lines MUST read one threshold pair, thus the color split always lands on the lines. Declared thresholds on the block replace the preset constants, and the defaults stay as they are.

A plotted channel MUST give each coordinate as a number where its column holds magnitudes. A table that arrives as text gives each cell as a string. Thus the `x`, `y`, and `y0` channels read the number of each cell where each cell of the column parses as a number. A column that declares the meaning of a category or of an identifier keeps its cells. A column that holds a name keeps its cells, for example the cluster `01`.

A dense scatter takes its symbol from a ladder. Over the hover threshold, the series takes the larger hit symbol, thus a point stays hoverable. Over the crowd threshold, the series takes a small symbol with reduced opacity instead. Per-point hover is lost in a crowd, thus shape legibility wins there. The derivation MUST stay deterministic, and it MUST compute no aggregate.

Two authoring faults MUST refuse as render problems. A band whose lower bound sits above its upper bound refuses, and the problem names the block. A quick-path transform whose derived name collides with a real table column refuses, and the problem names the collision.

#### Scenario: A text table plots numbers
- **WHEN** the caller derives a `volcano` over a table whose cells are all strings
- **THEN** each point of the option holds two numbers

#### Scenario: A volcano derives from the preset
- **WHEN** the caller renders a `volcano` chart over an effect column and a p column
- **THEN** the option holds a scatter over the effect and the transformed p, with the declared guide lines

#### Scenario: A volcano colors its three categories
- **WHEN** the caller derives a `volcano` with no group channel
- **THEN** the option holds three series, the null series carries the muted color, and the split lands at the guide values

#### Scenario: A declared threshold moves the guide and the split together
- **WHEN** the block declares a significance threshold beside the `volcano` type
- **THEN** the guide line and the classification read that value, and the colors land on the line

#### Scenario: A grouped scatter keeps its point labels
- **WHEN** a composition holds point labels for a top-N subset and a group channel splits the rows
- **THEN** each flagged row carries its label in its own series, and the label count equals the declared count

#### Scenario: The tooltip names the point
- **WHEN** the caller renders a scatter with a label column
- **THEN** each data item carries the label as its name, and the option holds a static template formatter

#### Scenario: A rank transform is deterministic
- **WHEN** the caller derives one composition over the same rows two times
- **THEN** the two options are byte-identical, and a tied value shares its rank

#### Scenario: An area band derives from two columns
- **WHEN** a composition holds an `area` series with `y` and `y0` columns
- **THEN** the option holds the per-row band between the two columns

#### Scenario: The annotations are static members
- **WHEN** a composition holds a reference line and point labels for a top-N subset
- **THEN** the option holds static mark data and per-item label flags, and no function rides the option

#### Scenario: A dense scatter stays hoverable
- **WHEN** the caller derives a scatter over the hover threshold and under the crowd threshold
- **THEN** the series carries the larger hit symbol

#### Scenario: A crowded scatter recedes
- **WHEN** the caller derives a scatter over the crowd threshold
- **THEN** the series carries the small symbol with reduced opacity, and no larger hit symbol

### Requirement: The per-type derivation rules
The renderer MUST hold one fixed derivation rule for each chart type. A chart whose encoding lacks a column that its type demands MUST give a `RenderProblem`. A pie reads no `x` and no `y`. Thus the problem of a pie with no `group` or no `value` states that `group` names the slices and `value` sizes them. The renderer MUST compute no aggregate outside the named summaries, and a pie or heatmap entry with a repeated category MUST give a `RenderProblem`. Category order and group order MUST follow the first appearance in the rows, unless a channel carries an `orderBy`.

The named summaries are four. The histogram MUST bin with the auto rule: the larger of the Sturges count and the Freedman-Diaconis count. The box MUST compute type-7 quantiles with Tukey fences at 1.5 IQR. The violin MUST compute a Gaussian kernel density with the Silverman bandwidth, on a fixed grid of 64 points over the range of the category. The bandwidth reads the sample standard deviation and the type-7 quartiles, and it falls to the standard deviation alone when the IQR is zero. A category with fewer than five values, or with a bandwidth of zero, draws no violin, and it draws its median line. Each violin carries its median and its quartiles as an inner mark, from the same type-7 quantiles. The normalized bar MUST compute the share of each part in the total of its category. A category whose total is zero draws no bar, and a negative part refuses with its row.

A `box` and a `violin` MUST draw each value as one point over the shape when each slot holds 200 values or fewer. A slot is one category, or one category and one group. When one slot holds more than 200 values, no slot draws points. Thus one chart shows the points on each slot or on none.

With no `group` channel, the points spread across the band of their category through the axis jitter of the chart runtime. A point moves to the side only where it overlaps an earlier point, thus each point keeps its value. The axis jitter centers each point on its category and not on the slot of its group. Thus a grouped chart places each point on a hidden value axis over the category bands, inside the slot of its group. The points of one slot spread over 70% of the slot width in a fixed sequence, and they take the color of their group.

A slot of fewer than five values holds no box, and a slot with no density holds no violin. Such a slot MUST draw its median as a short line across the middle of its slot. Its points show each value where the chart draws points. Thus a chart of three or four replicates for each group is never empty. The median is the type-7 median, one of the named summaries.

A box category with points draws no separate outlier mark, because its points show each value. The outliers of a box with no group take the ink of the points.

The `stacked-bar`, the `normalized-bar`, and the `radar` MUST demand a `group` channel, because each one draws the parts of a category. The `stacked-bar` MUST stack the groups of one category, in group order. The `normalized-bar` MUST stack the shares, and its value axis runs from zero to one. The `radar` MUST draw one polygon for each group over the categories of `x` as the indicators. The indicator bound is the largest `y` value of the table, and a radar whose table holds no positive `y` value refuses. Each of the four new types keeps its data inline, whatever the size of the option. A chart of a new type with zero rows keeps its container, as every other chart does. A stacked form, a radar, a violin, and a heatmap each lay out one slot for each category and group pair. Such a chart MUST refuse when the slot count passes the slot bound of the design source, and the problem names the count.

A chart with an auxiliary series (an interval, an outline, or a facet panel) MUST state the legend entries from the names of the drawn series. Thus no auxiliary series shows an orphan legend entry.

#### Scenario: The histogram bins deterministically
- **WHEN** the caller renders a histogram over the same rows two times
- **THEN** the two pages hold the same bin edges, and the bin count follows the auto rule

#### Scenario: The box computes the summary
- **WHEN** the caller renders a box chart over a category with seven numeric values
- **THEN** the inline option holds the type-7 five-number summary, and one point series draws each value, the outlier included

#### Scenario: A large box category pairs its outliers
- **WHEN** the caller renders a box chart over a category with 202 numeric values and one outlier
- **THEN** the category draws no points, and its outlier sits in a paired scatter series in the ink

#### Scenario: Each small category draws its points
- **WHEN** the caller renders a violin over a category of 15 values and a category of 200 values
- **THEN** one point series draws the 215 values, and the category axis states the jitter with no overlap

#### Scenario: One large category removes the points of each category
- **WHEN** the caller renders a violin over a category of 15 values and a category of 201 values
- **THEN** the option holds no point series, and the category axis states no jitter

#### Scenario: A grouped distribution draws its points in the slot of each group
- **WHEN** the caller renders a box with a `group` channel of two conditions, and each slot holds 3 or 4 values
- **THEN** each group draws its points on the hidden slot axis inside its own slot, and the category axis states no jitter

#### Scenario: A thin slot draws its median
- **WHEN** a slot of a box or a violin holds four values
- **THEN** the slot draws no shape, and a short line in the color of its group marks the median of the four values

#### Scenario: A thin slot keeps its median where the points stop
- **WHEN** a violin holds a category of 3 values and a category of 201 values
- **THEN** the option holds no point, and the category of 3 values draws its median line

#### Scenario: A pie with an x column and no group refuses
- **WHEN** the caller renders a pie with the channels `x` and `value`
- **THEN** the render returns a `RenderProblem` that states that a pie reads no `x`, and that it names its slices with the `group` column

#### Scenario: A repeated pie category refuses
- **WHEN** the caller renders a pie whose rows hold one category two times
- **THEN** the render returns a `RenderProblem` that names the block id and the repeated category

#### Scenario: The heatmap grid is dense
- **WHEN** the caller renders a heatmap whose rows lack one pair of x and y
- **THEN** the inline option holds a cell for every pair, and the absent pair holds a null value

#### Scenario: The order follows first appearance
- **WHEN** the caller renders a bar chart whose categories first appear as Day2, Day10, Day1
- **THEN** the category axis lists Day2, Day10, Day1 in that order

#### Scenario: The violin computes the density
- **WHEN** the caller renders a violin over a category with twenty numeric values two times
- **THEN** the two options hold the same 64 grid points and the same densities, and the outline is symmetric about the category

#### Scenario: A thin violin category draws nothing
- **WHEN** a violin category holds four values
- **THEN** the option holds no outline and no inner mark for that category, the category draws its median line alone, and the other categories draw

#### Scenario: A tied violin category keeps its bandwidth
- **WHEN** a violin category holds twenty values whose quartiles are equal and whose standard deviation is not zero
- **THEN** the bandwidth reads the standard deviation, and the outline draws

#### Scenario: The normalized bar sums to one
- **WHEN** the caller renders a normalized bar over a category with the parts 3, 1, and 4
- **THEN** the three stacked shares are 0.375, 0.125, and 0.5, and the value axis ends at one

#### Scenario: A stacked form without a group refuses
- **WHEN** the caller renders a `stacked-bar` with no `group` channel
- **THEN** the render returns a `RenderProblem` that names the block id and the absent channel

#### Scenario: The radar draws one polygon for each group
- **WHEN** the caller renders a radar with five categories on `x` and two groups
- **THEN** the option holds five indicators and two polygons, the indicator bound is the largest `y` value, and the legend names the two groups

#### Scenario: An empty new form keeps its container
- **WHEN** the caller renders a violin, a stacked bar, a normalized bar, or a radar with zero rows
- **THEN** the page holds the chart container, and the render returns no problem

### Requirement: A box series with no group carries no name
The derived option of a box chart with no `group` channel MUST give no `name` to its box series and to its outlier series.

A series name shows in the tooltip header and in a legend. A box with no group has one lane, and that lane has no group value to name. Thus a name for it would show text that no row holds, for example `undefined`.

#### Scenario: An ungrouped box has no series name
- **WHEN** the caller renders a box chart with no `group` channel
- **THEN** the box series and the outlier series of the option carry no `name` value

#### Scenario: A grouped box names each series by its group
- **WHEN** the caller renders a box chart with a `group` channel of two conditions
- **THEN** the box series of each group carries the name of its group

### Requirement: The horizontal bar renders with the category on y

A horizontal bar MUST render the category axis on y and the value axis on x. The category axis MUST keep every label, because the long names are the reason the orientation exists. An annotation names a rendered axis, thus a zero line on the horizontal value axis is an `x` reference line. The axis titles, the declared labels, and the number rules bind to the axes wherever they render. A composition that mixes a horizontal bar with another series on one grid MUST refuse as a render problem.

#### Scenario: The NES chart renders horizontal with a zero line

- **WHEN** the caller derives a horizontal bar over a set-name column and an NES column, with an `x` reference line at zero
- **THEN** the category axis sits on y with every label, and the zero line stands on the value axis

#### Scenario: A vertical bar stays as it is

- **WHEN** the caller derives a bar with no orientation
- **THEN** the option is byte-identical to the option before the orientation existed

#### Scenario: A mixed grid refuses

- **WHEN** a composition holds a horizontal bar series and a scatter series
- **THEN** the derivation refuses with a problem that names the mix

#### Scenario: An orientation on a non-bar refuses

- **WHEN** the author states an orientation beside the `line` chart type
- **THEN** the render refuses with a problem that names the fault

### Requirement: The chart text reads for a reader
A preset MUST fill its semantic axis titles. A volcano titles "log2 fold change" and "−log10(p)". A manhattan titles "Chromosome" and "−log10(p)". A qq titles "Expected −log10(p)" and "Observed −log10(p)". The precedence, most specific first: an agent axes title, a declared column label, the preset title, then the raw or derived name. A category axis takes no raw or derived name, as the rules of a publication figure state.

The null category of a preset classification MUST take the muted chart color of the design source by construction. An agent-derived category whose value reads as the null token — `ns`, `n.s.`, or `not significant`, case-insensitive — MUST take the muted color too. Thus the significant categories carry the color, and the null category recedes.

The label of a guide line MUST sit inside the plot at the far end of the line. A vertical line ends at the top of the plot, and a horizontal line ends at the right edge. Thus no guide label covers a tick label. A guide line with no label text shows no label. A vertical reference band labels at the inside bottom edge of the band.

A category series name MUST prettify at derivation: underscores become spaces, deterministically. The tooltip reads the same name, and the raw value stays in the data rows.

#### Scenario: The volcano titles its axes
- **WHEN** the caller derives a `volcano` chart with no axes override and no declared label
- **THEN** the x axis reads `log2 fold change`, and the y axis reads `−log10(p)`

#### Scenario: A declared label beats the preset title
- **WHEN** the binding declares a label for the effect column of a `volcano`
- **THEN** the x axis reads the declared label

#### Scenario: The null category recedes
- **WHEN** a chart groups by a column whose values hold `Not significant`
- **THEN** that series carries the muted chart color, and the other series keep the palette

#### Scenario: A vertical guide labels at the axis
- **WHEN** the caller derives a chart with a vertical reference line that carries a label
- **THEN** the label sits inside the plot at the top end of the line, and no tick label sits under it

#### Scenario: The legend reads words
- **WHEN** a chart groups by a column whose value is `up_in_nonresponders`
- **THEN** the series name reads `up in nonresponders`, and the data rows keep the raw value

### Requirement: One reference ladder numbers every marker
A claim MUST render its prose with evidence markers. Every reference marker on the page MUST number in one bracket ladder, artifacts and citations alike, by first appearance. The identity rules stay: an artifact reference is identical under its stable serialization, and a citation is identical under its citation key. Thus one artifact takes one number, one paper takes one number, and an identical reference appears one time in the list.

The references MUST list at the end of the page in one appendix, titled "References", flat and in number order. Each entry carries a kind tag, thus the two shapes stay scannable. An artifact entry names the path in its entry form, with the locator where one exists. A derivation reference lists as its operation with its two pinned inputs, each named by path and locator. A literature entry carries the short citation, the description when the record carries one, and the key. The superscript notation retires. No auto-generated surface is titled "Data provenance", and none is titled "Literature".

#### Scenario: Two claims share one reference
- **WHEN** the caller renders two claim blocks that carry the same reference
- **THEN** both claims show the same bracket number, and the list holds one entry for it

#### Scenario: One paper takes one number
- **WHEN** a claim binding and a citation block name one `pmid:` key with different display text
- **THEN** both markers carry one number, and the appendix holds one entry for the key

#### Scenario: One appendix holds both kinds
- **WHEN** the caller renders a document with an artifact reference and a citation
- **THEN** one list titled "References" holds both entries, each with its kind tag, in number order

#### Scenario: The text carries one notation
- **WHEN** the caller renders a document with both reference kinds
- **THEN** every marker is a bracket number, and no superscript marker renders

### Requirement: The citation card is a bibliography entry
The citation card MUST render the short citation of its pinned record, the note of the block, and the external id as a person writes it, for example `PMID 26997480`. A card with a short citation MUST link it to the address of the paper: PubMed, the DOI resolver, or arXiv, built from the id. The link is a navigation and it loads nothing, thus the stand-alone rule holds. A key with no pinned record renders the id and the note alone, because absence is a normal condition. The marker of the card joins the one reference ladder, and the entry of the key joins the References appendix.

#### Scenario: The card renders the bibliography
- **WHEN** a citation block binds `pmid:26997480` and the pinned record carries `Hugo et al. 2016`
- **THEN** the card shows the bracket marker, the short citation, the note, and a PubMed link for the id

#### Scenario: A record-less key still renders
- **WHEN** a citation block binds a key that the record map does not hold
- **THEN** the card shows the bracket marker, the id, and the note, with no link

### Requirement: The page validates as HTML and CSS
The rendered page of a valid document MUST pass an offline HTML validation with the recommended preset. A disabled rule MUST carry its reason in the test. The inline style rules MUST hold known properties with valid value syntax. The gate guards the attribute hole of the markup types, because an intrinsic element accepts an unknown attribute silently.

#### Scenario: The rendered page is valid HTML
- **WHEN** the caller renders a document with every block kind
- **THEN** an offline HTML validation of the page reports no error

#### Scenario: The inline styles are valid CSS
- **WHEN** the style rules of the page pass through the CSS validator
- **THEN** the validator reports no unknown property and no invalid value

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
- The survival axis holds 0 to 1. Its title is the declared label of the column, then the name of a column with more than one word, then "Event-free probability". The time axis starts at 0 and ends at the last time of the table.
- The tick step of the time axis is the smallest nice step at or over one fifth of the last time. Thus the span from 0 to the last time holds five steps at most. A nice step is 1, 2, 2.5, or 5 times a power of ten. For example, a last time of 1,022 days gives the step 250 and the ticks 0, 250, 500, 750, and 1,000.
- The legend names each group at the top of the chart. A figure of one curve draws no legend.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` channel or no `y` channel
- a channel with a transform or an order
- a survival under 0 or over 1, because the axis holds 0 to 1
- a bound on the wrong side of its survival
- a survival that rises over the time of a group, for example a column of events.

The figure computes these summaries from the rows of one group:

- The number at risk at a tick: the `risk` value of the first row at or after the tick. Past the last row of the group, the count is 0.
- The median: the first time under 0.5. A curve that is flat at 0.5, within the tolerance of `quantile.survfit` in R, has the middle of its flat part, which ends at the next drop or at the last time of the curve. A curve that stays above 0.5 has no median and no drop line.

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

### Requirement: The ROC figure
A `roc` chart MUST draw the ROC curve figure of `pROC`. The figure reads the `x` channel for the false positive rate and the `y` channel for the true positive rate. It also reads the optional `group` channel and the statistics.

- Each group draws its empirical curve in the color of the group. The curve runs through the points of the group in order of the false positive rate, then of the true positive rate. Thus the steps of the table read as steps, and a tie of scores reads as a diagonal segment.
- The figure adds no point that the table does not hold.
- A dashed gray diagonal from (0, 0) to (1, 1) marks chance.
- The two axes hold 0 to 1 with one tick step of 0.2.
- One unit on x equals one unit on y, by the layout of one unit. The legend sits in a band under the square, thus a narrow column keeps a large square.
- The statistics print at the bottom right of the plot, for example one AUC for each curve. The text is the label of a point at the corner (1, 0) of the data. Thus the text stays in the corner of the square in each container. The text breaks into lines inside the width of the square.
- A figure of one curve draws no legend.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` channel or no `y` channel
- a channel with a transform or an order
- a rate under 0 or over 1, because the axes hold 0 to 1.

The figure computes no summary.

#### Scenario: Each group draws its empirical curve
- **WHEN** a group holds the points (0, 0), (0.0154, 0.0168), and (0, 0.0084) in this order
- **THEN** the curve of that group runs through (0, 0), (0, 0.0084), and (0.0154, 0.0168)

#### Scenario: The diagonal marks chance
- **WHEN** the caller derives a `roc` chart
- **THEN** a dashed gray line runs from (0, 0) to (1, 1), and both axes hold 0 to 1

#### Scenario: One AUC prints for each curve
- **WHEN** the block binds one AUC statistic for each of two curves
- **THEN** the bottom right of the plot prints the two lines `AUC, ECOG + Karnofsky + age = 0.627` and `AUC, ECOG alone = 0.619`

#### Scenario: The ROC plot is a square
- **WHEN** the caller derives a `roc` chart of two curves
- **THEN** each media rule states a square grid, and the legend sits under the square

### Requirement: The oncoprint figure
An `oncoprint` chart MUST draw the alteration matrix of cBioPortal, ComplexHeatmap, and maftools. The figure reads the `x` channel for the sample and the `y` channel for the gene. It also reads the `value` channel for the alteration class, and the optional `tracks` channel.

- Each cell of one gene and one sample draws a gray ground through the `cell-glyph` renderer. An altered cell adds one glyph in the color of its class. The glyph has the width of the ground and a part of its height.
- One cell can have more than one mutation, as a real MAF often has. Two mutations of one class draw as this class. Two classes share the glyph, one over the other in the order of the legend. More than two classes draw as `Multi_Hit`, also when no row of the table has this class. A stated `Multi_Hit` draws as it is, also beside another class. The text of the cell names the gene, the sample, and each class, and each of these three parts has at most 200 characters. An app with an older harness draws the first of the two classes.
- Each common class of the MAF standard takes a fixed color. Seven classes take the Okabe-Ito colors, and `Multi_Hit` takes black. A class that the fixed map does not hold takes the next color of the wide palette that the map does not use.
- A bar over the matrix draws the alteration count of each sample, stacked by class. The bar shares the sample axis of the matrix.
- A bar at the right of the matrix draws the altered share of each gene, with its percent text at the end of the bar. The bar shares the gene axis of the matrix.
- The first gene sits at the top. The genes and the samples obey the `orderBy` of their channels, and otherwise the first appearance in the rows.
- The sample names hide, and the axis title states the sample count, for example `sample (n = 193)`.
- A row with an empty class names a sample with no alteration. That sample draws the ground alone, and it counts in the share of each gene.
- Each column of `tracks` draws one strip of cells under the matrix. Each cell takes the color of the value of its sample. The legend names each class, then each track value.
- Each gene name and each percent text prints on the page and in the double-column export. The default body holds a gene row of 16 px for a few genes alone. A figure of more genes states a taller chart body, and the grids keep their parts of it. The band under the matrix holds the legend lines of the single column.
- On a single journal column, a gene name that covers its neighbor hides, and the percent text of its row hides with it.

A matrix has one cell for each gene and each sample. When the cells pass the slot bound of the design source, the figure MUST keep the genes with the most altered samples that fit, in their order. The title of the sample axis MUST then say how many genes show, for example `sample (n = 193), the 518 most altered of 1611 genes`. A block with the `genes` `most altered` MUST draw the most altered genes first, and only 30 of them when the table has more than 60. For 60 genes or fewer, an `orderBy` of the `y` channel gives the order. A block that names its genes MUST draw these in their order. A block with no `genes` keeps the slot bound, thus a stored report keeps its picture. The bars over the matrix keep the count of each gene of the table.

The figure computes these summaries from the rows of the bound table:

- The alteration count of a sample: the count of its rows with a class, for each class.
- The altered share of a gene: the count of samples with a class in that gene, divided by the count of all samples of the table.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x`, `y`, or `value` channel
- a transform on a channel, or an order on the `value` channel
- a track column that holds two values for one sample
- more samples than the slot bound of the design source, and the problem names the count

#### Scenario: Each cell draws a glyph for its class
- **WHEN** the caller derives an `oncoprint` over three genes and four samples
- **THEN** the option holds one custom series that names the `cell-glyph` renderer, with twelve cells
- **AND** a cell with the class `Missense_Mutation` carries the place of its fixed color, and a cell with no class carries no glyph

#### Scenario: An unknown class takes a palette color
- **WHEN** a row holds the class `Silent`
- **THEN** the class takes a color of the wide palette that no common class uses

#### Scenario: The count bar stacks the classes of each sample
- **WHEN** a sample holds three altered genes, and a second sample holds none
- **THEN** the bar over the matrix stacks three alterations for the first sample and none for the second

#### Scenario: The share bar prints the percent over every sample
- **WHEN** two of four samples hold an alteration of `FLT3`, and one of the four samples holds no alteration
- **THEN** the bar of `FLT3` measures 0.5, and its text reads `50%`

#### Scenario: The orders sort the matrix
- **WHEN** the `y` channel carries `orderBy` on the gene rank, and the `x` channel carries `orderBy` on the sample rank
- **THEN** the genes read from the top down in rank order, and the samples read in rank order

#### Scenario: The sample names hide
- **WHEN** the caller derives an `oncoprint` over 193 samples
- **THEN** the sample axis shows no names, and its title reads `sample (n = 193)`

#### Scenario: A track draws a strip under the matrix
- **WHEN** the block names one track column that holds one value for each sample
- **THEN** a strip of cells in the value colors draws under the matrix, and the sample title moves under the strip
- **AND** the legend names each value

#### Scenario: Twenty genes take a taller body
- **WHEN** the caller derives an `oncoprint` of 20 genes
- **THEN** the render states a chart body taller than 400 px, and each gene row takes 16 px of it at least

#### Scenario: A whole MAF
- **WHEN** the table names 1,611 genes and 193 samples
- **THEN** the matrix draws the 518 genes with the most altered samples, and the title of the sample axis says so

#### Scenario: A matrix past the slot bound refuses
- **WHEN** the table names one gene and 100,001 samples
- **THEN** the render returns a `RenderProblem` that states 100001 samples

#### Scenario: Two classes in one cell
- **WHEN** a real MAF has a `Missense_Mutation` and a `Splice_Site` of the gene `DNMT3A` in one sample
- **THEN** the cell draws the two colors over each other, and its text names the two classes
- **AND** the bar over the matrix counts two mutations, and the bar at the right counts the sample one time

#### Scenario: Three classes in one cell
- **WHEN** a real MAF has three classes of the gene `CEBPA` in one sample
- **THEN** the cell draws the color of `Multi_Hit`, the legend names it, and the text of the cell names the three classes

### Requirement: The lollipop figure
A `lollipop` chart MUST draw the mutation plot of maftools and of the cBioPortal mutation view. The figure reads the `x` channel for the amino-acid position and the `y` channel for the count. It also reads the optional `group` channel for the class, the optional `label` channel, and the optional track.

- Each row draws a stem from zero to its count and a head at the count, through the `stem` renderer. A row whose position or count is not a number draws nothing.
- The `group` channel sets the color of the head. A class of the MAF standard takes the color that the oncoprint gives it. The legend names each class with a circle.
- The stems draw from the largest count to the smallest. Thus a small head at one position draws over the stem of a large head.
- The count axis starts at zero, and its ticks are whole counts.
- The x axis spans from zero to the `length` column of the track. With no `length` column, or with no track, the axis ends at the largest domain end or the largest position.
- The track draws on a band under the axis: a gray backbone of the full protein, and one box for each domain row. A domain takes the first lane where it overlaps no earlier domain. Domains of one name share one color.
- Each box shows its name inside when the name fits. A box too narrow for the full name shows a short name that ends with `…`. A box too narrow for four characters shows no name. The room of a name is the part of the axis that its box spans, at a single journal column.
- The three largest counts show the text of the `label` column over their heads.

The figure computes no summary. Each stem is one row, and each box is one row of the track.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` or `y` channel
- a transform or an order on the `x`, `y`, or `group` channel
- a track table that does not hold the `start`, `end`, or `label` column.

#### Scenario: Each mutation draws a stem and a head
- **WHEN** the caller derives a `lollipop` over the mutations of DNMT3A, with the class as `group`
- **THEN** the option holds one custom series for each class that names the `stem` renderer, in the color of the class
- **AND** the stems of each class draw from the largest count to the smallest

#### Scenario: The track draws the domains under the axis
- **WHEN** the block binds a track of three domains, and two of them overlap
- **THEN** a band under the axis holds the backbone and one box for each domain, and the two overlapping domains sit in two lanes

#### Scenario: The axis spans the protein
- **WHEN** the track holds the length 912
- **THEN** each x axis spans from 0 to 912
- **AND** with no track, the axis ends at the largest position

#### Scenario: A narrow box shortens its name
- **WHEN** a domain named `Interaction with DNMT1 and DNMT3B` spans a fifth of the protein
- **THEN** the box shows a short name that ends with `…`, and a domain of seven residues shows no name

#### Scenario: The three largest counts carry their labels
- **WHEN** the rows hold the counts 19, 7, 2, and 1, with the `label` channel on the protein change
- **THEN** the texts `p.R882H`, `p.R882C`, and `p.R736H` show over their heads

#### Scenario: A track column outside the track table refuses
- **WHEN** the track names a `start` column that the track table does not hold
- **THEN** the render returns a `RenderProblem` that names the column

### Requirement: The MA figure
An `ma` chart MUST draw the MA figure of the `plotMA` function of DESeq2. The figure reads the `x` channel for the mean and the `y` channel for the effect. It also reads the optional `p` and `label` channels, and the significance threshold.

- The mean axis is logarithmic. Its ends are the powers of ten around the positive means. A row whose mean is not positive draws no point.
- The `p` column splits the rows at the significance threshold. The threshold defaults to `0.1`, the default of DESeq2.
- A row under the threshold draws in the blue of the palette. Each other row draws in the muted gray, under the blue points. A row with no p-value draws gray, as `plotMA` draws it.
- The legend names the blue points with the column and the threshold, for example `padj < 0.1`.
- A guide line sits at zero, and the effect axis is symmetric around zero.
- A block with no `p` channel draws one series in the palette.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` channel or no `y` channel
- a transform on the `x` channel, because the axis is logarithmic
- a transform or an order on the `p` channel
- an effect threshold, because the figure splits the rows by the `p` column alone.

The page splits the rows of a dense MA figure by the same rule. The rule names the `p` column and the threshold as plain data. Thus the page and the server put each row in the same category.

#### Scenario: The mean axis is logarithmic
- **WHEN** the positive means run from 0.87 to 196,243
- **THEN** the mean axis is a log axis from 0.1 to 1,000,000

#### Scenario: The p column splits the rows
- **WHEN** the caller derives an `ma` with `p` on the `padj` column and no thresholds
- **THEN** the rows under 0.1 draw blue in the series `padj < 0.1`, and each other row draws gray, a row with no `padj` included

#### Scenario: A declared threshold moves the split
- **WHEN** the block declares the significance threshold 0.05
- **THEN** the blue series reads `padj < 0.05`, and a row at 0.08 draws gray

#### Scenario: The page splits the rows as the server does
- **WHEN** the caller renders a dense `ma`, and the inline option passes the bound
- **THEN** the data source carries the rule with the `p` column and the threshold, and the page builds the two series of the inline option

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

### Requirement: The layout of one unit
A figure that puts one unit on x equal to one unit on y MUST draw its plot as a square in pixels. The two axes MUST span one length of data. The option holds no function, and no grid field of the chart runtime keeps an aspect. Thus each grid states its width and its height as one number of pixels.

The option MUST carry media rules for the square size. Each rule names the smallest container that holds one square size with its margins. The rules grow, and the runtime applies each rule that matches, thus the largest square that fits wins. The first rule matches each container, thus a container that shrinks falls back to the smallest square. Each rule states each grid, the legend, and each color scale in the band at the right of the squares. A rule for a square smaller than the page square also shrinks the points in proportion.

The panels of a facet lay out three to a row, and each panel is a square of one size. Each grid draws no label past its box, thus the runtime never shrinks a square to fit a label.

The page MUST center the square block in the card. The render states the width of the block at the height of the chart body, and the card narrows the body to that width. An export has a fixed size, thus the option MUST carry one more rule for each export size. Such a rule names its size as the smallest and the largest container. It places the largest square that fits, with the margins at the text size of the export, in the middle of the width.

A figure can put its legend in a band under the squares. The band holds the lines that the entries fill at the width of the square block. A color scale widens its band to the width of its title, thus the narrowed body never cuts the title.

#### Scenario: The square holds in each container
- **WHEN** the caller derives a `pca`
- **THEN** the grid states one number of pixels for its width and its height, and each media rule states a square

#### Scenario: A larger container takes a larger square
- **WHEN** the option holds its media rules
- **THEN** the first rule matches each container, and the square size of each later rule is larger than the size of the rule before it

#### Scenario: The page centers the square
- **WHEN** the caller renders a `pca`
- **THEN** the chart body states the width of the square block, and its margins center it in the card

#### Scenario: An export centers the square
- **WHEN** the export draws a `pca` at the single column, at the double column, or on the slide
- **THEN** a rule of that exact size matches, and the space at the left of the block equals the space at its right

#### Scenario: A column export shrinks the points
- **WHEN** the export draws an embedding at the single column
- **THEN** the matched rule states a point size under the point size of the page

### Requirement: The PCA figure
A `pca` chart MUST draw the PCA of samples, as the DESeq2 `plotPCA` figure draws it. The figure reads the `x` and `y` channels for two components, and the optional `group`, `shape`, and `label` channels.

- One unit on x equals one unit on y, by the layout of one unit.
- The two axes end on one round step, and they tick at that step. The shorter axis grows by whole steps to the length of the longer axis.
- The title of each axis is the declared label of its column. Thus the run states the variance of each component in the label, for example `PC1: 56.5% variance`.
- The `group` sets the color of each point, and the `shape` sets its symbol. Each pair of a group and a shape is one series, named by its group.
- The legend names each group with a circle in its color, and each shape with its symbol in the ink.
- A table of 20 rows or fewer names each point with its `label` text. A larger table names each point in the tooltip alone.

The figure computes one layout: the side of each point name. Each name takes the first free side, in the order right, left, top, and bottom. A free side covers no earlier name and no point, and the name stays inside the plot on that side. The derivation measures a name at a fixed square size, thus the place is a pure function of the rows.

The figure MUST refuse these blocks, and the problem names the cause:

- a `shape` channel of more than 6 categories.
- a value that names a group and a shape.
- an `orderBy` on a channel, because the figure draws no category axis.
- a component column that holds a text that is not a number.

A `scatter` with a `shape` channel MUST draw through the same shape draw. It draws on the fitted axes of a scatter, with the legend at the bottom. It names each point in the tooltip alone. It reads `x`, `y`, `group`, `label`, and `shape`, and it refuses each other channel and a focus beside the shape. The shape draw keeps its rows inline, because a page-side build draws no symbol.

#### Scenario: The PCA gives one unit to each axis
- **WHEN** the caller derives a `pca` over the seven pasilla samples
- **THEN** each axis spans from −10 to 15 with one tick step, on a square grid

#### Scenario: The shape sets the symbol beside the color of the group
- **WHEN** the block names `condition` as the `group` and `type` as the `shape`
- **THEN** one series draws for each pair, each series of one condition takes one color, and each type takes its own symbol

#### Scenario: The legend keys the groups and the shapes apart
- **WHEN** the block names a `group` and a `shape`
- **THEN** the legend names each group with a circle and each shape with its symbol in the ink

#### Scenario: A small table names each sample
- **WHEN** the table holds seven samples and a `label` channel
- **THEN** each point shows its name, and the name of a close neighbor moves to a free side

#### Scenario: A large table names no point
- **WHEN** the table holds 21 rows and a `label` channel
- **THEN** no point shows its name, and the tooltip names each point

#### Scenario: A seventh shape refuses
- **WHEN** the `shape` column holds seven categories
- **THEN** the render returns a `RenderProblem` that states that a symbol reads for 6 categories at most

#### Scenario: A scatter draws a shape
- **WHEN** the caller derives a `scatter` with a `shape` channel
- **THEN** each series carries the symbol of its shape, on fitted axes, with the legend at the bottom

#### Scenario: A scatter refuses a color beside a shape
- **WHEN** the caller derives a `scatter` with a `shape` channel and a `color` channel
- **THEN** the render returns a `RenderProblem` that names the `color` channel and the shape

### Requirement: The embedding figure
An `embedding` chart MUST draw the embedding of cells, as the scanpy `pl.umap` and the Seurat `DimPlot` draw it. The figure reads the `x` and `y` channels for two dimensions of a UMAP or a t-SNE. It reads one of `group` and `color`, and the optional `facet` and `label` channels.

- The axes hide their lines, their ticks, and their labels. A small key at the bottom left corner of the first panel names the two dimensions.
- One unit on x equals one unit on y, by the layout of one unit.
- The point size follows the cell count by the scanpy rule. The area of a point is 120000 / n square points, and the diameter is bounded from 1 to 6 pixels. The points draw with a light opacity.
- With `group`, each category name draws on the data in the ink with a white outline, and no legend draws. More than eight categories take the wide palette.
- With `color`, a zero draws in a light gray ground, and the scale clips at the 99th percentile. A value past the percentile draws in the top color, and the high values draw on top.
- A column that crosses zero takes the diverging scale, symmetric at the 99th percentile of the absolute values, and no ground.
- With `facet`, each value draws one square panel, and the panels share one range. Each panel shows its name over its square.

The figure computes these summaries:

- the cell count, which sets the point size.
- the median x and the median y of the cells of each category in each panel, where the name of the category draws.
- the 99th percentile of the color values, as the linear quantile of type 7.

A name that covers the name of a larger category moves along y by whole lines.

The points build through the composition machinery. The category names draw as a small series after the points.

The figure MUST refuse a block that names neither `group` nor `color`, and a block that names both. The problem names the two channels.

#### Scenario: The axes hide and the key names the dimensions
- **WHEN** the caller derives an `embedding` over the PBMC 3k cells
- **THEN** each axis hides its line, its ticks, and its labels, and the key names `UMAP_1` and `UMAP_2` at the bottom left corner

#### Scenario: The point size follows the cell count
- **WHEN** the table holds 2,638 cells, and a second table holds 20,000 cells
- **THEN** the points of the first table are 6 pixels, and the points of the second table are 3.7 pixels

#### Scenario: Each category name sits at the median of its cells
- **WHEN** the caller derives an `embedding` with a `group` channel
- **THEN** a series after the points names each category at the median x and the median y of its cells, and no legend draws

#### Scenario: A zero draws in the ground
- **WHEN** the caller derives an `embedding` with a `color` channel whose column holds zeros
- **THEN** the scale starts at zero, a zero lies outside its selected range, and the ground color draws it

#### Scenario: The scale clips at the 99th percentile
- **WHEN** the color values run past their 99th percentile
- **THEN** the top of the scale is that percentile, and a value past it draws in the top color

#### Scenario: The high values draw on top
- **WHEN** the caller derives an `embedding` with a `color` channel
- **THEN** each series lists its points in the ascending order of the color

#### Scenario: A facet draws one square for each condition
- **WHEN** the caller derives an `embedding` of the Kang cells with a `facet` channel on the condition
- **THEN** the option holds two square grids of one size with one shared range, and each panel shows the name of its condition

### Requirement: The heatmap figure
A `heatmap` chart MUST draw a matrix of one value over each pair of two category columns, as pheatmap and ComplexHeatmap draw it. The figure reads the `x`, `y`, and `value` channels, the optional `tracks` channel, and the optional trees.

- The y axis lists its categories top-down. Each axis follows the leaf order of its tree, the `orderBy` of its channel, or the order of the rows.
- A value column that crosses zero, for example a z-score, takes the diverging scale centered on zero. Each other column takes the sequential scale.
- A distance matrix takes the sequential scale, whose dark end is the low value. Thus the diagonal of zero distance draws dark, as the DESeq2 sample-distance figure draws it.
- The cells stand apart by a white gap of 1 pixel, and the axes draw no line and no tick.
- When the x axis holds more than 40 categories, the x labels hide, and the axis title states the count, for example `sample (n = 41)`.
- pheatmap names each row. The default body holds a row of 16 px for a few rows alone. Thus a matrix of more rows states a taller chart body, up to the largest body. A y label that overlaps its neighbor hides. This occurs past the largest body, and in a column export whose rows are shorter than a line of text.

Each column of `tracks` MUST draw one strip of category colors over the matrix, in the order of the x axis. Each strip names its column at its left. Each strip has a legend of its own over the strips, with the title of its column. The legends take a band of their own: one line of 24 px for each legend, and a gap of 14 px over the strips. The categories of all strips take one palette in order, thus no two strips share a color. A track column holds one value for each x category.

The tree of an axis MUST draw as a dendrogram, as pheatmap draws it:

- The axis takes the leaf order of its tree. The leaf order is the depth-first order from the root, and the children of a node keep the order of the table.
- Each edge draws as one elbow. The elbow rises from the child to the height of the parent, then it runs across to the place of the parent.
- A leaf sits at height zero under its column or beside its row. An inner node sits at its height, midway between its outer children.
- The tree of `x` draws above the strips and the matrix, over the columns of the matrix. The root is at the top.
- The tree of `y` draws at the left of the row names, over the rows of the matrix. The root is at the left.
- Beside a tree of `y`, each row name and each strip title starts at the leaves. The strip legends start over the row names. Thus a column export keeps the names at the tree.
- The band of a tree is 48 px deep. The branches are thin lines in the ink color.

The figure computes these summaries: the category of each track at each x category, and the place and the height of each node of a tree.

The figure MUST refuse these blocks, and the problem names the cause:

- a repeated pair of an x category and a y category.
- a track column with two values for one x category.
- a count of cells past the slot bound.
- a transform on the `x` or the `y` channel.
- an `orderBy` on an axis that has a tree, because two orders conflict.
- a tree with no edge, or an edge with no parent or no child.
- a height that is not a number, or a node with two heights.
- a node with two parents, or one edge two times.
- a tree with no root or with more than one root.
- a cycle.
- a child over the height of its parent.
- a leaf that is no category of its axis, or a category that no leaf names.

#### Scenario: Each track draws a strip over the matrix
- **WHEN** the caller derives the pasilla heatmap of the top genes with the tracks `condition` and `type`
- **THEN** two strips draw over the matrix in the order of the samples, and each strip has a legend of its own

#### Scenario: The strips take different colors
- **WHEN** the two tracks hold two categories each
- **THEN** the four categories take the first four colors of the palette

#### Scenario: A z-score diverges
- **WHEN** the value column holds z-scores
- **THEN** the scale takes the diverging ramp, and its two ends are the same size

#### Scenario: The cells stand apart
- **WHEN** the caller derives a heatmap
- **THEN** the cells carry a white border of 1 pixel, and the axes draw no line

#### Scenario: A wide matrix hides its sample names
- **WHEN** the x axis holds 41 samples
- **THEN** the x labels hide, and the axis title reads `sample (n = 41)`

#### Scenario: Forty genes take a taller body
- **WHEN** the caller derives a heatmap of 40 genes with two tracks
- **THEN** the render states a chart body taller than 400 px, and each gene row takes 16 px of it at least

#### Scenario: The track legends stand clear of the strips
- **WHEN** the caller derives a heatmap with two tracks
- **THEN** the two legends stand 24 px apart, and the strips start 38 px under the top of the second legend

#### Scenario: A track with two values for one sample refuses
- **WHEN** the track column holds two conditions for one sample
- **THEN** the render returns a `RenderProblem` that names the column, the two values, and the sample

#### Scenario: Each axis takes the leaf order of its tree
- **WHEN** the caller derives the pasilla heatmap of the top genes with the sample tree on `x` and the gene tree on `y`
- **THEN** the samples read in the depth-first leaf order of the sample tree, and the genes read in the leaf order of the gene tree

#### Scenario: The trees draw beside their axes
- **WHEN** the caller derives the heatmap with a tree on each axis and two tracks
- **THEN** the tree of `x` draws above the strips across the matrix, and the tree of `y` draws at the left of the row names

#### Scenario: One tree serves both axes of a distance matrix
- **WHEN** the caller derives the sample distances with the same tree on `x` and on `y`
- **THEN** the two axes take the same leaf order, and two dendrograms draw

#### Scenario: The export keeps each tree as vector lines
- **WHEN** the export draws the heatmap with two trees at 89 mm and at 183 mm
- **THEN** each file holds one line for each edge of each tree

#### Scenario: A tree and an orderBy on one axis refuse
- **WHEN** the `x` channel names an `orderBy` column, and the block binds a tree of `x`
- **THEN** the render returns a `RenderProblem` that states that the axis takes the leaf order of its tree

#### Scenario: A missing leaf refuses
- **WHEN** the tree of `x` names no leaf for the sample `untreated3`
- **THEN** the render returns a `RenderProblem` that names the tree and the sample

#### Scenario: A child over its parent refuses
- **WHEN** a node of the tree sits at a height over the height of its parent
- **THEN** the render returns a `RenderProblem` that names the node, the two heights, and the parent

### Requirement: The UpSet figure
An `upset` chart MUST draw the UpSet plot of upset.app, UpSetR, and ComplexHeatmap. The figure reads the `x` channel for the element and the `group` channel for the set. The table holds one row for each member of each set.

- The top grid draws the size of each intersection as a dark bar, with its count over the bar.
- The middle grid draws the dot matrix. It has one column for each intersection and one row for each set. A dark dot marks each member set of the intersection, and a light gray dot marks each other set. A dark line joins the top and the bottom member dot of each column.
- The left grid draws the size of each set as a dark bar that grows to the left. The set names sit between these bars and the matrix. The set bars show on each chart.
- The three grids line up. The top bars share the columns of the matrix, and the set bars share its rows.
- The sets sort by size, and the largest set is at the top. A tie keeps the first appearance in the rows.
- The intersections sort by size, and the largest is first. A tie sorts by the degree, and the smallest degree is first. A second tie sorts by the set order of the members.
- The figure draws 30 intersections at most. Past that bound, the largest 30 draw, and the title under the matrix states the count, for example `Intersections: 30 of 40 shown`.
- A row with an empty set cell names an element in no set. The row adds nothing, and the empty intersection draws no column.
- The dot size and the line width change with the size of one cell at the page and at each export size. A count text wider than its column turns upright.

The figure computes these summaries from the rows of the bound table:

- The size of a set: the count of its distinct elements.
- The exact intersection of an element: the combination of all sets that hold the element. The size of an intersection is the count of its elements. Thus each element counts in one intersection only.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` or `group` channel
- a transform or an order on a channel
- a table with no rows
- two rows that state one element in one set
- a row that names a set and no element
- a table that names no set
- a table of more than 12 sets. Each set takes one row of the matrix, and 12 rows hold one line of text each at the single journal column.

#### Scenario: The summary gives the set sizes and the exact intersections
- **WHEN** the caller derives an `upset` over the LAML membership table of 115 samples and six genes
- **THEN** the set bars read FLT3 52, DNMT3A 48, NPM1 33, IDH2 20, IDH1 18, and TET2 17, from the top down
- **AND** the matrix holds 26 columns, and the column sizes add to 115

#### Scenario: The intersections sort by size, then by degree
- **WHEN** one element holds DNMT3A, FLT3, and NPM1, and one element holds FLT3 alone
- **THEN** the column of FLT3 alone comes before the column of the three genes

#### Scenario: The matrix joins the member dots
- **WHEN** an intersection holds FLT3 and NPM1
- **THEN** its column draws a dark dot on the rows of FLT3 and NPM1, and a light gray dot on each other row
- **AND** a line joins the two dark dots

#### Scenario: The cap hides the smallest intersections
- **WHEN** the table holds 40 intersections
- **THEN** the top grid draws 30 bars, and the title under the matrix reads `Intersections: 30 of 40 shown`

#### Scenario: A repeated membership refuses
- **WHEN** two rows state the sample `TCGA-AB-2806` in the set `FLT3`
- **THEN** the render returns a `RenderProblem` that names the element and the set

#### Scenario: Too many sets refuse
- **WHEN** the table names 13 sets
- **THEN** the render returns a `RenderProblem` that states 13 sets and the bound of 12

### Requirement: The Sankey figure
A `sankey` chart MUST draw the flows between the nodes of some stages through the `sankey` series of the chart runtime. The figure reads the `x` channel for the source node and the `y` channel for the target node. The `value` channel gives the size of the flow. It also reads the optional `group` channel. The table holds one row for each flow.

- The nodes keep the order of their first appearance in the rows. The layout runs no iteration (`layoutIterations: 0`). Thus the table order is the order of the nodes in each stage.
- The palette starts again at each stage. Each node takes the Okabe-Ito color of its place in its stage. A stage of more than eight nodes takes the wide palette. Each flow takes the color of its source node at a light opacity.
- With a `group` channel, each flow takes the palette color of its group, and the nodes draw gray. A legend names each group. Two flows of one pair of nodes draw apart when their groups are different.
- Each label sits beside its node. A label sits at the left of a node of the last stage, and at the right of each other node. Thus each label stays inside the chart.
- A label draws over the flows of its node. Each line of a label sits on a box of the page color, and the box fits the text of the line. Thus no flow covers a label. This rule is necessary for a thin node, because its flow starts under its label.
- The gap between two nodes of one stage holds one label line, and a label sits at the middle of its node. Thus the label of a thin node does not overlap the label of its neighbor. If the stage of the most nodes has no room for that gap, the gap is smaller. The gaps of a stage take half of its height at most.
- A label that still overlaps a neighbor label is hidden, and the tooltip of its node gives the name.
- A label wraps into the room between two stages. The page and one media rule for each export size state the label size, the wrap width, the node width, and the node gap. Thus the labels read at the single journal column.
- The tooltip of a flow names its two nodes and its value. The name of the series is the label of the `value` column.

The figure computes one summary from the rows of the bound table: the stage of a node. The stage is the longest chain of flows from a node with no inflow. A node with no outflow takes the last stage, thus the ends of the flows line up at the right. The chart runtime gives each node the size of its larger total: the inflow or the outflow.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x`, `y`, or `value` channel
- a transform or an order on a channel
- a table with no rows
- a row that names no source node or no target node
- a flow from a node to the same node
- a flow value that is not a number, and a flow value of zero or less
- two rows of one flow: one source, one target, and one group
- a cycle. The problem names the nodes of the cycle in order.

#### Scenario: The nodes keep the table order
- **WHEN** the caller derives a `sankey` over the LAML flows from the FAB subtype to the FLT3 status and the vital status
- **THEN** the option holds one `sankey` series with `layoutIterations: 0`, and its nodes keep the order of their first appearance in the rows
- **AND** each FAB subtype takes the stage 0, each FLT3 status takes the stage 1, and each vital status takes the stage 2

#### Scenario: A node with no outflow takes the last stage
- **WHEN** the flows run from A to B, from B to C, and from A to D
- **THEN** the node D takes the stage 2, the same stage as C

#### Scenario: The flows take the color of their source
- **WHEN** the block names no `group` channel
- **THEN** the palette starts again at each stage, and each flow takes the color of its source at a light opacity
- **AND** the two FLT3 nodes of the LAML flows take blue and vermilion

#### Scenario: The labels read at the single journal column
- **WHEN** the export draws the chart at 89 mm
- **THEN** each label takes the print text size, and it wraps into the room between two stages
- **AND** the gap between two nodes of the first stage holds one label line, thus the labels of M6, M7, and `FAB unknown` do not overlap

#### Scenario: No flow covers a label
- **WHEN** the export draws the LAML flows at 89 mm and at 183 mm
- **THEN** the label `M7` draws after each flow, on a box of the page color
- **AND** the box fits the text of the label, and not the wrap width

#### Scenario: A cycle refuses
- **WHEN** the rows hold a flow from `Dead` back to `M1`
- **THEN** the render returns a `RenderProblem` that names the nodes `M1`, `Intermediate`, `Dead`, and `M1` in order

#### Scenario: A flow of zero refuses
- **WHEN** the flow from `M1` to `Poor` holds the value 0
- **THEN** the render returns a `RenderProblem` that names the two nodes and the value

### Requirement: Each evidentiary binding joins the References appendix
The binding of each evidentiary block MUST join the ladder: the metric value, the table, the chart, and the figure beside the claim and the citation. The card shows the marker, and the appendix entry names the path in its entry form.

A chart MUST also mark its track and each of its statistics. The caption line of the chart carries one marker for each reference, in block order: the binding, the track, then each statistic. The appendix lists each one, and a statistic lists with its path and its locator.

#### Scenario: A bound table gains its appendix entry
- **WHEN** the caller renders a table block over a pinned artifact
- **THEN** the card carries a marker, and the appendix names the path

#### Scenario: A chart marks its track and its statistics
- **WHEN** the caller renders a chart with a track and two statistics
- **THEN** the caption line carries four markers in block order, and the appendix holds four entries

### Requirement: A figure keeps the top band of its body clear
A figure that places its own grid MUST keep its plot and its text under the band of a chart toolbox at the top of the page body. An app can then show its controls there. A `forest` and a square figure keep the top margin of the figure in each column box.

#### Scenario: A figure keeps its plot clear of the toolbox
- **WHEN** the caller derives a `forest`, `roc`, `embedding`, or `gsea` chart
- **THEN** no plot area and no text lies in the band

### Requirement: A static form for each block kind
The renderer MUST give each of the eight block kinds a rendered form. The renderer makes each layout decision, and no markup comes from the document.

A text block with a list MUST render the list after its prose paragraphs, as ordered or unordered list markup by the flag. Each item escapes exactly as a paragraph does, and the list fills the content column. A text block with a list and an empty prose renders the list alone.

The table block MUST render as table markup with its printed cells, up to the print bound of 1,000 rows, and a status line MUST state the shown rows against the rows of the artifact.

#### Scenario: A section renders as a heading by depth
- **WHEN** the caller renders a section with a nested child section
- **THEN** the outer title renders as a higher heading level than the inner title

#### Scenario: A metric renders as a labeled value
- **WHEN** the caller renders a metric block with a scalar value entry
- **THEN** the page shows the label and the scalar value together

#### Scenario: A table shows its rows
- **WHEN** the caller renders a table block whose value entry holds three rows
- **THEN** the markup holds the three rows in printed form

#### Scenario: A figure renders from the supplied source
- **WHEN** the caller renders a figure block with a figure source string and a caption
- **THEN** the page holds an image with that source, and the caption below it

#### Scenario: An empty table keeps its card
- **WHEN** the caller renders a table block whose value entry holds zero rows and named columns
- **THEN** the card holds the title and the header row, and the status states zero rows

#### Scenario: An empty chart still renders its card
- **WHEN** the caller renders a chart block whose value entry holds zero rows
- **THEN** the page holds the card with an SVG that draws no point

#### Scenario: An enumeration renders as a list

- **WHEN** the caller renders a text block with a lead sentence and six ordered items
- **THEN** the page holds the paragraph and an ordered list with the six items

#### Scenario: A list stands alone

- **WHEN** the caller renders a text block with an empty prose and three unordered items
- **THEN** the page holds the unordered list, and no empty paragraph

### Requirement: The navigation of the file
The page MUST hold a left-side navigation with one anchor for each top-level section. Each anchor MUST target its section by the section block id, with a prefix that keeps it apart from the anchor of a source.

The links MUST need no script.

#### Scenario: The navigation lists the top-level sections
- **WHEN** the caller renders a document with three top-level sections
- **THEN** the navigation holds three anchors, and each anchor targets its section id

### Requirement: The file stands alone
The HTML file MUST hold everything that it shows. The style rules, the fonts, the figures, the chart pictures, and the scripts MUST be inside the file. It MUST reference no asset path and no CDN host. A navigation link to a paper and to the Inflexa site is the one permitted remote reference.

#### Scenario: The page loads no resource
- **WHEN** the caller renders any valid view
- **THEN** each `src` and each `url()` of the file is a data URL

#### Scenario: The file opens with no network
- **WHEN** a browser opens the file offline
- **THEN** no request leaves the file, and each chart near the window is live

### Requirement: The wide chart grammar derives
The renderer MUST derive each new channel as content, with no style field on the block. A row whose `color`, `size`, `low`, or `high` cell is not numeric drops, as a row with no `x` value drops. An `orderBy` key that is not numeric compares as text.

A `color` channel MUST derive a continuous visual map over the numeric column. A column whose values cross zero takes the diverging scale centered on zero, and every other column takes the sequential scale. The heatmap `value` reads the same zero-crossing rule. A `color` channel is legal on a scatter, a bar, an embedding, and a dot plot, and a refusal names each other form. A `size` channel MUST derive a second visual map over the symbol size, on a scatter, a forest, and a dot plot. A series with a `color` or a `size` channel takes no large-render path, because that path draws one fill. A `color` channel beside a `group` channel is a refusal, because one chart colors by one channel.

A `low` channel and a `high` channel MUST derive an interval around each plotted value, through the named `interval` renderer. The interval lies along the value axis: on a bar it is the value axis of the orientation, and on a scatter it is the axis that draws no category. On a grouped bar each interval sits over its own bar, at the band offset of its group. A row whose bound sits on the wrong side of its value is a refusal that names the row. The interval is legal on a bar and a scatter, and a refusal names each other form. The interval series carries no legend entry.

A `facet` channel MUST split the table into one panel for each category value, in first-appearance order. Each panel carries its own axis pair and one label, and the panels share one axis range on each axis. One panel takes the full width after the title band and the scale band. Two panels take half of that width each, and three or more lay out three to a row. The chart body grows 360 px of height for each row of panels after the first. A facet is legal on a scatter, a line, a bar, the two stacked forms, and an embedding. A facet with more than twelve panels is a refusal.

A facet on a `stacked-bar` or a `normalized-bar` MUST draw the panels of the stacked form, with the layout of a faceted composition. Each panel stacks the parts of its own rows. Thus two panels can hold one pair of a category and a group, and a pair that occurs two times in one panel refuses. Each panel lists every category and every group of the table in one order. Thus a group keeps its color and its place in the stack. The value axis of each panel reads one range: from 0 to 1 for the normalized bar, and the round range of the largest stacked total of any panel for the stacked bar.

An `orderBy` on a category channel MUST sort the categories in the declared direction. The sort key of a category is the value of the named column. That value MUST be one value across the rows of the category. A category whose rows hold two different keys refuses, and the refusal names the category. A tie between categories keeps the first-appearance order. The heatmap reads an order on `x` and on `y` alike.

A `focus` list MUST color each named category with the one focus color, and mute every other category. On a bar with no group the categories are the values of `x`. On a chart with a group channel the categories are the group values. A focus is legal on a bar and the two stacked forms, and on a grouped scatter, line, box, violin, and radar. A focus beside a `color` channel refuses, and a focus value that no category holds refuses.

Each bar item of a bar chart with twelve items or fewer, counted across the series, MUST carry a value label. The label text is the shown form of the number helper, as a static per-item string. The label of a negative bar sits under its end. The stacked forms carry no value label. A bar that carries an interval carries no value label, because the whisker stands where the label would stand.

A bar that derives through the composition MUST keep zero on its value axis, as the base bar rule does. Each bar series states a category gap of 20 percent, thus an interval sits over the center of its own bar.

A composition MUST refuse an `orderBy` on a series after the first, because the axes read the first series. A `line`, an `area`, or a `step` over an ordered category axis draws its points in the order of that axis. A composition whose series name two different `color` columns, or two different `size` columns, MUST refuse, because one chart colors by one channel. A focus on a grouped `area` or `step` series MUST refuse.

A figure can ask the composition to draw the high colors on top. Each series then draws its points in the ascending order of the color.

#### Scenario: An embedding colors by expression
- **WHEN** the caller derives a scatter with a `color` channel over a column that holds no negative value
- **THEN** the option holds one continuous visual map over the color dimension with the sequential scale, and the series takes no large-render path

#### Scenario: A fold change colors on the diverging scale
- **WHEN** the caller derives a scatter with a `color` channel over a column that crosses zero
- **THEN** the visual map takes the diverging scale, and zero sits at its center

#### Scenario: A z-score heatmap diverges
- **WHEN** the caller derives a heatmap whose `value` column crosses zero
- **THEN** the visual map takes the diverging scale, and zero sits at its center

#### Scenario: The dot plot sizes by count
- **WHEN** the caller derives a scatter with a `size` channel and a `color` channel
- **THEN** the option holds two visual maps, one over the symbol size and one over the color

#### Scenario: A non-numeric color cell drops its row
- **WHEN** one row of a colored scatter holds the text `NA` in the color column
- **THEN** that row draws no point, and the other rows draw

#### Scenario: A forest plot draws its intervals
- **WHEN** the caller derives a scatter whose `y` is a category column with `low` and `high` channels
- **THEN** the option holds one custom series that names the `interval` renderer, and each item carries the value and its two bounds along `x`

#### Scenario: A grouped bar keeps each interval over its bar
- **WHEN** the caller derives a grouped bar with `low` and `high` channels over two groups
- **THEN** each interval item carries the band offset of its group, and the two offsets differ

#### Scenario: A reversed bound refuses
- **WHEN** a row holds a `low` value above its plotted value
- **THEN** the render returns a `RenderProblem` that names the block id and the row

#### Scenario: A facet splits the table
- **WHEN** the caller derives a scatter with a `facet` channel of four values
- **THEN** the option holds four grids in a two-row layout, one axis pair for each grid with one shared range, and four panel labels

#### Scenario: A composition splits by condition
- **WHEN** the caller derives a `normalized-bar` of the cell types of each donor with a `facet` channel on the condition
- **THEN** the option holds one panel for each condition, and each panel stacks the shares of its own rows
- **AND** each value axis runs from 0 to 1

#### Scenario: A pair occurs two times in one panel
- **WHEN** a `stacked-bar` with a `facet` channel holds one donor and one cell type two times under one condition
- **THEN** the render returns a `RenderProblem` that names the pair

#### Scenario: A wide facet refuses
- **WHEN** the caller derives a scatter with a `facet` channel of thirteen values
- **THEN** the render returns a `RenderProblem` that names the block id and the panel count

#### Scenario: The leaf order sorts the heatmap
- **WHEN** the caller derives a heatmap whose `x` and `y` channels carry `orderBy` on two leaf-order columns
- **THEN** the two category axes list the values in the order of those columns

#### Scenario: A conflicting order key refuses
- **WHEN** one category holds two different values in its `orderBy` column
- **THEN** the render returns a `RenderProblem` that names the block id and the category

#### Scenario: The focus colors the finding
- **WHEN** the caller derives a bar with a `focus` list of two categories
- **THEN** the two bars carry the one focus color, and each other bar carries the muted color

#### Scenario: A small bar chart labels its values
- **WHEN** the caller derives a bar over six categories
- **THEN** each item carries a static label with the shown form of its value, and no function rides the option

#### Scenario: A busy bar chart carries no labels
- **WHEN** the caller derives a bar over thirty categories
- **THEN** no item carries a value label

#### Scenario: A bar with an interval carries no label
- **WHEN** the caller derives a bar of six categories with `low` and `high` channels
- **THEN** no item carries a value label, and the value axis keeps zero

#### Scenario: A sparse dense grid refuses past the slot bound
- **WHEN** the caller derives a stacked bar over 400 categories and 300 groups
- **THEN** the render returns a `RenderProblem` that names the block id and the slot count

#### Scenario: An ordered line draws along its axis
- **WHEN** the caller derives a line whose `x` channel carries an `orderBy` that gives the axis B, C, A
- **THEN** the points of the line come in the order B, C, A

#### Scenario: A later series refuses an order
- **WHEN** the second series of a composition carries an `orderBy` on its `x` channel
- **THEN** the render returns a `RenderProblem` that names the block id and the series place

#### Scenario: Two color columns refuse
- **WHEN** two series of a composition name two different `color` columns
- **THEN** the render returns a `RenderProblem` that names the block id

#### Scenario: A dense interval scatter stays inline
- **WHEN** the caller renders a scatter with `low` and `high` channels whose option exceeds the inline bound
- **THEN** the option keeps its rows inline, and each interval draws

### Requirement: The named renderers of a custom series
A form that ECharts draws through a custom series MUST reach the page as a renderer name in the option, never as a function. The names are `interval`, `outline`, `cell-glyph`, and `stem`. Each item of such a series leads with its axis extent, and the series names those dimensions for the axis. A series that needs parameters beyond its items carries them as JSON in `itemPayload`.

Each renderer MUST have one function, in TypeScript, and no text copy of it. The draw module MUST register the function of each name with `echarts.registerCustomSeries` before a chart draws. The option keeps each name as a string, and the chart runtime finds the function in its registry.

#### Scenario: The option carries a name, not a function
- **WHEN** the caller derives a violin
- **THEN** the custom series carries the string `outline` as its renderer, and the JSON holds no function

#### Scenario: The export draws through the registry
- **WHEN** the export renders an option whose custom series names the `interval` renderer
- **THEN** the SVG holds the interval, and no step replaces the name with a function

#### Scenario: The custom series feeds the axis
- **WHEN** the caller renders a bar with an interval whose `high` bound passes the largest bar
- **THEN** the value axis of the SVG covers the bound, and the cap sits inside the plot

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

### Requirement: The QQ plot figure
A `qq` chart MUST draw the QQ figure of a GWAS, as qqman and the GWAS quality-control tools draw it. The figure reads the `x` channel for the expected −log10(p) and the `y` channel for the observed −log10(p). It also reads the optional `low` and `high` channels, and the statistics.

- The points draw small, in the ink of the page.
- The band between `low` and `high` draws in a light gray under the points.
- An identity line runs from zero to the largest expected value.
- Each axis has its own range from zero, as in qqman. The x axis ends at the round number at or past the largest expected value.
- The y axis ends at the round number at or past the largest observed value, the largest expected value, and the largest upper bound.
- The statistics print at the top left of the plot, for example `λ = 1.11`.
- Where the `y` channel applies `neg_log10` to a p column, a stored p-value of 0 draws an upward triangle at the largest finite observed value.
- No legend draws.

The figure computes one summary: the band reads at most 400 rows, spaced along the x axis. A band of 400 rows or fewer keeps each row. A longer band keeps the first row and the last row. Between them, a kept row sits one step or more past the kept row before it. It also sits one step or more before the last row. One step is the span over 399. Each vertex of the band is one row of the table.

The band draws after the points.

The figure MUST refuse a block with no `x` channel or no `y` channel. The problem names the channel.

#### Scenario: The band draws under the points
- **WHEN** the caller derives a `qq` with `low` and `high`
- **THEN** two stacked line series after the points fill the band in a light gray, under the points

#### Scenario: Each axis has its own range
- **WHEN** the largest observed value is 19.3, and the largest expected value is 6.41
- **THEN** the x axis spans from 0 to 8, the y axis spans from 0 to 20, and the identity line runs from 0 to 6.41

#### Scenario: The statistic prints at the top left
- **WHEN** the block binds the statistic `λ` to a cell that holds 1.1116
- **THEN** the top left of the plot prints `λ = 1.11`

#### Scenario: A long band keeps at most 400 rows
- **WHEN** the table holds 4,002 rows with both bounds, spaced evenly from 0 to 400
- **THEN** the band holds 400 rows or fewer, and it starts at 0 and ends at 400

### Requirement: The dot plot figure of terms
A `dotplot` chart MUST draw the marker dot plot of a single-cell study and the enrichment dot plot of a gene-set test. The figure reads the `y` channel for the categories, and the `x` channel for categories or values. It reads a `size` channel, a `color` channel, or both, and the optional `label` channel.

- The y axis lists the categories top-down, in the order of the `orderBy` of the `y` channel, or in the order of the rows.
- The x axis draws categories where its column holds text, and values where it holds numbers. A value axis keeps room at each end, thus the largest dot stays inside the plot.
- The color scale is sequential over the drawn color values. Its title and its two ends print as text, and the number helper formats each end.
- A size legend draws three reference circles with their values: the smallest size, the middle of the range, and the largest size.
- A y category of more than 30 characters wraps at its spaces into lines of 30 characters. A term keeps two lines at most, and a longer term ends its second line with an ellipsis. Each term takes two lines and a gap, thus two terms never touch. A plot of many terms states a taller chart body.
- A transformed color or size titles its scale with the transform, for example `−log10(adjusted p)`, and its ends print as plain numbers.
- The figure moves each dot onto the place of its category, and the page does not do this move. Thus the rows of a dot plot stay inline whatever their count.

The figure computes these summaries: the two ends of the color scale over the drawn values, and the middle of the size range.

The figure MUST refuse a block with neither a `size` channel nor a `color` channel, and a transform on the `y` channel.

#### Scenario: The marker dot plot lists the clusters top-down
- **WHEN** the caller derives a `dotplot` of the PBMC 3k markers
- **THEN** the y axis lists the clusters from the top in the order of the rows, and the x axis lists the genes

#### Scenario: The size legend shows three circles
- **WHEN** the fraction of expressing cells runs from 0.0472 to 1
- **THEN** the size legend shows three circles with the values `0.0472`, `0.524`, and `1`

#### Scenario: The color scale is sequential with formatted ends
- **WHEN** the scaled mean expression runs from 0 to 1
- **THEN** the color scale takes the sequential ramp, and it prints `1` and `0` at its ends

#### Scenario: The enrichment dot plot orders the terms by their ratio
- **WHEN** the `y` channel orders the GO terms by the gene ratio, from the largest
- **THEN** the term with the largest ratio draws at the top

#### Scenario: A long term ends with an ellipsis
- **WHEN** a term reads `regulation of intracellular signal transduction pathway of the embryonic tracheal system (GO:1902531)`
- **THEN** the y label reads `regulation of intracellular` on the first line and `signal transduction pathway…` on the second line

#### Scenario: A dot plot with no size and no color refuses
- **WHEN** the block names neither a `size` channel nor a `color` channel
- **THEN** the render returns a `RenderProblem` that names the two channels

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

### Requirement: A chart draws to a publication SVG
The harness MUST draw a chart to SVG through the server-side render of the chart runtime, at a box that the caller names: the page box, the single column of 89 mm, the double column of 183 mm, or the 16:9 slide. Each SVG renders the option of the view in the theme and at the text size of its box. It holds no toolbox, no tooltip, and no animation. A column SVG states its size in millimeters, and the view box keeps the pixel space. The bytes MUST be deterministic: two draws of one option give one byte sequence.

A chart body taller than the default body of 400 px MUST grow the height of each column box in the same ratio. The column keeps its width. The height stops at 170 mm, the full page depth of the Nature guide. The slide keeps its 16:9 box.

The export MUST scale each text of the figure to the text size of the box. This includes the text of each child of a graphic group, for example the size legend. The panels of a facet end over the band of a bottom legend, and the band holds the legend lines that the box width gives. The x title of the facet sits on that band.

#### Scenario: A taller body grows the column height
- **WHEN** the caller draws a facet of two panel rows, with a body of 760 px, at the single column
- **THEN** the SVG states a height of 127 mm

#### Scenario: The size legend prints at the export text size
- **WHEN** the export draws a dot plot with a size legend at the single column
- **THEN** the title and the values of the size legend read at 9.33 px

#### Scenario: A facet legend of three lines keeps its band
- **WHEN** the export draws a facet of two panels with a legend of eight cell types at the single column
- **THEN** the legend wraps into three lines, and the panels and the x title end over the band of those lines

#### Scenario: A jittered chart exports the same bytes
- **WHEN** the caller draws a box whose categories each hold 200 tied values two times
- **THEN** the two SVG texts are equal

#### Scenario: The root states the column size
- **WHEN** the caller inspects the single-column SVG
- **THEN** the root element carries a width of `89mm` and a height of `67mm`, and the view box is 336 by 253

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

### Requirement: The labels of a zoomed chart
While the zoom narrows a value axis, the axis MUST NOT print the ends of the box as labels. At the full range, each label setting goes back to the option. While the x range of a `manhattan` chart is zoomed, the axis MUST print each position as `chrN: P Mb`, and the chromosome names hide.

#### Scenario: A zoomed Manhattan plot names the positions
- **WHEN** a reader zooms the x axis of a `manhattan` chart
- **THEN** the axis prints each position as the chromosome and the position on it, and the chromosome names hide

#### Scenario: The restore
- **WHEN** a reader zooms and then pushes the restore control
- **THEN** the chart shows its full range and its first labels

### Requirement: The figure of a volcano plot
A `volcano` chart MUST draw the volcano figure of DESeq2 papers and of EnhancedVolcano. The figure reads the `x` channel for the effect, the `y` channel for the p-value, the optional `label` channel, an optional `group` or `color` channel, and the thresholds. The figure applies `neg_log10` to the p-value.

- With no `group` and no `color`, the figure splits the rows into three categories at the thresholds: down, up, and below a threshold. The third category holds each row that does not pass the two thresholds, thus its name MUST NOT say that a row is not significant. The thresholds default to `0.05` and `1`. The guide lines read the same two values, thus the split lands on the lines.
- The null points draw under the signal points, in the muted gray and smaller. The down points take the blue of the palette, and the up points take its vermilion.
- The legend names each category with the count of its points, for example `Up (118)`.
- With a `group`, each value of the column is one category with a color of the palette and its name in the legend. A value `ns`, `n.s.`, or `not significant`, in any case, and a row with no value draw as the null points.
- A group with no plotted row gives no layer and no name in the legend. A `group` with more than 500 values in the plotted rows is refused with the count.
- With a `color`, one continuous scale colors each point, also a stored p-value of 0. A row with no number in the column draws as a null point.
- The categories of the thresholds select the names, also with a `group` or a `color`, and the guide lines stay.
- The eight most significant signal points that carry a name show the text of the `label` column. The derivation places each name, and a thin leader line joins the name to its point. A name tries the right side, the left side, and the top of its point, then one line further away at each step.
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
- The labeled rows: the signal rows with a name, in the order of the p-value, at most eight. A stored zero comes first. A tie keeps the order of the rows.
- The place of each name in each frame: the first free place in the order of the sides and the steps, in the order of the labeled rows.

The figure MUST refuse a block with no `x` channel or no `y` channel, and a `group` beside a `color`. The problem names the channel.

#### Scenario: The null points draw under the signal points
- **WHEN** the caller derives a `volcano` over the pasilla table
- **THEN** the null series is gray, its points are smaller, and it draws under the down series and the up series

#### Scenario: The legend counts each category
- **WHEN** the table holds 107 down rows, 118 up rows, 8,541 null rows, and some rows with no p-value
- **THEN** the legend reads `Down (107)`, `Up (118)`, and `Below a threshold (8,541)`

#### Scenario: Eight signal points show their names
- **WHEN** the most significant signal row carries no name, and the ninth signal row carries a name
- **THEN** the eight signal rows after the first show their names, and the null rows show none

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

#### Scenario: The p guide prints a small threshold
- **WHEN** the block declares the significance threshold 1e-7
- **THEN** the label of the p guide reads `p 1e-7`, and the default guide reads `p 0.05`

#### Scenario: The effect axis is symmetric
- **WHEN** the largest effect is 5.93
- **THEN** the effect axis spans from −6 to 6

#### Scenario: A volcano with a group column
- **WHEN** the block gives a `group` column with the values `immune` and `Not significant`
- **THEN** the `immune` points take the first color of the palette, the others draw gray and smaller, and the names are the ones of the block with no group

### Requirement: The histogram of a report has a limited count of bins

A histogram of a report MUST have at most 1,000 bins. When the auto rule gives fewer bins, the histogram MUST keep that count. A column whose range is too large for finite bins MUST give a `RenderProblem` that names the column.

#### Scenario: One far value in a report

- **GIVEN** 1,000 values between 0 and 1, and one value of 1,000,000
- **WHEN** a report draws the histogram
- **THEN** it has 1,000 bins, and the counts of the bins add up to 1,001

### Requirement: The rows with no category have a name

A chart MUST give the rows with an empty cell in a category column the name `No group`: on the axis, in the legend of a stacked bar, on a slice, and on an indicator of a radar. It MUST NOT print `undefined`. A column that the table lacks MUST still refuse. When the column holds that name as a category, the rows with no category MUST have the name `No group (empty)`, with ` (empty)` again for each further match, thus the two never share one place. These rows MUST take no part in the order of the categories by a column. A composition and a dot plot draw no such row, thus their axes MUST list no category for them. A bar, a line, a scatter, a histogram, a box, and a violin with a `group` channel MUST state the group of the rows with no group as null.

#### Scenario: A bar of the rows with no arm
- **GIVEN** a table with the arms `A` and two rows with no arm
- **WHEN** the caller draws a bar chart of a value by arm
- **THEN** the axis shows `A` and `No group`, and the bar of the two rows stands at `No group`

#### Scenario: A category with the same name
- **GIVEN** a column that holds the text `No group` and an empty cell
- **WHEN** the caller draws a bar chart over it
- **THEN** the chart has two categories and two bars that do not cover each other

#### Scenario: A column that the table lacks
- **WHEN** the caller draws a bar chart over a column that no row and no header has
- **THEN** the chart refuses, and the refusal names the column

#### Scenario: An order by a column
- **GIVEN** two rows with no arm, and one of them has no cell in the order column
- **WHEN** the caller orders the arms by that column
- **THEN** the chart draws

### Requirement: An outlier stands over the box of its group

The outliers of a box chart with two groups or more MUST stand at the middle of the box of their group. The outliers of a chart with one box for each category MUST stand on the category.

#### Scenario: One outlier in each of three groups
- **GIVEN** one category with three groups, and one outlier in each group
- **WHEN** the caller draws a box chart with no samples
- **THEN** each outlier stands over the box of its own group

### Requirement: A change column

A group column MUST be a change column when each of its values names a change, and one value at least names a direction. The compare MUST ignore the case, spaces, `-`, and `_`. The words are `up`, `upregulated`, `down`, `downregulated`, `notchanged`, `nochange`, `unchanged`, `notsignificant`, `notsig`, and `ns`. A column with more than 24 different spellings, or with a value of more than 40 characters, MUST NOT be a change column. A missing cell is not a value. The values of the whole file MUST decide, and never the rows that a filter leaves.

#### Scenario: A filter hides a value

- **GIVEN** a column of `Up`, `Down`, and `Not changed`, and another one of `Up`, `Down`, and `Mixed`
- **WHEN** a filter hides `Up` in the first one, and `Mixed` in the second one
- **THEN** the first one keeps its colors, and the second one is still no change column

#### Scenario: A column with many spellings

- **WHEN** a group column holds 25 different spellings of the words
- **THEN** it is no change column, and with 24 it is one

#### Scenario: A long name

- **WHEN** a value has 41 characters with its spaces
- **THEN** the column is no change column, and with 40 it is one

### Requirement: The groups of a change column

A chart that splits its rows by a change column MUST give each group the color of the same side of a plain volcano plot, and it MUST put the groups in the order up, down, no change. The rows with a missing cell, where the chart draws them, MUST take the muted color and stand last. A focus MUST replace the colors and keep the order.

An embedding MUST take these colors and no order, because its groups take turns in the order of the file, so that no group covers the others.

#### Scenario: The change on each chart

- **GIVEN** one table of genes with a column of `Up`, `Down`, and `Not changed`, with any of the three in its first row
- **WHEN** a chart splits the table by this column, on each type that splits its rows by a group: a bar, a stacked bar, a normalized bar, a line, a scatter with and with no shapes, a histogram, a box, a violin, a radar, a composition, and a volcano
- **THEN** `Up` is vermilion, `Down` is blue, and `Not changed` is gray in each of them, and the groups stand in this order

#### Scenario: The change on a map

- **WHEN** an embedding colors its cells by a change column
- **THEN** each group has the color of its change, and the turns of the groups stay the ones of the file

#### Scenario: Two group columns in one composition

- **WHEN** a composition splits one series by a change column and another one by the arm
- **THEN** only the groups of the first one take the colors of the change

#### Scenario: A gene with no value in a change column

- **WHEN** one gene has an empty cell in a change column
- **THEN** the other groups keep their colors and their order, and the gene draws in gray after them where the chart draws it

#### Scenario: A focus on one value

- **WHEN** a report puts the focus on `Down` in a bar chart of a change column
- **THEN** `Down` takes the focus color, the others take the muted color, and the groups stand in the order of the change

### Requirement: The null category of a box chart and of a histogram

A box chart and a histogram that split their rows by a column with a null category MUST draw this category in the muted color, as each other chart does.

#### Scenario: Another column with a null category

- **GIVEN** a group column of `significant` and `not_significant`
- **WHEN** a box chart or a histogram splits its rows by it
- **THEN** `not_significant` is gray, and `significant` has the first color of the palette

### Requirement: The name of an empty category is no group

When the group column of a bar, a line, a scatter, or a box chart is its category column too, the rows with an empty cell MUST have the group null, and their series MUST NOT have the name `No group`. Only the axis MUST show the name `No group`. A real group with the name `No group` MUST stay a group of its own.

#### Scenario: A chart whose group column is its category column

- **GIVEN** a table with the arms `a` and `No group`, and rows with no arm
- **WHEN** the caller draws a chart of a value by arm, grouped by arm
- **THEN** the groups are `a`, null, and `No group`, and the axis shows `a`, `No group (empty)`, and `No group`

#### Scenario: A view hides the rows with no group

- **GIVEN** the same chart in a view that hides the group null
- **WHEN** the chart draws in the app and in the picture of an agent
- **THEN** only the rows with no arm leave the plot
- **AND** a view that hides `No group` hides only the rows of that arm

### Requirement: The network figure

A `network` chart MUST draw one node for each name of the `x` and the `y` column, and one edge for each pair of names. The rows of one pair, in either direction, MUST be one edge with the largest `value`. The figure MUST compute the place of each node, and the same table MUST give the same places. Each edge MUST name its nodes by their number.

#### Scenario: The same table gives the same places

- **WHEN** the figure draws one table two times
- **THEN** each node has the same place in both

#### Scenario: Two names that differ in a space are two nodes

- **WHEN** a table holds `T_cell`, `T cell`, and `T cell ` with a space at its end
- **THEN** the network has three nodes with these names

### Requirement: A node of a network has a row

A row with an empty `y` MUST be the node `x` itself, and its cells MUST give the size, the category, or the color of the node. A node with no category and no color value MUST draw gray.

#### Scenario: The colors of the nodes

- **GIVEN** a `group` column that only one node has
- **WHEN** the figure draws the network
- **THEN** this node has the color of its category, and each other node is gray

### Requirement: A network refuses a table that it cannot draw

The figure MUST refuse a row with no name in `x`, an edge from a node to itself, a weight that is no number or is under 0, two rows of one node, a look with no row of a node, more than 300 nodes, and more than 2,000 edges.

#### Scenario: A network of 302 nodes

- **WHEN** a table names 302 nodes
- **THEN** nothing draws, and the reason names the 302 nodes

### Requirement: The chord figure

A `chord` chart MUST draw one sector for each name of the `x` and the `y` column, and one ribbon for each pair of a source and a target. The rows of one pair MUST add up. With no `value` channel, a ribbon MUST count its rows. A ribbon MUST take the color of its source. A flow from a member to itself MUST draw. A flow of 0 MUST NOT draw. A row of 0 MUST count for its sector and for its ribbon, when another row draws them. A sum MUST show no rounding error.

#### Scenario: The rows of one pair add up

- **WHEN** two rows from `T` to `B` have the sizes 2 and 3
- **THEN** one ribbon has the size 5

#### Scenario: A flow with no size counts its rows

- **WHEN** the chart names no `value`
- **THEN** the size of each ribbon is the count of its rows

### Requirement: A chord diagram refuses a table that it cannot draw

The figure MUST refuse a row with no source or no target, a size that is no number or is under 0, a table with no flow over 0, sizes whose sum is no finite number, and more than 50 sectors.

#### Scenario: A flow with no target

- **WHEN** a row names a source and no target
- **THEN** nothing draws, and the reason names the source

### Requirement: The waterfall figure

A `waterfall` chart MUST draw one bar for each patient, from the largest increase to the largest decrease. It MUST draw a line at an increase of 20 percent and at a decrease of 30 percent. The bars MUST take the color of their `group`, in the order of the rows. A row with no number MUST NOT draw. Two rows of one patient MUST be refused, also when one has no number. The axis MUST hold each bar of the table, thus a line keeps its place when a person hides a group.

#### Scenario: The bars go from the largest increase to the largest decrease

- **WHEN** the rows of the patients are in another order
- **THEN** the axis names the patient with the largest increase first

### Requirement: The swimmer figure

A `swimmer` chart MUST draw one lane for each patient, in the order of the rows. A row with a `low` and a `high` MUST be a period, and a row with an empty `high` MUST be an event at `low`. A period with a `censor` over 0 MUST end in an arrow. Each kind of an event MUST have a color and a symbol. The figure MUST refuse a row with no patient or no start, and a period whose end is no number or comes before its start.

#### Scenario: A patient who goes on

- **WHEN** the row of a period has 1 in the `censor` column
- **THEN** its bar ends in an arrow

### Requirement: The beeswarm figure

A `beeswarm` chart MUST draw one point for each row with a number in `x` and a category in `y`. The points of one category that have near values MUST stand beside each other inside of the lane. The figure MUST compute each place, with no random value. A `color` column MUST give a color scale, and a point with no number there MUST draw gray. A line MUST show the 0 when the values are on both sides of it.

#### Scenario: The points of one value stand beside each other in their lane

- **WHEN** five rows of one category have the same value
- **THEN** the five points have five places, and each one is inside of the lane

#### Scenario: A point with no color value stays

- **WHEN** a row has no number in the `color` column
- **THEN** its point draws gray

### Requirement: The groups of a chart have a limit

A `network`, a `waterfall`, a `swimmer`, and a `beeswarm` MUST refuse a `group` column with more than 50 values. The reason MUST name the column and the count.

#### Scenario: A group for each row

- **WHEN** a `group` column has 51 values
- **THEN** nothing draws, and the reason names the 51 classes

### Requirement: The hover names the numbers of the table

The hover of a mark MUST show only numbers that the table holds or that the figure adds up from it. It MUST NOT show the place of a mark in the plot.

#### Scenario: The hover of a beeswarm names the value, and not the place in the lane

- **WHEN** a reader hovers a point with the value -0.6
- **THEN** the hover shows -0.6

#### Scenario: The hover of a colored beeswarm names both numbers

- **WHEN** a point has the value -0.6 and the color value 0.98
- **THEN** the hover shows each number with the name of its column

#### Scenario: The hover of a period names its start and its end

- **WHEN** a reader hovers a period from 3 to 15
- **THEN** the hover shows the start 3 and the end 15

#### Scenario: The hover of a node or a sector with no number is its name

- **WHEN** a node of a network has no color value, or a reader hovers a sector of a chord diagram
- **THEN** the hover shows the name alone

#### Scenario: A sum of parts shows no rounding error

- **WHEN** two rows of one flow have the sizes 0.1 and 0.2
- **THEN** the hover shows 0.3
