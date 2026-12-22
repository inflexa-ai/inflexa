# report-export Specification

## Purpose
The two files of a report, made on request from the report view alone: one HTML file with live charts, and one Word file. A PDF is the print of the app or of the HTML file.

## Requirements

### Requirement: The HTML file is one static file
The export MUST make one HTML file from the view alone. The file MUST load no resource: the style sheet, the fonts, the figures, the charts, and the scripts are inside. It MUST show each block kind, the reference list, and the identity of the page. Each chart MUST have a still picture in the file. The picture MUST be an SVG. A chart whose option in the view holds more than 10,000 points MUST have a PNG picture. A table MUST show at most 1,000 rows, and it MUST state the shown rows against the rows of the artifact.

The scripts of the file MUST be the chart runtime of the harness installation and the page script of the harness, and no other script. A file with no chart MUST NOT hold the chart runtime. No text of a report MUST become script or markup. The option of a chart MUST be a JSON data block with each `<` as `\u003c`.

#### Scenario: The file stands alone
- **WHEN** a caller exports a view with each block kind
- **THEN** the file holds no event attribute, and no `src` or stylesheet that is not a data URL
- **AND** its scripts are the chart runtime and the page script alone

#### Scenario: A report with no chart
- **WHEN** a caller exports a view with no chart
- **THEN** the file does not hold the chart runtime

#### Scenario: A hostile text
- **WHEN** a title, a cell, a series name, or a category name holds `</script><script>alert(1)</script>`
- **THEN** the file prints it as text, and no script of it runs, also in a tooltip

#### Scenario: A table past the print bound
- **WHEN** a table holds 5,000 rows
- **THEN** the file shows 1,000 rows and states `1,000 of 5,000 rows`

### Requirement: The Word file reads the same view
The export MUST make one Word file from the view alone, with the headings, the paragraphs with their markers, the lists, the metrics, the tables, the charts and the figures as pictures, and the reference list. Each number MUST have the same text as in the HTML file. An SVG figure MUST go in as a PNG. The file MUST have the type of the page at the size of the paper: Inter with Arial as its alternate, the headings, the captions with `Figure N.`, and raised reference numbers that link to their entry. The file MUST embed Inter. A metric, a chart, and a figure MUST stand in a thin border. A picture MUST fit on one page with its title and its caption. Each entry of the reference list MUST show its chain, because paper has no press. Word shows no WebP, thus a WebP figure MUST show a sentence that the HTML file holds the picture, and its caption.

#### Scenario: Each block kind is in the file
- **WHEN** a caller exports the fixture
- **THEN** the parts of the file hold the text of each block, and one picture for each chart and each figure

### Requirement: An export runs on request
An export MUST be a pure function of the view, and nothing MUST store it. The same view MUST give the same bytes.

#### Scenario: Two exports agree
- **WHEN** a caller exports one view two times to each format
- **THEN** the bytes of each format are equal

### Requirement: The policy of the HTML file
The file MUST carry a content security policy. The policy MUST permit each script of the file by its hash, and no other script. It MUST permit no evaluation of text as code, no connection, no frame, no form target, and no base address. An image and a font MUST be a data URL.

#### Scenario: An injected script does not run
- **WHEN** a person adds a script element or an event attribute to the file
- **THEN** the browser refuses it

#### Scenario: The live file makes no request
- **WHEN** a browser opens the file, and a reader hovers, zooms, and sorts
- **THEN** no request leaves the file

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

### Requirement: The tables of the HTML file sort
Each column header of a table MUST sort the shown rows with a click and with the keyboard: ascending, then descending, then the order of the view. A numeric column MUST sort by the raw number of the cell, not by its text, also when the artifact holds the number as text. A cell with no number MUST go to the end in the two directions. The header MUST state the direction for a screen reader. A print MUST show the rows in the order of the screen. A reader with no script MUST get plain headers.

#### Scenario: A p-value column sorts by magnitude
- **WHEN** a reader sorts a column that prints `2.0e-10`, `0.03`, and an empty cell
- **THEN** the ascending order is `2.0e-10`, `0.03`, the empty cell, and the descending order is `0.03`, `2.0e-10`, the empty cell

#### Scenario: The third click
- **WHEN** a reader clicks one header three times
- **THEN** the rows stand in the order of the view, and a print shows the same order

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
