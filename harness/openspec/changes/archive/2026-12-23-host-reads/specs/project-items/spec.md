# Spec Delta

## ADDED Requirements

### Requirement: A host reads the count of the dataset files of a list of analyses

The harness SHALL give, for a list of analyses, the count of the folder datasets (a Zarr store, a 10x folder, a DICOM series) that the steps of each analysis wrote, and the count of the files of those datasets. The read SHALL send one statement for the list, and none for an empty list. An analysis with no such dataset SHALL have no entry. The count covers what the steps registered, also a dataset whose files the host did not store yet.

#### Scenario: A Zarr store beside tables
- **GIVEN** an analysis with one Zarr store of 1,000 files and three tables
- **WHEN** a host reads the counts
- **THEN** the entry has 1 dataset and 1,000 files, thus a host that holds 1,003 files shows 4 items

#### Scenario: A list of analyses
- **GIVEN** two analyses with datasets and one with none
- **WHEN** a host reads the counts of the three
- **THEN** one statement gives an entry for each of the two, and none for the third

#### Scenario: A dataset that no step wrote
- **GIVEN** a drive with a Zarr store
- **WHEN** a host reads the counts of an analysis of the project
- **THEN** the store of the drive is not in the counts
