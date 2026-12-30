# index-root-data-profile Specification

## Purpose
Defines the data profile of an index root: one profile for each index root, over the
staged files of that index root only, independent of the project and of the analysis
that attach the index root, kept current by the changes that a person makes through
the embedder, and readable by each agent whose view holds the index root.

## Requirements

### Requirement: One profile ledger row for each index root

The harness SHALL keep the data profile of an index root in one ledger row, keyed by `indexRootId` alone, with the states `pending`, `running`, `completed`, and `failed`, and with the stored result (see the `data-profile-init` capability). It is the only data profile: the harness SHALL keep no profile of an analysis. The profile SHALL NOT depend on a project or an analysis, and it SHALL link no two index roots. An index root that attaches to another project SHALL keep its profile, and the attach SHALL NOT trigger a profile.

#### Scenario: Two analyses read one profile

- **GIVEN** a project `P` with a completed profile of the index root `src1`, and the analyses `A` and `B` whose views hold `src1`
- **WHEN** an agent of `A` and an agent of `B` call `inspect_data_profile`
- **THEN** both read the profile of `src1`

#### Scenario: An index root that attaches to a second project reuses its profile

- **GIVEN** a completed profile of the index root `src1` of project `P`
- **WHEN** a person attaches `src1` to project `Q`, and an agent of an analysis of `Q` calls `inspect_data_profile`
- **THEN** it reads the same profile of `src1`, and no new profile of `src1` starts

### Requirement: The profile runs under an index root scope

The harness SHALL run the profile of an index root under a session of the `index_root` scope of that index root, with the sandbox of the profile of that index root. The scratch SHALL be deleted when the profile completes. An index root profile SHALL NOT wait for a person: a cause that needs a person SHALL fail the profile, and the next trigger SHALL start it again.

#### Scenario: The profile holds no analysis and no project

- **WHEN** the embedder triggers the profile of the index root `src1`
- **THEN** the run session has the scope `{ kind: "index_root", indexRootId: "src1" }`

#### Scenario: A profile that needs a person fails

- **GIVEN** a profile of `src1` whose sandbox spawn is refused for a cause that a person must repair
- **WHEN** the profile meets the refusal
- **THEN** the profile fails, and no paused row of a person waits for it

### Requirement: An index root with no staged files has an empty profile

A profile of an index root that never had a file SHALL complete with no result, and SHALL call no model. When the host lists no file of an index root that has items, the listing does not say that the files are gone, because a root that is not mounted looks the same. Thus the look SHALL ask the host about the key of each of its listed files. When the host calls each of them gone, the listed files and what the harness knows about them SHALL go as at each other look, and the profile SHALL be empty. When a listed file has no key, when the host does not call one of them gone, or when the host does not answer, the refresh SHALL fail with the kind `emptied`, the profile SHALL fail with a reason that a person can read, no model SHALL run, and no item, note, or stored result SHALL change. When a file is recorded while the host answers, the refresh SHALL fail in the same way, that file SHALL stay listed, and the next look SHALL erase the facts of the gone files. When the files are back, the profile SHALL cover them with the same notes. The removal of an index root SHALL delete its profile, its notes, and its items in each case.

#### Scenario: An index root that never had a file

- **WHEN** the embedder triggers the profile of `src1`, which has no file and no item
- **THEN** the profile of `src1` is completed and empty, and no model runs

#### Scenario: An index root that had files lists none

- **GIVEN** a completed profile of `src1` with notes
- **WHEN** the root of `src1` shows no file, and the embedder triggers the profile
- **THEN** the profile fails with a reason that says that the drive had files, and each note, item, and the stored result stay
- **AND** after the files are back, the next profile is completed with the same notes and no model call

#### Scenario: The last files of an index root are deleted for good

- **GIVEN** a completed profile of `src1` with notes on its files
- **WHEN** the root of `src1` shows no file, and the host calls the key of each listed file gone
- **THEN** the same look erases the notes and the listed files, and the profile of `src1` is completed and empty with no model call

#### Scenario: One of the last files can come back

- **GIVEN** the same profile of `src1`
- **WHEN** the root of `src1` shows no file, and the host calls the key of only one of two listed files gone
- **THEN** the refresh fails with the kind `emptied`, and each note, item, and the stored result stay

#### Scenario: The root of an index root is not there

- **GIVEN** a completed profile of `src1` with notes, and a root of `src1` that is not on the disk
- **WHEN** the embedder triggers the profile
- **THEN** the profile fails with a reason that says that the drive is not reachable, and each note, item, and the stored result stay

