## ADDED Requirements

### Requirement: A download is core format

The core union MUST carry a `files_downloaded` member with the model id and a download ref: the invocation id, the optional thread id, and each file with its path, hash, size, and source. `applyProvEvent` MUST append one activity, `inflexa:download-{downloadDigest}`, with the digest of `{threadId}|{invocationId}`, the type `inflexa:Download`, and no formal time. It MUST be associated with the actor agent and with the model agent. The core union MUST NOT carry `repository_cloned`.

#### Scenario: A re-emission merges

- **WHEN** `applyProvEvent` maps the same `files_downloaded` two times
- **THEN** the unified document equals the document of one mapping

### Requirement: A downloaded file chains to its source

The source of a file MUST be a URL, a URL of a GEO accession, a URL of a curated dataset with its version, or a repository with its host and commit. A repository MUST map to the entity `inflexa:commit-{commitDigest}`, and each other source to an entity `inflexa:source-{sourceDigest}` with the type `inflexa:DownloadSource`. Each source entity MUST carry a `prov:label` that names the source. The activity MUST have no edge to a source, because one download can have many sources. Each file MUST get its entity with the producer `download`, its generation edge to the activity under the shared `gen-{fileDigest}` id, and a derivation from its source with the id `inflexa:deriv-source-{fileDigest}`. The derivation of a file of a repository MUST carry the path of the file in the repository. The kernel MUST record no time of a download: the ledger of the host holds it. A lineage walk MUST also go over the derivation of a file from its source, and over no other derivation.

#### Scenario: Two files of one Series

- **GIVEN** a `files_downloaded` with two files of `GSE1`, each with its own URL
- **WHEN** a lineage walk goes backward from one file
- **THEN** the walk reaches the download activity, and the source entity with the URL of that file and the accession `GSE1`
- **AND** the walk does not reach the source of the other file

#### Scenario: A file of a repository

- **WHEN** `applyProvEvent` maps a file of `acme/pipelines` at `0a1b2c`
- **THEN** the file derives from the commit entity of `acme/pipelines` at `0a1b2c`, and the label of that entity names the repository and the commit

### Requirement: An input can name the source of its download

An `input_used` event MUST take an optional `download` with the source of the file. The mapping MUST then append the source entity and the derivation `inflexa:deriv-source-{fileDigest}`, with the identifiers that a `files_downloaded` of the same file gives.

#### Scenario: A step of an analysis that did not ask for the download

- **GIVEN** a document with no `files_downloaded`
- **WHEN** a step reads `/project/s1/downloads/ftp.ensembl.org/x.fa.gz` with the source `https://ftp.ensembl.org/x.fa.gz`
- **THEN** a lineage walk backward from the step reaches a node whose label is that URL

#### Scenario: The download and the read are in one document

- **WHEN** a document gets the `files_downloaded` of a file and then the `input_used` of the same file with the same source
- **THEN** the document holds one source entity and one derivation from it
