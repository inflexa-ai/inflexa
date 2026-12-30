# project-downloads Specification

## Purpose
The tool `download` brings files of the internet into the project: files by URL, a GEO Series, a GitHub repository, or a curated dataset. This spec holds the port that a host binds, the guards of each transfer, the approval of the person, and the ledger that records the source of each file.

## Requirements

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

### Requirement: One call takes one source

`download` MUST take one source: a list of 1 to 20 HTTPS URLs of one host, a GEO Series accession, a GitHub repository with an optional ref and an optional directory, or the name of a curated dataset. The result MUST give the `/project/...` path of the download, its file count, its bytes, and the first files with their paths. A call that the check of its input refuses MUST send no request and ask nothing.

#### Scenario: Two hosts in one call

- **WHEN** a call gives URLs on `ftp.ebi.ac.uk` and on `ftp.ensembl.org`
- **THEN** the call fails with an error that names the two hosts, and no file is written

#### Scenario: The result names a path that a step reads

- **WHEN** an agent downloads `https://ftp.ensembl.org/pub/x.fa.gz`
- **THEN** the result gives a path under `/project/`, and a step script and `read_file` read the bytes of the file at that path

### Requirement: The source gives the place in the folder

A URL MUST go to `{host}/{path of the URL}` with no query string, and a name in `Content-Disposition` MUST replace the last segment. A GEO Series MUST go to `{accession}/`, a repository to `github.com/{owner}/{repo}@{commit}/{directory}`, and a curated dataset to `{name}/`. The tool MUST remove the leading dots of each segment that the caller names. It MUST refuse a segment that is then empty, or that holds a separator or a NUL. It MUST refuse a target whose real parent folder is outside the real download folder, and MUST do this check again directly before the file moves to its target.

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

When a file is at the target of a download, the tool MUST compare the bytes. Equal bytes MUST count as complete. For other bytes, the source MUST fail with an error that names the file, and the file MUST stay as it is. The move of a file to its target MUST itself fail when a file came to the target after the comparison.

#### Scenario: A file of the person at the target

- **GIVEN** a file `GSE1/notes.txt` that a person wrote in the download folder
- **WHEN** an agent downloads a Series `GSE1` that publishes another `notes.txt`
- **THEN** the call names the file, and the file of the person keeps its bytes

#### Scenario: A file that comes during the call

- **GIVEN** a call that found the target free
- **WHEN** a person writes a file at the target before the download moves there
- **THEN** the download fails with an error that names the file, and the file of the person keeps its bytes

### Requirement: A file is visible in full or not at all

The tool MUST write each partial file into a folder of the download folder whose name starts with `.download-`, and MUST move a file to its target only after its complete transfer. A failed or stopped call MUST remove its partial folder. A call MUST remove each `.download-` folder that is older than one day. A GEO Series, a repository, and a curated dataset MUST land only after the transfer of each of their files.

#### Scenario: A transfer that breaks

- **WHEN** the connection breaks during a download, and each new try fails
- **THEN** no file is at the target, no partial folder stays, and the result names the failed URL

#### Scenario: A Series whose second file fails

- **WHEN** the second file of a Series fails
- **THEN** no file of the Series is in the download folder

### Requirement: Each connection goes to a checked public address

Each hop of each request MUST use HTTPS, with at most 5 redirects. The tool MUST resolve the name of each hop, MUST refuse the hop when one address is not public, and MUST connect to a checked address. A URL with a user name or a password MUST be refused, also as the target of a redirect. A redirect to another host MUST NOT ask, because archives redirect to their storage. A request MUST NOT send the GitHub credential to a host other than `api.github.com`.

#### Scenario: A redirect to a private address

- **WHEN** a download redirects to a host with an address in a private range
- **THEN** that file fails, and nothing is written for it

#### Scenario: The credential stays with the API

- **GIVEN** a `github` credential
- **WHEN** the tarball request redirects to `codeload.github.com`
- **THEN** the request to `codeload.github.com` carries no `Authorization` header

### Requirement: A broken transfer continues

When a transfer breaks after its first byte, the tool MUST continue it with a `Range` request that carries `If-Range` with the strong ETag of the first response, else with its modification time. When the server answers with the whole file, or the first response had neither, the tool MUST start the file again. The tool MUST continue with a partial response only when its `Content-Range` starts at the first missing byte, and when its ETag, its modification time, and its total size are those of the first response. Each other partial response MUST start the file again. A file MUST be complete only at the declared total size. When no response declared the size of the file, a partial response with no total MUST start the file again. It MUST try a file at most 4 times, with a pause that doubles from 500 ms. It MUST also try again after HTTP 429 and 5xx, and after HTTP 403 of an NCBI host, because NCBI sheds load with it.

