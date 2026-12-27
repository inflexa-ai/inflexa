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

#### Scenario: A new file with the inode of a deleted one

- **WHEN** a person deletes a file, and after a pass a new file gets its inode at the same path
- **THEN** the new file does not have the key

#### Scenario: Another file with the same content

- **WHEN** a person deletes a file with a region, and another file of the source holds the same bytes and the same time
- **THEN** the other file does not have the key

### Requirement: One key names one file

Two files MUST NOT get one key, also in one call for many files and in calls at one time. One file MUST NOT have two rows in one owner. Only a path with no file is absent: a file or a folder that the server cannot read MUST be an error, and the call MUST change no row. Until a pass ends, the server MUST NOT decide that a new file at the path of a row is a save: a read MUST give `null`, and a new key MUST be refused. The same is true for a file that a pass staged and could not finish. A link at an asked path MUST give no key, to the person and to the agent, also when a row has the path.

#### Scenario: A moved file and a new file in one call

- **GIVEN** a file with a key that moved to another folder, and a new file at its old path
- **WHEN** the harness asks for the keys of the two files
- **THEN** the moved file has its key, and the new file has another one

#### Scenario: A new file whose older file has no record yet

- **GIVEN** a pass that recorded a new file at the path of a renamed file, and not the renamed file
- **WHEN** an agent draws on the new file
- **THEN** the call fails, and after the next pass the renamed file has its key

#### Scenario: A renamed file that a pass cannot read, and a new file at its old path

- **WHEN** a pass cannot read a renamed file, and a new file is at its old path
- **THEN** no row changes, and the new file does not have the key

#### Scenario: A folder that cannot be listed

- **GIVEN** a new file at the path of a renamed file, in a folder that the server cannot list
- **WHEN** the harness asks for its key
- **THEN** the answer is an error, and no row changes

#### Scenario: A link at the path of a file with a region

- **WHEN** a link is at the path of a row, and a person opens it
- **THEN** it has no key, and a path with no file still gives the key of its row

#### Scenario: A pass that stops after it published a new file

- **GIVEN** a new file at the path of a file that moved, and a pass that staged it and could not read it to its end
- **WHEN** the harness asks for the key of the path
- **THEN** the answer is `null`

### Requirement: The harness gets the key of each staged file

The server MUST give the harness, for each path of a source or of an analysis, the key of its file, or `null` when it has none. It MUST NOT write for this answer. A file with no region MUST have a key that a rename does not change, also when its staged entry is a copy, when the file system gives an inode and a birth time.

#### Scenario: A file with no region

- **WHEN** a person renames a file with no region, and a pass ends
- **THEN** the harness gets the same key at the new path

### Requirement: An agent that draws makes the key

When an agent draws on a file with no key row, the server MUST make the key from the record of the staged entry, and the person MUST get the same key for the original file. A file that is not staged MUST get none. Drawings at one time on one file MUST get one key. A failed read MUST be an error to the harness, and never the answer that the file has no key.

#### Scenario: Two drawings at one time

- **WHEN** a person and an agent draw the first region of a file at one time
- **THEN** each region has the same key

#### Scenario: A file that is not staged

- **WHEN** an agent draws on a path with no staged entry
- **THEN** the harness gets `null`, and no key exists

### Requirement: The keys settle before the harness reads the files

After each complete pass of a source, the server MUST bring the places of its keys up to date before it asks the harness for a refresh of the facts. A stop of the server between the two MUST lose no key. A row that changed during the pass MUST stay as it is until the next pass. A row with no file at its path MUST stay as it is when the source is not whole. A new file at the path of a row MUST NOT count as a save after a pass that did not prove a place that the pass before it proved, and after a change beside the pass. A place that stays without a proof MUST NOT hold a later save back.

#### Scenario: A stop after a pass

- **GIVEN** a renamed file with a region, and a server that stopped after the pass
- **WHEN** the server starts and a pass ends
- **THEN** the key is at the new path

### Requirement: A pass proves the files of a source

A source is whole only when a pass proved it. Absent needs a proof, and a place with no proof is not known: it MUST change no key and make no file gone.

An item of a source MUST start each pass as not proven. It is proven only when each folder of it was listed to its end, and each name in these folders is a folder that was listed, a file with a true record of this pass, or a name that a rule of the walk leaves out. A link counts as left out only when its target was read. A name that went after its listing MUST NOT count as a proof, because its file can be at a place that the walk read before. A file with no consent to its copy has no record, thus it is no proof.

A file item is proven to be gone only when its path has no file (`ENOENT`), and its folder was listed, holds other names, and does not hold its name. A refused item and an item that is not reachable are not proven.

The source is whole when the count of the proven items is the count of its live items, and nothing changed its records or its items beside the pass. A download and each change of an item MUST make the source not whole in their own transaction, until the next pass proves it. A source with no pass, a new database, and a database from before migration 20 are not whole.

#### Scenario: A folder that cannot be read

- **WHEN** a pass cannot list the folder of an item, or the folder of a file item
- **THEN** the source is not whole, and a new file at the path of a row does not get its key

#### Scenario: A download beside a pass

- **GIVEN** a file that moved while a pass ran, and a download that took its path
- **WHEN** the pass ends
- **THEN** the source is not whole, and the next pass finds the moved file with its key

#### Scenario: A person adds a folder

- **WHEN** a person adds a folder to a source that is whole
- **THEN** the source is not whole until a pass ends

### Requirement: The server says which files are gone

A key is gone only when no live key row has it, and no record of a staged file of any source has the identity of its file: the key itself, or the identity that a row with the key holds. When a new file gets a key at the path of a file that moved, the row of the moved file MUST stay live at its new path, when the server sees that path.

The server MUST call a key gone only when each source is whole and each record has an identity, because a file can move between sources. Else the answer about a key that no row and no record holds MUST be an error. An answer that no key is gone needs no proof, because it deletes nothing.

Known limit: one source that is not whole stops the cleanup of all sources. If a source is never whole, for example because its drive never comes back, the old text about files that are gone stays.

#### Scenario: A file with no key row

- **GIVEN** a file with no region, thus with no key row
- **WHEN** the harness asks about its key
- **THEN** the key is not gone

#### Scenario: A disk that is not connected

- **GIVEN** a source on a disk that is not connected, whose staged entries stay
- **WHEN** the harness asks about the keys of its files
- **THEN** no key is gone

#### Scenario: A pass that stopped

- **GIVEN** a pass that removed the record of a renamed file, and stopped before it wrote the new one
- **WHEN** the harness asks about its key
- **THEN** the answer is an error, and the harness deletes nothing

#### Scenario: A renamed file that cannot be read

- **GIVEN** a pass that could not read a renamed file, or its folder
- **WHEN** the harness asks about its key
- **THEN** the answer is an error, and the harness deletes nothing

#### Scenario: Another source that is not whole

- **GIVEN** a deleted file, and another source whose drive is not connected
- **WHEN** the harness asks about the key of the deleted file
- **THEN** the answer is an error, and the harness deletes nothing
