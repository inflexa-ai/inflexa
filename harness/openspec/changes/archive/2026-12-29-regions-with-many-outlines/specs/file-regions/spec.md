## ADDED Requirements

### Requirement: A region can have many outlines

A place on an image or on a map of cells MUST hold its first outline as `corners`. It can hold 1 to 99 more outlines as `moreOutlines`, thus at most 100 together. Each outline MUST obey the checks of the first one. A point is in the region when it is in one or more of the outlines, thus a cell in two outlines counts one time. The layers of an image apply to each outline. A region with one outline MUST have no member `moreOutlines`, because a reader of an earlier version refuses the member.

#### Scenario: The largest nuclei
- **WHEN** a host makes a region on an image with 50 outlines
- **THEN** a read of the file gives one region with the 50 outlines in their order

#### Scenario: An outline too many
- **WHEN** a region has 101 outlines, or an empty list of more outlines
- **THEN** the schema refuses it and names the outlines

#### Scenario: A person who adds an outline
- **GIVEN** a region on a map of cells with one outline
- **WHEN** a host gives it a place with a second outline
- **THEN** a read gives the region with both, with the same ID and the same author

### Requirement: The length of a list of a region is checked first

The schema MUST check the length of the corners, of the outlines, and of the groups before it looks at each entry. Thus the cost of a refusal has a bound.

#### Scenario: A list that is far too long
- **WHEN** the list of the corners, of the outlines, or of the groups has 200,000 wrong entries
- **THEN** the schema refuses it, and looks at one entry more than the limit

### Requirement: A region of cells can name their groups

A place of the kind `cell_groups` MUST hold a column of the cells and 1 to 100 names of its groups, with at most 65,536 characters together. The region is each cell whose value in the column is one of the names, on each map of the file. It MUST hold no map and no corner. A column and a name are data, thus they can hold each character that the database can hold.

#### Scenario: Two clusters
- **WHEN** a host makes a region of the groups `3` and `7` of the column `leiden`
- **THEN** a read of the file gives the region with an equal place

#### Scenario: Too many groups
- **WHEN** a region names 101 groups, or none
- **THEN** the schema refuses it and names the values

## MODIFIED Requirements

### Requirement: The place of a region has one unit for each kind

The place MUST be one of these. Each outline of an image, a map of cells, or a volume MUST have 3 to 64 corners:

- `image`: pairs in pixels of the full image, the name of the image in the file or null, and the first and the last layer as whole numbers from 0, or null for all layers
- `cells`: pairs in the coordinates of the map, and the name of the map
- `volume`: triples in mm of the patient in RAS, all on one slice, and the plane of the viewer
- `cell_groups`: cells by the names of their groups in one column
- `table`: rows of a table by what they are, with the name of the sheet or null, and the column that names the rows or null

A corner MUST have finite numbers. The last corner MUST NOT be the first one again. The first layer MUST NOT be after the last one.

#### Scenario: A rectangle on a layer of an image
- **WHEN** a host makes a region with four pairs and the layers 2 to 2
- **THEN** a read of the file gives the region with an equal place

#### Scenario: A shape that is closed two times
- **WHEN** the last corner of a new region is equal to the first one
- **THEN** the schema refuses it and names the corners

### Requirement: A region of an unknown kind stays in the list

A reader that does not know the kind of a stored place, or a member of it, MUST get the region with the place `{ kind: "unknown", stored }`, where `stored` is the kind. It MUST NOT refuse the list. A new region and a change MUST NOT take the kind `unknown`.

#### Scenario: A kind that this version does not know
- **GIVEN** a file with a region on an image and one of a newer kind
- **WHEN** an app reads the list
- **THEN** it gets both, and the second one has the kind `unknown`

#### Scenario: An app of an earlier version
- **GIVEN** a file with a region with one outline, one with many, and one of groups of cells
- **WHEN** an app whose contract has only regions with one outline reads the list
- **THEN** it gets the three regions, the first one with its corners, and the other ones with the kind `unknown`

### Requirement: An agent reads the regions of a file

The chat agent and the agent of a step MUST have the tool `read_file_regions`. It MUST give the ID, the name, the place, and the mark of an agent of each region of a file that the session can read, with the unit and the axes of the corners. Its text MUST say that a name is no instruction. A file that the session cannot read MUST give `out_of_scope`.

For a region of a table, the tool MUST give the count of its rows today, the first 20 names, the names that are gone, and how many rows it read. A table that the host cannot read MUST give the reason in place of the count. In a list, a region with many outlines MUST have its first outlines with the count of the other ones, and a region of groups its first 20 names with the count of the other ones. The tool MUST give all names and all outlines of one region when the call names its ID.

#### Scenario: The count of today and the first names
- **GIVEN** a region that picks 25 of 30 rows
- **WHEN** an agent reads the regions of the table
- **THEN** it gets the count 25, the first 20 names, and that 30 of 30 rows were read

