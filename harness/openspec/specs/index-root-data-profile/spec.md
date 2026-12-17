# index-root-data-profile Specification

## Purpose
Defines the data profile of an index root: one profile for each index root, over the
staged files of that index root only, independent of the project and of the analysis
that attach the index root, kept current by the changes that a person makes through
the embedder, and readable by each agent whose view holds the index root.

## Requirements

### Requirement: One profile ledger row for each index root

The harness SHALL keep the data profile of an index root in one ledger row, keyed by `indexRootId` alone, with the lifecycle states of the analysis profile (`pending`, `running`, `completed`, `failed`) and the result snapshot shape of the analysis profile. The profile SHALL NOT depend on a project or an analysis, and it SHALL link no two index roots. An index root that attaches to another project SHALL keep its profile, and the attach SHALL NOT trigger a profile.

#### Scenario: Two analyses read one profile

- **GIVEN** a project `P` with a completed profile of the index root `src1`, and the analyses `A` and `B` whose views hold `src1`
- **WHEN** an agent of `A` and an agent of `B` call `inspect_data_profile`
- **THEN** both read the profile of `src1`

#### Scenario: An index root that attaches to a second project reuses its profile

- **GIVEN** a completed profile of the index root `src1` of project `P`
- **WHEN** a person attaches `src1` to project `Q`, and an agent of an analysis of `Q` calls `inspect_data_profile`
- **THEN** it reads the same profile of `src1`, and no new profile of `src1` starts

### Requirement: The profile covers the staged files of its source only

The input set of an index root profile SHALL be the staged files of that index root. It SHALL NOT include an analysis output, a sibling tree, or a file that the embedder did not stage. The paths in the profile SHALL be canonical `/project/{indexRootId}/...` paths.

#### Scenario: A run output does not start a profile

- **WHEN** a step of an analysis of the project writes a file
- **THEN** no profile starts, and no profile input set changes

#### Scenario: The profile names the path that an agent reads

- **WHEN** the profiler records a member file of `src1`
- **THEN** its path starts with `/project/src1/`, and a read tool of each analysis whose view holds `src1` opens it

### Requirement: The profile runs under an index root scope

The harness SHALL run the profile of an index root under a session of the `index_root` scope of that index root, with the sandbox of the profile of that index root. The scratch SHALL be deleted when the profile completes. An index root profile SHALL NOT wait for a person: a cause that needs a person SHALL fail the profile, and the next trigger SHALL start it again.

#### Scenario: The profile holds no analysis and no project

- **WHEN** the embedder triggers the profile of the index root `src1`
- **THEN** the run session has the scope `{ kind: "index_root", indexRootId: "src1" }`

#### Scenario: A profile that needs a person fails

- **GIVEN** a profile of `src1` whose sandbox spawn is refused for a cause that a person must repair
- **WHEN** the profile meets the refusal
- **THEN** the profile fails, and no paused row of a person waits for it

### Requirement: The embedder triggers the profile after each change that a person makes

The embedder SHALL trigger the profile of an index root after it staged a change of that index root that a person made through the embedder. The first stage of an index root that has no profile SHALL count as such a change. The embedder SHALL trigger at least once for each such change, also when it stops between the stage and the trigger. A change that the embedder finds without a person SHALL NOT trigger the profile, and such a change SHALL stay out of the profile until the next trigger of its source.

#### Scenario: An upload updates the profile

- **WHEN** a person uploads a file to `src1`, and the embedder stages it
- **THEN** the embedder triggers the profile of `src1`

#### Scenario: A new index root gets its first profile

- **GIVEN** a storage with files, which a person attaches to project `P` as the index root `src4`, with no profile of `src4`
- **WHEN** the embedder stages `src4`
- **THEN** the embedder triggers the profile of `src4`

#### Scenario: A change that no person made does not start a profile

- **GIVEN** a file in the storage of an index root that another tool changed
- **WHEN** the embedder finds the change and stages it
- **THEN** no profile starts, and `inspect_data_profile` serves the profile as it was

#### Scenario: An embedder that stops before the trigger loses no profile

- **GIVEN** an embedder that staged an upload to `src1` and stopped before it triggered the profile of `src1`
- **WHEN** the embedder starts again
- **THEN** it triggers the profile of `src1`, and it downloads nothing again

### Requirement: A request during a profile is not lost

A trigger SHALL repeat two statements until one of them changes a row: set the request flag of a `running` row, else claim the row from any state but `running` and start a profile. The terminal write of a profile SHALL change the row only when the row holds the id of its own workflow, SHALL clear the flag, and SHALL return its earlier value in one statement. When the flag was set, the workflow SHALL start the next attempt.

#### Scenario: An upload during a profile gives one more attempt

- **GIVEN** a profile of `src1` that runs
- **WHEN** a person uploads two files to `src1`, and the profile then completes
- **THEN** one more attempt of the profile of `src1` starts, and its input set holds both files

### Requirement: A trigger after the terminal write starts a profile

A trigger that commits after the terminal write of a profile SHALL find no `running` row and SHALL start a new profile.

#### Scenario: An upload at the end of a profile is not lost

