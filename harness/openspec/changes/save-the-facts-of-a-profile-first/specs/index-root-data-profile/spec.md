## MODIFIED Requirements

### Requirement: The facts of an index root need no model and no sandbox

The harness SHALL give `refreshIndexRootFacts` for an index root. It SHALL list the files of the index root through the port of the host, write their items, detect their groups, and read the headers that the host can read, each within a fixed bound. It SHALL NOT call a model, compute an embedding, or start a sandbox. It SHALL write the result as the profile of the index root: each item of the prior profile that has a note and that still matches SHALL keep its note, and each other item SHALL have its facts and no note. A profile that no model wrote yet SHALL have no overview. It SHALL also write the columns and the group of each listed file for the search. It SHALL delete no words that an agent wrote. It SHALL read the header of a described file again, because a file can change in place. It SHALL write only when the row is still the one that it read before the scan: it SHALL NOT change a `running` row whose workflow runs or waits, or a row that another write changed during the refresh, also when that write gave no result or a failure. Of two refreshes that save at one time, the one whose save began last SHALL write its result and each of its rows, and the other SHALL change no result. It SHALL NOT make the row of an index root, and it SHALL give `absent` for an index root with no row, also when a removal deletes the row during the refresh. It SHALL write whether the drive is protected in each call, before the listing. When the digest of the files is the one of the saved facts, and no described file is newer than them, it SHALL end after the listing. A file that went and came back SHALL count as newer only until its facts are saved, unless a file of the drive has no description. A place of the overview whose file is away SHALL stay, with no value of its cells. A reader SHALL show an item with no note with its facts and SHALL say that it has no description yet.

#### Scenario: The first facts of a folder

- **GIVEN** an index root with a row, the file `counts.csv`, and no profile
- **WHEN** the embedder calls `refreshIndexRootFacts`
- **THEN** `inspect_data_profile` gives an item with the path, the size, the format, and the columns of `counts.csv`, with no note, and no model call and no sandbox ran

#### Scenario: A new file updates the facts at once

- **GIVEN** a described profile with the group `raw/{sample}.fastq`, and a new file `meta.csv`
- **WHEN** the embedder stages `meta.csv` and calls `refreshIndexRootFacts`
- **THEN** the group `raw/{sample}.fastq` keeps its description, and `meta.csv` is an item with no note

#### Scenario: A profile that runs keeps its row

- **GIVEN** a `running` profile
- **WHEN** the embedder calls `refreshIndexRootFacts`
- **THEN** the call changes nothing

#### Scenario: A profile that ends during the refresh keeps its row

- **GIVEN** a refresh that read the row of an index root and scans its files
- **WHEN** a profile of that index root ends before the refresh writes, with a result, with no file, or with a failure
- **THEN** the refresh changes nothing

#### Scenario: A search finds a column before a model ran

- **GIVEN** an index root with a row, the file `counts.csv` with the column `dose`, and no profile
- **WHEN** the embedder refreshes the facts, and a person searches for `dose`
- **THEN** the search gives `counts.csv`, and no embedding was computed

#### Scenario: A removed drive stays removed

- **GIVEN** an index root whose profile row a removal deleted
- **WHEN** the embedder calls `refreshIndexRootFacts`
- **THEN** the call gives `absent`, and there is no row

#### Scenario: No file changed

- **GIVEN** an index root whose saved facts cover its files
- **WHEN** the embedder calls `refreshIndexRootFacts` again
- **THEN** the call reads no file and writes no result

#### Scenario: Two refreshes at one time

- **GIVEN** two refreshes of one index root that read the same row, with different listings
- **WHEN** both save
- **THEN** the result and the groups of the search are of one of them

#### Scenario: A removal during the refresh

- **GIVEN** a refresh that reads the files of an index root
- **WHEN** a removal deletes the row
- **THEN** the call gives `absent`, and there is no row

#### Scenario: A file that is away for one listing

- **GIVEN** a described profile where the column `dose` of `meta.csv` varies
- **WHEN** a refresh lists the drive with no `meta.csv`
- **THEN** the overview still names `dose` and `meta.csv`, and it gives no value of the column