### Requirement: The profiler reads the profile of its own index root only

A session of an index root scope SHALL read the profile of its own index root only.

#### Scenario: The profiler reads the profile of its own index root only

- **GIVEN** a profile of `src1` that runs, and a completed profile of `src2`
- **WHEN** the profiler of `src1` calls `inspect_data_profile`
- **THEN** it gets the row of `src1` only

### Requirement: A reader keeps the profile of each index root apart within one bound

Each reader SHALL keep the profile of each index root apart, with its source id and its name. The step seed and the planner SHALL get the projection of the profiles within one bound, and SHALL name each index root past the bound by its id and its file count.

#### Scenario: A seed with many sources stays bounded

- **GIVEN** a view with more profiled index roots than the bound of the projection admits
- **WHEN** a step starts
- **THEN** its seed holds the projections within the bound, and names each other index root by its id and its file count

### Requirement: The deletion of an index root stops and removes its profile

`removeIndexRootProfiles` SHALL take the ids of at most 500 sources, and SHALL refuse more ids with `invalid` and remove nothing. It SHALL lock the rows of those index roots, and under the locks it SHALL cancel the workflow of each running profile. Then the transaction of the locks SHALL delete the rows of its pauses, and the rows of the index roots with one statement, which deletes their index rows by the foreign key. DBOS commits the cancel on its own, thus a delete that fails SHALL keep the rows, and they read as `failed`. After the transaction, the removal SHALL end the leases of the canceled workflows, and a failure of that SHALL go to the log. The embedder SHALL call it when it deletes index roots, and SHALL NOT call it for an index root that only leaves one project.

#### Scenario: A deleted source loses its profile

- **GIVEN** a profile of `src2` that runs, and no project that attaches `src2` after a person deletes it
- **WHEN** the embedder calls `removeIndexRootProfiles` for `src2`
- **THEN** the workflow of the profile is cancelled, the row of `src2` and its index rows are gone, and `inspect_data_profile` gives nothing of `src2`

#### Scenario: An index root that leaves one project keeps its profile

- **GIVEN** a completed profile of `src1`, which the projects `P` and `Q` attach
- **WHEN** a person removes `src1` from `P`
- **THEN** the row of `src1` stays, and an agent of an analysis of `Q` reads it

### Requirement: An index root profile runs with the identity of the background work of the embedder

The embedder SHALL pass to the trigger the credential of its own background work for the index root, and its run authorizer SHALL make the run session of the index root scope with an identity of that background work, not of a person.

#### Scenario: The run session of a profile names no person

- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the run session of the profile has the index root scope, and its identity names the background work of the embedder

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

### Requirement: The embedder selects the moment of the profile

The embedder SHALL call `refreshIndexRootFacts` after each stage that changed the files of an index root. The harness SHALL start no profile by itself, except the next attempt after a profile during which a trigger set the request flag. The embedder SHALL call `triggerIndexRootProfile` at a moment that it selects, for example at the end of the first scan of a folder, at the open of a chat, at a message of a person, or at a refresh. It MAY trigger with no change of a file, for example one time a day, because the harness decides if an attempt starts work. The trigger SHALL NOT hold an open or a reply. A stage alone SHALL trigger nothing, thus a folder that changes all the time does not start a profile for each change, and its change SHALL wait for the next moment that the embedder selects, also over a stop of the embedder.

#### Scenario: A stage alone starts no model

- **WHEN** a person uploads a file to `src1`, the embedder stages it and refreshes the facts, and triggers nothing
- **THEN** the facts of `src1` hold the file, and no profile workflow starts

#### Scenario: The embedder starts the profile before the first message

- **GIVEN** facts of `src1` with undescribed groups, and no message in the project
- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the profile of `src1` starts, and no reply waits for it

#### Scenario: A message with no change starts nothing

- **GIVEN** a completed profile of `src1`, and no change after it
- **WHEN** a person sends a message
- **THEN** the embedder triggers nothing, and no profile starts

#### Scenario: A change waits over a stop

- **GIVEN** a change of `src1` that the embedder staged before it stopped
- **WHEN** the embedder starts again, and a person opens a chat or sends a message
- **THEN** the profile of `src1` starts

### Requirement: The profile covers the files of its index root and asks no model about an output

