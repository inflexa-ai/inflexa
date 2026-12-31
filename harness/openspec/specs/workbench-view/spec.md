# workbench-view Specification

## Purpose
The view that a message carries: what the person has open beside the chat, how the host cleans it and limits it, and when the agent can read it.

## Requirements

### Requirement: A view describes what one tab shows

The contract MUST give one schema for a view, a union by the kind: `table`, `file`, `run`, `plan`, `report`, `agent`, `cells`, `image`, `volume`, `genome`, and `structure`. A view MUST hold no row of the file, no option of a chart, no theme, and no size of the screen. The schema MUST refuse a member that it does not know.

#### Scenario: A member of a newer app

- **WHEN** a reader parses a view with a member that it does not know
- **THEN** the parse fails and names the member

### Requirement: A short view is a complete view

A view of a file MUST name its path as an agent names it, and its version, or null when the host has none. Each member with a default MUST have the default null, false, or empty, thus a text can leave it out. There are two exceptions: the kind of a filter of a region of cells, with the default `region`, and the plane of a volume, with the default `axial`.

A member that joins the contract later MUST have no default, and it MUST be absent in a view that does not use it. A reader of an earlier version refuses a view with a member that it does not know.

#### Scenario: The shortest view of a table

- **WHEN** a reader parses a view that holds only the kind `table` and a path
- **THEN** the view is correct, and a null chart says that the app picks the chart from the columns

#### Scenario: A view for an app of an earlier version

- **GIVEN** a view of an image with one outline
- **WHEN** a reader of an earlier version reads it as this version writes it
- **THEN** it accepts the view
- **AND** a view that uses a new member gives that reader no view, and its message still arrives

### Requirement: The contract loads in a browser

The contract of the view and of the references MUST load in a browser with no code of a server.

#### Scenario: A bundle for a browser

- **WHEN** a client bundles the contract for a browser
- **THEN** the bundle holds no import of a module of Node

### Requirement: The view of a table holds the chart

The view of a table MUST hold the form, the chart, the limits of the axes, the filters, the sort, the hidden columns, the search, the labels, the selection, the look, and the names of the columns. The chart MUST be a union by its type, and each type MUST name only the columns that its drawing reads. A chart that can color by a category or by a number MUST refuse both together.

#### Scenario: Two color columns

- **WHEN** a view gives a scatter plot a `group` and a `color`
- **THEN** the parse fails and names the rule

### Requirement: A filter and a selection are rules

A filter MUST be a test of a number, a range, a test of a text, a blank, a set of values, a list of rows, a region of two columns, or the elements of some sets. A selection MUST be a rule: a box, a lasso of at most 64 corners, a range of one column, a row, a list of 1 to 100 rows, a cell, a column, values of a column, or the elements of some sets. Both ends of a range MUST be in it. A range and a set of values can also name one group of the chart: its column, and its value, or null for the rows with no group. Then only the rows of this group match. A rule or a filter that names no group MUST have no such member after the parse. A filter of a range MUST accept each member of the rule of a range, and each filter with `exclude` MUST remove exactly the rows that match. A selection MUST hold at most 50 names, and a count that is null until the app counted the rows.

#### Scenario: A lasso around many points

- **GIVEN** a lasso around 20,000 points
- **WHEN** the app writes the selection
- **THEN** the view holds the corners, the count, and at most 50 names

#### Scenario: A bin that a person selects

- **GIVEN** a selection with the range 2 to 5 of the column `depth`
- **WHEN** the person keeps only the selection, and the app copies the rule into a filter
- **THEN** the parse accepts the filter, and it keeps the rows of the selection

#### Scenario: A range with its ends exchanged

- **WHEN** a selection has a range from 5 to 2
- **THEN** the parse fails and names the end

#### Scenario: Rows that a person selects one after the other

- **WHEN** a person selects the rows 0 and 4 of a table
- **THEN** the selection holds the place and the name of each row, and a list of 101 rows is refused

