## MODIFIED Requirements

### Requirement: A considered component for each kind of block
The renderer MUST give each block kind its identity component:

- A `text` block renders as prose that fills the content column.
- A `claim` block renders as prose with the styled evidence markers.
- A `metric` block renders as a stat card with a mono value and an accent. The value MUST stay inside the card: the card carries an overflow guard, thus a long value can never paint past the card edge.
- A consecutive run of `metric` siblings renders as one responsive grid.
- A `table` block renders as a data table inside a corner-accent card. The card carries the sort headers and the row status.
- A `chart` block renders as a corner-accent card with a mono title line and a chart body. The chart body of a dense chart carries the zoom controls at its top right. The card holds no export row and no download menu. The body takes the height that its figure states, up to a cap. The height is the default, the height of the facet panel rows, or a height from the row count of a tall figure. A square figure states its width, and the body centers at that width. The card carries no window chrome, no dots, no badge, and no hover raise, because a report is a document and not an application window.
- A `figure` block renders as a corner-accent card with its caption.
- A `citation` block renders as a card in the reference form.
- A `section` block renders as a heading by depth.

#### Scenario: Consecutive metrics form one grid
- **WHEN** the caller renders a section with three metric blocks in a row
- **THEN** one grid holds the three stat cards

#### Scenario: A lone metric stays a card
- **WHEN** the caller renders a section with one metric block between two text blocks
- **THEN** the metric renders as one stat card, and no grid wraps the text

#### Scenario: A chart card carries no window costume
- **WHEN** the caller renders a chart block
- **THEN** the title line sits over the card, and the card holds the chart body with no dot, no badge, and no raise

#### Scenario: A chart card carries the download menu
- **WHEN** the caller renders a chart block
- **THEN** the card holds the still picture and the option of the chart, and it holds no download menu and no row of export controls

#### Scenario: A faceted chart grows its body
- **WHEN** the caller renders a chart block whose facet gives two rows of panels
- **THEN** the chart body carries the height of two panel rows

#### Scenario: A tall figure grows its body
- **WHEN** the caller renders an oncoprint of twenty genes
- **THEN** the chart body carries a height that prints each gene name, and the height stays under the cap

#### Scenario: A long metric value stays inside its card
- **WHEN** the caller renders a metric whose formatted value still runs wide on a narrow card
- **THEN** the value stays inside the card bounds, and no character paints past the card edge

#### Scenario: The table carries the enhancer controls
- **WHEN** the caller renders a table block
- **THEN** the card holds the sort headers and the row status, in the identity styles of the design source, and it holds no filter input
