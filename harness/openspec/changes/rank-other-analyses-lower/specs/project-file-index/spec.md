# Spec delta: project-file-index

## ADDED Requirements

### Requirement: A hit by words of another analysis comes after an equal one of this analysis

This rule MUST order the hits by words only. In a session of an analysis, the hits by words of another analysis MUST come after the other hits by words with the same weakest place. A better place MUST still come first, and the pages MUST have the same order. A session of a project or of an index root has no own analysis, thus the owner MUST NOT change its order. The hits by meaning MUST keep the order of their similarity, thus a file of another analysis can come before a file of this one there, with its mark.

#### Scenario: An old approach has the first path

- **GIVEN** `a_padj.csv` in the analysis `B`, `z_padj.csv` in the analysis `A`, and `m_padj.csv` in a drive
- **WHEN** an agent of `A` searches for `padj`
- **THEN** the hits come in the order `m_padj.csv`, `z_padj.csv`, `a_padj.csv`

#### Scenario: A better place in another analysis

- **GIVEN** `padj.csv` in the analysis `B`, and a table of the analysis `A` with only a column `padj`
- **WHEN** an agent of `A` searches for `padj`
- **THEN** the file of `B` comes first

#### Scenario: A person searches the project

- **GIVEN** the files of the first scenario
- **WHEN** a person searches the project with no analysis open
- **THEN** the hits come in the order of their paths

#### Scenario: Pages of one file

- **WHEN** a host reads the search of the first scenario in pages with a limit of 1
- **THEN** the pages hold each file one time, in the order of one search

#### Scenario: A small limit and an embedding

- **GIVEN** the files of the first scenario, where the note of `a_padj.csv` is nearer to the search than the note of `z_padj.csv`, and `m_padj.csv` has no note
- **AND** two files that only the meaning finds: a near one of `B` and a less near one of `A`
- **WHEN** an agent of `A` searches for `padj` with an embedding and a limit of 4
- **THEN** the hits by words are `z_padj.csv` and `m_padj.csv`, and then comes the file of `B` before the file of `A`
