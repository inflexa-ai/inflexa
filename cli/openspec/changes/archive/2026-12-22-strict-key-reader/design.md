# Design

## Context

`signing.ts` has one reader that gives `null` for each fault, and a writer that removes a target that reads as `null`. The recorder runs in the local server, which lives long. A flush with no key keeps the analysis dirty and writes nothing, and a run never waits for it.

## Goals / Non-Goals

**Goals:** no code path removes or replaces the key file. One read path decides "absent", "good", or "damaged".

**Non-Goals:** a repair command, key ids, a trust file, a wire field for the state of the key.

## Decisions

1. **One read path.** `readKeypair()` gives `ok(null)` only for `ENOENT`, `ok(pair)` for a good file, and `err(keypair_corrupt)` for all else. The load for a signature and the load for a verification both use it.
2. **Sign and verify a fixed digest at the import.** WebCrypto imports a private `d` that does not match `x`, and signs with it (probed on Bun). A compare of the two `x` members misses that case. The check runs one time per process, because a good pair is cached.
3. **No latch.** The process keeps no "import failed" flag. A read of a small file per flush costs nothing, and a restored file or a passing Windows sharing fault heals at the next flush. With the latch, the person must restart the server, which drops the unsaved history.
4. **The error type stays `keypair_corrupt`.** The message gives the errno for an unreadable file, or "damaged".
5. **The first write.** A temporary file with a UUID name and `wx`, an fsync, a hard link, a folder sync. The link never replaces a file. A PID name can collide between two containers that share the folder, and the collision can change the linked bytes. The cost is an orphan temporary file (mode 0600) after a kill: a key that signed nothing, or, after the link, a second name of the key file.
6. **The notice.** The TUI asks `GET {A}/provenance/verify` one time at its start, and queues a toast for `verify-error`. The verdict comes from the process that signs, and the wire does not change. The cost is one hash of the stored document. A direct read of the key file by the TUI breaks the rule that a client reads through the server.
7. **The delete refuses.** The row holds the only copy of the signed history, and the delete steps over a failed export. With a damaged key, that lost the history with a message only after the delete. The check uses the one reader, thus a good key in memory passes. A delete that also removes the files stays possible, and it is the way out that the message names, because no user interface deletes with kept files and no export.

## Risks / Trade-offs

- [The history that the server holds is lost if the person stops it before the repair] → the message says to repair the file before Inflexa stops.
- [A person moves the damaged file away] → a new key is made, and older signatures do not verify with it. The message says so.
- [A PROV-N export and a lineage walk read the last stored chain while the key is damaged] → accepted: the log, the verification, and the notice tell the person.
- [A file that an old release left half-written now needs the person] → accepted: the CLI cannot tell it from a damaged key.
- [A process that cached a good key signs on after the file is damaged] → correct: the key in memory is good, and its export and its verdict use the same key. The notice comes from the server, thus it shows only when the server refuses the key. The next start of the server refuses.
- [A second process adopts the key in the moment before the folder sync of the first, and the power fails] → accepted: the loss needs a power fault inside that moment, and Windows gives no folder sync at all.