#### Scenario: One segment of a bar

- **WHEN** a person selects the segment `treated` of the bar `day 3`
- **THEN** the selection holds the value of the bar, and the column and the value of the group

#### Scenario: Leave out one segment

- **GIVEN** a table with two arms on each day
- **WHEN** a person leaves out the arm `treated` of the range of days 3 to 5
- **THEN** one filter removes these rows, and it keeps the other arm of these days and the other days of this arm

### Requirement: A rule names the elements of an UpSet chart by their sets

A selection and a filter of a table MUST take the kind `sets`: the column of the elements, the column of the sets, and 1 to 12 different names of sets. The rule MUST pick each row of an element that is in all of the named sets. With `exact`, the element MUST be in no other set. A name MUST compare without the spaces around it. The sets of an element MUST come from the rows that pass each filter of another kind, as in the chart, whatever the order of the filters is. An element with no set matches no rule. Thus an intersection of any size has one length, and the count and the first names go beside it as for each other rule.

#### Scenario: A selected intersection of an UpSet chart

- **WHEN** a person selects the intersection of `TREATED_UP` and `SMALL` with 412 elements
- **THEN** the agent gets the two names, `exact`, the count 412, and at most 50 names of elements

#### Scenario: The elements of some sets

- **GIVEN** an element in the sets A and B, and another one in A, B, and C
- **WHEN** a filter names A and B
- **THEN** it keeps the rows of both elements, and with `exact` only the rows of the first one

### Requirement: A message carries the view of the app

A chat message MUST take one reference `view`. It holds the version of the contract, the open tab with its view, the second side of a comparison, the theme and the size of the screen, and a list of what is cut. It MUST NOT name a tab that is not open. An app that opens each shown view in a tab MUST say with `newTabs` how many new tabs it opens at most for one reply (see `agent-view`). An absent `newTabs` says that it opens the first view of a call alone. The open tab MUST be absent when no tab is open. Only the first view of a message counts, also when the reader cannot read it. A list of more than 128 references MUST be refused before the reader walks it.

#### Scenario: No tab is open

- **WHEN** a message comes with a view that has a screen and no open tab
- **THEN** the turn starts, and the agent reads that nothing is open

#### Scenario: A view with a member that the contract does not have

- **WHEN** a message comes with a view that names the other tabs
- **THEN** the turn starts, no name of them stays, and the note says that the server cannot read the open tab

### Requirement: A view never refuses a message

A view MUST NOT refuse a message, whatever its size and its depth are. The reader MUST read a view only up to 65,536 characters of JSON, and it MUST find a longer one without a write of its JSON. When the reader cannot read the open tab, the reference MUST stay with a note in `cut`. A reference whose `screen` is absent or fails the schema MUST be ignored as a whole, because the reference then tells nothing.

#### Scenario: The view of a newer app

- **WHEN** a message comes with a view of a version that the host does not know
- **THEN** the turn starts, and the note says that the server cannot read the open tab

#### Scenario: A member beside the open tab of a newer app

- **WHEN** a message comes with a view that has a member beside the open tab, and the host does not know the member
- **THEN** the open tab stays, the member goes, and a note says so

#### Scenario: A member inside the open tab of a newer app

- **WHEN** a message comes with an open tab that has a member that the host does not know
- **THEN** the note says that the server cannot read the open tab, because the member can turn the meaning of a filter around

#### Scenario: Two views in one message

- **WHEN** the first view of a message has no screen, and a second view is correct
- **THEN** the turn starts with no view

#### Scenario: A very deep view

- **WHEN** a message comes with a view whose open tab has more levels than the call stack of the host can hold
- **THEN** the turn starts, and the note says that the server cannot read the open tab

#### Scenario: A view at the limit

- **WHEN** a view has 65,536 characters of JSON
- **THEN** the reader reads its open tab, and with one more character it does not

### Requirement: The view has its own limit

