# project-downloads

## REMOVED Requirements

### Requirement: The ledger holds the source of each file
**Reason**: The row hangs on the key of the file, thus no listing deletes it.
**Migration**: "The row of a download hangs on the key of its file".

## ADDED Requirements

### Requirement: The row of a download hangs on the key of its file

For each completed file that an agent can read, the harness MUST ask the host to make the key, and it MUST write one row for the key with the version that the host gives, the source, the analysis, the reason, the time from the clock of the database, and the index root and the path of the placement. A file with no key MUST get no row, and its request then counts as not complete. A stored or shown URL MUST hold no value of a credential parameter of its query, for example `X-Amz-Signature` or `token`: the ledger, the lineage, the ask, the result, and the detail of the call. Two URLs that differ only in such a value MUST be two sources, because the value can also name the file. The source MUST be the URL, the accession with the URL, the repository with the commit and the path in it, or the dataset with its version and the URL. No listing MUST delete a row. The row MUST stay when its file becomes a member of a dataset, and when the analysis is deleted.

#### Scenario: A person deletes a downloaded file

- **GIVEN** a downloaded file with its row
- **WHEN** a person deletes the file, and an agent downloads the URL again
- **THEN** the call transfers the file again, and the new file has its source

#### Scenario: A person moves a downloaded file

- **GIVEN** a downloaded file
- **WHEN** a person moves it to another drive of the project, a look runs, and an agent of the project downloads the URL again
- **THEN** the call gives the new path with no request, and the listing of the new folder gives the source

#### Scenario: A signed URL

- **WHEN** an agent downloads `https://zenodo.org/a.csv?file=a&token=s3cr3t`
- **THEN** the ask, the result, the row, and the lineage show `file=a`, and none of them holds `s3cr3t`
