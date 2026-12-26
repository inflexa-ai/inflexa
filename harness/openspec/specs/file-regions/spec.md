# file-regions Specification

## Purpose

Keep the named shapes that a person, or an agent for a person, draws on an image, a volume, or a map of cells. A region belongs to a project and to the key of its file.

## Requirements

### Requirement: A region is a named shape on a file

A region MUST have an ID, a name of 1 to 100 characters, a place, the version tag of the file at the time of the drawing or null, its author or null, whether an agent drew it, and the times of its creation and of its last change. A name and each other text of a region MUST hold no control character, no separator of lines, no mark of a text direction, and no unpaired surrogate. A write MUST check the region, because one bad row makes each later read of the file fail.

#### Scenario: A name with a line break
- **WHEN** a host makes a region whose name holds a line break
- **THEN** the schema refuses it and names the name

### Requirement: The place of a region has one unit for each kind

The place MUST be one of these, each with 3 to 64 corners:

- `image`: pairs in pixels of the full image, the name of the image in the file or null, and the first and the last layer as whole numbers from 0, or null for all layers
- `cells`: pairs in the coordinates of the map, and the name of the map
- `volume`: triples in mm of the patient in RAS, all on one slice, and the plane of the viewer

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

`updateFileRegion` MUST change the name, the place, or both, and the time of the last change. The new place MUST obey the same checks as at the drawing. The kind of the place MUST NOT change: another kind MUST change nothing and give `region_kind_fixed`. The version tag, the author, and the mark of an agent MUST stay.

#### Scenario: An outline that a person corrects
- **GIVEN** a region of an agent on an image
- **WHEN** a host gives it a place with other corners
- **THEN** a read gives the new corners, with the same version tag, author, and mark of an agent

#### Scenario: A place of another kind
- **WHEN** a host gives a region on an image a place of the kind `cells`
- **THEN** the function fails with `region_kind_fixed`, and the region is as before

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

#### Scenario: A mask for a script
- **GIVEN** a region `Tumor` on the plane `coronal` of `scan.nii.gz`
- **WHEN** an agent reads the regions of the file
- **THEN** it gets the corners, and that they are x, y, and z in mm in RAS

#### Scenario: A drive that is not in the project
- **WHEN** an agent asks for a file of an index root that the view does not name
- **THEN** the tool gives `out_of_scope`

### Requirement: A dataset has the regions of one of its files

For the path of a folder, the tools MUST take the one file that stands for the dataset. For a Zarr store it is the first of `zarr.json`, `.zgroup`, `.zattrs`, and `.zarray` at the top of the folder. For a series it is the slice with the smallest name by code unit.

#### Scenario: A Zarr store
- **GIVEN** a region on `cells.zarr/.zgroup`, and a store with `.zattrs` and `.zgroup`
- **WHEN** an agent reads the regions of `cells.zarr`
- **THEN** it gets the region

### Requirement: An agent draws a region only for the person who asks

Only the chat agent MUST have the tool `draw_file_region`, and its description MUST say that the person asks for a region first. The region MUST have the person of the session as its author and the mark of an agent, and its version tag MUST be null. No tool MUST rename or delete a region.

#### Scenario: A person who asks for a region
- **WHEN** the agent draws the region `Necrosis` on an image, and the host permits it
- **THEN** a read gives the region with the person as the author and with the mark of an agent

### Requirement: The host permits each region of an agent

Before each write, the harness MUST ask the host with `canMakeRegion` and the session of the call. A `false` MUST write nothing, and the agent MUST get an answer that says that the person cannot write in the analysis. A failure of the question MUST write nothing. The harness MUST have no default for the question.

#### Scenario: A person who can only read
- **GIVEN** a host that answers `false`
- **WHEN** the agent draws a region
- **THEN** no region exists, and the answer is `not_permitted`

#### Scenario: A person who loses the right during a chat
- **GIVEN** a region that the agent drew while the host answered `true`
- **WHEN** the host answers `false`, and the agent draws another one
- **THEN** the second one does not exist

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