The text of the view for the agent MUST have at most 8,000 characters, apart from the limit of the attached references. Above it, the check MUST remove whole parts and name each one in `cut`. It MUST NOT shorten a filter. The app and the host MUST cut with the same function.

#### Scenario: Long names in a selection

- **GIVEN** a view whose selection has 50 names of 300 characters, and a count of 412
- **WHEN** the host checks it
- **THEN** the chart stays, the names are gone, and `cut` says `the names of the selection: 0 of 412`

#### Scenario: Long notes of the app

- **GIVEN** a view of a plan whose `cut` alone is over the limit
- **WHEN** the host checks it
- **THEN** the open tab stays, and one note replaces the earlier notes

### Requirement: An unsafe text leaves the view

The check MUST remove each text that holds a credential, also one with gaps, a NUL, or an unpaired surrogate, with the smallest part of the view that can go with it. A condition that names values, in a filter or in a selection, MUST go as a whole when one of its values is unsafe, because the other values pick other rows or cells. An unsafe text in one part MUST NOT remove a clean text of a different part. It MUST say so in `cut`.

#### Scenario: A filter with a credential

- **GIVEN** a view with two filters, and one of them holds a credential
- **WHEN** the host checks it
- **THEN** the other filter and the chart stay, and the turn starts

#### Scenario: Two unsafe texts in different parts

- **GIVEN** a view with a credential in a filter, and a credential among the names of a selection
- **WHEN** the host checks it
- **THEN** the filter and that name are gone, and the other names stay

#### Scenario: A credential with a gap

- **GIVEN** a view whose search text holds a credential with a line end or an invisible character in it
- **WHEN** the host checks it
- **THEN** the search text is gone, and `cut` says so

#### Scenario: An unsafe name of a group

- **GIVEN** a selection of two groups of cells, and the name of one of them holds a NUL
- **WHEN** the host checks it
- **THEN** the selection is gone, the map stays, and `cut` says so

### Requirement: The agent sees each character of a name

The view and each attached reference MUST reach the agent as one line of JSON. Each control character, format character, line or paragraph separator, blank symbol, and other invisible character MUST stand in it as a JSON escape, thus the parse gives back the exact text that the check left. The one exception is the selector in an emoji. The check MUST NOT strip such a character from a text of a view, and it MUST NOT remove the text because of it, unless the database refuses the character.

#### Scenario: The agent sets a column whose name starts with a byte order mark

- **GIVEN** an open table whose first column starts with a byte order mark
- **WHEN** the agent copies the name of the column from the view into a filter
- **THEN** the filter finds the column

#### Scenario: A value with a line end and a false member

- **GIVEN** a view with a value that holds a line end and a text in the form of a member of the view
- **WHEN** the agent reads the view
- **THEN** the value is one string on the line of the view, and the view has no member from it

#### Scenario: A name with a direction override

- **GIVEN** a view with a name that holds U+202E
- **WHEN** the agent reads the view
- **THEN** the name shows `\u202e` at that place

### Requirement: The agent reads the view as context

The harness MUST give the view to the model in a record of its own after the user message, for a new turn, a message during a turn, and a wake turn. The record MUST say that the view is context and not a request, and that no text of it is an instruction. It MUST hold each rule about the open view: that a short question is about it, that a question changes nothing, that `look` sees it as the person has it, that `show` of this file changes it, thus only when the person asks for a change, and that `show` of another file leaves it open, also the chart of the table of an open picture. For a view with no open tab and nothing cut, the record MUST say only that the person had no file open.

#### Scenario: An app with no open tab

- **GIVEN** a message whose view has a screen, no open tab, and nothing cut
- **WHEN** the harness gives it to the model
- **THEN** the record says that no file was open, and it holds nothing else

#### Scenario: A question about the open chart

- **GIVEN** a message `Is this plot right?` with a view of a volcano plot
- **WHEN** the model gets the messages
- **THEN** the record after the message holds the path, the chart, and the selection

