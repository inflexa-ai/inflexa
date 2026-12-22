## ADDED Requirements

### Requirement: The lineage of a downloaded file names its source

A backward walk MUST show the source of each file that the document derives from a download: the URL, or the repository with its commit. The tree MUST render it as the line `downloaded from: <source>` below the file. A file with a source and no recorded generation MUST show that line in place of the terminal-input line. The JSON graph MUST hold the source as a node of the kind `download_source` with its `label`, and an edge `wasDerivedFrom` from the file to that node. The dot and the mermaid renderings MUST show the same node and the same edge. The walk of one file MUST NOT reach the source of another file of the same download. A forward walk MUST NOT show a source.

#### Scenario: A file that another analysis downloaded

- **GIVEN** a step that read a project file, which another analysis downloaded from `https://example.org/data/counts.csv`
- **WHEN** a person asks for the lineage of that file
- **THEN** the tree shows `downloaded from: https://example.org/data/counts.csv` below the file, and no terminal-input line

#### Scenario: A result of a downloaded file

- **GIVEN** one download of the file `a.csv` from a URL and the file `de.R` from a repository, and a command that read only `a.csv` and wrote `de.csv`
- **WHEN** a person asks for the lineage of `de.csv`
- **THEN** the walk shows the URL of `a.csv`, and does not show the repository
