# chart-settings Specification

## Purpose
A person and the agent set a chart with the same words. This capability gives one table of the chart types: the columns that each one takes, the settings that it draws, and what a person can select on it.

## Requirements

### Requirement: One table describes each chart type

The contract MUST give one table with a row for each type of a chart. A row MUST hold the roles of the columns with the kind of column that each role takes, the settings that the chart draws, and its selection. The schema of a chart, the check of a call, and the text for the agent MUST come from this table. A type with no row MUST NOT compile. The table MUST load in a browser.

The kinds of a role are a number, a p value from 0 to 1, a survival, a category, a group, a name, and a place, which is a number or a category. A role of a number, of a p value, or of a survival MUST take a column with numbers, and each other role MUST take any column. A survival is a probability from 0 to 1 that never rises over the time of a group, and the contract MUST give the check of it to an app. A role MUST say if the chart draws without it, and if it takes more than one column. A category can differ in each row. Each role MUST have a label and one sentence of help, which an app shows as a tooltip. The label MUST be a professional term that is true for each use of the chart, and not only for its usual example. Two roles of one type MUST have different labels. The schema of a call MUST hold neither of them, because the agent reads a text of its own. An app can offer fewer columns first, for example the ones with few values for a group, but it MUST draw each column that the role takes.

#### Scenario: Each type of the contract

- **WHEN** a reader goes over each type of a chart
- **THEN** each member that names a column has a kind, each setting of the row changes the drawing, and the agent gets a refusal for each other setting

#### Scenario: A label that is true for each use

- **WHEN** a reader asks for the roles of a volcano plot and of a Kaplan-Meier chart
- **THEN** `x` of the first one has the label `Effect size`, and `y` of the second one has the label `Event-free probability`

#### Scenario: A unique name as a category

- **WHEN** a view of a bar chart names a column with another value in each row as its category
- **THEN** the chart draws one bar for each row

#### Scenario: The event column of a study

- **GIVEN** a table with one row for each patient, with a time and an event of 0 or 1
- **WHEN** a view names the event as the event-free probability of a Kaplan-Meier chart, and it rises over the time of a group
- **THEN** the result is a reason that names the column and the place where it rises, and nothing is drawn

### Requirement: Each axis has a title that a person and the agent can set

Each chart with two axes of columns MUST have the title of its x and of its y as settings, and the view MUST keep them. The title MUST stand on the axis of its role as it is written. With no such title, the axis MUST have the name of the column for a person, and then the title of the chart itself. The probability of a Kaplan-Meier chart MUST have the title "Event-free probability", unless the name of its column has more than one word, because the curve can be of any event. The text for the agent MUST tell it to name a real endpoint only when a name in the data or the person tells it, and to leave a title that is there.

A view that nobody gave a title MUST hold no member for it, thus an app of an earlier contract reads the view. A title MUST end when the axis takes another column, or when it starts or stops to show a -log10. A log scale MUST keep the title, because the axis shows the values of the column still.

#### Scenario: A title in place of the name of a column

- **WHEN** a view of a chart with two axes sets the title of each axis
- **THEN** each title stands one time in the picture, and `leftOut` is empty

#### Scenario: The default of a Kaplan-Meier chart

- **WHEN** a view of a Kaplan-Meier chart names the column `surv` and no title
- **THEN** the axis has the title "Event-free probability"

#### Scenario: Another column under a title

- **GIVEN** an open line chart with the title "Overall survival" on y
- **WHEN** the agent takes another column for y
- **THEN** the title of y ends, and the title of x stays

### Requirement: The view says who set the column of a role

The view of a table MUST be able to hold for a role that the person or the app set its column. The agent MUST read it and MUST NOT set it. A view with no such member MUST open as before.

The agent sends a whole chart. Thus, when a person set the column of a role, the record of the open view MUST tell the agent to give the same column in a new chart, also of another type that has the role, and to keep a role empty that a person emptied. It MUST say that only a request of the person changes it. A record with no such choice MUST NOT hold this rule.

A shared link and a card of another person hold a choice too. Thus the record MUST NOT say that the person of the message made it, and it MUST say that the choices belong to the chart of the table, because a view in the form of a table keeps them and shows no chart. The assistant MUST receive only choices that the chart of that side holds. When a column of a choice is not safe, the whole choice MUST go, because an entry with no column says that a person emptied the role.