The input set of an index root profile SHALL be the files that the host lists for that index root. The harness SHALL NOT ask a model about a file in the folder of an analysis that it knows: a folder whose name is the id of the analysis. Such a file SHALL have an item, and it SHALL NOT be in the menu, the facts, or the counts of the profile. The paths in the profile SHALL be canonical `/project/{indexRootId}/...` paths.

#### Scenario: A run output asks no model
- **GIVEN** a described drive `d1`, and an analysis `A` that writes into the folder `out/A` of `d1`
- **WHEN** a step of `A` stores 40 files there, and the embedder triggers the profile of `d1`
- **THEN** the 40 files have items of `d1`, the profile completes with no model call, and no item of the profile names one of them

#### Scenario: A drive with outputs only
- **WHEN** the embedder triggers the profile of a drive that holds only the outputs of known analyses
- **THEN** the profile is completed and empty

#### Scenario: The profile names the path that an agent reads

- **WHEN** the profiler records a member file of `src1`
- **THEN** its path starts with `/project/src1/`, and a read tool of each analysis whose view holds `src1` opens it

### Requirement: The accounting of a profile is visible

The stored result SHALL carry the count of the kept files, of the files of each group, of the unclassified files, and of the quarantined files, and `inspect_data_profile` SHALL give them. A large rest SHALL NOT start a profile by itself, because some files resist each description.

#### Scenario: A large rest does not loop

- **GIVEN** a completed profile with a large rest, and no change of the files
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it gets `state: "ready"` with the count of the rest, and no profile starts

### Requirement: No read starts or doubts a profile

A read of a profile SHALL report one state from the ledger row: an attempt that runs, or an attempt that failed, over an earlier result. A `running` row whose workflow ended or does not exist SHALL read as `failed`. It SHALL NOT compare the row with the current files, and it SHALL NOT start a profile, because only the embedder knows when the files changed.

#### Scenario: A completed row with files that it never covered

- **GIVEN** a completed profile, and a file that the embedder added after it with no trigger
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it gets `state: "ready"`, and no profile starts

### Requirement: The result records the files that it covered

The stored result SHALL carry `inputSignature`, the count and one digest of the kept files with their versions, and `profiledAt`, the ISO 8601 time of the completion. The signature SHALL hold a file that the listing did not reach, with the version of its item. The digest SHALL NOT depend on the order of the listing, and a quarantined file SHALL NOT change it. The signature of the result is a record for a person who asks what a profile covered. No code compares it, because a refresh of the facts writes it with no model.

#### Scenario: Junk does not change the signature

- **GIVEN** two listings of one index root that differ only by a temporary file of a download
- **WHEN** the harness computes the signature of each
- **THEN** the two signatures are equal

### Requirement: A pause of a profile is an outage only

A model request of the profiler that fails for an outage SHALL pause the profile in `retrying`, its row SHALL stay `running`, and the timer SHALL send the request again. A transient refusal at the start of its machine SHALL make that start wait in `retrying`, with the row of the profile `running`. Each other cause of a pause SHALL fail the profile with the reason, and no pause row SHALL wait for a person. Each other refused spawn SHALL reach the agent as the error of its call, and it SHALL NOT end the profile.

#### Scenario: An outage of the model

- **GIVEN** a profile whose model request fails with an outage
- **WHEN** the timer ends the wait
- **THEN** the body sends the request again, and the row stayed `running`

#### Scenario: A refused sandbox does not end the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: false`
- **WHEN** the profiler agent calls `acquire_sandbox`, and then submits a profile from the files that the host read
- **THEN** the call gives the reason of the host, and the profile completes

### Requirement: The body passes a cancel through

The body SHALL pass the cancel of its workflow through its failure path. It SHALL NOT write the ledger row for the cancel. It SHALL revoke the run authorization and release its lease on its way out, because only the body holds the run session.

#### Scenario: A removal cancels a profile

- **GIVEN** a profile of `src1` that runs
- **WHEN** the embedder calls `removeIndexRootProfiles` for `src1`
- **THEN** the body revokes its run authorization with the reason `data-profile-stopped`, and it writes no ledger row

### Requirement: Each reader reads the profiles of the index roots of its view

The planner, the step seed, the run agent, and `inspect_data_profile` SHALL read the profiles of the index roots of the view of the session with one statement, only when the view holds its project part. They SHALL give nothing of an index root outside the view, also when an agent names that index root. When no index root of the view has a result, a reader SHALL say what the rows state: a first profile that runs, a failed profile with its reason, or no profile.

#### Scenario: The planner plans with the index root profile

