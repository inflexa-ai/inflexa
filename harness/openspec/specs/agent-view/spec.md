# agent-view Specification

## Purpose
The agent opens its answer as a view beside the chat, and it changes controls of the view that the person has open. A reader gets the view of a card only with the right to each file of it.

## Requirements

### Requirement: A card can hold a live view

The card of a chart and the card of files MUST be able to hold a live view: the version of the contract, one complete view of a file, and the optional `update` of the agent. The source of the view MUST name the canonical path of the file, and its version MUST be null. The view MUST hold no selection and no selected region. A reader that cannot read the live view MUST keep the rest of the card. The live view MUST be the same on the stream and after a reload. The id of the card MUST come from its content without the live view, and from the call that shows it, because a reader who does not get the live view gets the id.

#### Scenario: A live view that the reader does not know

- **WHEN** a reader checks a card whose live view has a later version
- **THEN** the card is valid, and it has no live view

#### Scenario: A reload

- **WHEN** a stored card with a live view is read again
- **THEN** the live view is the one of the stream

#### Scenario: A card of an old tool

- **WHEN** a reader checks a stored card whose live view names a `tab`
- **THEN** the card is valid, and its live view has no `update`

### Requirement: The result of a card says what the person got

An app with views sends a view with each message, also when no tab is open (`workbench-view`). A client that sends none, for example a terminal, has no place for a view. When the newest message of the person holds a view, the result of `show` MUST say `they can see it` for the first view of the call when the person has its file open and the agent set no member, because the app then brings that tab to the front. With a member, it MUST say that the view changed in the tab that they had open. For another file, it MUST say that the view is ready in a tab, and that the reply says `ready` and not `open`, because an app puts a new view behind the tab that the person looks at. For each other view, for a gallery, for a structure of AlphaFold DB, and for a message with no view, it MUST say `a card: nothing is open until they open it`. A message that the system wrote, for example at the end of a run, MUST NOT count as the newest message.

A client with no views opens the file of a card with another program. Thus, for a message with no view, the result of a view with a named member and with no picture of a chart MUST say that the card opens the plain file, and that it shows nothing of what the agent set.

The result is the one source of what the agent says about a card. Thus the prompt of the chat and the descriptions of the tools MUST NOT say that a view opens beside the chat, and they MUST NOT name the record of the open view. The rules about the open view MUST be in that record, which comes only with a view.

#### Scenario: The newest message comes from a client with no views

- **GIVEN** an older message with an open table, and a newer message with no view
- **WHEN** the agent shows a file
- **THEN** the result says that the person got a card, and that nothing is open

#### Scenario: A client with no views gets a card

- **GIVEN** a message with no view
- **WHEN** the agent shows a chart
- **THEN** the card holds the picture and the live view, and the result says that the person got a card, and that nothing is open

#### Scenario: A terminal gets an image with chosen channels

- **GIVEN** a message with no view
- **WHEN** the agent shows an image with two channels on
- **THEN** the result says that the card opens the plain file, and that it shows nothing of what the agent set

#### Scenario: A new view waits in its own tab

- **GIVEN** a message with an open table
- **WHEN** the agent shows another file
- **THEN** the result says that the view is ready in a tab and not that it is open, and for a change of the open table it says that the view changed in its tab

#### Scenario: Two views in an app

- **GIVEN** a message with a view state
- **WHEN** the agent shows two charts in one call
- **THEN** the result says that the first one is ready in a tab, and `a card: nothing is open until they open it` for the second one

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

### Requirement: One view names what the agent looks at and what it shows

The chat agent MUST have the tools `look` and `show`, and no other tool that shows a view. `look` MUST take one view, and it MUST show nothing to the person. `show` MUST take 1 to 10 views, each with an optional title, or the id of one stored plan, and not both. A view of the two tools MUST be the view of the contract (`workbench-view`): its kind, its path, and only the members that the agent sets. It MUST NOT take a selection or a selected region, because those belong to the person. The schema of `look` MUST declare each member. `show` MUST declare the kind and the path, and it MUST check each view with the schema of `look`.

A path MUST name a file or a folder that the session can read, also each second table of a chart. A path that names nothing, and a path that the session cannot read, MUST be refused with a sentence that says how to find the file. A draw takes seconds, thus the host MUST find each file for the session again after the last draw of the call, also when a draw failed. Else the call MUST give a reason with no text of a file, no picture, and no card.

#### Scenario: A member of another kind

- **WHEN** the agent gives a locus for a table
- **THEN** no card shows, and the reason names the member

#### Scenario: A path that names nothing

- **WHEN** the agent shows a path where no file is
- **THEN** no card shows, and the reason says to find the file with `workspace_search` or `list_files`

#### Scenario: The person loses the right to a file while its chart draws

- **GIVEN** a chart of a file of a drive, and a person who loses the drive after the host read the file
- **WHEN** the draw ends
- **THEN** the agent gets a reason and no picture, and no card shows

#### Scenario: A plan

- **WHEN** the agent gives `show` the id of a stored plan
- **THEN** the turn emits its `data-plan` card, and an unknown id gives a reason and no card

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

### Requirement: The app decides which views open, and the card and the words say the same

