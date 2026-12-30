## ADDED Requirements

### Requirement: The agent opens two views beside each other

`show` MUST take `beside` for exactly two views of files, `apart` or `linked`. The two views can be of one file or of two files. The live view of the first card MUST then hold the second view as `beside`, with its own `update`. `linked` MUST be true in it for a call with `linked`, and absent for a call with `apart`. The second view MUST have its card too, thus a client that does not know `beside` shows it as a card. An app says with `showsBeside` of its view reference that it can show two views beside each other. For such an app, the result MUST say that the two views are ready beside each other. For each other app, the result MUST say what it says for a call with no `beside`, because the app shows the first view in a tab and the second one as a card.

The link of the filters is a decision of the person. The description MUST say that `linked` is only for a person who asked to link the filters. An absent `linked` says nothing about the link: an app keeps the link that the person made, and it starts a new comparison with no link. When the result says that two `apart` views are ready beside each other, it MUST say that the call links no filters. A call with `beside` and another count of views, or with a plan or a structure of AlphaFold DB, MUST be refused. A reader that cannot read `beside` MUST keep the rest of the live view.

#### Scenario: Two files beside each other

- **GIVEN** a message from an app that says `showsBeside`
- **WHEN** the agent shows two charts of two files with `apart`
- **THEN** the live view of the first card holds the second view with no `linked`, and the result says that they are ready beside each other

#### Scenario: An app that knows no comparison

- **GIVEN** a message from an app with views that does not say `showsBeside`
- **WHEN** the agent shows two charts with `apart`
- **THEN** the result says that the first one is a tab and the second one is a card, and it names no comparison

#### Scenario: The person asked for the link

- **WHEN** the agent shows two views with `linked`
- **THEN** `linked` of the live view is true

#### Scenario: Two charts of one file

- **GIVEN** a file that the person compares with itself, with a filter on each side
- **WHEN** the agent shows two charts of this file beside each other
- **THEN** the first one goes over the first side, and the second one goes over the second side

#### Scenario: Three views

- **WHEN** the agent gives three views and `beside`
- **THEN** no card shows, and the reason says that `beside` takes two views

#### Scenario: A terminal

- **GIVEN** a message with no view
- **WHEN** the agent shows two charts with `apart`
- **THEN** the result says that the person got two cards, and that nothing is open

## MODIFIED Requirements

### Requirement: A view of the agent goes over the view that the person has open

When the newest message of the person has the file open as the same kind, `look` and `show` MUST put the named members over that view. Else they MUST put them over the defaults. Each side of a comparison is open. A member that the agent names MUST take its whole new value, also a list. The groups `table`, `look`, `labels`, and `axes`, and each axis, MUST merge member by member. A member that the agent does not name MUST stay.

These members of the open view MUST end, because they hold values of what was there before:

- another column or another type of a chart ends the limits of its axis and the camera
- another type of a chart ends each setting that the new type does not draw (`chart-settings`)
- another `group` or `color` of a chart ends its hidden groups
- another color of cells ends the range of the color and the hidden groups, and another map ends the camera
- another plane of a volume ends the slice and the camera, and a slice ends the point of the three planes
- new axes end the camera
- a chart ends the form `table`, unless the call names the form, thus the chart shows

A message holds only the open tab that the person sees. Thus the harness MUST export this rule as a function that a browser can load, and an app applies it to each other tab that the change reaches.

Another sheet and another image MUST start with no state of the open one, but the saved regions stay hidden when they were. When a part of the open view had to go because it was not safe, a call that names `filters` MUST be refused, because the part can be a filter of the person.

#### Scenario: Color the open volcano by a column

- **GIVEN** an open volcano plot with a filter and changed cut-offs
- **WHEN** the agent shows it with the same chart and the group `process`
- **THEN** the view on the card has the group, the filter, and the cut-offs of the call

#### Scenario: A look at the open chart

- **GIVEN** an open volcano plot with a filter
- **WHEN** the agent looks at its path and names no member
- **THEN** the picture shows the plot with the filter

#### Scenario: A chart of a table that the person reads as rows

- **GIVEN** an open table with the form `table`
- **WHEN** the agent shows a chart of it and names no form
- **THEN** the card has the picture of the chart, and its view has the form `chart`

#### Scenario: Another plane of a scan

- **GIVEN** an open volume with a slice, a camera, and a point in mm
- **WHEN** the agent shows another plane
- **THEN** the point stays, and the slice and the camera are null

#### Scenario: Another sheet

- **GIVEN** an open sheet with a filter, a sort, a chart, and hidden regions
- **WHEN** the agent shows another sheet of the workbook
- **THEN** the view has the new sheet, the regions stay hidden, and nothing else of the sheet before is there

#### Scenario: A filter that the agent did not get

- **GIVEN** a message whose open view lost a part that was not safe
- **WHEN** the agent names `filters` for this file
- **THEN** no card shows, and the reason says that the person can set the filter

#### Scenario: Another type of the open chart

- **GIVEN** an open scatter plot with an opacity and a large text
- **WHEN** the agent shows the file as a heatmap
- **THEN** the opacity is null, and the text stays large

### Requirement: A reader gets a live view only of a file that the reader can read

The harness MUST give a host a function that takes the live view out of each card of an answer when the session of the reader cannot read a file of the view, or of the view beside it. The files that the `update` of each view names count too, because an app puts the update over the open view. A failed decision, and a path that does not name its analysis or its project, MUST take it out too. The rest of the card MUST stay, also a column of its data with the name of the live view.

#### Scenario: A filter value of a protected file

- **GIVEN** a chart card whose live view filters a file by a value that the picture does not show
- **WHEN** a reader with no right to the file reads the transcript
- **THEN** the answer holds the picture, and it does not hold the value

#### Scenario: Only the file of the tests is protected

- **GIVEN** a chart card whose live view names a second file with the tests
- **WHEN** a reader who can read the table and not the second file reads the card
- **THEN** the card has its picture and no live view

#### Scenario: Only a file that the update names is protected

- **GIVEN** a chart card whose live view names a file only in its `update`
- **WHEN** a reader who cannot read this file reads the card
- **THEN** the card has its picture and no live view

#### Scenario: A reader with the right

- **WHEN** a reader who can read the file reads the same transcript
- **THEN** the card has its live view

#### Scenario: Only the file beside is protected

- **GIVEN** a chart card whose live view holds a second view of another file beside it
- **WHEN** a reader who can read the first file and not the second one reads the card
- **THEN** the card has its picture, and nothing of the two views
