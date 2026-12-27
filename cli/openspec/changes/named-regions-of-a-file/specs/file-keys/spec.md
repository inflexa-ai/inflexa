## ADDED Requirements

### Requirement: A file with a region has a lasting key

The server MUST give each file with a region a key of 1 to 200 characters. The key MUST stay after a rename, after a move inside the source, after an edit, and after a save that replaces the file. Another file MUST NOT get it, also at the same path. The person and the agent MUST get the same key for one file. A read MUST NOT make a key.

#### Scenario: A renamed file

- **WHEN** a person renames a file with a region and opens it before the next pass
- **THEN** its key is the same, and it is the same after the pass

#### Scenario: Two files change places

- **WHEN** two files with regions exchange their paths
- **THEN** each file keeps its own key

#### Scenario: A new file at an old path

- **GIVEN** a file with a region that a person renamed
- **WHEN** a new file comes to the old path
- **THEN** the new file does not have the key

#### Scenario: A save that replaces the file

- **WHEN** an editor writes a new file over a file with a region
- **THEN** the key is the same

#### Scenario: A copy

- **WHEN** a person copies a file with a region
- **THEN** the copy does not have the key

#### Scenario: A file that comes back

- **GIVEN** a file with a region that a pass did not find
- **WHEN** the file is in the source again, also under another name
- **THEN** its key is the same

#### Scenario: A source whose files are copies

- **WHEN** a person renames a file with a region on a drive that takes no hard links, and a pass ends
- **THEN** its key is the same

#### Scenario: Two copied files change places

- **WHEN** two files with regions on a drive that takes no hard links exchange their names, and a pass ends
- **THEN** each file keeps its own key

#### Scenario: The original of a copy is not there

- **WHEN** a pass ends while the drive of a copied file is not connected
- **THEN** its key and its path are the same

#### Scenario: Another file with the same content

- **WHEN** a person deletes a file with a region, and another file of the source holds the same bytes and the same time
- **THEN** the other file does not have the key

### Requirement: One key names one file

Two files MUST NOT get one key, also in one call for many files. When another call adds a key while a call looks, the call MUST look at the disk again before it decides. A folder that the server cannot list MUST be an error.

#### Scenario: A moved file and a new file in one call

- **GIVEN** a file with a key that moved to another folder, and a new file at its old path
- **WHEN** the harness asks for the keys of the two files
- **THEN** the moved file has its key, and the new file has another one

### Requirement: The harness gets the key of each linked file

The server MUST give the harness, for each path of a source or of an analysis, the key of its file, or `null` when it has none. It MUST NOT write for this answer. A file with no region whose staged entry is a hard link MUST have a key that a rename does not change.

#### Scenario: A file with no region

- **WHEN** a person renames a file with no region, and a pass ends
- **THEN** the harness gets the same key at the new path

### Requirement: An agent that draws makes the key

When an agent draws on a file with no key row, the server MUST make the key from the staged entry, and the person MUST get the same key for the original file. A file that is not staged MUST get none. Drawings at one time on one file MUST get one key. A failed read MUST be an error to the harness, and never the answer that the file has no key.

#### Scenario: Two drawings at one time

- **WHEN** a person and an agent draw the first region of a file at one time
- **THEN** each region has the same key

#### Scenario: A file that is not staged

- **WHEN** an agent draws on a path with no staged entry
- **THEN** the harness gets `null`, and no key exists

### Requirement: The keys settle before the harness reads the files

After each complete pass of a source, the server MUST bring the places of its keys up to date before it asks the harness for a refresh of the facts. A stop of the server between the two MUST lose no key: the first pass after a start looks at each file of the source.

#### Scenario: A stop after a pass

- **GIVEN** a renamed file with a region, and a server that stopped after the pass
- **WHEN** the server starts and a pass ends
- **THEN** the key is at the new path

### Requirement: The server says which files are gone

At its start, the server MUST ask the harness to clean up what it knows about files that are gone. A key is gone only when no live key row has it, and no staged entry of any source has the identity of its file: the key itself, or the identity that a row with the key holds. When a new file gets a key at the path of a file that moved, the row of the moved file MUST stay live at its new path, when the server sees that path. A failed read, and a staged entry that a record names and the server cannot see, MUST be an error, and never the answer that a file is gone. A failure MUST NOT stop the start.

#### Scenario: A file with no key row

- **GIVEN** a linked file with no region, thus with no key row
- **WHEN** the harness asks about its key
- **THEN** the key is not gone

#### Scenario: A disk that is not connected

- **GIVEN** a source on a disk that is not connected, whose staged entries stay
- **WHEN** the harness asks about the keys of its files
- **THEN** no key is gone

#### Scenario: The staged entries cannot be read

- **WHEN** the harness asks, and the server cannot see a staged entry that a record names
- **THEN** the answer is an error, and the harness deletes nothing