#### Scenario: The facts of a protected drive

- **GIVEN** a protected index root with `counts.csv`
- **WHEN** the embedder refreshes its facts, and an agent searches for `dose`
- **THEN** the search gives no column and no group of `counts.csv`

### Requirement: The host limits the profiles that run at one time

The profiles SHALL run in a queue of their own. The host SHALL be able to give the count of profiles that run at one time on one server, and the default SHALL be 4. On each server, one organization SHALL have at most one profile that runs. No limit SHALL count over the servers. Each runtime SHALL write the value of its host. A trigger SHALL be able to give a priority, and of the profiles of one organization the lowest number SHALL start first. A next attempt SHALL keep the priority and the organization of the attempt before it. A profile that waited in the queue of an earlier release SHALL run. A profile that waits in the queue SHALL have the status `running`, and its start time SHALL be the time when its body starts.

#### Scenario: Six profiles with a limit of 4

- **GIVEN** one server with a limit of 4, and 6 triggers of index roots of different organizations
- **WHEN** the profiles start
- **THEN** 4 run at one time, and the other 2 start when a profile ends

#### Scenario: One organization with many drives

- **GIVEN** two servers with a limit of 4, 6 triggers of one organization, and one trigger of another one
- **WHEN** the profiles start
- **THEN** each server runs at most one profile of the first organization, and the profile of the other one runs beside them

#### Scenario: A lower number goes first

- **GIVEN** a running profile of an organization, and two of its profiles that wait with the priorities 5 and 1
- **WHEN** the running profile ends
- **THEN** the profile with the priority 1 starts

#### Scenario: A profile that waits at the update

- **GIVEN** a profile that an earlier release put into its queue
- **WHEN** the new release starts
- **THEN** the profile runs

### Requirement: An attempt with no change of the files starts no work

The row of an index root SHALL hold its last attempt: the digest of the files, the count of the failures in a row, the time of its listing, and the error. After the listing, an attempt that finds the digest of a successful attempt SHALL end with no scan, no model call, and no embedding. The result, the notes, and the status `completed` SHALL stay. This also holds for a profile with no note. The digest of the last attempt SHALL decide this, and not the one of the saved facts, thus new facts alone never count as an attempt. This also holds after a failed attempt: the status SHALL stay `failed` with the earlier error, and no number of days SHALL start a model. Words that start to wait for a rewrite SHALL count as a change one time: an attempt SHALL claim them, and words that an attempt claimed SHALL start no other one. An attempt that a restart continues SHALL still see its own claims. An attempt that finds another digest SHALL run.

#### Scenario: Two days with no change

- **GIVEN** a completed profile of the drive `d1` with notes
- **WHEN** the host triggers `d1` on two days, and no file changed
- **THEN** no model call and no embedding occurs, and the result and the notes stay

#### Scenario: A completed profile with no note

- **GIVEN** a completed profile of `d1` whose agent described no file
- **WHEN** the host triggers `d1`, and no file changed
- **THEN** no model call occurs, and the profile is `completed`

#### Scenario: A drive that always fails

- **GIVEN** a drive whose profiler reported a problem
- **WHEN** the host triggers it each day for 10 days, and no file changes
- **THEN** no model call occurs, the row shows the error on each day, and its facts are there

#### Scenario: A changed file after a failure

- **GIVEN** a drive whose last attempt failed
- **WHEN** a file changes, and the host triggers the drive
- **THEN** the model runs

#### Scenario: Words that start to wait after a failure

- **GIVEN** a drive whose last attempt failed, and a file that moves from it into a protected drive
- **WHEN** the host triggers the drive two times, and each attempt fails
- **THEN** the model runs one time

### Requirement: The place where a listing stops is no change of the files

The digest of an attempt SHALL cover each described file of the index root. A file that the listing did not reach SHALL be in it with the version of its item. Thus a listing that stops at another place SHALL NOT change the digest.

#### Scenario: A drive past the ceiling of the listing

- **GIVEN** a drive whose last attempt failed, and a known analysis that writes new outputs into it
- **WHEN** the next listing stops at its ceiling after another file, and the host triggers the drive or refreshes its facts
- **THEN** no model call occurs, and the profile stays `failed`