- **GIVEN** a new analysis in a project with a completed profile of `src1` in its view
- **WHEN** the planner starts
- **THEN** it reads the profile of `src1`

#### Scenario: An index root of another project does not reach the agent through the profile

- **GIVEN** completed profiles of `src1` of project `P` and `src2` of project `Q`, and a view of analysis `A` of `P` that names only `src1`
- **WHEN** an agent of `A` calls `inspect_data_profile`, also with `scope: "items"` and `indexRootId: "src2"`
- **THEN** the result holds nothing of `src2`

#### Scenario: A person without project read gets no index root profile

- **GIVEN** a view that holds no project part
- **WHEN** the agent calls `inspect_data_profile`
- **THEN** the tool gives no content of an index root profile

#### Scenario: A first profile runs

- **GIVEN** a view whose one index root has a first profile that runs
- **WHEN** the planner starts
- **THEN** its data context says that the profile still runs, and it gives no fact of the files

### Requirement: The start of a profile is one transaction

A trigger SHALL authorize the profile, and SHALL make sure that the view of the index root scope holds the index root, before it changes a row. A refusal of either SHALL change nothing. Then one transaction SHALL lock the row of the index root. When a profile runs, the transaction SHALL set the request flag, and the trigger SHALL give `requested`. Else it SHALL claim the row and enqueue the workflow, and the trigger SHALL give `started`. No observer SHALL see a claimed row with no workflow. The trigger SHALL list no file. A trigger that did not start a profile SHALL revoke its authorization.

#### Scenario: Eight triggers at one time

- **GIVEN** an index root whose profile does not run
- **WHEN** 8 triggers of it run at the same time
- **THEN** one gives `started` and the others give `requested`, one workflow runs, and one more attempt runs after it

#### Scenario: A host dies directly after the commit

- **GIVEN** a host that gets SIGKILL directly after the commit of a start
- **WHEN** a host starts again
- **THEN** the profile runs to its end, with no repair and no second trigger

#### Scenario: A refused authorization

- **GIVEN** a `RunAuthorizer` whose `authorize` gives an `err`
- **WHEN** the embedder triggers a profile
- **THEN** the trigger gives the refusal of the host, no row changes, and no workflow starts

#### Scenario: The commit gives no answer

- **GIVEN** a start whose connection fails during the commit
- **WHEN** the server completed the commit
- **THEN** the trigger gives `started`, and it does not revoke the authorization

### Requirement: The end of a profile is one transaction

The end of a profile SHALL change the row only when the row is `running` under the workflow of that profile. One transaction SHALL write the result or the failure. The notes of the profile and the group of each file SHALL be in the transaction of the result, thus a reader gets the words of one profile with the rights of that same profile. No request to a model or to the embedding provider SHALL run inside the transaction. When the request flag is set, the same transaction SHALL clear it, set the row to `running` for the next attempt, and enqueue that attempt with the run session and the priority of this one. Otherwise the profile SHALL revoke its run session. The id of the next attempt SHALL be a function of the id of the attempt before it, thus an end that runs again after a crash starts no second attempt.

#### Scenario: An upload during a profile gives one more attempt

- **GIVEN** a profile of `src1` that runs
- **WHEN** a person uploads two files to `src1`, the embedder triggers the profile, and the profile then completes
- **THEN** one more attempt of the profile of `src1` starts, and its input set holds both files

#### Scenario: A trigger at the time of the end

- **WHEN** a trigger of `src1` and the end of its profile run at the same time
- **THEN** the trigger sets the flag before the end and the end starts the next attempt, or the trigger starts a new profile after the end

#### Scenario: A crash after the commit of the end

- **GIVEN** a profile with a set flag, whose host stops after the commit of the end and before DBOS records the step
- **WHEN** the workflow recovers
- **THEN** one next attempt exists, and its run session is not revoked

#### Scenario: The store refuses the notes of a profile

- **GIVEN** a completed profile of `src1`, and a next profile with new words
- **WHEN** the store refuses the notes of the next profile at its end
- **THEN** the profile is `failed`, and the result, the notes, and the group of each file are those of the earlier profile

#### Scenario: A reader at each moment of a profile

- **GIVEN** an open index root with a file that a protected index root of the view lists too
- **WHEN** a profile gives the group of the file new words, and a person reads the profile and searches at any moment
- **THEN** the person gets no words of the group, neither the earlier nor the new ones

#### Scenario: A profile that lost its row