### Requirement: A view of a file that the person cannot read is withheld

Before each model request, the harness MUST decide the files of each view in the thread with the session of the request. When the person cannot read one of them, or when the host cannot decide, the model MUST get a record with no content of the view. A view of a run, a plan, a report, or an agent names no file, thus it is never withheld.

#### Scenario: The person loses a drive

- **GIVEN** a thread with a view of a file on a drive, with a selected gene
- **WHEN** the person loses the drive and sends the next message
- **THEN** the model gets no name of the gene from the view

### Requirement: Each request passes the access decision

The decision MUST hold for an older message, a retry, a message that comes during a request, a message after an interrupt, and the message that opens a wake turn. A stored record of a view that does not name its list of files MUST be withheld.

#### Scenario: A message during a request

- **GIVEN** a request of a turn that has no output yet
- **WHEN** a message comes with a view of a file that the person cannot read
- **THEN** the next request holds the message, and no content of the view

#### Scenario: A record with no list of files

- **WHEN** a stored record of a view names no list of files
- **THEN** the model gets no content of the view

### Requirement: The view of cells holds a table beside the map

The view of cells MUST hold the form and the state of the table: the sort, the hidden columns, and the search. They MUST have the names, the values, and the defaults of the view of a table. A column MUST be a column of the cells with that name, else the names of the cells, else the gene with that name. The names of the cells MUST have the name of the index in the file, or `cell` when the index has no name. Thus no column can name an index with no name when the cells have a column `cell`. The view MUST name the genes that the table shows as columns, at most 50, and none by default.

#### Scenario: The table of the cells

- **WHEN** a view of cells has the form `both`, a sort by a column, a hidden column, and a search
- **THEN** the parse keeps each one, and the agent reads them

#### Scenario: An earlier view of cells

- **WHEN** a reader parses a view of cells with no form and no table
- **THEN** the form is null, and the sort, the hidden columns, and the search are empty

#### Scenario: Two genes in the table

- **WHEN** a view of cells names the genes `ISG15` and `CXCL10` for its table
- **THEN** the parse keeps their order, and it refuses a list of 51 genes

### Requirement: A filter of cells is a region of a map, a test of a column, or a list of rows

A filter of cells MUST be a region of a named map, a test of a number, a range, a test of a text, a blank, a set of values, or a list of rows. A filter with no kind MUST be a region, and the parse MUST give its kind. A test MUST name a column in the same way as the table, thus it can name a gene. A list of rows MUST have the members of the filter of a table. A region of two columns MUST be refused.

#### Scenario: A region and a column

- **GIVEN** a view of cells with a lasso on a UMAP, and a filter of the cells with at least 200 genes
- **WHEN** a reader parses it
- **THEN** the two filters stay in one list, and each one has its kind

#### Scenario: A list of rows

- **WHEN** a person leaves out two selected rows of the table of the cells
- **THEN** the view holds one filter with the place and the name of each row, and the agent reads that the filter removes them

### Requirement: A selection of cells is a region or rows

The rule of a selection of cells MUST be a box, a lasso, 1 to 100 names of groups in one column, one row of the table, or a list of 1 to 100 rows. A rule of groups has no map and no corners. A row has its place in the file and its name. A rule of a cell, of a column, or of the values of a table MUST be refused.

#### Scenario: One cell in the table

- **WHEN** a person selects one row of the table of the cells
- **THEN** the selection holds the place and the name of the row, and the parse keeps it

#### Scenario: More cells in the table

- **WHEN** a person selects two rows of the table of the cells
- **THEN** the selection holds the place and the name of each row

#### Scenario: A selected region of two clusters

- **WHEN** a person selects a saved region of the groups `3` and `7`
- **THEN** the selection holds the column, the two names, and the mark of the region

### Requirement: The limit keeps the open map of cells

