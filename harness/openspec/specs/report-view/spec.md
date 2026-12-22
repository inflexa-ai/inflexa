# report-view Specification

## Purpose
The report view: one JSON value that holds everything a renderer shows of a report. The capability covers its build from the finished document and the pinned evidence, its limits, its save with a version and with a draft, and its read by a host.

## Requirements

### Requirement: One value holds everything that a renderer shows
The report view MUST be one JSON value with a schema in `contracts/report-view.ts`, and that module MUST import only `zod` and its sibling contracts. The view MUST hold a version number, the block document, the value of each metric, table, chart, and figure, the citation records, the reference list, and the markers of each block. A renderer MUST need no file, no reference resolution, and no chart derivation.

#### Scenario: A view survives JSON
- **WHEN** a caller serializes the view of a document with each block kind, and parses it with the schema
- **THEN** the parse gives an equal view

#### Scenario: A block that shows no value has no entry
- **WHEN** the document holds a text, a claim, a citation, and a section
- **THEN** the values hold no entry for them, and the claim and the citation have markers

### Requirement: The view holds the values as a reader sees them
A metric MUST carry its printed text, and the full digits where the text hides one. A table MUST carry the header label, the number kind, the filter kind, and the zero bound of each column, its rows as raw cells in column order, and the row count of the artifact. A cell that a row does not hold MUST be `null`. A chart MUST carry the option that the chart runtime draws, with each drawn point, the height of its body, and the width of a figure of a fixed size. The option MUST hold data only. A figure MUST be a data URL of its pinned bytes.

#### Scenario: A metric prints one time
- **WHEN** a metric binds a p-value cell that holds `0.0000381`
- **THEN** the view holds the text `3.8e-5` and the full digits

#### Scenario: A chart holds no function
- **WHEN** the view holds a violin and a Manhattan plot
- **THEN** each renderer and each formatter in the options is a name

### Requirement: The markers and the reference list are in the view
The build MUST number each reference one time, in the order of its first appearance, as the reference ladder requires. The markers of a block MUST be in the order that the block shows them. An entry whose reference names a derived table of the session MUST carry the script, the hash of the script, and the sources of the derivation. It MUST carry the name of the script where the call of the script gave one. An entry whose reference names a file of a run MUST carry the id and the name of the step that made the file, where the pinned evidence holds that name.

#### Scenario: Two blocks share one entry
- **WHEN** a table and a chart bind the same reference
- **THEN** the list holds one entry, and each block carries its number

#### Scenario: A derived table states its script
- **WHEN** a chart binds a table that a script of the session wrote
- **THEN** the entry carries the text of the script, and the path and the hash of each source

#### Scenario: A script with a name
- **WHEN** a chart binds a table of a script whose call has the description `Top 20 genes by padj`
- **THEN** the entry carries that name beside the text of the script

#### Scenario: A file of a step
- **WHEN** a table binds `runs/r1/T1S1/output/de.csv`, and the plan of the run names the step `Differential expression`
- **THEN** the entry carries the step `T1S1` with the name `Differential expression`

### Requirement: The view has limits
A chart with more than 10,000 points in its point layers MUST keep one point for each pixel of the page box, and the extreme points of each axis. A table MUST keep at most 20,000 rows, in the order of its binding. The JSON of the view MUST NOT pass 32 MiB. The limit MUST count the whole view: the document, each value with its key, and the references. The build MUST stop at the block that passes the limit and refuse the view, and the refusal MUST name the largest blocks that it counted, with their sizes. The size of a figure MUST count as its base64 text, and a figure MUST NOT be read before that size passes the limit check. The bytes of a figure MUST have the hash that the report pins, and the build MUST refuse other bytes.

#### Scenario: A dense cloud keeps its picture
- **WHEN** a volcano plots 60,000 rows
- **THEN** the option holds fewer points, and the range of each axis does not change

#### Scenario: A long table states its cut
- **WHEN** a table block binds an artifact of 25,000 rows with no row bound
- **THEN** the view holds 20,000 rows and the total 25,000

#### Scenario: A view past the limit names its blocks
- **WHEN** the figures of a report pass 32 MiB
- **THEN** the build refuses, and it names the largest blocks and their sizes

### Requirement: The build is a pure function of the document and the evidence
Two builds of one document over one resolved evidence MUST give equal JSON. Each value problem of a block MUST be typed data that names the block, and the build MUST collect them all.

#### Scenario: Two builds agree
- **WHEN** a caller builds the view of one document two times
- **THEN** the two JSON texts are equal

### Requirement: A host reads the view
The runtime MUST give the view of the draft of a thread, and the view of the recorded version of a thread. A preview MUST save its view on the session state with the hash of its draft. A record of a draft that no preview showed MUST save the view in the same way. A save MUST NOT replace the view when the draft changed after the call loaded it. The draft read MUST give that saved view, and it MUST state whether the draft is still the same. Thus a reload during an edit shows the last finished report. A draft with no saved view MUST give a view that is built from the draft when the draft finishes, and no view otherwise. A finished draft whose view does not build MUST refuse as unavailable, thus a host does not say that no finished draft exists. The log MUST name the outcome and each block that caused it. A version MUST give its saved view. A version with no saved view MUST give a view that is built from its own document and snapshot. A thread of a different analysis and an archived thread MUST read as absent. Each read MUST be one query that names the analysis and a thread that is not archived. A read MUST write nothing, and it MUST start no session.

#### Scenario: A recorded report shows after its source changed
- **GIVEN** a recorded version whose table file changed after the record
- **WHEN** a host reads the view of the version
- **THEN** the view holds the rows of the time of the record

#### Scenario: A reload during an edit
- **GIVEN** a draft that a preview showed, and an edit after that preview
- **WHEN** a host reads the view of the draft
- **THEN** it gets the view of the preview, and the read states that the draft changed

#### Scenario: A record after an edit of prose
- **GIVEN** a draft that a preview showed, an edit of its prose, and a record with no new preview
- **WHEN** a host reads the view of the draft
- **THEN** it gets the view of the recorded draft

#### Scenario: A slow preview
- **GIVEN** a preview that runs while an edit and a second preview land
- **WHEN** the first preview saves its view
- **THEN** the save changes nothing, and the preview returns `save-failed`

#### Scenario: A draft that never finished
- **WHEN** a host reads the view of a draft with an empty section and no preview
- **THEN** the result holds no view

#### Scenario: A finished draft that cannot show
- **GIVEN** a finished draft with no saved view, and one block whose reference does not resolve
- **WHEN** a host reads the view of the draft
- **THEN** the read refuses with a sentence for the person, and the log names the block

### Requirement: One draw module serves each surface
`report-render/chart-draw.ts` MUST import no Node module. It MUST register the chart themes and each named renderer with the chart runtime of the caller, and it MUST give an option whose axis formatters are functions and whose colors and font are those of the chart style that the caller names. A caller can give a style of its own. The option that goes in MUST stay as it is. The SVG of the harness MUST draw through that module.

#### Scenario: A genome axis reads as a position
- **WHEN** a caller binds the option of a Manhattan plot
- **THEN** the axis formatter gives the label of a chromosome and the position in megabases

### Requirement: A browser can import the modules of a renderer
The contracts of the view, the draw module, the chart derivation, the chart export, the design values, the number format, the reference ladder, and the printed text of a report MUST each bundle for a browser with no Node module.

#### Scenario: Each module bundles
- **WHEN** a bundler builds each of these modules for a browser
- **THEN** no bundle imports a Node module, and a chart draws from the bundle to the same SVG as in the harness