An app MUST be able to say with `newTabs` of its view reference how many new tabs it opens at most for the views of one reply. The live view of a view that opens MUST hold an `update`: the members that the agent named, and the ones that a named one ends. An `update` with no member shows the file and changes nothing. A live view with no `update` stays a card, and the person opens it. The second view inside `beside` on the live view of the first card holds its own `update`.

With no `newTabs`, only the first view of a call opens. With `newTabs`, these rules decide:

- A view of a file that is open MUST change its tab, and it takes no new one. This holds also for a file that an earlier call of the reply opened.
- Each other view MUST take a new tab, until the reply took `newTabs` tabs over each call of `show`. Each view above the limit MUST be a card.
- A later view of a file that the same call already shows MUST take a new tab. Its live view MUST hold `ownTab`, because a change in place would take the earlier view away.
- Two views beside each other take one tab. With `apart` they take no new one when a tab already holds one of the two files, and with `linked` only when tabs hold the two files.
- Each form of the path of a file names the same file.

`personGot` of each view MUST come from the same decision: a tab for a view that opens, and a card for each other one. The harness MUST NOT say which tab is in front, because only the app knows it.

An `update` MUST have the members of the kind of its view, with no default. A member of another kind, a selection, and a selected region MUST NOT be in it. When only the `update` is wrong, a reader MUST read it as absent and keep the view.

Two or more files with no named member and with no chart MUST make one gallery card, also for an app with `newTabs`. When one view of a call cannot show, the call MUST show none, and the reason MUST say so.

#### Scenario: A question with an answer in the open file

- **WHEN** the agent shows the open table with a filter
- **THEN** the `update` holds `filters` only, thus the app keeps each other change of the person

#### Scenario: Two charts in one call

- **WHEN** the agent shows two charts
- **THEN** the turn emits two cards in their order, and only the first one has an `update`

#### Scenario: A pair with an open file takes no new tab

- **GIVEN** a message with an open file, from an app that says `newTabs` with 1
- **WHEN** a call shows this file beside another one, and a later call of the reply shows a third file
- **THEN** the third file opens in a tab

#### Scenario: A linked pair takes a new tab, also when one of its files is open

- **GIVEN** a message with an open file, from an app that says `newTabs` with 1
- **WHEN** a call shows this file linked to another one, and a later call of the reply shows a third file
- **THEN** the third view is a card

#### Scenario: A file with another form of its path is the same file

- **GIVEN** a message from an app that says `newTabs` with 1
- **WHEN** a call shows a file by its relative path, and a later call of the reply shows it by its full path
- **THEN** the second view changes the tab of the first one, and it is not a card

#### Scenario: Each new view opens in a tab

- **GIVEN** a message from an app that says `newTabs`
- **WHEN** the agent shows two files with a named member
- **THEN** each card has an `update`, and the result says for each view that it is ready in a tab

#### Scenario: Two charts of one file in one call

- **GIVEN** a message from an app that says `newTabs`
- **WHEN** the agent shows two charts of one file in one call
- **THEN** the second live view holds `ownTab`, and the result says for each view that it is in a tab

#### Scenario: The limit counts each call of one reply

- **GIVEN** a message from an app that says `newTabs` with 3
- **WHEN** the agent shows two files, then one of them again with another file, then one more file
- **THEN** the last view is a card, and each other one is in a tab

#### Scenario: Three files

- **WHEN** the agent shows three files and names no member
- **THEN** the turn emits one card with the three files

#### Scenario: A wrong update

- **WHEN** a card arrives with an `update` that names a member of another kind
- **THEN** the card keeps its view, and it has no `update`

### Requirement: The agent opens two views beside each other

`show` MUST take `beside` for exactly two views of files, `apart` or `linked`. The two views can be of one file or of two files. The live view of the first card MUST then hold the second view as `beside`, with its own `update`. `linked` MUST be true in it for a call with `linked`, and absent for a call with `apart`. The second view MUST have its card too, thus a client that does not know `beside` shows it as a card. An app says with `showsBeside` of its view reference that it can show two views beside each other. For such an app, the result MUST say that the two views are ready beside each other. For each other app, the result MUST say what it says for a call with no `beside`. An app with `newTabs` then opens each view in its own tab, and no live view holds `beside`. An app with no `newTabs` shows the first view in a tab and the second one as a card.

The link of the filters is a decision of the person. The description MUST say that `linked` is only for a person who asked to link the filters. An absent `linked` says nothing about the link: an app keeps the link that the person made, and it starts a new comparison with no link. When the result says that two `apart` views are ready beside each other, it MUST say that the call links no filters. A call with `beside` and another count of views, or with a plan or a structure of AlphaFold DB, MUST be refused. A reader that cannot read `beside` MUST keep the rest of the live view.

#### Scenario: Two files beside each other

- **GIVEN** a message from an app that says `showsBeside`
- **WHEN** the agent shows two charts of two files with `apart`
- **THEN** the live view of the first card holds the second view with no `linked`, and the result says that they are ready beside each other

#### Scenario: An app that knows no comparison

- **GIVEN** a message from an app with views that says neither `showsBeside` nor `newTabs`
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
