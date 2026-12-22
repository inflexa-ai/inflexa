## ADDED Requirements

### Requirement: The look of the page
The HTML file MUST show the report as one sheet, centered on a sunk ground. The sheet is at most 740 px wide, with a thin border, a radius of 6 px, and a soft shadow. The style sheet MUST define each color one time, as a custom property.

#### Scenario: One sheet holds the report
- **WHEN** a reader opens a file with three sections and a reference list on a window of 1400 px
- **THEN** one sheet of 740 px holds the title, the sections, and the references, in that order

#### Scenario: A narrow window
- **WHEN** a reader opens the file on a window of 400 px
- **THEN** the sheet takes the width of the window, and the page does not scroll to the side

### Requirement: The type and the cards of the page
The text MUST render in Inter: the title at 27 px, a section title at 17 px, the prose at 14.5 px with a line height of 1.72, and a caption at 13 px. Only the chain of a source renders in a mono font. A card MUST be plain: a thin border and a radius of 8 px. The page MUST show no band, no texture, no corner mark, no uppercase label, and no footer.

#### Scenario: A page with each block kind
- **WHEN** a reader opens a file with each block kind
- **THEN** the title, the section titles, the prose, and the captions have these sizes, and each card has a radius of 8 px

### Requirement: The page follows the setting of the reader
The page MUST show its light look or its dark look after the color setting of the browser, and it MUST change with that setting while it is open. Each live chart MUST draw in the chart style of the look. A print MUST be light in each setting. A still picture and a figure MUST stand on a white ground in the dark look, because their colors are fixed.

#### Scenario: A reader with the dark setting
- **WHEN** a browser with the dark setting opens the file
- **THEN** the sheet is dark, and each live chart draws light ink on it

#### Scenario: The setting changes
- **WHEN** the reader changes the setting while the file is open
- **THEN** the sheet and each live chart change, and no reload is necessary. A zoomed chart goes back to its full range

#### Scenario: A print from the dark look
- **WHEN** a reader with the dark setting prints the file
- **THEN** the print shows the light look and the still pictures

### Requirement: The chart styles
The harness MUST give three chart styles: the light style, the dark style, and the journal style. A style MUST hold the ink, the color of the text around the plot, the axis lines, the ground, the font, the tooltip, and the color for each fixed series color. Each part of a chart MUST take these from its style, also a part of a figure module or of a custom series. The journal style serves the figure file that a script writes for a paper.

#### Scenario: Each chart type on the dark ground
- **WHEN** a client draws each chart type in the dark style
- **THEN** no drawn part keeps the ink, the white fill, or the font of the light style

#### Scenario: A name that reads as a color
- **WHEN** a category has the name `#222222`
- **THEN** the chart prints that name in each style

#### Scenario: A paper figure keeps the journal look
- **WHEN** a script writes a figure file
- **THEN** the file draws in Helvetica and in the near-black ink

### Requirement: The colors of the dark style read
On the dark ground, each color that carries data MUST have a contrast of 3:1 or more against the sheet, at its full opacity. The muted color and the ground of a cell MUST recede, and the low end of a color ramp MUST have 2.5:1 or more. The first eight series colors MUST keep the hue and the order of the light palette, and neighbors MUST stay apart for a reader with a color-vision deficiency. The lightness of the sequential ramp MUST grow with the value.

#### Scenario: A series on the dark ground
- **WHEN** a test measures each series color of the dark style against the sheet
- **THEN** each one has a contrast of 3:1 or more

#### Scenario: A flow of a Sankey diagram
- **WHEN** a client draws a Sankey diagram or a confidence band in the dark style
- **THEN** the flow and the band keep the opacity of the light style, because the parts under them must show

## MODIFIED Requirements

### Requirement: The chart theme is a publication figure
The chart theme MUST render each chart as a journal figure on the page and in the export. The left axis line and the bottom axis line show. There is no top axis line, no right axis line, and no grid line. The legend carries no frame. The font and the ink come from the chart style, see "The chart styles". The palette is colorblind-safe, and no two hues differ by a red-green difference alone. The first hue is the focus color. The muted color serves the null category and each category outside a focus.

Each bar item MUST carry a value label when the chart holds twelve items or fewer, as the `report-render` rule states. A bar that carries an interval carries no value label, because the whisker stands where the label would stand. The label text is the shown form of the number helper, as a static per-item string. Thus the label reads as the card beside it reads, and the plotted value stays the cell.

