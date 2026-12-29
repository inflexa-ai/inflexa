## ADDED Requirements

### Requirement: A bar chart of a view can be horizontal

A chart `bar` of a view MUST take the optional `orientation`, `vertical` or `horizontal`, with the names and the drawing of a report. With no orientation, the bars are vertical. In both, `x` MUST name the category and `y` the value, and the member `y` of the axes MUST set the limits of the values. The chart of the app MUST give its titles and its scales by these names. Horizontal bars MUST show the whole name of each category. They MUST refuse two rows for one bar and a table of tests, because a mean and a test draw over vertical bars only.

#### Scenario: 24 long names show whole

- **GIVEN** a table with 24 gene sets whose names have more than 40 characters
- **WHEN** a view draws their scores as horizontal bars
- **THEN** the picture shows each name whole

#### Scenario: The names of the categories stand at the left

- **WHEN** the app makes a chart of horizontal bars
- **THEN** the categories stand on the y axis of the option, and the title of the values is the one of `y`

## MODIFIED Requirements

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

### Requirement: The tests come from a run

`look` and `show` MUST refuse a table of tests that is no file of a step of a run, and the reason MUST say where a test comes from.

#### Scenario: A table that the agent wrote

- **WHEN** a view names a table of tests in the files of the conversation
- **THEN** the tool gives the reason, and nothing is drawn

### Requirement: Each member of a view has a decision

The contract MUST give one table with each member of each view of a file, but its kind and its source. For each member, the table MUST say if the app reports the value that shows or the value of its state, and what sets the member: the agent, or only the person. A member with no decision MUST NOT compile. `look` and `show` MUST take each member of the agent, and a live view MUST clear each member of the person.

#### Scenario: A new member of a view

- **WHEN** a view of a file gets a member that the table does not name
- **THEN** the types of the contract do not compile
