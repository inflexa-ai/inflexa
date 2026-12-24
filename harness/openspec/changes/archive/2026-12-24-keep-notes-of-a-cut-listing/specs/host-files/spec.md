# Spec Delta

## MODIFIED Requirements

### Requirement: A listing gives pages with versions

A page SHALL give the path, the version, the size, and the time of each file, and the direct folders. A recursive listing SHALL give each file below the folder and no folder. An absent folder and an empty folder SHALL give the same page: no entry and no cursor. The recursive listing of a whole index root is the exception, because the harness reads a file that no page names as gone: a host that can tell SHALL refuse the listing when the root is not there, or when the entry that the next page starts at is not there any more. A host is not required to find each change of a folder during its listing. A page with no entry and a cursor SHALL NOT end the listing. The pages of a folder that does not change SHALL give each entry exactly one time. The harness SHALL treat a page as a failure of the host when it names a path that is not below its folder, or when its cursor is the cursor of the page before.

#### Scenario: A folder of more than one page

- **GIVEN** a folder with 2,500 files
- **WHEN** the harness lists it with a page size of 1,000
- **THEN** the pages give each file one time, and the last page has no cursor

#### Scenario: An empty page in the middle

- **GIVEN** a storage that gives a page with no entry and a cursor
- **WHEN** an agent lists the folder
- **THEN** the listing holds the entries of the pages after it

#### Scenario: A folder of a drive that goes during its listing

- **GIVEN** a drive on a disk with the files `a/1`, `a/2`, and `b`, and a listing whose first page stopped in `a`
- **WHEN** the folder `a` goes, and the harness asks for the next page
- **THEN** the host refuses the page, and no item and no note changes

#### Scenario: A change during a listing that the host does not find

- **GIVEN** a drive on the disk of a person, and a listing that runs
- **WHEN** a folder goes between the read of its name and the read of its facts, or before the walk goes into it, or another folder with the same next entry takes its place
- **THEN** the change counts as a change by the person: the listing can end as complete without the files of the folder, and their items and notes go
- **AND** the next listing gives the new state of the disk

#### Scenario: A folder that is not there

- **WHEN** an agent lists a folder with no entry that is not a root
- **THEN** `list_files` gives `not_found`

#### Scenario: A page names a path outside its folder

- **WHEN** the host answers a listing of `raw` with the entry `raw/../.sandbox/a`
- **THEN** the listing is a failure, and no tool can read that path
