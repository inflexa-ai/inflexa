# Spec Delta

## ADDED Requirements

### Requirement: Structurally familiar new files are absorbed without a model

The stored items SHALL name their members by scanner template, by the position and the values of a slot, or by path, never by an id of one scan. A variation that shows in a file name SHALL be stored the same way.

The profile workflow SHALL replay the stored items against a fresh scan before it starts an agent. A file that fits a stored template joins its group, and the facts are computed again, with no sandbox and no model. When the replay covers each kept file, the profile completes there. A file of an item with no note is not covered: the agent gets it as a new file. The notes and the overview stay as they are, and the values of each variation are computed again. When files remain, the agent gets the stored items and only the new files.

The rest of an earlier profile SHALL be stored by path up to a bound. A stored file of the rest is not new: it goes into the rest again. A file of the rest past the bound counts as new, thus the agent gets it again.

When a template, a slot, or a stored path no longer resolves, the profile SHALL run again in full. It SHALL NOT complete with a part of the earlier items.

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

#### Scenario: A stranded recipe falls back loudly

- **GIVEN** stored items whose templates no longer resolve against the fresh scan
- **WHEN** the profile runs
- **THEN** it profiles the tree in full, and the log names what did not resolve

#### Scenario: A step that resolves to no group strands rather than deleting it

- **GIVEN** a stored item whose files are all deleted
- **WHEN** the profile runs
- **THEN** it does not complete by the replay alone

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

The stored result SHALL carry `inputSignature`, the count and one digest of the kept files with their versions, and `profiledAt`, the ISO 8601 time of the completion. The digest SHALL NOT depend on the order of the listing, and a quarantined file SHALL NOT change it. The signature is a record for a person who asks what a profile covered. No code compares it.

#### Scenario: Junk does not change the signature

- **GIVEN** two listings of one index root that differ only by a temporary file of a download
- **WHEN** the harness computes the signature of each
- **THEN** the two signatures are equal

### Requirement: A pause of a profile is an outage only

A model request of the profiler that fails for an outage SHALL pause the profile in `retrying`, its row SHALL stay `running`, and the timer SHALL send the request again. Each other cause of a pause SHALL fail the profile with the reason, and no pause row SHALL wait for a person. A refused spawn with no suspend flag SHALL reach the agent as the error of its call, and it SHALL NOT end the profile.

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

## MODIFIED Requirements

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

### Requirement: An index root with no staged files has an empty profile

A profile of an index root for which the host lists no file SHALL complete with no result, and SHALL call no model.

#### Scenario: An index root emptied of files

- **GIVEN** a completed profile of `src1`
- **WHEN** a person deletes each file of `src1`, and the embedder triggers the profile
- **THEN** the profile of `src1` is completed and empty, and `inspect_data_profile` gives no group of `src1`, and `src1` has no item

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

## REMOVED Requirements

### Requirement: Each reader reads the index root profiles of its view
**Reason**: A scenario of the profile of an analysis goes.
**Migration**: See "Each reader reads the profiles of the index roots of its view".

### Requirement: An incremental profile reuses the absorb of the analysis profile
**Reason**: One profile is left, and it has the absorb itself.
**Migration**: See "Structurally familiar new files are absorbed without a model".