- **GIVEN** a profile whose row a removal deleted
- **WHEN** the profile ends
- **THEN** it writes no row, starts no attempt, and revokes its run session

### Requirement: A dead workflow does not hold its index root

A start that finds a `running` row SHALL read the state of the workflow that the row names, in its transaction. When that workflow ended or does not exist, the start SHALL claim the row, and it SHALL revoke the run session that the input of the dead workflow holds. Each read of the ledger SHALL give such a row the status `failed`, with a reason that says that the workflow ended. A write of the facts of the index root SHALL NOT wait for such a row, and the row SHALL keep the dead workflow, thus the next start revokes its run session. A completion of an index root with no file SHALL revoke that session itself, because no start may follow. A start or a completion that cannot read that session SHALL give `store_failed` and SHALL keep the row. The harness SHALL need no repair at a boot.

#### Scenario: A trigger after DBOS gave a profile up

- **GIVEN** a `running` row of `src1` whose workflow has the status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the trigger gives `started`, a new profile runs, and the run session of the dead profile is revoked

#### Scenario: A facts write before the next trigger

- **GIVEN** a `running` row of `src1` whose workflow ended, and a facts write of `src1` after it
- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the run session of the dead profile is revoked

#### Scenario: A read of a dead profile

- **GIVEN** a `running` row of `src1` with an earlier result, whose workflow has the status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** a host or an agent reads the profile of `src1`
- **THEN** it reads `failed` with the earlier result, and no row changes

#### Scenario: A read at the time of the end

- **GIVEN** a profile of `src1` that writes its end
- **WHEN** a host reads the profile of `src1` again and again until its workflow ended
- **THEN** it reads `running` and then `completed`, and never `failed`

#### Scenario: A read of many index roots

- **WHEN** a host reads the profiles of 100 index roots
- **THEN** the harness sends one statement

#### Scenario: A read of a profile that waits in the queue

- **GIVEN** a `running` row of `src1` whose workflow waits in the queue
- **WHEN** a host reads the profile of `src1`
- **THEN** it reads `running`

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

### Requirement: A removal revokes each profile that it cancels

`removeIndexRootProfiles` SHALL revoke the run session of each workflow that it cancels, from the input of that workflow, because a workflow that waits in the queue runs no code after a cancel. A failed revoke SHALL go to the log, and it SHALL NOT stop the removal. The removal SHALL cancel the workflows and delete the rows under the locks of the rows, thus no next attempt escapes it. A failed cancel, or a failed read of the run sessions, SHALL keep the rows, and the removal SHALL give `store_failed`. After the cancel, the removal SHALL revoke the run sessions and end the leases, also when its commit gives no answer.

#### Scenario: A profile that waits in the queue

- **GIVEN** a profile of `src2` that waits in the queue
- **WHEN** the embedder calls `removeIndexRootProfiles` for `src2`
- **THEN** its workflow is canceled, its run session is revoked, and its row is gone

#### Scenario: A removal at the time of an end with a next attempt

- **GIVEN** a profile of `src2` with a set request flag
- **WHEN** its end and a removal of `src2` run at the same time
- **THEN** the row of `src2` is gone, and no attempt of `src2` stays active

#### Scenario: A cancel fails

- **GIVEN** a profile of `src2` that runs, and a cancel that fails
- **WHEN** the embedder calls `removeIndexRootProfiles` for `src2` two times, and the second cancel succeeds
- **THEN** the first call gives `store_failed` and keeps the row, and the second call cancels the workflow and deletes the row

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

### Requirement: A success rests only while its items are there

An attempt that finds the digest of a successful attempt SHALL run when a described item is newer than the listing of that attempt, because the note of the earlier item went with it. A new output of a known analysis is no described item. A write of the facts over other files and an empty completion SHALL clear the last attempt.

#### Scenario: A file that went and came back

- **GIVEN** a completed profile with a note on `a.csv`, and a refresh of the facts while `a.csv` was gone
- **WHEN** `a.csv` is back with the same version, and the host triggers the profile
- **THEN** the profile runs, and the agent gets `a.csv` as a new file

#### Scenario: A file that is back after a failed attempt

- **GIVEN** a completed profile with a note on `a.csv`, and an attempt that failed for a refused credential while `a.csv` was gone
- **WHEN** `a.csv` is back with the same version, and the host triggers the profile
- **THEN** the profile runs, and `a.csv` has its note again

#### Scenario: A refresh with an old listing beside a profile

