# Spec Delta

## MODIFIED Requirements

### Requirement: The host merges a folder above the step folders

A step folder of the own tree SHALL have one place: the disk while its folder is there, else the storage. For a folder that holds entries of the two places, the host SHALL give the entries of each step folder from its one place, and a folder that is in the two places SHALL be one entry. The pages SHALL give each entry one time, also when a step folder goes from the disk to the storage between two pages: the storage SHALL give the entries of that folder that the disk did not give before. A file of the run folder itself, and a file below `imports/`, SHALL come from the disk while the disk holds it, else from the storage.

#### Scenario: One step on the disk and one in the storage

- **GIVEN** a run with step `a` on the disk and step `b` in the storage, and an old copy of `a` in the storage
- **WHEN** an agent lists the run with its subfolders
- **THEN** the listing gives the files of `a` from the disk and the files of `b` from the storage, each one time

#### Scenario: A run folder that is in the two places

- **GIVEN** a run with one step on the disk and one step in the storage
- **WHEN** an agent lists `runs`
- **THEN** the listing gives the folder of the run one time

#### Scenario: A step folder moves between two pages

- **GIVEN** a listing of that run whose first page gave the files of `a` from the disk
- **WHEN** the folder of `a` leaves the disk before the next page
- **THEN** no file of `a` appears a second time

#### Scenario: A step folder of more than one page moves

- **GIVEN** a step folder with three files, and a first page that gave two of them from the disk
- **WHEN** the folder leaves the disk before the next page
- **THEN** the pages after it give the third file from the storage, one time

#### Scenario: The synthesis of a run is only in the storage

- **GIVEN** a run whose `synthesis.json` left the disk
- **WHEN** an agent lists the folder of the run
- **THEN** the listing gives `synthesis.json` from the storage, one time