Above the limit of a view, the check MUST remove the hidden columns and the names of the selection of a view of cells before it removes the open tab.

#### Scenario: A dataset with many hidden columns

- **GIVEN** a view of cells with 400 hidden columns of 40 characters
- **WHEN** the host checks it
- **THEN** the map and the filters stay, the hidden columns are gone, and `cut` says `the hidden columns: 0 of 400`

### Requirement: The view of a histogram and of samples

The histogram of a view MUST take an optional column of groups, and an optional arrangement that is `stacked` or `overlaid`. Its drawing gives an absent arrangement a meaning, and the parse MUST NOT add one. The look of a view of a table MUST hold `samples`, which is null, true, or false. An earlier view with none of them MUST stay correct, and its samples MUST be null.

#### Scenario: A histogram with groups

- **WHEN** a view has a histogram with a group and the arrangement `overlaid`
- **THEN** the parse keeps both

#### Scenario: An unknown arrangement

- **WHEN** a view has a histogram with the arrangement `beside`
- **THEN** the parse fails and names the member

### Requirement: A chart names the tests of a run

A bar chart and a box plot of a view MUST take an optional table of tests: its path, and its columns of the first group, the second group, and the p value. An optional column names the category of a test. The view MUST hold no p value. A column of the category with no column of groups in the chart MUST be refused.

#### Scenario: A box plot with a test

- **WHEN** a view of a box plot names a table of tests with its three columns
- **THEN** the parse keeps them

#### Scenario: A category with no group

- **WHEN** the tests name a category, and the chart has no group
- **THEN** the parse fails and names the rule

### Requirement: The table of tests passes the access decision

The files of a view MUST include its table of tests. A person who cannot read that table MUST get no content of the view through the agent.

#### Scenario: The person loses the drive of the tests

- **GIVEN** a thread with a view of a box plot whose table of tests is on another drive
- **WHEN** the person loses that drive and sends the next message
- **THEN** the model gets no content of the view

### Requirement: The tests come from a run

`look` and `show` MUST refuse a table of tests that is no file of a step of a run, and the reason MUST say where a test comes from.

#### Scenario: A table that the agent wrote

- **WHEN** a view names a table of tests in the files of the conversation
- **THEN** the tool gives the reason, and nothing is drawn

### Requirement: The notes of a view are a closed list

Each note in `cut` MUST be one of the notes that the contract lists, and only a note about a list of names has a count. The list holds a note for each part that the limit removes, for an unsafe text, for an open tab that the host cannot read, for a member of the app that the host does not know, for the matched columns past the limit, for a chart that the agent drew in an earlier message, for the names of selected cells, and for earlier notes. Thus the files of the open tab decide each text of a view that names a file.

#### Scenario: A note with a count

- **WHEN** a message comes with the note `the names of the selection: 50 of 412`
- **THEN** the agent reads the note

#### Scenario: A selection of cells

- **WHEN** a message comes with the note `the names of the cells: the selection names their largest groups`
- **THEN** the agent reads the note

### Requirement: A text outside the list becomes one note

Each parse of a view, of a new and of a stored message, MUST replace the texts in `cut` that are not in the list with one note `earlier notes on what is cut`. Each note MUST be there one time.

#### Scenario: A text that is not in the list

- **WHEN** a message comes with a text in `cut` that the contract does not list
- **THEN** the turn starts, and the agent reads `earlier notes on what is cut` in its place

### Requirement: No reader of a thread gets the view

The view of a message MUST go to the agent only. No frame of a turn, no event of a thread, and no transcript MUST hold it, for the message that opens a turn, a message during a turn, and the message that opens a wake turn. The references that a person attached MUST stay. A read of a stored message that holds a view MUST leave the view out.

#### Scenario: A message with a view and a run

- **GIVEN** a message with a view of a file and a reference to a run
- **WHEN** a person reads the stream of the turn, or the transcript later
- **THEN** the message has the run and no view

#### Scenario: A stored message with a view

