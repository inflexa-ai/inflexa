## ADDED Requirements

### Requirement: The host binds the download folder of the project

The harness MUST take an optional port `projectDownloads` with two calls. `folderOf(session)` MUST give the host path of the download folder, and it can give the most bytes of one file and the most bytes that the call can add. `filesComplete(session, files)` MUST get each completed file with its path in the folder, its size, and its SHA-256, and MUST give for each file its index root and its path in that index root, or the reason that no agent can read it. The harness MUST call `filesComplete` only for complete files at their final path. It MUST NOT name a host. The conversation agent and each executor MUST get the tool `download` only when the port is bound. The planner and the data profiler MUST NOT get it.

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

### Requirement: One call takes one source

`download` MUST take one source: a list of 1 to 20 HTTPS URLs of one host, a GEO Series accession, a GitHub repository with an optional ref and an optional directory, or the name of a curated dataset. The result MUST give the `/project/...` path of the download, its file count, its bytes, and the first files with their paths. A call that the check of its input refuses MUST send no request and ask nothing.

#### Scenario: Two hosts in one call

- **WHEN** a call gives URLs on `ftp.ebi.ac.uk` and on `ftp.ensembl.org`
- **THEN** the call fails with an error that names the two hosts, and no file is written

#### Scenario: The result names a path that a step reads

- **WHEN** an agent downloads `https://ftp.ensembl.org/pub/x.fa.gz`
- **THEN** the result gives a path under `/project/`, and a step script and `read_file` read the bytes of the file at that path

### Requirement: The source gives the place in the folder

A URL MUST go to `{host}/{path of the URL}` with no query string, and a name in `Content-Disposition` MUST replace the last segment. A GEO Series MUST go to `{accession}/`, a repository to `github.com/{owner}/{repo}@{commit}/{directory}`, and a curated dataset to `{name}/`. The tool MUST remove the leading dots of each segment that the caller names. It MUST refuse a segment that is then empty, or that holds a separator or a NUL. It MUST refuse a target whose real parent folder is outside the real download folder.

#### Scenario: A query string and a header name

- **WHEN** an agent downloads `https://zenodo.org/records/1/files/ref.tar?download=1` and the response names `ref.tar`
- **THEN** the file is at `zenodo.org/records/1/files/ref.tar` of the download folder

#### Scenario: A hidden directory of a repository

- **WHEN** an agent downloads the directory `.claude/skills/qc` of `acme/tools`
- **THEN** its files are at `github.com/acme/tools@{commit}/claude/skills/qc/`, and an agent can read them

#### Scenario: A link in the download folder

- **GIVEN** a symbolic link `zenodo.org` in the download folder to a folder outside it
- **WHEN** an agent downloads a URL of `zenodo.org`
- **THEN** the call fails, and nothing is written outside the download folder

### Requirement: A download never replaces a file

When a file is at the target of a download, the tool MUST compare the bytes. Equal bytes MUST count as complete. For other bytes, the source MUST fail with an error that names the file, and the file MUST stay as it is.

#### Scenario: A file of the person at the target

- **GIVEN** a file `GSE1/notes.txt` that a person wrote in the download folder
- **WHEN** an agent downloads a Series `GSE1` that publishes another `notes.txt`
- **THEN** the call names the file, and the file of the person keeps its bytes

### Requirement: A file is visible in full or not at all

The tool MUST write each partial file into a folder of the download folder whose name starts with `.download-`, and MUST move a file to its target only after its complete transfer. A failed or stopped call MUST remove its partial folder. A call MUST remove each `.download-` folder that is older than one day. A GEO Series, a repository, and a curated dataset MUST land only after the transfer of each of their files.

#### Scenario: A transfer that breaks

- **WHEN** the connection breaks during a download, and each new try fails
- **THEN** no file is at the target, no partial folder stays, and the result names the failed URL

#### Scenario: A Series whose second file fails

- **WHEN** the second file of a Series fails
- **THEN** no file of the Series is in the download folder

### Requirement: Each connection goes to a checked public address

Each hop of each request MUST use HTTPS, with at most 5 redirects. The tool MUST resolve the name of each hop, MUST refuse the hop when one address is not public, and MUST connect to a checked address. A URL with a user name or a password MUST be refused. A request MUST NOT send the GitHub credential to a host other than `api.github.com`.

#### Scenario: A redirect to a private address

- **WHEN** a download redirects to a host with an address in a private range
- **THEN** that file fails, and nothing is written for it

#### Scenario: The credential stays with the API

- **GIVEN** a `github` credential
- **WHEN** the tarball request redirects to `codeload.github.com`
- **THEN** the request to `codeload.github.com` carries no `Authorization` header

### Requirement: A broken transfer continues

When a transfer breaks after its first byte, the tool MUST continue it with a `Range` request that carries `If-Range` with the strong ETag of the first response, else with its modification time. When the server answers with the whole file, or the first response had neither, the tool MUST start the file again. It MUST try a file at most 4 times, with a pause that doubles from 500 ms. It MUST also try again after HTTP 429 and 5xx, and after HTTP 403 of an NCBI host, because NCBI sheds load with it.

