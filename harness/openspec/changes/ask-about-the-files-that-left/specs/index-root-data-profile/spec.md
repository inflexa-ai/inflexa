## ADDED Requirements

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

## MODIFIED Requirements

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