- **GIVEN** a profile of `src1` whose terminal write commits, and a trigger of `src1` that commits right after it
- **WHEN** the trigger runs
- **THEN** it starts a new profile of `src1`, and the upload is in its input set

### Requirement: A profile whose workflow died does not hold its source

The harness SHALL give an orphan reconcile of the index root ledger: it SHALL set a `running` row to `failed` when the workflow whose id the row holds has ended, or when that workflow does not exist and the claim is older than a grace of 60 seconds. It SHALL find that workflow by its id, not by a pattern. The embedder SHALL run it at its start, and the trigger SHALL run it for its row before it sets the request flag.

#### Scenario: A trigger after a crash starts a new profile

- **GIVEN** a `running` row of `src1` whose workflow died in a crash
- **WHEN** a person uploads a file to `src1`, and the embedder triggers the profile
- **THEN** the trigger resets the row and starts a new profile of `src1`

### Requirement: A claim in flight is not an orphan

A reconcile SHALL NOT fail a `running` row whose workflow does not exist yet while its claim is younger than the grace.

#### Scenario: Two uploads a few milliseconds apart start one profile

- **GIVEN** a trigger of `src1` that committed its claim and did not start its workflow yet
- **WHEN** a second trigger of `src1` runs the reconcile and then sets the flag
- **THEN** the reconcile keeps the row, the second trigger sets the flag, and one profile of `src1` runs

### Requirement: An incremental profile reuses the absorb of the analysis profile

The profile of an index root SHALL run the absorb of the analysis profile over the staged files of that index root: it SHALL scan the files again, absorb each file that a template of the prior result matches without a model, and start the profiler agent only for the files that no template absorbs.

#### Scenario: A new sample of a known set needs no agent

- **GIVEN** a completed profile of `src1` with the group `raw/{sample}.fastq`
- **WHEN** a person uploads `raw/s9.fastq` to `src1`
- **THEN** the profile adds it to the group and completes without a profiler sandbox

### Requirement: An index root with no staged files has an empty profile

A trigger of the profile of an index root with no staged file SHALL complete the profile as empty, the same as the analysis profile of an empty input set, and SHALL give `completed`.

#### Scenario: An index root emptied of files

- **GIVEN** a completed profile of `src1`
- **WHEN** a person deletes each file of `src1`, and the embedder stages the deletes and triggers the profile
- **THEN** the profile of `src1` is completed and empty, and `inspect_data_profile` gives no group of `src1`

### Requirement: Each reader reads the index root profiles of its view

The planner, the step seed, the run agent, and `inspect_data_profile` SHALL read the profiles of the index roots of the view of the session with one statement, only when the view holds its project part. They SHALL give nothing of an index root outside the view, also when an agent names that index root. Until the removal of the analysis profile, a reader SHALL read the analysis profile while no source of the view has a completed profile.

#### Scenario: The planner plans with the index root profile

- **GIVEN** a new analysis with no analysis profile, in a project with a completed profile of `src1` in its view
- **WHEN** the planner starts
- **THEN** it reads the profile of `src1`

#### Scenario: An index root of another project does not reach the agent through the profile

- **GIVEN** completed profiles of `src1` of project `P` and `src2` of project `Q`, and a view of analysis `A` of `P` that names only `src1`
- **WHEN** an agent of `A` calls `inspect_data_profile`, also with `scope: "groups"` and `indexRootId: "src2"`
- **THEN** the result holds nothing of `src2`

#### Scenario: A person without project read gets no index root profile

- **GIVEN** a view that holds no project part
- **WHEN** the agent calls `inspect_data_profile`
- **THEN** the tool gives no content of an index root profile

#### Scenario: A profile in flight does not hide the analysis profile

- **GIVEN** an analysis with a completed analysis profile, and a first profile of `src1` that is running
- **WHEN** the agent calls `inspect_data_profile`
- **THEN** the tool gives the analysis profile

### Requirement: The profiler reads the profile of its own index root only

A session of an index root scope SHALL read the profile of its own index root only, with no analysis fallback.

#### Scenario: The profiler reads the profile of its own index root only

- **GIVEN** a profile of `src1` that runs, and a completed profile of `src2`
- **WHEN** the profiler of `src1` calls `inspect_data_profile`
- **THEN** it gets the row of `src1` only, and no analysis profile

### Requirement: A reader keeps the profile of each index root apart within one bound

Each reader SHALL keep the profile of each index root apart, with its source id and its name. The step seed and the planner SHALL get the projection of the profiles within the one bound of the projection of the analysis profile, and SHALL name each index root past the bound by its id and its file count.

#### Scenario: A seed with many sources stays bounded

- **GIVEN** a view with more profiled index roots than the bound of the projection admits
- **WHEN** a step starts
- **THEN** its seed holds the projections within the bound, and names each other index root by its id and its file count

### Requirement: The deletion of an index root stops and removes its profile

`removeIndexRootProfiles` SHALL take the ids of at most 500 sources, and SHALL refuse more ids with `invalid` and remove nothing. It SHALL cancel the workflow of each running profile of those index roots, the same as the stop of an analysis profile, and then SHALL delete the rows of the index roots with one statement, which deletes their index rows by the foreign key. The embedder SHALL call it when it deletes index roots, and SHALL NOT call it for an index root that only leaves one project.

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