- **GIVEN** a profile of `d1` that runs, and a refresh whose listing does not hold `a.csv`
- **WHEN** the refresh deletes the item of `a.csv` before or after the profile writes its notes, `a.csv` is there with the same version, and the host triggers the profile again
- **THEN** the profile runs, and `a.csv` has its note and its embedding again, and the next trigger with no change starts no work

#### Scenario: A profile that began before the update

- **GIVEN** a profile whose recorded listing holds no time, because an earlier release wrote it
- **WHEN** the new release continues the profile, and its work succeeds
- **THEN** the profile ends as `completed`, and the row holds no last attempt

#### Scenario: A new output of a known analysis

- **GIVEN** a completed profile of `d1`, and a new file in the folder of a known analysis of `d1`
- **WHEN** the host triggers `d1`
- **THEN** the file has an item, and the profile starts no work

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

### Requirement: Only a note with a new text or a failed embedding is embedded

The store SHALL keep a digest of the embedded text of each note of a profile. A write of the notes SHALL send a text to the embedding provider only when the note has no embedding of the same text. Each other note SHALL keep its embedding. The digest SHALL change with the dimensions of the provider.

#### Scenario: One file changes

- **GIVEN** a completed profile with a note on a group and a note on `meta/sheet.csv`
- **WHEN** a column of `meta/sheet.csv` changes, and the profile runs
- **THEN** the embedding provider gets the texts that changed, and not the text of the group

### Requirement: A failed embedding of a completed profile is repaired at the next attempt

When a note of a completed profile has no embedding because its request failed, the attempt SHALL NOT count as a success. A note that the store refuses, for example for a file with no item, SHALL NOT count. The profile SHALL be `completed`. The next attempt SHALL embed the failed notes only, with no model call, also when the agent described no file.

#### Scenario: The embedding provider refused one note

- **GIVEN** a completed profile of three notes, and one of them has no embedding
- **WHEN** the host triggers the profile with no change of the files
- **THEN** the embedding provider gets one text, no model call occurs, and the next trigger with no change embeds nothing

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

### Requirement: A replay keeps each stored item that still resolves

The stored items SHALL name their members by scanner template, by the position and the values of a slot, or by path, never by an id of one scan. A variation that shows in a file name SHALL be stored the same way. The target of one file or one dataset SHALL also hold the key of the file, or null.

The profile workflow and the refresh of the facts SHALL replay the stored items against a fresh scan with one rule, before an agent starts. A target of one file SHALL resolve by its key first, then by its path. A path SHALL NOT resolve when the file there has another key. A new path SHALL also apply to the places of the variations and to the groups that name the file by path. A kept file with words of a profile on its key SHALL need no new words, also when it came from another drive. The words of a step SHALL NOT go into a stored profile.

A stored item, or a place of a variation, that does not resolve SHALL go alone. Its files that are still there SHALL be new files. When the replay covers each kept file, the profile SHALL complete with no sandbox and no model. The notes and the overview stay as they are, and the values of each variation are computed again. When files remain, the agent SHALL get the stored items that resolve, only the new files, and the old words of each group that did not resolve as a hint.

A file of an item with no note is not covered: the agent gets it as a new file. The rest of an earlier profile SHALL be stored by path up to a bound. A stored file of the rest is not new: it goes into the rest again. A file of the rest past the bound counts as new.

#### Scenario: Template-matching files absorb deterministically

- **GIVEN** a completed profile whose group covers a per-sample template
- **WHEN** files for additional samples that match that template are staged
- **THEN** the replay adds them to the group, computes the counts and the signature again, and completes without a model call

#### Scenario: A new member keeps the notes of its group

- **GIVEN** a group with a note, and one of its files with its own note
- **WHEN** a new file joins the group
- **THEN** the note of the group and the note of the file stay

#### Scenario: An unchanged tree costs no model call, residue included

- **GIVEN** a completed profile that left some files in the rest, within its bound
- **WHEN** the profile runs again over the same tree
- **THEN** it completes without a model call, and the same files are in the rest

#### Scenario: A variation keeps its slot after a scan that reorders the sets

- **GIVEN** a completed profile whose variation shows in a slot of one set
- **WHEN** files are staged that make another set come first
- **THEN** the variation names the same slot of the same template, with values of the new scan

#### Scenario: Novel structure wakes the agent over the delta

- **GIVEN** a completed profile and new files that match no stored item
- **WHEN** the profile runs again
- **THEN** the agent gets the stored notes and the new files, and it does not write the stored notes again from nothing