### Requirement: A failure that a person or time repairs does not count

A refused credential, also one of the host, and a stop of the billing SHALL NOT count against the files. An outage of the provider SHALL NOT count when no model call of the attempt finished, and it SHALL count when one finished, because the attempt cost money. A failure before the first model request SHALL NOT count. Each other failure SHALL count. A failure that does not count SHALL NOT change the last attempt of the row, and it SHALL give back the words that it claimed, thus the next trigger runs with no change.

#### Scenario: A person gives a new key

- **GIVEN** a profile that failed because the provider refused the credential
- **WHEN** a person gives a new credential, and the embedder triggers the profile
- **THEN** the profile runs at once

#### Scenario: An outage before the first answer

- **GIVEN** a profile that failed for an outage, and no model call of it finished
- **WHEN** the host triggers the profile again
- **THEN** the profile runs at once

#### Scenario: An outage after a paid answer

- **GIVEN** a profile that failed for an outage after one model call finished
- **WHEN** the host triggers the profile the next hour, and no file changed
- **THEN** no model call occurs, and the profile is `failed` with the earlier error

### Requirement: A failed embedding of a completed profile is repaired at the next attempt

When a note of a completed profile has no embedding because its request failed, or when the notes did not land, the attempt SHALL NOT count as a success. A note that the store refuses, for example for a file with no item, SHALL NOT count. The profile SHALL be `completed`. The next attempt SHALL embed the failed notes only, with no model call, also when the agent described no file.

#### Scenario: The embedding provider refused one note

- **GIVEN** a completed profile of three notes, and one of them has no embedding
- **WHEN** the host triggers the profile with no change of the files
- **THEN** the embedding provider gets one text, no model call occurs, and the next trigger with no change embeds nothing

## RENAMED Requirements

- FROM: `### Requirement: A failure that a person or time repairs starts no wait`
- TO: `### Requirement: A failure that a person or time repairs does not count`
- FROM: `### Requirement: A failed embedding of a completed profile is repaired after the wait`
- TO: `### Requirement: A failed embedding of a completed profile is repaired at the next attempt`

## REMOVED Requirements

### Requirement: A failed profile waits before it runs again

**Reason**: No number of days starts a model over files that did not change.
**Migration**: None. A changed file starts the next attempt, as "An attempt with no change of the files starts no work" says.

## ADDED Requirements

### Requirement: A profile saves the facts of its files before it asks a model

A profile SHALL save the facts of its files, with their columns and groups for the search, before its first model request, in the same form as `refreshIndexRootFacts`. Its row SHALL stay `running`. A failed or stopped model SHALL leave the facts.

#### Scenario: A person looks while the model runs

- **GIVEN** a new drive with `counts.csv`, and a profile whose model did not answer yet
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it gets `counts.csv` with its columns, and the text says that the descriptions come at the end of the profile

#### Scenario: The model fails on a new drive

- **GIVEN** a new drive whose profiler fails
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it gets the facts of each file, and the reason of the failure

### Requirement: The facts of a profile lose no words

No save of the facts SHALL lose words of an agent. Each item that still matches SHALL keep its note. A described group that matches no file SHALL reach the agent of the next attempt as a hint, also after a failed attempt. The attempt SHALL read a bounded count of such groups, the newest first.

#### Scenario: A renamed folder and a failed model

- **GIVEN** a described group `raw/{sample}.fastq`, and its folder gets the name `reads`
- **WHEN** one attempt fails, and then a file changes and the next attempt runs
- **THEN** the agent of the next attempt gets the description of the group `raw/{sample}.fastq` as a hint

### Requirement: A profile continues over an update and a stop

A profile whose model began in a release that did not save the facts first SHALL end after the update, with no such save. After a stop during its reads, a profile SHALL NOT read the header of a Parquet file in the host again, also not for the facts and for its notes.

#### Scenario: An update while the model runs

- **GIVEN** a profile of an earlier release whose model did not answer yet
- **WHEN** the new release starts and continues it
- **THEN** the model gets the same first message, and the profile ends
