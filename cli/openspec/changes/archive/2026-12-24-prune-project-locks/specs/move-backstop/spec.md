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

A prune MUST read a folder as gone only when the system answers that nothing is at its recorded path. Each other failure MUST keep the records of that anchor, for example no permission, a stale mount, or no answer before the limit of time. The answer MUST name that anchor and its place in `kept`, and the command MUST print them. Such an anchor MUST NOT stop the prune of another anchor.

The search for a moved folder MUST read each place again for each prune. An anchor MUST stay when the search finds its marker, also when more than one folder holds it, or when a read of the database fails.

#### Scenario: A folder that gives an error

- **GIVEN** an anchor whose folder is in a folder that the server cannot open, and another anchor whose folder is gone
- **WHEN** a person runs a prune
- **THEN** the prune keeps the first anchor and names its place, and it lists the other one

#### Scenario: A folder that does not answer

- **GIVEN** an anchor whose recorded folder does not answer, and another anchor whose folder is gone
- **WHEN** a person runs a prune
- **THEN** the prune keeps the first anchor and names its place, and it deletes the other one

#### Scenario: A search with no clear answer

- **GIVEN** an anchor whose folder is not at its recorded path, and two folders that hold its marker
- **WHEN** a person runs a prune
- **THEN** the prune does not list or delete the anchor

#### Scenario: A folder that comes back after the list

- **GIVEN** a dry run that lists an anchor
- **WHEN** its folder comes back at a place of the search, and the person confirms the prune
- **THEN** the prune keeps the anchor and points it at that folder

### Requirement: A dead anchor has a warning when its folder can still be there

A dead anchor MUST have a warning for each place that leaves a doubt:

- a place of the search that the server cannot read, that holds a damaged marker, or that does not answer
- the nearest folder above the recorded path that is there, when it is empty, when it is a folder of drives (`/Volumes`, `/mnt`, `/media`, `/run/media`, or a folder of a person in the last two), when the server cannot read it, or when it does not answer. A link to nothing on the way up is such a place too. A drive that is not connected gives the same answer as a deleted folder

The command MUST print a short warning below the line of the anchor, with the first place and the count of the others. When a place is in the warnings of each line of a list of two or more, the command MUST show it one time above the list and not below the lines, with what the person can do. The question MUST say how many lines have a warning. The person decides, and a person never has to delete an empty folder to prune.

The command MUST send the warnings that the person saw as `accepted`, with their anchors. The server MUST keep each anchor that has another warning and name it in `kept`, because a warning can be new since the list. With no terminal, or with the list in a pipe or a file, no person saw the warnings. Thus the command MUST send none, and it MUST print each anchor that the prune kept.

#### Scenario: A search with an unclear place

- **GIVEN** an anchor whose folder moved to a place that the server cannot read, that holds a damaged marker, or that does not answer
- **WHEN** a person runs a prune
- **THEN** the line of the anchor has a warning that names the place, and the prune deletes the anchor only when the person accepts the warning

#### Scenario: A drive that is not connected

- **GIVEN** an anchor whose folder was on a drive, and the mount point is now an empty folder
- **WHEN** a person runs a prune
- **THEN** the line of the anchor has a warning that names the mount point

#### Scenario: A link to a drive that is not connected

- **GIVEN** an anchor whose recorded folder is a link to nothing, or is below one
- **WHEN** a person runs a prune
- **THEN** the line of the anchor has a warning that names the link

#### Scenario: One place for all lines

- **GIVEN** two dead anchors, and one place that is in the warnings of each
- **WHEN** a person runs a prune
- **THEN** the command shows the place one time above the list, and says to connect the drive, or to repair the access or the marker, and to run the prune again

#### Scenario: A warning that is new since the list

- **GIVEN** a person who accepted the warnings of an anchor
- **WHEN** another place of the search gives no clear answer before the prune
- **THEN** the prune keeps the anchor and names each place

#### Scenario: The question counts the warnings

- **GIVEN** two dead anchors, and one has a warning
- **WHEN** the command asks for the confirmation
- **THEN** the question says that 1 of 2 has a warning

#### Scenario: A prune with no terminal

- **GIVEN** a dead anchor with a warning, and one with none
- **WHEN** a script gives a yes to `inflexa prune` through a pipe
- **THEN** the prune deletes only the anchor with no warning, and the command names the one that it kept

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
