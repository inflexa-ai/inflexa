## MODIFIED Requirements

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