#### Scenario: A connection that breaks in the middle

- **GIVEN** a server that closes the connection after half of the file, and that supports ranges
- **WHEN** an agent downloads the file
- **THEN** the second request asks for the second half only, and the file and its hash are those of the whole file

#### Scenario: A file that changed between two tries

- **GIVEN** a transfer that broke, and a file that the server replaced since
- **WHEN** the tool tries again
- **THEN** the file holds the new bytes only

### Requirement: The hash comes from the transfer

The tool MUST compute the SHA-256 of each file while it writes the file, also of each file that it extracts from an archive or a tarball. It MUST NOT read a completed file again to compute a hash, except to compare it with a file that is at its target.

#### Scenario: The host gets the hash

- **WHEN** a download completes
- **THEN** `filesComplete` gets the SHA-256 of the bytes on disk

### Requirement: An unknown host needs the approval of the person

A download of URLs from a host on the list of known hosts, a GEO Series, and a curated dataset MUST run with no ask. A host matches an entry when it is the entry or a subdomain of it. The host can add entries. URLs of another host MUST ask with the host and each URL, with the grant key `download:{host}`. A repository MUST ask with the repository, the commit, the directory, the file count, and the bytes, with the grant key `download:github.com/{owner}/{repo}`. Each grant MUST have the scope `user`. The call MUST download the commit that the ask showed.

#### Scenario: A host on the list

- **GIVEN** `nih.gov` on the list
- **WHEN** an agent downloads from `ftp.ncbi.nlm.nih.gov`
- **THEN** the download runs, and no ask is raised

#### Scenario: An always reply covers the host in a different analysis

- **GIVEN** a person who answered `always` to a download from `zenodo.org` in one analysis
- **WHEN** an agent of the same person downloads from `zenodo.org` in a different analysis
- **THEN** the download runs with no ask

#### Scenario: A branch that moves after the ask

- **GIVEN** an ask that showed the commit `0a1b2c` of `main`
- **WHEN** `main` moves before the person approves
- **THEN** the call downloads `0a1b2c`

### Requirement: Each source obeys its limits

The tool MUST refuse a file past the most bytes of one file, and a call past the bytes that the call can add, by the declared size before the transfer and by the count of the bytes during it. A repository MUST have at most 5,000 files, 64 MiB in total, and 16 MiB for each file, unless the host sets lower limits. A repository selection that holds a symbolic link or a submodule MUST be refused. A GEO Series whose declared size passes 32 GiB MUST ask the person with the size, and no standing grant MUST cover that ask.

#### Scenario: A file past its limit

- **GIVEN** a port that gives 100 bytes as the most bytes of one file
- **WHEN** an agent downloads a file of 200 bytes with no declared size
- **THEN** the transfer stops, the file fails with the limit, and no part of it stays

#### Scenario: A large Series asks

- **GIVEN** a Series of 40 GiB
- **WHEN** an agent downloads it
- **THEN** the person sees the size in the ask, and no file transfers before the answer

#### Scenario: A symbolic link in a repository

- **WHEN** the selected directory holds a symbolic link
- **THEN** the call fails with an error that names the link, and no file is written

### Requirement: A GEO Series gives each processed file

For an accession `GSE` and digits, the tool MUST list the folders `soft/`, `matrix/`, and `suppl/` of the Series on the HTTPS mirror of NCBI, and MUST download each file that they hold. It MUST take a link only when it resolves to one more segment of the same folder on the same origin. A folder that answers 404, or 403 after each try, MUST give no file. A Series with no file MUST fail with an error that says so. The tool MUST NOT download raw reads of SRA. The result MUST name each published file that it could not write.

#### Scenario: A Series with more than one platform

- **GIVEN** a Series with two matrix files and no `suppl/` folder
- **WHEN** an agent downloads it
- **THEN** the two matrix files and the SOFT file are under `{accession}/`

#### Scenario: A name that leaves the folder

- **GIVEN** a listing with the link `%2e%2e%2fx`
- **WHEN** the tool reads the listing
- **THEN** no file is written outside `{accession}/`

### Requirement: The tool copies a repository at a commit

The tool MUST resolve the ref to a commit, MUST read the tree of the commit, and MUST read the tarball of the commit as a stream with no `git` binary. It MUST read the `github` credential of the owner catalog when the call runs. A refusal of the repository MUST give an error that says that the repository is absent or private.

#### Scenario: One directory

- **WHEN** an agent downloads the directory `rnaseq` of `acme/pipelines` at `main`
- **THEN** the files of that directory at the commit of `main` land, and no other file of the repository does

#### Scenario: A private repository with no credential

- **GIVEN** no value for the `github` credential
- **WHEN** an agent downloads a private repository
- **THEN** the call fails with an error that says that the repository is absent or private

### Requirement: The tool extracts an archive on request