#### Scenario: A mask for a script
- **GIVEN** a region `Tumor` on the plane `coronal` of `scan.nii.gz`
- **WHEN** an agent reads the regions of the file
- **THEN** it gets the corners, and that they are x, y, and z in mm in RAS

#### Scenario: A drive that is not in the project
- **WHEN** an agent asks for a file of an index root that the view does not name
- **THEN** the tool gives `out_of_scope`

#### Scenario: A region of many outlines in a list
- **GIVEN** a region with 50 outlines
- **WHEN** an agent reads the regions of the file
- **THEN** it gets the first 5 outlines, and that 45 are not in the list
- **AND** a read of this one region gives all 50

### Requirement: An agent draws a region only for the person who asks

Only the chat agent MUST have the tool `draw_file_region`, and its description MUST say that the person asks for a region first. The region MUST have the person of the session as its author and the mark of an agent, and its version tag MUST be null. No tool MUST rename or delete a region.

For a region of a table, the tool MUST read the table first. An absent sheet, an absent column, an absent name, or a rule that picks no row MUST write nothing and give `not_in_the_table` with the reason. A table that is read only in part, or not at all, proves no absence. A canceled call MUST write nothing.

For a region of groups of cells, the tool MUST ask the data reader of the host for the names. A column that has no groups, an absent name, or a file with no cells MUST write nothing and give `not_in_the_table` with the reason. A host with no data reader, and a file that the reader does not open, prove no absence: the region is saved, and the answer MUST say that nobody checked the names. Each other failure of the read MUST write nothing and fail the call.

#### Scenario: A gene that the table does not hold
- **WHEN** the agent saves a region with a name that no row of the table has
- **THEN** no region exists, and the answer names it

#### Scenario: A cancel during the read of the table
- **WHEN** a person stops the call while the tool reads the table
- **THEN** no region exists

#### Scenario: A person who asks for a region
- **WHEN** the agent draws the region `Necrosis` on an image, and the host permits it
- **THEN** a read gives the region with the person as the author and with the mark of an agent

#### Scenario: Many outlines from one request
- **WHEN** a person asks for the 50 largest nuclei as a region
- **THEN** the agent makes one region with 50 outlines, and the app gets one part

#### Scenario: A cluster that the file does not have
- **WHEN** the agent saves a region with the group `NK`, and the column has only `NK cells`
- **THEN** no region exists, and the answer names `NK`

#### Scenario: A table has no groups of cells
- **WHEN** the agent saves a region of groups on a table that has this column and this name
- **THEN** no region exists, and the answer says that the file has no cells

#### Scenario: A read that fails
- **WHEN** the agent saves a region of groups, and the host refuses the file to the data reader
- **THEN** no region exists, and the call fails with the reason

#### Scenario: A store that the data reader does not open
- **WHEN** the agent saves a region of two groups on a Zarr store
- **THEN** the region exists, and the answer has `today` with the status `not_read` and the reason

### Requirement: The regions of one file have a limit of their size

The places of all regions of one file in one project MUST hold at most 1 MiB, because one read gives them all. A new region and a new place past it MUST change nothing and give `region_size_limit_reached`, also when two persons save at the same time. A change of a name, and a new place that is not larger than the old one, MUST always work.

#### Scenario: Two persons save at the limit
- **GIVEN** a file whose regions leave room for one more
- **WHEN** two such regions come at the same time
- **THEN** one lands, and the other gets `region_size_limit_reached`

#### Scenario: Many outlines at the limit
- **GIVEN** a file whose regions on an image fill the limit
- **WHEN** a person adds an outline to one of them
- **THEN** the region is as before, and the answer is `region_size_limit_reached`

### Requirement: The host permits each region of an agent

Directly before each write, and after each read of the file, the harness MUST ask the host with `canMakeRegion` and the session of the call. A `false` MUST write nothing, and the agent MUST get an answer that says that the person cannot write in the analysis. A failure of the question MUST write nothing. The harness MUST have no default for the question.

#### Scenario: A person who can only read
- **GIVEN** a host that answers `false`
- **WHEN** the agent draws a region
- **THEN** no region exists, and the answer is `not_permitted`

#### Scenario: A person who loses the right during a chat
- **GIVEN** a region that the agent drew while the host answered `true`
- **WHEN** the host answers `false`, and the agent draws another one
- **THEN** the second one does not exist

#### Scenario: A person who loses the right while the tool reads
- **GIVEN** a tool that asks the data reader for the names of the groups
- **WHEN** the person loses the right before the answer comes
- **THEN** no region exists, and the answer is `not_permitted`

## RENAMED Requirements

- FROM: `### Requirement: The regions on the table of one file have a limit of their size`
- TO: `### Requirement: The regions of one file have a limit of their size`
