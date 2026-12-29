# file-regions Specification

## Purpose

Keep the named shapes that a person, or an agent for a person, draws on an image, a volume, a map of cells, or a table with its charts. A region belongs to a project and to the key of its file.

## Requirements

### Requirement: A region is a named shape on a file

A region MUST have an ID, a name of 1 to 100 characters, a place, the version tag of the file at the time of the drawing of its place or null, its author or null, whether an agent drew it, and the times of its creation and of its last change. A name and each other text of a region MUST hold no control character, no separator of lines, no mark of a text direction, and no unpaired surrogate. A write MUST check the region, because one bad row makes each later read of the file fail.

#### Scenario: A name with a line break
- **WHEN** a host makes a region whose name holds a line break
- **THEN** the schema refuses it and names the name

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

### Requirement: A region of a volume can go through slices

The place of a volume MUST hold `through`: a point in mm on the last slice, or null for one slice. The region is the shape from the slice of its corners to the slice through that point. Thus a scan whose slices are at an angle to the patient has a correct place.

#### Scenario: An oblique scan
- **WHEN** a host makes a region on a scan with tilted slices, with a different `z` in each corner
- **THEN** a read of the file gives each triple and `through` as they were

### Requirement: A region of a table says what its rows are

A place of the kind `table` MUST hold one rule of a selection of a view: `box`, `lasso`, or `values`. It MUST take the schemas of the view, and it MUST NOT hold the number of a row, a pixel, or the type of a chart. `values` MUST hold 1 to 1,000 names with at most 65,536 characters together. A column and a name are data, thus they can hold each character that the database can hold.

#### Scenario: The rules of a selection
- **WHEN** a host makes a region with a lasso, a box, or names
- **THEN** a read of the file gives the region with an equal place

#### Scenario: A row number
- **WHEN** a region names its rows by their place in the file
- **THEN** the schema refuses it

#### Scenario: Too many names
- **WHEN** a region has 1,001 names
- **THEN** the schema refuses it and names the values

### Requirement: The rows of a region come from the file of today

`regionRows` MUST give the rows of a region in a table, for the apps and for the agents. It MUST give the names that no row holds, and how many rows of the file the table has. A column that is gone MUST give `absent_columns`, and a column of text where the rule needs numbers MUST give `wrong_type`. Neither MUST pick a row. A caller MUST NOT show the count as complete when the table holds only a part of the file.

#### Scenario: One gene less in a new version
- **GIVEN** a region with three names, of which the file holds two now
- **WHEN** a reader asks for its rows
- **THEN** it gets the two rows and the name that is gone

#### Scenario: A column that is gone
- **WHEN** the table has no column of the rule
- **THEN** the answer names the column and has no row

#### Scenario: A table that is read in part
- **GIVEN** a table of which the reader has the first 5 of 900 rows
- **WHEN** it asks for the rows of a region
- **THEN** the answer says that it comes from 5 of 900 rows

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

### Requirement: The regions belong to a project and to the key of a file

A region MUST belong to a project and to the key of its file, and it MUST hold no path. A read MUST give the regions of that project and of the keys of the file only, the oldest first. A read, a new region, and the limit of 200 MUST take the key and each previous key of a file together. A look that joins keys MUST keep each region, thus a file can then have more than 200, and it gets no new one until it has fewer than 200. A project MUST NOT see the regions that another project made on the same file.

#### Scenario: Two projects with one drive
- **GIVEN** a region that the project `p1` made on a file
- **WHEN** a host reads the regions of the same key for the project `p2`
- **THEN** the read gives none, and a rename and a delete with `p2` change nothing

#### Scenario: A renamed file
- **GIVEN** a region on `raw/a.tif`
- **WHEN** the file gets the name `raw/b.tif`, and a person opens it before the next look at the drive
- **THEN** the host gives the same key, and the read gives the region

#### Scenario: A new file at an old path
- **GIVEN** a region on `raw/a.tif`
- **WHEN** a person deletes the file and uploads another one with the same path
- **THEN** the host gives another key, and the read gives no region

#### Scenario: A move to another drive before the next look
- **GIVEN** a file whose key was `k1`, and which has the key `k2` and the previous key `k1` after a move to another drive
- **WHEN** a host reads the regions with both keys
- **THEN** the read gives the regions of `k1`

#### Scenario: Moves to other drives before the next look
- **GIVEN** a file whose keys were `k1` and then `k2`, and which has the key `k3` now, and a region on each key
- **WHEN** a host reads the regions with the key `k3` and the previous keys `k2` and `k1`
- **THEN** the read gives the three regions

