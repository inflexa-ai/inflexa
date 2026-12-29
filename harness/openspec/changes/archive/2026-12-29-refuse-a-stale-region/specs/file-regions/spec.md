## MODIFIED Requirements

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