With `extract`, the tool MUST extract a tar, a gzip-compressed tar, or a zip file into a folder beside it with the name of the archive and no archive suffix, and MUST NOT keep the archive. It MUST write regular files and folders only, MUST skip each link, and MUST refuse an entry with an absolute path or `..`. The bytes of the extracted files MUST count against the limits of the call, and an archive MUST give at most 50,000 files. A gzip file of one file MUST stay compressed.

#### Scenario: A tarball

- **WHEN** an agent downloads `.../unite.tgz` with `extract`
- **THEN** its files are under `.../unite/`, `.../unite.tgz` is not in the folder, and the result gives the count of the files

#### Scenario: An entry that escapes

- **WHEN** a tar file holds the entry `../../etc/x`
- **THEN** the extraction fails, and no file of the archive stays

#### Scenario: An archive that grows past the limit

- **GIVEN** an archive of 1 KiB whose entry extracts to more than the bytes that the call can add
- **WHEN** an agent extracts it
- **THEN** the extraction stops at the limit, and no file of it stays

### Requirement: A hidden entry is not written

The tool MUST NOT write an entry of an archive or of a repository whose path has a segment that starts with a dot, below the directory that the caller named. The result MUST give the count of the entries that it left out.

#### Scenario: An archive with a git folder

- **WHEN** an agent extracts an archive with `data.csv` and `.git/config`
- **THEN** `data.csv` lands, `.git` does not, and the result counts one hidden entry

### Requirement: The ledger holds the source of each file

For each completed file that an agent can read, the harness MUST write one row with the index root, the path, the hash, the source, the analysis, and the time from the clock of the database. The source MUST be the URL, the accession with the URL, the repository with the commit and the path in it, or the dataset with its version and the URL. A row MUST go when the record of its staged file goes. The row MUST stay when the analysis is deleted.

#### Scenario: A person deletes a downloaded file

- **GIVEN** a downloaded file with its row
- **WHEN** a person deletes the file, and the host removes its staged record
- **THEN** the row is gone

### Requirement: The listing and the search show the source of a downloaded file

`list_files`, `file_stat`, and each file hit of `workspace_search` MUST give the source of a file under `/project/` when the ledger names the file with the hash of its staged record. The source MUST be the URL, the accession, the repository with the commit, or the name of the dataset. A listing MUST read the sources of its page in one statement. A file with no such row MUST carry no source.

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

Before a transfer, the tool MUST look for the source in the ledger, in the index roots of the view of the session. When each file of that request is staged with the hash of its row, the call MUST give those paths and MUST transfer nothing. Two calls for one source at the same time in one process MUST make one transfer.

#### Scenario: A second analysis asks for the same URL

- **GIVEN** a URL that analysis `A` downloaded
- **WHEN** an agent of analysis `B` of the same project downloads it
- **THEN** the call gives the existing path, and no request goes out

#### Scenario: A changed file is not the source

- **GIVEN** a downloaded file whose bytes a person changed
- **WHEN** an agent downloads its URL again
- **THEN** the call does not give the changed file as the download

### Requirement: A curated dataset has a name

The harness MUST hold a list of curated datasets, each with a name, a version, a title, a license, and its files with their HTTPS URLs and a text of their contents. A call with a name of the list MUST download each file of it, and the result MUST give the contents text of each file. A call with another text MUST download nothing, and MUST give the name and the title of each dataset that matches it, or of each dataset when none matches. The list MUST hold no digest: the ledger holds the hash of the bytes that came.

#### Scenario: A known name

- **WHEN** an agent downloads the dataset `msigdb-hallmark-human`
- **THEN** its files are under `msigdb-hallmark-human/`, and the result gives the contents of each file

#### Scenario: A word in place of a name

- **WHEN** an agent downloads the dataset `hallmark`
- **THEN** the call fails, and the error names the datasets whose name or title holds the word

### Requirement: A URL that the server does not have gives the files of its folder

When the server answers 404 for a URL, the tool MUST read the page of the folder of that URL with the rules of a download, and the failed file MUST name at most 100 entries of that folder. A folder that does not answer MUST leave the plain reason.

#### Scenario: A file name that is wrong

- **GIVEN** a folder page that links to `Homo_sapiens.GRCh38.dna.primary_assembly.fa.gz`
- **WHEN** an agent downloads a file of that folder that the server does not have
- **THEN** the failed file names the folder and `Homo_sapiens.GRCh38.dna.primary_assembly.fa.gz`

### Requirement: The tool reports the progress of a call

While a call runs, the tool MUST emit transient `data-tool-progress` parts under one id for the call. A line MUST go out at the start of each file and of each extraction, and between them at most one in each 2 seconds. A line MUST name the file, the bytes that arrived, the size when it is known, and the place of the file in the call. A failed write of a line MUST NOT change the download. In a step, the line MUST be the current activity of the step and MUST NOT add an entry to its history.

#### Scenario: A call with two files

- **WHEN** an agent downloads `a.txt` of 1 byte and `b.txt` of 2 bytes in one call
- **THEN** the call emits a line for each file with its place `1 of 2` and `2 of 2`, under one id