#### Scenario: One described file gets a new name

- **GIVEN** a profile with a note on `meta/samples.csv`, whose column shows a variation
- **WHEN** the file gets the name `meta/design.csv`, and the profile runs
- **THEN** it starts no sandbox and asks no model, and the note and the variation name `meta/design.csv`

#### Scenario: One described file goes away

- **GIVEN** a profile with a note on `meta/samples.csv` and a note on a group
- **WHEN** a person deletes `meta/samples.csv`, and the profile runs
- **THEN** it starts no sandbox and asks no model, and the note of the group stays

#### Scenario: Another file comes to an old path

- **GIVEN** a profile with a note on `meta/samples.csv`
- **WHEN** the file moves to `old/samples.csv`, another file comes to `meta/samples.csv`, and the profile runs
- **THEN** the agent gets only `meta/samples.csv` as a new file, and the note is on `old/samples.csv`

#### Scenario: A described file comes from another drive

- **GIVEN** the profiles of `src1` and `src2`, and a note on a file of `src1`
- **WHEN** the file moves to `src2`, and the profile of `src2` runs
- **THEN** it starts no sandbox and asks no model, and the file of `src2` has the note

#### Scenario: The folder of a group gets a new name

- **GIVEN** a profile with a group over `raw/` and a note on `meta/samples.csv`
- **WHEN** the folder gets the name `2026`, and the profile runs
- **THEN** the agent gets the note on `meta/samples.csv`, the files below `2026` as new files, and the old words of the group as a hint

### Requirement: A profile replaces the words that a profile wrote on the files of its drive

A profile SHALL ask the host to make the keys of the files that its notes name, before it writes them. At its end it SHALL delete the words that a profile wrote on a key that its drive lists, outside of the folders of the known analyses, and that it did not write now. It SHALL NOT delete the words of a step, nor the words of a file that its drive does not list. A file with no key SHALL keep its words in the stored profile only, and the log SHALL name it.

#### Scenario: A file that is in another drive now

- **GIVEN** a file with words from the profile of `src1`, which moved to `src2`
- **WHEN** the profile of `src1` runs again
- **THEN** the words stay

#### Scenario: A busy file

- **GIVEN** a profile with notes on two files, and a host that always gives `busy` for the second one
- **WHEN** the profile ends
- **THEN** it is completed, the first file has its words, the log names the second one, and the next attempt after the wait tries again

### Requirement: A stored profile gives no words about a protected file

Each reader of the stored profiles SHALL ask the rule of the project-file-index spec with the index roots of its view: the planner, the step seed, the run agent, `inspect_data_profile`, and a host. A shut item SHALL keep its path or its pattern and its counts, and it SHALL have no note and no columns. A shut group SHALL have its pattern in place of its name, because an agent gave the name. The overview SHALL be absent when a protected index root of the view lists any file of the index root.

The answer SHALL say why: `withheld` with the value `protected_files`, for the overview and for each shut item. An item whose file no open index root of the view lists any more, and no protected one, SHALL be shut with the value `not_listed`. A described file with no key SHALL count as listed only while its index root lists its path, or a file below it. An agent SHALL read one sentence with that reason in the place of the summary. With `withheld`, the reason of a failed profile SHALL be a fixed text, because it can hold words about the files. A row that gives no result and no failure SHALL have no `withheld`.

#### Scenario: The profile of a protected drive

- **GIVEN** a completed profile of the protected index root `src1`
- **WHEN** the planner starts, and an agent calls `inspect_data_profile` for the overview and for the items
- **THEN** each one gets the paths and the counts, no note, no column, and no summary, and the reason `protected_files`

#### Scenario: An open drive with one file of a protected drive

- **GIVEN** the open index root `src1` with a described file, a group, and a summary, and a protected index root that lists the key of the described file
- **WHEN** an agent reads the profile of `src1`
- **THEN** the file has no note, the group keeps its note, and the summary is absent with the reason `protected_files`

#### Scenario: A failed profile

- **GIVEN** a failed profile of an index root with a protected file, whose reason names a file
- **WHEN** a host or an agent reads its state
- **THEN** it gets the state `failed` with a fixed text

#### Scenario: A described file that is gone

- **GIVEN** a view with no protected index root, and a stored profile with a note on a file that no index root lists any more
- **WHEN** an agent reads the items before the next profile
- **THEN** the item has its path, no note, and the reason `not_listed`, and the summary is there

