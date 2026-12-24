# Spec Delta

## ADDED Requirements

### Requirement: A prune holds the locks of its projects

A prune that is not a dry run MUST hold the lock of the project of each analysis that it deletes, from its busy check until the SQLite rows are gone. Thus no other write for such an analysis lands after its purge. The prune MUST take the locks in the order of all other holders, one time.

#### Scenario: A write waits for a prune

- **GIVEN** a prune of two anchors whose analyses are in two projects
- **WHEN** a write for an analysis of each project asks for the lock during the purge
- **THEN** each write gets the lock after the prune, and finds no analysis

### Requirement: A prune looks again under the locks

After it has the locks, a prune MUST look at its anchors one time again. An anchor MUST stay when its recorded folder changed, when the folder is there or does not answer, or when it holds an analysis of a project that no lock covers. This look MUST run no search and MUST end at a deadline, because each locked project waits for it.

#### Scenario: A folder that comes back during the wait

- **GIVEN** a prune that waits for the lock of a project
- **WHEN** the folder of the anchor comes back before the lock is free
- **THEN** the prune purges nothing and keeps the anchor

#### Scenario: A folder that does not answer under the locks

- **GIVEN** a prune that waits for the lock of a project
- **WHEN** a mount stops to answer before the lock is free
- **THEN** the prune ends, and it frees its locks

#### Scenario: An analysis that moves during the wait

- **GIVEN** a prune that waits for the lock of a project
- **WHEN** an analysis of the anchor moves to another project before the lock is free
- **THEN** the prune keeps that anchor with its analysis, and it deletes the other dead anchors

### Requirement: Only an absent folder is gone

A prune MUST read a folder as gone only when the system answers that nothing is at the path. Each other failure MUST keep the anchor, for example no permission, a stale mount, or no answer before the limit of time. The search for a moved folder MUST read each place again for each prune, and MUST find no marker there. The anchor MUST stay when a place does not answer, when more than one folder holds the marker, or when a read of the database fails.

#### Scenario: A folder that gives an error

- **GIVEN** an anchor whose folder is in a folder that the server cannot open
- **WHEN** a person runs a prune
- **THEN** the prune does not list or delete the anchor

#### Scenario: A search with no clear answer

- **GIVEN** an anchor whose folder is not at its recorded path, and two folders that hold its marker
- **WHEN** a person runs a prune
- **THEN** the prune does not list or delete the anchor

#### Scenario: A folder that comes back after the list

- **GIVEN** a dry run that lists an anchor
- **WHEN** its folder comes back at a place of the search, and the person confirms the prune
- **THEN** the prune keeps the anchor and points it at that folder

### Requirement: A prune deletes only what it read under the locks

A prune MUST delete only the analyses that it read under the locks of their projects. The purge of an anchor MUST stop when the anchor gets a new folder. An anchor with a new folder, or with another analysis, MUST stay at the end, and `pruned` MUST NOT name it. The deletes MUST be one transaction.

#### Scenario: A new analysis during the purge

- **GIVEN** a prune that purges the analysis of an anchor
- **WHEN** a person makes another analysis at that anchor before the purge ends
- **THEN** the new analysis and the anchor stay, and `pruned` does not name the anchor

#### Scenario: A repair during the purge

- **GIVEN** a prune that purges the first of two analyses of an anchor
- **WHEN** a repair gives the anchor a new folder
- **THEN** the second analysis and the anchor stay, and `pruned` does not name the anchor
