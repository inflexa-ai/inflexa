# Spec Delta

## MODIFIED Requirements

### Requirement: The items of a drive follow its listing

The workflow of a profile and a refresh of the facts SHALL list the index root through the port of the host. A trigger SHALL list nothing, because an embedder can trigger many index roots in one request. The workflow and the refresh SHALL write only the difference between the listing and the items, by path and version: a new item, a changed item, and the delete of an item that the listing does not name. An embedder SHALL record no file. Only a complete listing with no error that names a file SHALL delete an item. A listing that stopped at its ceiling SHALL delete no item. An empty listing of a drive that has items SHALL fail, and no item SHALL change. When the host refuses or fails a page of the listing, the first one or a later one, no item SHALL change, and the profile SHALL fail. A stored dataset whose metadata did not read SHALL stay one dataset, with the members that the listing names. A stored dataset below a folder whose metadata did not read SHALL stay too. When a listing gives no proof of a stored dataset that stays, a dataset below it SHALL be a part of it. When a listing that stopped at its ceiling names fewer members than the item of a dataset holds, the item SHALL not change. This rule covers a data file with its index: the listed one of the two SHALL get no other item. The data file of an index SHALL be the one that a whole listing of the listed files and the stored items gives.

#### Scenario: A listing that takes minutes
- **GIVEN** a host whose listing of `src1` does not end
- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the trigger gives `started`, and a second trigger gives `requested`

#### Scenario: A host that gives no listing
- **GIVEN** a drive with items, and a host whose listing fails
- **WHEN** the embedder triggers its profile
- **THEN** the profile fails with a reason, and each item stays

#### Scenario: A drive that only the host files give
- **GIVEN** a host that serves the drive `src1` from a storage and stages nothing
- **WHEN** it triggers the profile of `src1`
- **THEN** each file of `src1` has an item, and the profile holds items

#### Scenario: No change writes no item
- **GIVEN** a drive with 2,500 items and no change
- **WHEN** the embedder triggers its profile again
- **THEN** no item is written or deleted

#### Scenario: A changed, a new, and a deleted file
- **GIVEN** the items `a.csv`, `b.csv`, and `c.csv` of a drive
- **WHEN** `a.csv` gets a new version, `c.csv` goes, and `d.csv` comes, and a trigger runs
- **THEN** the items are `a.csv` with the new version and no columns, `b.csv` with no change, and `d.csv`

#### Scenario: A cut listing deletes nothing
- **GIVEN** a drive past the ceiling of the listing
- **WHEN** a trigger runs
- **THEN** no item is deleted, and a warning names the drive

#### Scenario: A host that refuses the second page
- **GIVEN** a drive with items, and a host that gives the first page of its listing and refuses the second one
- **WHEN** the embedder refreshes the facts or triggers the profile
- **THEN** the call fails, and each item stays

#### Scenario: The metadata of a dataset does not read
- **GIVEN** the item `cells` of a Zarr store, and a host whose read of `cells/zarr.json` fails
- **WHEN** the harness lists the drive
- **THEN** the item `cells` stays with its note, and no file below `cells` gets an item

#### Scenario: A cut inside a dataset
- **GIVEN** the item `cells` of a Zarr store with 3 members, and a listing that stops at its ceiling after 1 of them
- **WHEN** a refresh runs
- **THEN** the item `cells` still has 3 members and its note

#### Scenario: A cut inside a dataset with a nested store
- **GIVEN** the item `cells` of a Zarr store, and a listing that stops at its ceiling after `cells/counts/zarr.json` and before `cells/zarr.json`
- **WHEN** the embedder refreshes the facts, and triggers the profile
- **THEN** `cells` stays one dataset with its members and its note, `cells/counts` gets no item, and no model call occurs

#### Scenario: The metadata of a folder above a dataset does not read
- **GIVEN** the item `a/cells` of a Zarr store with a note, a new file `a/zarr.json`, and a host whose reads fail
- **WHEN** the harness lists the drive
- **THEN** the item `a/cells` stays with its members and its note

#### Scenario: A cut between a data file and its index
- **GIVEN** the item `s1.bam` of a data file with its index, and a listing that stops at its ceiling after one of the two files
- **WHEN** a refresh runs
- **THEN** the item `s1.bam` still has 2 members, and the index gets no item
