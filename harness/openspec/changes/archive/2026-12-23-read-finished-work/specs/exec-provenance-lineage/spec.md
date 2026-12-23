# Spec Delta

## ADDED Requirements

### Requirement: A stored file of a sibling needs an item from before the start

When only the storage of the host holds a file of a sibling, the reconcile SHALL keep its edge only when an item of the sibling from before the start of the step stands for the file: its own item, with the size of the stored file, or the item of its dataset. The hash SHALL be that of its own item, or of the bytes when no item holds one. The change time of a stored copy SHALL NOT count, because it is the time of the upload.

#### Scenario: An output of a sibling whose folder left the disk

- **GIVEN** a step of `A` that read `/B/runs/r1/de/work/output/de.csv`, which only the storage of the host holds
- **WHEN** the step reconciles its provenance
- **THEN** the input has the hash and the size of the item of that file

#### Scenario: A sibling output that a step registered during the read

- **GIVEN** a file of `B` that only the storage holds, whose item changed after the step of `A` started
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

#### Scenario: A stored file of a sibling with no item

- **GIVEN** a file of `B` that only the storage holds, and no item of `B` that stands for it
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

## MODIFIED Requirements

### Requirement: A sibling read is hashed from the sibling root

The reconcile of a step SHALL open a file under a sibling root by the confinement of the read surface, without a block, drop the edge unless the file is a regular file, hash it from the descriptor, and then read the change time of the same descriptor. When that change time is at or after the recorded start, the reconcile SHALL drop that input edge and log it, because no hash then names the bytes that the step read. A file that is not under the sibling root on the disk SHALL be found through the port of the host, else its edge is dropped and logged. The step SHALL NOT fail.

#### Scenario: A sibling file that a later run removed

- **GIVEN** a step of `A` that read `/B/runs/r1/de/work/output/de.csv`
- **WHEN** the file is gone at the reconcile of the step, on the disk and in the storage of the host
- **THEN** the step completes without that input edge, and a warning names the path

#### Scenario: A sibling file that changed during the step

- **GIVEN** a step of `A` that read `/B/conversation-sessions/t1/table.csv`, and a chat of `B` that wrote that file again after the step started
- **WHEN** the step reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

#### Scenario: A modification time that a script set back does not hide a change

- **GIVEN** a sibling file that a chat of `B` wrote after the step of `A` started, and then set to an earlier modification time
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the step records no input edge for that path, because the change time is after the recorded start

#### Scenario: A change during the hash drops the edge

- **GIVEN** a sibling file that a chat of `B` writes again while the reconcile of a step of `A` hashes it
- **WHEN** the reconcile reads the change time of the descriptor after the hash
- **THEN** the change time is after the recorded start, and the step records no input edge for that path

#### Scenario: A named pipe in a sibling does not block the reconcile

- **GIVEN** a step of `A` that read a path of `B` where a script of `B` later made a named pipe
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the reconcile does not wait, and the step records no input edge for that path