#### Scenario: A rename of a region that is gone
- **WHEN** a host renames a region that does not exist
- **THEN** the function gives null

### Requirement: A person changes the name and the place of a region

`updateFileRegion` MUST change the name, the place, or both, and the time of the last change. The new place MUST obey the same checks as at the drawing. The kind of the place MUST NOT change: another kind MUST change nothing and give `region_kind_fixed`. A new place MUST come with the version tag of the file that it was drawn on, or with null when the caller has none, and the region MUST keep that tag with it. A tag with no place, and a place with no tag, MUST be refused. A change of only the name MUST keep the version tag. The author and the mark of an agent MUST always stay.

The change MUST name the `updatedAt` of the region that the person had open, as a read gave it. The statement that writes MUST compare it. When the region has another one now, the function MUST write nothing and fail with `stale_revision` and the region as it is now, before each other refusal of the change. The database keeps a finer time than `updatedAt` shows, thus the comparison MUST use the precision of `updatedAt`, and each change MUST give a later `updatedAt`. A change with no correct `updatedAt` MUST be refused with the message `Reload the page`.

#### Scenario: An outline that a person corrects
- **GIVEN** a region of an agent on an image
- **WHEN** a host gives it a place with other corners and the version tag `v2`
- **THEN** a read gives the new corners with `v2`, and with the same author and mark of an agent

#### Scenario: A new place with no version
- **WHEN** a host gives a region a place and no version tag
- **THEN** the schema refuses it and names the version tag

#### Scenario: A place of another kind
- **WHEN** a host gives a region on an image a place of the kind `cells`
- **THEN** the function fails with `region_kind_fixed`, and the region is as before

#### Scenario: Two persons with one region
- **GIVEN** a region that two persons read, and a new name that the first one saved
- **WHEN** the second person saves a new place with the `updatedAt` of that read
- **THEN** the function fails with `stale_revision` and gives the region with the name of the first person, and the region is as the first person saved it

#### Scenario: Two saves at the same time
- **GIVEN** a region that two persons read
- **WHEN** the two save it at the same time
- **THEN** one save lands, and the other one gets `stale_revision` with the region of the first one

#### Scenario: A page that is older than its host
- **WHEN** a page changes a region and sends no `updatedAt`
- **THEN** the schema refuses it with the message `Reload the page`

### Requirement: A file has at most 200 regions in a project

The harness MUST refuse a region past 200 for one key with `region_limit_reached`, also when two persons draw at the same time.

#### Scenario: Two persons draw the last one
- **GIVEN** a file with 199 regions
- **WHEN** two regions come at the same time
- **THEN** one lands, and the other gets `region_limit_reached`

### Requirement: Only a person and the end of a project delete a region

`deleteFileRegion` MUST delete one region of a project, and `deleteFileRegionsOfProject` each region of a project. The purge of an analysis, the removal of an index root, and a file that is gone MUST NOT delete a region.

#### Scenario: A drive that a project mounts again
- **GIVEN** a region on a file of a drive
- **WHEN** the index root of the drive is removed, and the drive comes back as another index root
- **THEN** the host gives the same key, and a read gives the region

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

### Requirement: A dataset has the regions of one of its files

For the path of a folder, the tools MUST take the one file that stands for the dataset. For a Zarr store it is the first of `zarr.json`, `.zgroup`, `.zattrs`, and `.zarray` at the top of the folder. For a series it is the slice with the smallest name by code unit.

#### Scenario: A Zarr store
- **GIVEN** a region on `cells.zarr/.zgroup`, and a store with `.zattrs` and `.zgroup`
- **WHEN** an agent reads the regions of `cells.zarr`
- **THEN** it gets the region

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

### Requirement: A file that is not stored yet gets no region

When the host gives no key for a new region, the harness MUST write nothing, and the agent MUST get `not_stored_yet` with a sentence for the person. A read of such a file MUST give an empty list. An outage of the host MUST be a failure of the call.

#### Scenario: An output of a step that runs
- **WHEN** the agent draws a region on a file that the host has not stored
- **THEN** no region exists, and the answer is `not_stored_yet`

### Requirement: The app sees a new region of an agent at once

After the write, the harness MUST emit the part `data-file-region` with the path that a view names and the region. For a dataset it is the path of the folder. A refused region MUST emit no part.

#### Scenario: The image is open
- **WHEN** the agent draws a region on a file
- **THEN** the turn has one part `data-file-region` with the canonical path and the region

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