#### Scenario: A described file with no key that left its drive

- **GIVEN** a stored profile of an open index root with a note on a file with no key
- **WHEN** the index root does not list the path any more
- **THEN** the item has no note

#### Scenario: No protected drive

- **WHEN** a reader reads the profile of an open index root that shares no file with a protected one
- **THEN** the answer has no `withheld`, and each word is there

### Requirement: The words of a drive are written again after a file leaves into a protected drive

When a protected index root of a view lists a file that left an open index root since the words of the open one were written, a reader of that view SHALL NOT get the overview, the reason of a failure, the words of the group of the file, and the variations of the open index root, in a stored profile and in a search. This SHALL begin with the look that sees the file go and the look that lists it in the protected index root, in each order. It SHALL hold through each refresh, each profile with no model, and each failed profile, until a profile wrote these words again with a model. It SHALL hold for each file that these words can speak about, also for a file in the folder of an analysis. A saved output that was only in the folder of its analysis is no such file, because no profile describes it.

The words of an open index root SHALL wait for a rewrite while an index root that its host protects lists such a file. While they wait, a trigger SHALL run a profile also with no change of the files, and the profile SHALL ask the model. The model SHALL NOT get the old words that wait. The other notes SHALL stay. One profile SHALL write the words again for all the files that left before its start. The move of a file between two open index roots SHALL start no sandbox and ask no model.

#### Scenario: From an open drive to a protected drive

- **GIVEN** the open index root `src1` with a summary, a variation, the group `reads`, and the group `tables`, and the protected index root `src2`
- **WHEN** a file of `reads` moves to `src2`, and a look at each one runs, in each order
- **THEN** a reader gets no summary, no variation, and no words of `reads` of `src1`, and it gets the words of `tables`

#### Scenario: A refresh does not open the words

- **GIVEN** the words of `src1` that wait for a rewrite
- **WHEN** the facts of `src1` are refreshed, also more than one time
- **THEN** the words are still shut, and the host learns that `src1` needs a profile

#### Scenario: The new profile opens them

- **GIVEN** the words of `src1` that wait for a rewrite
- **WHEN** the host triggers `src1` with no other change, and the profile completes
- **THEN** the model got no old summary and no old words of `reads`, each reader gets the new words, and the note of `tables` is the old one

#### Scenario: Many files move at once

- **GIVEN** 1,000 files of two groups of `src1` that move to `src2` at once
- **WHEN** the looks run, and the host triggers `src1` two times
- **THEN** one profile asked the model, and the second trigger starts no work

#### Scenario: The new profile fails

- **WHEN** the profile that writes the words again fails
- **THEN** the words stay shut, and the next attempt after the wait writes them

#### Scenario: A move between two open drives

- **WHEN** a described file moves from `src1` to the open index root `src3`, and the profiles of the two run
- **THEN** no sandbox starts, no model is asked, and the summary of `src1` stays

#### Scenario: The other drive becomes protected later

- **GIVEN** a file that moved from `src1` to the open index root `src3`
- **WHEN** the host protects `src3`
- **THEN** a reader gets no summary of `src1` from that time, and the words wait after the next look at `src3`

#### Scenario: The last file leaves

- **GIVEN** the open index root `src1` with a summary
- **WHEN** each of its files moves to the protected index root `src2`, and the profile of `src1` completes with no file to describe
- **THEN** `src1` has no result, no words of it wait, and the host learns that it needs no profile

### Requirement: A look at a protected index root names the index roots whose words wait

After each look at an index root that its host protects, the harness MUST give the host the open index roots that a file left for this one, and whose words no attempt claimed. The host starts their profiles. It MUST give them also when the attempt of the protected index root has nothing to do. It MUST NOT call the host with no index root. A failure of the host MUST be logged and MUST NOT fail the look, and the next look MUST name them again.

#### Scenario: A file that moves into a protected index root
- **GIVEN** a described file of the open index root `src1`
- **WHEN** it moves to the protected index root `src2`, and the look at `src1` comes before the look at `src2`
- **THEN** the look at `src2` names `src1` to the host

#### Scenario: The other order
- **GIVEN** the same move
- **WHEN** the look at `src2` comes first
- **THEN** the attempt of `src1` finds its waiting words itself

#### Scenario: Words that an attempt claimed
- **GIVEN** waiting words of `src1` that an attempt claimed
- **WHEN** a look at `src2` runs again
- **THEN** it does not name `src1`