The theme MUST take no code, no text, no palette value, and no image from figures4papers. It follows the principles alone.

#### Scenario: The axes read as a figure
- **WHEN** the caller renders any chart block
- **THEN** the theme shows the left and the bottom axis lines, hides the split lines, and frames no legend

#### Scenario: The palette is colorblind-safe
- **WHEN** a reviewer reads the theme palette
- **THEN** each hue comes from a colorblind-safe set, and no two hues differ by a red-green difference alone

#### Scenario: A small bar chart labels its values
- **WHEN** the caller derives a bar over six categories
- **THEN** each item carries a static label with the shown form of its value

#### Scenario: A busy bar chart carries no labels
- **WHEN** the caller derives a bar over thirty categories
- **THEN** no item carries a value label

### Requirement: A considered component for each kind of block
The renderer MUST give each block kind its component:

- A `text` block renders as prose that fills the sheet.
- A `claim` block renders as prose with its reference numbers after the last word, small, raised, and in the accent color.
- A `metric` block renders as a plain card with a small label over the value at 20 px. A long value breaks inside its card.
- A consecutive run of `metric` siblings renders as one responsive grid.
- A `table` block renders as a card with its title, the sort headers, the rows, and the row status. Its caption stands below the card.
- A `chart` block renders as a card with its title and the chart body. The body takes the height that its figure states, up to a cap. A square figure states its width, and the body centers at that width. The chart body of a dense chart carries the zoom controls at its top right. The card holds no export row and no download menu.
- A `figure` block renders as a card with the image.
- A `citation` block renders as a card with the short citation, the note, and the external id.
- A `section` block renders as a heading by depth.

A chart and a figure MUST have a caption line below the card: `Figure N.`, the caption of the block, and the reference numbers of the block. One sequence numbers the charts and the figures in the order of the report. A block with no caption keeps its `Figure N.` line.

#### Scenario: Consecutive metrics form one grid
- **WHEN** the caller renders a section with three metric blocks in a row
- **THEN** one grid holds the three cards

#### Scenario: A lone metric stays a card
- **WHEN** the caller renders a section with one metric block between two text blocks
- **THEN** the metric renders as one card, and no grid wraps the text

#### Scenario: A chart card carries no window costume
- **WHEN** the caller renders a chart block
- **THEN** the card holds the title and the chart body with no dot, no badge, and no raise

#### Scenario: A chart card carries no download menu
- **WHEN** the caller renders a chart block
- **THEN** the card holds the still picture and the option of the chart, and it holds no download menu and no row of export controls

#### Scenario: The figures count in one sequence
- **WHEN** a report holds a chart, then an image, then a chart with no caption
- **THEN** the lines below the cards start with `Figure 1.`, `Figure 2.`, and `Figure 3.`

#### Scenario: A faceted chart grows its body
- **WHEN** the caller renders a chart block whose facet gives two rows of panels
- **THEN** the chart body carries the height of two panel rows

#### Scenario: A tall figure grows its body
- **WHEN** the caller renders an oncoprint of twenty genes
- **THEN** the chart body carries a height that prints each gene name, and the height stays under the cap

#### Scenario: A long metric value stays inside its card
- **WHEN** the caller renders a metric whose formatted value still runs wide on a narrow card
- **THEN** the value stays inside the card bounds, and no character paints past the card edge

#### Scenario: The table carries the sort headers
- **WHEN** the caller renders a table block
- **THEN** the card holds the sort headers and the row status, and it holds no filter input

### Requirement: The print form
The style sheet MUST hold a print block that shows the light look with no sheet border and no navigation, repeats the header row of a table, and keeps a chart and a figure with its caption on one page. The print MUST show the chain of each source, because paper has no press. The style sheet MUST hold no animation, because the file is static.

#### Scenario: The print block is present
- **WHEN** the caller renders any valid document
- **THEN** the style sheet holds a `@media print` block that hides the navigation, and the print shows each chain

## REMOVED Requirements

### Requirement: The page carries the identity tokens

**Reason**: The reference design replaces the older look.
**Migration**: See "The type and the cards of the page".

### Requirement: The page architecture

**Reason**: The reference design replaces the older look.
**Migration**: See "The type and the cards of the page".

### Requirement: The geometric identity rules

**Reason**: The reference design replaces the older look.
**Migration**: See "The type and the cards of the page".