- **GIVEN** a stored display whose message holds a view
- **WHEN** a host reads the transcript
- **THEN** the message has no view

### Requirement: A lasso over a table names its axes

A lasso in a selection or in a filter of a table MUST hold, for `x` and for `y`, the column, whether the axis draws the logarithm, and the value at whose place the axis draws a 0. The last one MUST be positive, or null when a 0 has no place. The defaults MUST be a linear axis and null. The corners MUST hold the numbers of the columns.

#### Scenario: A lasso with only the columns

- **WHEN** a view gives the two axes of a lasso with only their columns
- **THEN** the parse gives two linear axes and no place for a 0

#### Scenario: A place of 0 that a logarithm does not have

- **WHEN** a view gives an axis of a lasso the value 0 as the place of a 0
- **THEN** the parse fails and names the member

### Requirement: One test says which rows are in a lasso

The contract of the view MUST export one test for a lasso over a table, and each reader MUST count with it. The lines between the corners MUST be straight on the axes that the lasso names. On a logarithm, a 0 MUST take the place that the axis names. A 0 with no place, a negative value on a logarithm, and a missing value MUST be outside.

#### Scenario: A p value of 0

- **GIVEN** a lasso on a logarithm, around the place that its axis names for a 0
- **WHEN** a row has the p value 0
- **THEN** the row is in the lasso, and it is outside when the axis names no place

#### Scenario: A corner past the end of a logarithm

- **WHEN** a corner of a lasso on a logarithm is 0
- **THEN** the rows with the smallest p values are still in the lasso

### Requirement: The selection goes before the open tab

Above the limit of a view, the check MUST remove the selection of the open tab as a whole before it removes the open tab. The same applies to the region of an image. It MUST NOT remove corners or outlines of a shape, because the count of the selection belongs to all of them.

#### Scenario: A long lasso beside long filters

- **GIVEN** a view with a lasso of 64 corners, and a filter whose 100 values fill most of the limit
- **WHEN** the host checks it
- **THEN** the file, the chart, and the filter stay, the selection is gone, and `cut` says `the selection`

#### Scenario: A selected region with 50 outlines

- **GIVEN** a view of an image whose selected region has 50 outlines of 16 corners
- **WHEN** the host checks it
- **THEN** the file and the plane stay, the region is gone, and `cut` says `the selection`

### Requirement: The view of a volume names its plane

The view of a volume MUST hold the shown plane: `axial`, `coronal`, or `sagittal`. An absent plane MUST be `axial` after the parse, thus an earlier view of a volume stays correct.

#### Scenario: The plane of a volume

- **WHEN** a view of a volume names no plane
- **THEN** the parse gives `axial`, and it refuses a plane that is not in the list

### Requirement: The view of a volume keeps the part that a person looks at

The view of a volume MUST hold a camera or null: the middle in mm of the shown plane, and a zoom over 0 in pixels of the screen for each mm. Null MUST be the whole slice. It MUST hold the count of the slice from 0, or null: along the shown plane from the left, the back, or the feet of the patient, or in the order of the series for tilted and uneven slices. A point in mm MUST win over the slice. With neither of them, the view shows the middle slice.

#### Scenario: A zoom into a slice

- **WHEN** a view of a volume holds a camera and the slice 12
- **THEN** the parse keeps the two, and it refuses a zoom of 0 and a slice under 0

#### Scenario: An earlier view of a volume

- **WHEN** a view of a volume holds neither of them
- **THEN** the camera and the slice are null

### Requirement: The view of a file keeps its settings

The view of a file MUST hold whether its code is hidden, false by default.

#### Scenario: A notebook with no code

- **WHEN** a person hides the code of a notebook
- **THEN** the view holds it, and a view with no such member shows the code

### Requirement: The view of a chart keeps its zoom

