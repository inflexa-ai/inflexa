## ADDED Requirements

### Requirement: The item of a session file keeps the thread of its first write

The insert of the item of a session file MUST record the thread of the write as the first thread. A later write of the path MUST NOT change it, also when a different thread wrote it. Thus the first thread and the time of the first write name one write. A versioned migration MUST add the value, and a row that the migration finds MUST keep none.

#### Scenario: Two chats write one path

- **GIVEN** a file `notes/a.md` that the thread `t1` wrote
- **WHEN** the thread `t2` writes `notes/a.md`
- **THEN** the item has the origin thread `t2`, the first thread `t1`, and the time of the first write