#### Scenario: A connection that breaks in the middle

- **GIVEN** a server that closes the connection after half of the file, and that supports ranges
- **WHEN** an agent downloads the file
- **THEN** the second request asks for the second half only, and the file and its hash are those of the whole file

#### Scenario: A file that changed between two tries

- **GIVEN** a transfer that broke, and a file that the server replaced since
- **WHEN** the tool tries again
- **THEN** the file holds the new bytes only

#### Scenario: A part in place of the file

- **WHEN** a server answers each request with HTTP 206 for the first 100 bytes, and no request asked for a range
- **THEN** the file fails, and no part of it stays

### Requirement: The hash comes from the transfer

The tool MUST compute the SHA-256 of each file while it writes the file, also of each file that it extracts from an archive or a tarball. It MUST NOT read a completed file again to compute a hash, except to compare it with a file that is at its target.

#### Scenario: The host gets the hash

- **WHEN** a download completes
- **THEN** `filesComplete` gets the SHA-256 of the bytes on disk

### Requirement: An unknown host needs the approval of the person

A download of URLs from a host on the list of known hosts, a GEO Series, and a curated dataset MUST run with no ask. A host matches an entry when it is the entry or a subdomain of it. The host can add entries. URLs of another host MUST ask with the host and each URL, with the grant key `download:{host}`. A repository MUST ask with the repository, the commit, the directory, the file count, and the bytes, with the grant key `download:github.com/{owner}/{repo}`. Each grant MUST have the scope `user`. The call MUST download the commit that the ask showed, also when the workflow recovers after the answer and the branch moved. A source that needs an ask MUST NOT transfer in a call that raised none, for example because the source did not resolve at the ask, or because the project lost its files after the ask step. Such a call MUST give the files that the project has, or fail with a text that names the approval.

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

#### Scenario: A recovery after the answer

- **GIVEN** a person who approved the commit `0a1b2c` of `main`, and a host that stops before the copy
- **WHEN** `main` moves, and the workflow recovers
- **THEN** the call downloads `0a1b2c`

#### Scenario: A repository that did not resolve at the ask

- **GIVEN** a call whose ask step got no commit from GitHub, thus it raised no ask
- **WHEN** GitHub answers when the call runs
- **THEN** the call fails with a text that names the approval, and no file is written

### Requirement: Each source obeys its limits

The tool MUST refuse a file past the most bytes of one file, and a call past the bytes that the call can add, by the declared size before the transfer and by the count of the bytes during it. A repository MUST have at most 5,000 files, 64 MiB in total, and 16 MiB for each file, unless the host sets lower limits. The limits MUST hold for the sizes of the tree before the copy, and for the bytes of the tarball during it. A repository selection that holds a symbolic link or a submodule MUST be refused. A GEO Series whose declared size passes 32 GiB MUST ask the person with the size, and no standing grant MUST cover that ask.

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

### Requirement: A file that the host does not publish can be published later

When the host gives a reason in place of a path, the result MUST name the file with the reason, the file MUST stay in the download folder, and the ledger MUST hold no row for it. A later call for the same source MUST transfer the source again, MUST take the equal file at the target as complete, and MUST give the file to the host again.

#### Scenario: A host that fails one time

- **GIVEN** a host whose `filesComplete` gave a reason for a file
- **WHEN** an agent downloads the URL again, and the host gives a path
- **THEN** the result gives that path, and the folder holds one copy of the file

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

### Requirement: The agents look before a download

The project map MUST say that the files of the project, with the downloads, are below the folder of each source. The description of the listing tool MUST say that a listing of `/project` gives no file. The description of `download` MUST say that the same data from another source transfers again.

#### Scenario: The project holds the genome from another source

- **WHEN** the project holds the human genome of one URL, and a person asks if the genome is available
- **THEN** the agent names the file that the project holds, and it calls no `download`

### Requirement: A curated dataset has a name