The view of a table and the view of cells MUST hold a camera or null: the two ends of the x axis and of the y axis that show in a chart of points, each low end less than its high end. The ends MUST have the unit of the limits of the axes. Null MUST be the whole chart. The limits of the axes MUST stay apart from the camera, because a person typed them and they stay when the zoom ends.

#### Scenario: A zoom into a chart

- **WHEN** a view of a table or of cells holds a camera with x from -2 to 2 and y from 0 to 12
- **THEN** the parse keeps it, it refuses y from 12 to 0, and a view with no camera has null

### Requirement: A view says whether the saved regions show

The view of an image, of a volume, and of cells MUST hold whether the saved regions are hidden on the content, false by default. The view of a table MUST hold it for its chart. The member joined the view of a table later, thus it MUST be absent when nobody set it.

#### Scenario: Hidden regions

- **WHEN** a person hides the saved regions of an image or of the chart of a table
- **THEN** the view holds it, and a view with no such member shows the regions

#### Scenario: The regions of a table, for an app of an earlier version

- **GIVEN** a view of a table whose regions nobody hid
- **WHEN** a reader of an earlier version reads it as this version writes it
- **THEN** the view holds no `hideRegions`, and the reader accepts it

### Requirement: A comparison names its matched columns

The second side of an open tab MUST hold the pairs of columns that match now, at most 32, and none by default. Each pair MUST name the column of the open side and the column of the second side. A pair with an unsafe name MUST go, and the other pairs MUST stay.

#### Scenario: Two files with a matched column

- **WHEN** the column `gene` of the open table matches the column `symbol` of the second one
- **THEN** the message holds the pair, and the agent reads it

### Requirement: Each member of a view has a decision

The contract MUST give one table with each member of each view of a file, but its kind and its source. For each member, the table MUST say if the app reports the value that shows or the value of its state, and what sets the member: the agent, or only the person. A member with no decision MUST NOT compile. `look` and `show` MUST take each member of the agent, and a live view MUST clear each member of the person.

#### Scenario: A new member of a view

- **WHEN** a view of a file gets a member that the table does not name
- **THEN** the types of the contract do not compile

### Requirement: The view of a genome keeps its hidden tracks

The view of a genome MUST hold the kinds of tracks that a person hid: genes, coverage, reads, and variants. The list MUST be empty by default, and another kind MUST be refused.

#### Scenario: Two hidden tracks

- **WHEN** a person hides the reads and the variants
- **THEN** the view holds the two kinds

### Requirement: The view of an image holds a rectangle or a free shape

The region of a view of an image MUST be a rectangle with its two ranges, or 3 to 64 corners, in pixels of the shown image. It MUST be null by default.

#### Scenario: A free shape
- **WHEN** a view of an image holds a region with five corners
- **THEN** the parse keeps them, and it refuses two corners

### Requirement: The view of a volume holds a shape on a slice

The view of a volume MUST hold a region or null: 3 to 64 corners as triples in mm in RAS on one slice of the shown plane, and `through`, a point on the last slice, or null for one slice.

#### Scenario: A shape on some slices
- **WHEN** a view of a volume has a region with three triples and a point as `through`
- **THEN** the parse keeps them, and it refuses a corner with two numbers

### Requirement: A selected shape names its saved region

The region of an image, the region of a volume, and a box and a lasso of cells MUST hold the ID and the name of the saved region that they show, or null, which is the default.

#### Scenario: An unsaved shape
- **WHEN** a view holds a shape with no saved region
- **THEN** the parse gives null for it

### Requirement: The view of a file names cells of a notebook

The place of a view of a file MUST also be a range of cells: the first and the last cell, by their place in the file from 1. The first one MUST NOT be after the last one.

#### Scenario: Two cells of a notebook
- **WHEN** a view of a file has the cells 3 to 4 as its place
- **THEN** the parse keeps them, and it refuses the cells 4 to 3

### Requirement: The agent reads the unit of a shape

