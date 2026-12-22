## ADDED Requirements

### Requirement: Each entry of the reference list is one line
Each entry of the reference list MUST be one line: its number, the name of the file or the short citation, the place in the file, and the name and the id of the step that made the file, where the view holds them.

#### Scenario: A source with no known step
- **WHEN** the view holds no step for a source
- **THEN** the line gives the file and the place

### Requirement: The chain of a source opens
A press of the line of an entry MUST show and hide the chain of the source, with no script: each input with its place and the head of its hash, the script with its name and the head of its hash, and the output with its path and the head of its hash. The chain of a paper gives its address and its description. A press of a reference number in the text MUST move to the entry and open it.

#### Scenario: A reader opens a source
- **WHEN** a reader with no script presses the line of a derived table
- **THEN** the entry shows the inputs, the name of the script, and the output

#### Scenario: A reader presses a number in the text
- **WHEN** a reader presses `[2]` in a claim
- **THEN** the page moves to the second entry, and its chain is open

#### Scenario: A script with no name
- **WHEN** the view holds no script name for a source
- **THEN** the chain gives the hash of the script

## MODIFIED Requirements

### Requirement: The Word file reads the same view
The export MUST make one Word file from the view alone, with the headings, the paragraphs with their markers, the lists, the metrics, the tables, the charts and the figures as pictures, and the reference list. Each number MUST have the same text as in the HTML file. An SVG figure MUST go in as a PNG. The file MUST have the type of the page at the size of the paper: Inter with Arial as its alternate, the headings, the captions with `Figure N.`, and raised reference numbers that link to their entry. The file MUST embed Inter. A metric, a chart, and a figure MUST stand in a thin border. A picture MUST fit on one page with its title and its caption. Each entry of the reference list MUST show its chain, because paper has no press. Word shows no WebP, thus a WebP figure MUST show a sentence that the HTML file holds the picture, and its caption.

#### Scenario: Each block kind is in the file
- **WHEN** a caller exports the fixture
- **THEN** the parts of the file hold the text of each block, and one picture for each chart and each figure

### Requirement: The charts of the HTML file are live
The page script MUST draw each chart from the option of the view with the chart runtime, at the height that the view gives. A chart whose view gives a width MUST take that width, up to the width of the card. Each other chart MUST take the width of the card. A chart MUST show its tooltip on hover, and an option with no tooltip MUST get a default one. A series that the option marks silent shows no tooltip. The template of a tooltip MUST keep only its line breaks as markup. The live chart MUST replace the still picture on the screen only after it drew. A chart far from the window MUST show its picture and MUST hold no live chart, thus the memory of a page has a bound. A reader with no script, and a chart that does not draw, MUST show the picture. A live chart MUST draw in the chart style of the light or the dark look that shows. The print MUST show the picture, and it MUST NOT show the live chart.

#### Scenario: A report with many charts
- **WHEN** a reader scrolls through a report with 100 charts
- **THEN** only the charts within two window heights of the window are live, and each other chart shows its picture

#### Scenario: A reader hovers
- **WHEN** a reader moves the pointer over a point of a chart
- **THEN** the tooltip names the point

#### Scenario: A reader hovers over a survival curve
- **WHEN** the option of a chart of lines states no tooltip, and a reader moves the pointer over the plot
- **THEN** the tooltip gives the value of each curve at that place, in the number form of the chart
- **AND** the tooltip names that place, which is the point nearest to the pointer. A curve with no step there gives the value of its last step
- **AND** the tooltip names no band, no censor mark, and no curve that the legend hides

#### Scenario: A reader with no script
- **WHEN** a browser with no script opens the file
- **THEN** each chart shows its still picture

#### Scenario: One chart does not draw
- **WHEN** the chart runtime refuses the option of one chart
- **THEN** that chart keeps its picture, and each other chart is live

#### Scenario: A print after a zoom
- **WHEN** a reader zooms a chart and prints the file
- **THEN** the print shows the still picture of the full chart
