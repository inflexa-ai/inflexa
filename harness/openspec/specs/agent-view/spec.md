# agent-view Specification

## Purpose
The agent opens its answer as a view beside the chat, and it changes controls of the view that the person has open. A reader gets the view of a card only with the right to each file of it.

## Requirements

### Requirement: A card can hold a live view

The card of a chart and the card of files MUST be able to hold a live view: the version of the contract, one complete view of a file, and its tab. The tab MUST be `new` (open it in a new tab), `open` (change the tab that was open when the person sent the message), or null (only a link). The source of the view MUST name the canonical path of the file, and its version MUST be null. The view MUST hold no selection and no selected region. A reader that cannot read the live view MUST keep the rest of the card. The live view MUST be the same on the stream and after a reload. The id of the card MUST come from its content without the live view, and from the call that shows it, because a reader who does not get the live view gets the id.

#### Scenario: A live view that the reader does not know

- **WHEN** a reader checks a card whose live view has a later version
- **THEN** the card is valid, and it has no live view

#### Scenario: A reload

- **WHEN** a stored card with a live view is read again
- **THEN** the live view is the one of the stream

### Requirement: show_file opens one file with a view

`show_file` MUST take a view in a short form for a call with one file. The short form MUST hold the kind of the view and only these controls:

- a table: the form, the sheet, the color of its chart, the filters, the limits of the axes, the points with a name, and one sort key
- cells: the form, the map, the color (one column, or 1 to 3 genes), the split, the filters, one sort key, and the genes of the table
- a file: a page or a line
- an image: the name of the image, the plane, and the channels
- a volume: the plane, the slice, and the window of its contrast
- a genome: the locus
- a structure: the residues and the coloring

A filter MUST be one shape for tables and cells: a column with a set of values, or with one or both ends of a range, and `exclude` for the opposite of a set or of a range with both ends. In a new tab, each control that the agent does not give MUST have the default of the view. A control that the kind does not have, a view for more than one file, and a tab with no view MUST give no card, and the result MUST say why.

#### Scenario: Cells colored by a gene in a new tab

- **WHEN** the agent shows a file as cells, with the gene `ISG15` as the color and the tab `new`
- **THEN** the card holds a complete view of the kind `cells` with that color and the canonical path of the file

#### Scenario: A control of another kind

- **WHEN** the agent gives a locus for a table
- **THEN** no card shows, and the result names the control and the kind

### Requirement: The result of a card says what the person got

An app with views sends a view with each message, also when no tab is open (`workbench-view`). A client that sends none, for example a terminal, has no place for a tab. When the newest message of the person holds no view, the card of `show_file` and of `show_user` MUST show with no tab, whatever tab the agent gives, and the call MUST NOT fail for the tab. A message that the system wrote, for example at the end of a run, MUST NOT count as the newest message.

The result of a shown card MUST say what the person got: a view that opened beside the chat, the open view with the change, a card in the chat that they open, or the content in the chat. It is the one source of what the agent says about it. Thus the prompt of the chat and the descriptions of the tools MUST NOT say that a view opens beside the chat, they MUST NOT name the record of the open view, and the prompt MUST NOT name a tab. The rules about the open tab MUST be in that record, which comes only with a view.

#### Scenario: The newest message comes from a client with no views

- **GIVEN** an older message with an open table, and a newer message with no view
- **WHEN** the agent shows a file with a view and the tab `new` or `open`
- **THEN** the card holds the view and no tab, and the result says that the person got a card that they open

#### Scenario: A client with no views gets a card

- **GIVEN** a message with no view
- **WHEN** the agent shows a drawn view with the tab `new` or `open`
- **THEN** the card holds the picture and the live view with no tab, and the result says that the person got a card that they open

### Requirement: A change of the open view keeps what the agent does not name

With the tab `open`, `show_file` MUST put the short form over the open view of the newest message of the person. When the view of that message has no open tab, no card MUST show, also when an older message has one. Each member that the agent does not name MUST stay, also one end of an axis whose other end the agent gives. A limit of null MUST be the limit of the data. A new color MUST show each group again, and it MUST end the limits of the color scale, because both hold values of the color before. A slice MUST replace the point of the three planes. Another plane of a volume MUST end the slice and the camera, and the point MUST stay. New limits of the axes, and another map, MUST end the camera of the chart, because the camera hides them. A filter MUST replace the filters of its column only, and a filter with a column and no condition MUST remove them. A color by genes MUST keep the mean of the genes. The newest message MUST include one that came during the request that made the call. When the open tab does not show this file, shows it as another kind, or shows a file that the person of the session cannot read, no card MUST show, and the result MUST say so. Two forms of one path MUST name the same file.

