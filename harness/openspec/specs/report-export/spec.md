# report-export Specification

## Purpose
The two files of a report, made on request from the report view alone: one HTML file with no script, and one Word file. A PDF is the print of the app or of the HTML file.

## Requirements

### Requirement: The HTML file is one static file
The export MUST make one HTML file from the view alone. The file MUST hold no script, and it MUST load no resource: the style sheet, the fonts, the figures, and the charts are inside. It MUST show each block kind, the reference list, and the identity of the page. A chart MUST be an SVG. A chart whose option in the view holds more than 10,000 points MUST be a PNG picture. A table MUST show at most 1,000 rows, and it MUST state the shown rows against the rows of the artifact.

#### Scenario: The file stands alone
- **WHEN** a caller exports a view with each block kind
- **THEN** the file holds no `<script`, no event attribute, and no `src` or stylesheet that is not a data URL

#### Scenario: A table past the print bound
- **WHEN** a table holds 5,000 rows
- **THEN** the file shows 1,000 rows and states `1,000 of 5,000 rows`

### Requirement: The Word file reads the same view
The export MUST make one Word file from the view alone, with the headings, the paragraphs with their markers, the lists, the metrics, the tables, the charts and the figures as pictures, and the reference list. Each number MUST have the same text as in the HTML file. An SVG figure MUST go in as a PNG. Word shows no WebP, thus a WebP figure MUST show a sentence that the HTML file holds the picture, and its caption.

#### Scenario: Each block kind is in the file
- **WHEN** a caller exports the fixture
- **THEN** the parts of the file hold the text of each block, and one picture for each chart and each figure

### Requirement: An export runs on request
An export MUST be a pure function of the view, and nothing MUST store it. The same view MUST give the same bytes.

#### Scenario: Two exports agree
- **WHEN** a caller exports one view two times to each format
- **THEN** the bytes of each format are equal