The harness MUST hold a list of curated datasets, each with a name, a version, a title, a license, and its files with their HTTPS URLs and a text of their contents. A call with a name of the list MUST download each file of it, and the result MUST give the contents text of each file. A call with another text MUST download nothing, and MUST name each dataset of the list, with the title of each one that matches the text, or of each one when none matches. The input schema of the tool MUST name each dataset of the list, thus an agent makes no call only to read the names. The list MUST hold no digest: the ledger holds the hash of the bytes that came.

#### Scenario: A known name

- **WHEN** an agent downloads the dataset `msigdb-hallmark-human`
- **THEN** its files are under `msigdb-hallmark-human/`, and the result gives the contents of each file

#### Scenario: A word in place of a name

- **WHEN** an agent downloads the dataset `hallmark`
- **THEN** the call fails, and the error gives the title of each dataset whose name or title holds the word, and it names each other dataset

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

### Requirement: The seed of the planner names the downloads

The planner SHALL hold no `download` tool. Its seed SHALL state if a step agent can download files, and when it can, the seed SHALL name each curated dataset.

#### Scenario: A host with downloads

- **GIVEN** a host that binds the port
- **WHEN** a planner starts
- **THEN** its seed names the sources that a step agent can download, and each curated dataset by its name

#### Scenario: A host with no downloads

- **GIVEN** a host that binds no port
- **WHEN** a planner starts
- **THEN** its seed says that no agent of the environment can download a file

### Requirement: The text for an agent names data by its content

A prompt and a skill MUST name reference data by what it is: the dataset, its key columns, its identifier space, its organism, and its build. They MUST NOT say that a dataset is installed, provisioned, or listed in an inventory, because reference data is a file of the project or a download. For a dataset that can be absent, the text MUST say what the agent delivers without it.

The prompt of the conversation agent MUST tell the agent to add missing data to the project with a tool that it holds, and to ask the person to add the data when it holds none. No prompt speaks of an input of an analysis that a person adds.

#### Scenario: A skill needs a dataset that the project does not hold

- **WHEN** a reviewer reads the text of a skill about a dataset, for example the training set of a taxonomy step
- **THEN** the text names the dataset and its contract, says what to deliver when the agent cannot get it, and names no inventory and no default install

#### Scenario: The person names data that is not there

- **WHEN** a reviewer reads the data section of the conversation prompt
- **THEN** it speaks of the files of the project, and it names no input of the analysis

### Requirement: A download keeps its reason

A call of `download` MUST give a `reason` of at most 300 characters, counted before the cleaning. The check of the input MUST refuse a reason that holds a character that a person does not see, other than a tab or a line break, and MUST tell the agent to write it again. The refused characters are the control, format, default-ignorable, private use, and noncharacter classes of Unicode, a lone surrogate, and the known blank signs and placeholders. A different disguise of a secret is a limit: a filter cannot list each one. It MUST clean each other reason: one line, and a marker in place of each secret that the rules of the shared memory or of the detail of a tool call find. It MUST refuse a reason with no text left after the cleaning. The row of each file of the call MUST hold the clean text. `file_stat`, `list_files`, and `workspace_search` MUST give the reason of a file under `/project/` when they give its source. A call that transfers nothing MUST leave the reason of the rows. A row with no reason MUST give none.

#### Scenario: An agent of another analysis asks why a file is there

- **GIVEN** a Series that analysis `A` downloaded with the reason `Validate the basal signature in an independent cohort`
- **WHEN** an agent of analysis `B` of the same project calls `file_stat` on a file of it
- **THEN** the result gives the accession and that reason

#### Scenario: The project has the source

- **GIVEN** a downloaded URL with its reason
- **WHEN** a second call gives the same URL with another reason
- **THEN** the call gives the existing path, and `file_stat` gives the first reason

#### Scenario: A reason with a credential

- **WHEN** a call gives a reason that holds an API key and a line break
- **THEN** the row holds one line, with a marker in place of the key

#### Scenario: A split key

- **WHEN** a call gives a reason that holds an API key with a space inside it
- **THEN** the row holds a marker in place of the key

#### Scenario: A hidden character

- **WHEN** a call gives a reason that holds a zero-width character, a bidi override, or a control character
- **THEN** the call fails and says to write the sentence again, no request goes out, and no person is asked

#### Scenario: A reason with no text

- **WHEN** a call gives a reason of spaces and line breaks
- **THEN** the call fails, no request goes out, and no person is asked

#### Scenario: A changed file

- **GIVEN** a downloaded file whose bytes a person changed
- **WHEN** an agent calls `file_stat` on it
- **THEN** the result gives no source and no reason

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