Another image of a file MUST start with no state of the open image, but the saved regions stay hidden when they were. Another sheet of a workbook MUST start with no state of the open sheet: no filter, sort, search, selection, chart, or other control of the open sheet MUST stay. Each control that the agent gives with the new sheet MUST apply. The name of the open sheet MUST change nothing. An open view with no name of its sheet shows the first sheet, and each name of a sheet is another sheet there, because the view does not hold the name of the first sheet.

A color of a chart MUST change only the member that gives its colors. For a chart whose `group` also splits its rows, for example a Manhattan plot, no card MUST show, and the result MUST send the agent to `draw_chart`.

#### Scenario: Color the open volcano by a column

- **GIVEN** an open volcano plot with a filter and changed cut-offs
- **WHEN** the agent changes its color to the column `process`
- **THEN** the view on the card has the color, and the same filter and cut-offs

#### Scenario: A lasso of the person stays

- **GIVEN** an open table with a filter by a lasso and a filter on `padj`
- **WHEN** the agent sets another range on `padj`
- **THEN** the view has the lasso and the new range

#### Scenario: New limits on a zoomed chart

- **GIVEN** an open volcano plot with a camera
- **WHEN** the agent sets the minimum of its x axis
- **THEN** the view on the card has the minimum and no camera, and a change of only the sort keeps the camera

#### Scenario: Another plane of a scan

- **GIVEN** an open volume with a slice, a camera, and a point in mm
- **WHEN** the agent shows another plane
- **THEN** the point stays, and the slice and the camera are null

#### Scenario: Another image of a file

- **GIVEN** an open image with channels, ranges, and a camera
- **WHEN** the agent shows another image of the file
- **THEN** the view has the new name and none of them

#### Scenario: The agent shows another sheet

- **GIVEN** an open sheet with a filter, a sort, a search, a selection, and a chart
- **WHEN** the agent shows another sheet of the workbook
- **THEN** the view has the new sheet, and nothing of the sheet before

#### Scenario: The open view does not name its sheet

- **GIVEN** an open workbook on its first sheet, with a filter and no name of the sheet in the view
- **WHEN** the agent names a sheet
- **THEN** the view has the named sheet, and no filter

#### Scenario: The agent names the open sheet

- **GIVEN** an open sheet with a filter, a sort, a search, and a chart
- **WHEN** the agent changes the view and names the open sheet
- **THEN** the filter, the sort, the search, and the chart stay

#### Scenario: No tab is open

- **GIVEN** an older message with an open table, and a newer message whose view has no open tab
- **WHEN** the agent changes the open tab
- **THEN** no card shows, and the result says that the open tab does not show this file

#### Scenario: Another file is open

- **WHEN** the agent changes the open tab and names a file that the tab does not show
- **THEN** no card shows, and the result says that the open tab does not show this file

#### Scenario: A chart whose group is no color

- **GIVEN** an open Manhattan plot, whose group is the chromosome
- **WHEN** the agent changes its color to the column `process`
- **THEN** no card shows, and the result names `draw_chart`

#### Scenario: The person cannot read one of the open files

- **GIVEN** an open tab that compares two files, and the person has no right to the second one
- **WHEN** the agent changes the first one
- **THEN** no card shows, and the result says that the open tab does not show this file

### Requirement: A reader gets a live view only of a file that the reader can read

The harness MUST give a host a function that takes the live view out of each card of an answer when the session of the reader cannot read a file of the view. A failed decision, and a path that does not name its analysis or its project, MUST take it out too. The rest of the card MUST stay, also a column of its data with the name of the live view.

#### Scenario: A filter value of a protected file

- **GIVEN** a chart card whose live view filters a file by a value that the picture does not show
- **WHEN** a reader with no right to the file reads the transcript
- **THEN** the answer holds the picture, and it does not hold the value

#### Scenario: Only the file of the tests is protected

- **GIVEN** a chart card whose live view names a second file with the tests
- **WHEN** a reader who can read the table and not the second file reads the card
- **THEN** the card has its picture and no live view

#### Scenario: A reader with the right

- **WHEN** a reader who can read the file reads the same transcript
- **THEN** the card has its live view