#### Scenario: Who set a column

- **WHEN** a view holds that the person set `x`
- **THEN** the agent reads it with the open view, and the schema of its call has no such member

#### Scenario: A column of a choice that is not safe

- **GIVEN** a view with a choice whose column holds a credential, and a role that a person emptied
- **WHEN** the harness gives the view to the model
- **THEN** the first choice is gone, and the second one has a null column

#### Scenario: Choices in a view of a chart

- **WHEN** the assistant receives an open chart or a comparison
- **THEN** each choice belongs to the chart of its own side after the unsafe text and size checks, even in table form
- **AND** a choice for a list role is a member of its list
- **AND** a null choice is for a supported role that was empty before the unsafe text check and stays empty

#### Scenario: The note about unsafe text in a choice

- **WHEN** the harness removes unsafe text from a choice or its chart
- **THEN** the view records the existing cut note without the unsafe text
- **AND** a role that the scan emptied does not appear as a cleared choice

#### Scenario: Another chart over a choice of the person

- **GIVEN** an open volcano plot whose colors the person set to `process`, and whose names the person removed
- **WHEN** the person asks for a scatter plot of it
- **THEN** the new chart has the group `process` and no column for the names

### Requirement: Each chart has the basic settings that it can draw

The settings of a view are the limits and the log scale of each axis, the zoom, the opacity, the size of the points, the text size, the lines of the grid and of the cut-offs, the samples, the hidden groups, the names of the points, and the titles of the axes. Their names in the table MUST be their places in the view. Each chart MUST have the text size. A chart with one plot and an axis of numbers MUST have the limits of that axis, but a forest plot. An axis that shows a logarithm already, the values of a bar, and the bins of a histogram MUST NOT have the log scale. The settings of one type alone, for example the cut-offs of a volcano plot, MUST be members of its chart.

#### Scenario: A PCA with limits

- **WHEN** a view of a PCA sets the limits of x and an opacity
- **THEN** the picture draws both, and `leftOut` is empty

### Requirement: The agent gets a refusal for a setting that the chart does not draw

When the agent names a setting that the type of the chart does not draw, `look` and `show` MUST draw nothing and show nothing. The reason MUST name the setting, the settings that the type draws, and the types that draw the named one. For a log scale on an axis that shows a logarithm already, the reason MUST say so. A value that is the default of its member is no setting.

A stored view, the view that a person has open, and a card MUST NOT be refused for such a setting.

#### Scenario: An opacity of a heatmap

- **WHEN** the agent shows a heatmap with an opacity
- **THEN** no card shows, and the reason names `look.opacity`, `look.textSize`, and the types with an opacity

#### Scenario: A log axis of a volcano plot

- **WHEN** the agent asks for the log scale of y on a volcano plot
- **THEN** the reason says that the axis is a -log10 already

#### Scenario: A default beside a chart

- **WHEN** the agent shows a heatmap and names an opacity of null and no hidden group
- **THEN** the heatmap shows

#### Scenario: A saved view with an ignored setting

- **GIVEN** a stored view of a heatmap with limits of y
- **WHEN** the person opens it, and the agent looks at it with no named member
- **THEN** the view opens as the heatmap, and nothing is refused

### Requirement: The agent reads from the table what a chart can do

The descriptions of the axes and the look MUST name the types that draw at most one of their settings, and the description of the names MUST name the types that draw them. The lists MUST come from the table. They hold no more, because each request carries them, and a refusal gives the settings of any other type. They MUST be the same text in each request.

#### Scenario: The schema of a call

- **WHEN** the agent gets the schema of `look`
- **THEN** the description of the look says that a heatmap draws only the text size

### Requirement: Each chart has one selection

The row MUST say what a press on one mark selects: its row, the values of one role, or the range of one role, with a second role as the group. It MUST also say if a person can select an area on the two axes, or a range of `x` alone. Each selection MUST be a rule of the contract that exists. A role of the selection MUST be a role of the type, and an area MUST need numbers on both axes.

#### Scenario: A cell of a heatmap

- **WHEN** a reader asks for the selection of a heatmap
- **THEN** a press selects the values of `x` in the group of `y`

#### Scenario: A bin of a histogram

- **WHEN** a reader asks for the selection of a histogram
- **THEN** a press selects the range of `x` in the group of `group`
