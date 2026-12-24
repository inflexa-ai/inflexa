# Spec Delta

## ADDED Requirements

### Requirement: Only a complete listing removes a note

A refresh of the facts and a profile SHALL remove a note, a described item, a variation, or the group of a file only after a complete listing with no error. A listing SHALL prove that a file is gone only when it is complete and names at least one file. After each other listing, no delete SHALL run: not the delete of an item, not the delete of the older notes at the end of a profile, also when the agent ran again, and not the delete of the notes at the completion of an index root with no file to describe. The older notes SHALL then stay next to the new ones until a listing proves the files gone. After a listing that stopped at its ceiling, they SHALL cover the listed files, and each file and dataset that a stored item names and the listing does not. Such a file SHALL start no model when the stored profile covers it. A file that a stored item names in the folder of a known analysis SHALL stay out of the profile.

#### Scenario: A cut listing that holds only outputs

- **GIVEN** a described index root, and a listing that stops at its ceiling and holds only files of a known analysis
- **WHEN** the embedder refreshes the facts, and triggers the profile
- **THEN** each note, item, group, and variation stays, and no model call occurs

#### Scenario: A cut listing after which the agent runs again

- **GIVEN** a described index root with a note on `meta/samples.csv`, and a cut listing that shows `meta` as a new store
- **WHEN** the profile runs its agent and ends
- **THEN** the notes of the agent are there, and each older note stays

#### Scenario: A cut listing with only outputs and notes with no item

- **GIVEN** an index root whose notes stayed after its items went, and a cut listing with only files of a known analysis
- **WHEN** the embedder refreshes the facts, and triggers the profile
- **THEN** each note and the stored result stay, and no model call occurs

#### Scenario: A cut that splits a group

- **GIVEN** a group of the files `raw/s1.fastq` and `raw/s2.fastq`, and a listing that stops at its ceiling after `raw/s1.fastq`
- **WHEN** the embedder refreshes the facts, and triggers the profile
- **THEN** the group holds the two files with the same note, and no model call occurs

#### Scenario: A file that the agent left out, after the cut

- **GIVEN** a stored profile whose agent left out `notes/left.txt`, and a listing that stops at its ceiling before that file
- **WHEN** the embedder refreshes the facts, and triggers the profile
- **THEN** the file is still a file that the agent left out, and no model call occurs

### Requirement: A drive that is too large to refresh fails with its cause

The stored files that a cut listing does not name SHALL be at most as many as the ceiling of a listing. Past that bound the refresh SHALL fail with the kind `too_large`, and the profile SHALL fail with a reason that tells a person that the drive is too large to refresh. Then no model call SHALL occur, no item, note, or stored result SHALL change, and a search SHALL find the earlier notes and items.

#### Scenario: A drive that is too large to refresh

- **GIVEN** a described index root with more stored files than the ceiling that a cut listing does not name
- **WHEN** the embedder refreshes the facts, and triggers the profile
- **THEN** the refresh fails with `too_large`, and the profile fails with a reason that names the cause
- **AND** no model call occurs, and a search finds the earlier notes and items

## MODIFIED Requirements

### Requirement: An index root with no staged files has an empty profile

A profile of an index root that never had a file SHALL complete with no result, and SHALL call no model. When the host lists no file of an index root that has items, the listing does not say that the files are gone, because a root that is not mounted looks the same. Then the refresh SHALL fail with the kind `emptied`, the profile SHALL fail with a reason that a person can read, no model SHALL run, and no item, note, or stored result SHALL change. When the files are back, the profile SHALL cover them with the same notes. The removal of an index root SHALL delete its profile, its notes, and its items in each case.

#### Scenario: An index root that never had a file

- **WHEN** the embedder triggers the profile of `src1`, which has no file and no item
- **THEN** the profile of `src1` is completed and empty, and no model runs

#### Scenario: An index root that had files lists none

- **GIVEN** a completed profile of `src1` with notes
- **WHEN** the root of `src1` shows no file, and the embedder triggers the profile
- **THEN** the profile fails with a reason that says that the drive had files, and each note, item, and the stored result stay
- **AND** after the files are back, the next profile is completed with the same notes and no model call

#### Scenario: The root of an index root is not there

- **GIVEN** a completed profile of `src1` with notes, and a root of `src1` that is not on the disk
- **WHEN** the embedder triggers the profile
- **THEN** the profile fails with a reason that says that the drive is not reachable, and each note, item, and the stored result stay
