# Spec Delta

## MODIFIED Requirements

### Requirement: A note has one target and one owner

The harness SHALL keep the notes of agents apart from the items. A note SHALL have one target: an item, a group with its pattern and its count, or a dimension. It SHALL have one owner: an analysis or an index root. The note of an index root belongs to the drive, and the note of an analysis belongs to the project of that analysis. The harness SHALL hold the project of an analysis in one record, not in its notes. A folder of a drive that an agent calls a dataset, and that no metadata proves, has no item. Its note SHALL be a group note over the files of the folder. A note SHALL hold its words, and an embedding when one exists.

#### Scenario: A step output has an item and a note
- **WHEN** step `de` of run `r1` of analysis `A` of project `P` writes `output/de.csv` and describes it
- **THEN** the item `runs/r1/de/output/de.csv` of `A` has a note of `A`, and the record of `A` names `P`

#### Scenario: A note of a drive has no project
- **WHEN** the profile of the index root `src1` describes its group `raw-fastq`
- **THEN** the note belongs to `src1`, and each project that mounts `src1` can find it

#### Scenario: A failed embedding keeps the note
- **GIVEN** an embedding provider that fails
- **WHEN** a step describes `output/de.csv`
- **THEN** the note lands with its words and no embedding, and a search for the path gives the words

#### Scenario: A folder of a drive that no metadata proves
- **GIVEN** a folder `slides` of the index root `src1` with two images and no metadata of a dataset
- **WHEN** the profile describes `slides` as a dataset
- **THEN** a group note over the two images holds the words, and a search by those words finds it
