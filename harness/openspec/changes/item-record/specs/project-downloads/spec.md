# Spec Delta

## MODIFIED Requirements

### Requirement: The host binds the download folder of the project

The harness MUST take an optional port `projectDownloads` with two calls. `folderOf(session)` MUST give the host path of the download folder, and it can give the most bytes of one file and the most bytes that the call can add. `filesComplete(session, folder, files)` MUST get the folder that `folderOf` gave to the call, and each completed file with its path in the folder, its size, and its SHA-256, and MUST give for each file its index root, its path in that index root, and its version, or the reason that no agent can read it. The version MUST be the text that `HostFiles` gives as the version of the file. The harness MUST call `filesComplete` only for complete files at their final path. It MUST NOT name a host. The conversation agent and each executor MUST get the tool `download` only when the port is bound. The planner and the data profiler MUST NOT get it.

#### Scenario: A host with the port

- **GIVEN** a host that binds `projectDownloads`
- **WHEN** the conversation agent, a step agent, the planner, and the data profiler are built
- **THEN** the first two have the tool `download`, and the other two do not

#### Scenario: A host with no port

- **GIVEN** a host that binds no `projectDownloads`
- **WHEN** the agents are built
- **THEN** no agent has the tool `download`

#### Scenario: The host refuses the folder

- **GIVEN** a host whose `folderOf` refuses with a reason
- **WHEN** an agent calls `download`
- **THEN** the call fails with that reason, and no request goes out

### Requirement: The ledger holds the source of each file

For each completed file that an agent can read, the harness MUST write one row with the index root, the path, the version that the host gives for the file, the source, the analysis, and the time from the clock of the database. A stored or shown URL MUST hold no value of a credential parameter of its query, for example `X-Amz-Signature` or `token`: the ledger, the lineage, the ask, the result, and the detail of the call. Two URLs that differ only in such a value MUST be two sources, because the value can also name the file. The source MUST be the URL, the accession with the URL, the repository with the commit and the path in it, or the dataset with its version and the URL. A row MUST go when a listing of the index root that started after the write of the row does not name its file, and it MUST stay when its file becomes a member of a dataset. The row MUST stay when the analysis is deleted.

#### Scenario: A person deletes a downloaded file

- **GIVEN** a downloaded file with its row
- **WHEN** a person deletes the file, and a trigger of the profile runs
- **THEN** the row is gone

#### Scenario: A download during a listing

- **GIVEN** a sync whose listing of the index root started
- **WHEN** a download places a file and writes its row before the sync ends
- **THEN** the row stays, also when the listing does not name the file

#### Scenario: A signed URL

- **WHEN** an agent downloads `https://zenodo.org/a.csv?file=a&token=s3cr3t`
- **THEN** the ask, the result, the row, and the lineage show `file=a`, and none of them holds `s3cr3t`

### Requirement: The listing and the search show the source of a downloaded file

`list_files`, `file_stat`, and each file hit of `workspace_search` MUST give the source of a file under `/project/` when the ledger names the file with the version that the file has now. The source MUST be the URL, the accession, the repository with the commit, or the name of the dataset. A listing MUST read the sources of its page in one statement. A file with no such row MUST carry no source.

#### Scenario: An agent of another analysis lists a download

- **GIVEN** a file that analysis `A` downloaded from `https://ftp.ensembl.org/pub/x.fa.gz`
- **WHEN** an agent of analysis `B` of the same project lists its folder
- **THEN** the entry of the file gives that URL as its source

#### Scenario: A search hit names its source

- **WHEN** `workspace_search` gives a file of a GEO Series that a call downloaded
- **THEN** the hit gives the accession as its source

#### Scenario: A file of the person has no source

- **WHEN** an agent lists a folder that holds a file of the person
- **THEN** the entry of that file carries no source

### Requirement: A source that the project has is not downloaded again

Before a transfer, the tool MUST look for the source in the ledger, in the index roots of the view of the session. Each row MUST hold the count of the files of its request, thus a row that went shows. When the count of the files whose version now is the version of their row is that count, the call MUST give those paths and MUST transfer nothing. Two calls for one source at the same time in one process MUST make one transfer.

#### Scenario: A second analysis asks for the same URL

- **GIVEN** a URL that analysis `A` downloaded
- **WHEN** an agent of analysis `B` of the same project downloads it
- **THEN** the call gives the existing path, and no request goes out

#### Scenario: A Series with a deleted file

- **GIVEN** a downloaded Series, and one file of it that a person deleted
- **WHEN** an agent downloads the Series again
- **THEN** the call transfers the Series, and the deleted file is back

#### Scenario: A changed file is not the source

- **GIVEN** a downloaded file whose bytes a person changed
- **WHEN** an agent downloads its URL again
- **THEN** the call does not give the changed file as the download

#### Scenario: A 10x download after a sync

- **GIVEN** a downloaded folder with a matrix, its barcodes, and its features, and a sync that recorded the folder as one dataset
- **WHEN** an agent of another analysis downloads the same source
- **THEN** the call gives the existing paths and transfers nothing, and `list_files` gives the source of each of the three files