When a view holds a shape on an image, a volume, or a map of cells, the record for the agent MUST say its unit: pixels of the full image, mm in RAS with the direction of each axis, or the coordinates of the map.

#### Scenario: A shape on a scan
- **WHEN** a message comes with a view of a volume on the plane `axial` with a region
- **THEN** the record says that a corner is x, y, and z in mm in RAS

#### Scenario: A view with no shape
- **WHEN** a message comes with a view of a volume with no region
- **THEN** the record says no unit

### Requirement: The view of a table names its sheet

The view of a table MUST be able to name one sheet of a workbook by its name. Null MUST be the first sheet, and it MUST be the default.

#### Scenario: The second sheet of a workbook

- **WHEN** a reader parses a view of a workbook with the sheet `Treated`
- **THEN** the view has this sheet, and a view that names none has null

### Requirement: The view of cells names the points that show their name

The view of cells MUST hold the points of the map that show their name: the place of each row in the file from 0, and its name. The list MUST have the form and the limit of the labelled points of a table, 50 points, and it MUST be empty by default.

#### Scenario: Cells with a name on the map

- **WHEN** a view of cells names two rows as its labelled points
- **THEN** the parse keeps them, a view with no such list has an empty one, and a list of 51 points is refused

### Requirement: A view has each type of a report

One list MUST give the types of a chart, for a view and for a chart block of a report. A type of the list with no member in the view MUST NOT compile. A type MUST have the same name in both.

#### Scenario: One list for a report and a view

- **WHEN** a reader compares the types of a view and the types of a chart block
- **THEN** both hold the same names

#### Scenario: A type of a report in a view

- **WHEN** a view names a pie, a radar, a stacked bar, a normalized bar, an oncoprint, a lollipop, or a locus plot with its columns
- **THEN** the view is correct

#### Scenario: A part with no group

- **WHEN** a radar, a stacked bar, or a normalized bar has no `group`
- **THEN** the parse fails and names `group`

### Requirement: A track is a file of the view

A lollipop MUST accept a table of the protein domains, and a locus plot MUST accept a table of the genes: the path, the start, the end, and the name of each feature. The files of a view MUST include this table. A person who cannot read it MUST get no content of the view through the agent.

#### Scenario: The track of a lollipop is a file of the view

- **WHEN** an agent draws a lollipop with a table of domains
- **THEN** the picture has the names of the domains, and the view of the app names the canonical path of the table

#### Scenario: The person loses the drive of the domains

- **GIVEN** a thread with a view of a lollipop whose table of domains is on another drive
- **WHEN** the person loses that drive and sends the next message
- **THEN** the model gets no content of the view

### Requirement: A bar chart of a view can be horizontal

A chart `bar` of a view MUST take the optional `orientation`, `vertical` or `horizontal`, with the names and the drawing of a report. With no orientation, the bars are vertical. In both, `x` MUST name the category and `y` the value, and the member `y` of the axes MUST set the limits of the values. The chart of the app MUST give its titles and its scales by these names. Horizontal bars MUST show the whole name of each category. They MUST refuse two rows for one bar and a table of tests, because a mean and a test draw over vertical bars only.

#### Scenario: 24 long names show whole

- **GIVEN** a table with 24 gene sets whose names have more than 40 characters
- **WHEN** a view draws their scores as horizontal bars
- **THEN** the picture shows each name whole

#### Scenario: The names of the categories stand at the left

- **WHEN** the app makes a chart of horizontal bars
- **THEN** the categories stand on the y axis of the option, and the title of the values is the one of `y`

### Requirement: A free shape can have many outlines

The free shape of an image, and the lasso of a selection or of a filter of cells, can hold 1 to 99 more outlines as `moreOutlines`. The rules MUST be the ones of a saved region. The shape is all outlines together.

#### Scenario: Two outlines that nobody saved
- **WHEN** a person draws two outlines on a map of cells
- **THEN** the selection holds both, and the parse refuses an empty list and more than 100 outlines together
