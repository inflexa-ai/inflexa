# Spec Delta

## ADDED Requirements

### Requirement: An attempt with no change of the files starts no work

The row of an index root SHALL hold its last attempt: the digest of the files, the count of the failures in a row, the time of its listing, and the error. After the listing, an attempt that finds the digest of a successful attempt SHALL end with no scan, no model call, and no embedding. The result, the notes, and the status `completed` SHALL stay. This also holds for a profile with no note. An attempt that finds another digest SHALL run.

#### Scenario: Two days with no change

- **GIVEN** a completed profile of the drive `d1` with notes
- **WHEN** the host triggers `d1` on two days, and no file changed
- **THEN** no model call and no embedding occurs, and the result and the notes stay

#### Scenario: A completed profile with no note

- **GIVEN** a completed profile of `d1` whose agent described no file
- **WHEN** the host triggers `d1`, and no file changed
- **THEN** no model call occurs, and the profile is `completed`

### Requirement: The place where a listing stops is no change of the files

The digest of an attempt SHALL cover each described file of the index root. A file that the listing did not reach SHALL be in it with the version of its item. Thus a listing that stops at another place SHALL NOT change the digest.

#### Scenario: A drive past the ceiling of the listing

- **GIVEN** a drive that waits after a failure, and a known analysis that writes new outputs into it
- **WHEN** the next listing stops at its ceiling after another file, and the host triggers the drive or refreshes its facts
- **THEN** no model call occurs, and the wait stays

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

### Requirement: A failed profile waits before it runs again

After failures in a row over the same files, an attempt SHALL call no model before the wait ends. The wait starts at the listing of the attempt that failed: 20 hours after the first failure, 44 after the second, 92 after the third, and 164 after each later one. Before that time, the attempt SHALL end with the status `failed` and the earlier error. A changed file SHALL end the wait, and a success SHALL set the count to zero.

#### Scenario: A drive that always fails

- **GIVEN** a drive whose profiler reports a problem each time
- **WHEN** the host triggers it each day, and no file changes
- **THEN** the model runs on the days 1, 2, 4, and 8, and then one time in 7 days, and the row shows the error on each day

#### Scenario: A changed file ends the wait

- **GIVEN** a drive that waits after a failure
- **WHEN** a file changes, and the host triggers the drive
- **THEN** the profile runs at once

### Requirement: A failure that a person or time repairs starts no wait

A refused credential, also one of the host, and a stop of the billing SHALL NOT start the wait. An outage of the provider SHALL start no wait when no model call of the attempt finished, and it SHALL count when one finished, because the attempt cost money. A failure before the first model request SHALL NOT count. Each other failure SHALL count. A failure that does not count SHALL NOT change the last attempt of the row.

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

### Requirement: A failed embedding of a completed profile is repaired after the wait

When a note of a completed profile has no embedding because its request failed, or when the notes did not land, the attempt SHALL count as a failure with no error. A note that the store refuses, for example for a file with no item, SHALL NOT count. The profile SHALL be `completed`. After the wait, the next attempt SHALL embed the failed notes only, with no model call.

#### Scenario: The embedding provider refused one note

- **GIVEN** a completed profile of three notes, and one of them has no embedding
- **WHEN** the wait is over, and the host triggers the profile with no change of the files
- **THEN** the embedding provider gets one text, no model call occurs, and the next trigger with no change embeds nothing

## MODIFIED Requirements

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

### Requirement: The result records the files that it covered

The stored result SHALL carry `inputSignature`, the count and one digest of the kept files with their versions, and `profiledAt`, the ISO 8601 time of the completion. The signature SHALL hold a file that the listing did not reach, with the version of its item. The digest SHALL NOT depend on the order of the listing, and a quarantined file SHALL NOT change it. The signature of the result is a record for a person who asks what a profile covered. No code compares it, because a refresh of the facts writes it with no model.

#### Scenario: Junk does not change the signature

- **GIVEN** two listings of one index root that differ only by a temporary file of a download
- **WHEN** the harness computes the signature of each
- **THEN** the two signatures are equal
