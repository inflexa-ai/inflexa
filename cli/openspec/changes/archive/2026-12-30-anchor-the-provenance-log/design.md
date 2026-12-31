# Design

## Context

`keep-the-provenance-log` gives `agent.db` a log with a signed checkpoint for each append. The base of this change is that change. The other rules of its map stay as they are, and this change has the rules for its L14.

## Goals / Non-Goals

**Goals:** a rollback of `agent.db` shows before the log signs a second tree. A lost or damaged anchor never stops the provenance.

**Non-Goals:** a protection against a person who changes the two files. That person can also delete the anchor. The checkpoints that leave the machine find such a change.

## Decisions

### One text file for each log, and not a second SQLite file

The anchor is one short text: the signed checkpoint, byte for byte as `prov_log_checkpoints` has it. Its form is the C2SP format of a checkpoint, thus an export can use the file as it is. The name is the SHA-256 of the origin, because an origin has characters that a file name cannot have.

The approved design names a second SQLite file, because one write with `fullfsync = ON` was durable there. The SQLite of Apple makes only a barrier from it, thus that reason does not hold. The first version of this change had the SQLite file. Its review found that one changed byte can pass the read and break each later write. The anchor then stays at its old size for all time with the verdict `pass`, and a rollback does not show. It also needs an answer for each code of SQLite, for a lock, for a journal beside a damaged file, and for the rows of other logs when the file moves away. A text file has none of these cases.

The price is the time on macOS and the missing lock, see "Risks".

### The folder is the config folder

Beside `agent.db`, a restore of the data folder brings the two files back together, and nothing shows. The config folder has the signing key already, thus the anchor and the key that signed it stay together.

One config folder can have more than one data folder, for example `INFLEXA_DATA_DIR` with a second value, or a development build. Each data folder has its own `agent.db`, its own log, and its own origin, thus its own file. No append reads or changes the file of another log. A copy of a data folder has the origin of the first one. Its log goes its own way, and the first append after the other copy moved the anchor gives `retry`. That is correct: one origin with two trees is a fork. The anchor finds this fork, and it does not prevent it: two copies that append at one time can each sign one checkpoint before the anchor moves.

### The text decides, and the signature only tells a damage from a rollback

The log contains the anchored tree when it has a checkpoint with exactly the text of the anchor. An equal text needs no signature, thus a new signing key changes nothing.

If the texts differ, the signature decides. A checkpoint that the key of the CLI signed for this origin is a `conflict` when the log does not have its tree: the log signed that tree before, and it does not have it now. When the log has the tree, the text has one more signature, for example of a C2SP witness, and that is a `pass`. Nobody tests the line of another signer. Each other text is a damage, thus a damage of the origin, the size, the root, or the signature of the CLI never gets the answer `pass`. An error that is not about the text, for example of WebCrypto, is not a damage, and also not a question with no key: nobody can test the text then, thus it is `unread`.

Two trees of one size are also a `conflict` here. The kernel calls them a `fork`, and it proves that from two notes. An append has the two notes only in this case, and its answer is the same.

### The check comes before the signature, and the move comes after the flush

A checkpoint of a second tree must not exist, thus the check comes before the signature. A move before the commit puts the anchor ahead of the log after a stop, and the log then stops for all time. The same is true after a loss of power for a move before the flush. After the flush, a stop leaves the log ahead of the anchor, and the next append moves it.

The anchor moves only to a checkpoint that the append read or wrote before its flush. The newest checkpoint after the flush can be one of another process that is not on the disk.

Each success moves the anchor, also the one of a request with no new entry. That request can be the one that comes again after a flush that failed.

The comparison comes again before the signature of each new try, because another process can move the anchor or append between two tries. The append reads the anchor first and the log after it. The log only grows, thus the append of another process between the two reads does not look like a rollback.

The move compares again, and only the rename comes after that. A signature and two flushes are between the first comparison and the move, and another process can repair or move the anchor in that time. A request that brings no new entry and finds the newest checkpoint in the anchor writes nothing.

### A failure of the anchor never fails an append

The commit in `agent.db` is the fact, and the anchor is evidence about it. Each failure of the anchor is a WARN, and the next append tries again. The recorder tries again and again, thus the same text comes one time until an anchor is good again.

| What the read finds | The verdict | What the append does with the file |
| --- | --- | --- |
| No file, and a log with no entry | `not checked`, `absent` | It makes the file, with no WARN |
| No file, and a log with entries | `not checked`, `absent` | It makes the file, with a WARN |
| A text that is not a checkpoint of this log with the signature of the key, or a file above 64 KiB, which nobody reads | `not checked`, `damaged` | It keeps the file as `<name>.damaged` and makes a new one, with a WARN |
| A path that is not a file, a file that does not open or read, or a text that nobody can test | `not checked`, `unread` | It leaves the file, with a WARN. The file can be evidence that nobody read |
| A checkpoint of this log that is not in the log | `conflict`, `ANCHOR_NOT_IN_LOG` | `retry` and an ERROR. Nothing is signed, and the anchor stays |
| A checkpoint that is in the log | `pass`, with the size of the anchor and the size of the log | It writes the newer checkpoint |

An absent or a damaged file repairs itself, thus no person has to act. A file that does not read stays, and no anchor moves until a person corrects its permissions or moves it away. The WARN says that. `pass` has the two sizes, because a rollback to a size between them does not show.

### The new text is on the disk before it has the name

The move writes a temporary file, flushes it with the strongest flush of the platform (`syncFileResult`), compares, and renames it. Thus a loss of power leaves the text before or the new one, and never a part. The rename itself has no flush: a loss of power can take it back, and the anchor is then behind the log. During a repair, a loss of power between the two renames leaves no file.

The flush comes before the comparison, and not after it. Each append that other processes end between the comparison and the rename goes away from the anchor. With the flush in that time (about 5 ms), the anchor went back by up to 4 appends with 3 processes, and by 20 appends with a process that stopped there. With only the rename in it, the anchor went back by at most 1 append in each run with 2 and 3 processes, 0 to 12 times in 300 to 900 appends.

## The responsibility map

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| A1 | Each success, and each refusal that a stored entry proves, moves the anchor after its flush, to a checkpoint from before the flush. A failure is a WARN and never fails an append | `append`, `moveAnchor` | `log_store.test.ts`: "A flush fails, and the same request comes again", "A refusal whose stored entry is not on the disk", "the anchor gets the checkpoint from before the flush", "The anchor cannot be written", "The disk refuses the flush of the anchor" |
| A2 | The anchor moves only to a larger tree of the log that contains it, by a comparison right before the rename. Nobody writes over a `conflict`, over a file that nobody read, or over a damaged file that did not move away. Only the appends of other processes between the comparison and the rename can go away | `replaceAnchor` | `log_store.test.ts`: "Another process moves the anchor to a larger tree", "Another process moves the anchor during a signature", "The anchor cannot be read", "a damaged file that cannot move away" |
| A3 | A log that does not contain the anchored tree signs nothing, also in a new try: `retry` and an ERROR. A log that contains it never stops | `append` | `log_store.test.ts`: an old copy of `agent.db`, also one that has no entry, one that grew to the size of the anchor, and one that grew past it, "The anchor shows a rollback before a new try", "Another signer adds a signature" |
| A4 | A log with entries and no good anchor is `not checked`, `UNANCHORED`, and the next append repairs the anchor | `anchorOf`, `moveAnchor` | `log_store.test.ts`: "No anchor", "The file is damaged", "One changed byte" |
| A5 | One function decides what the anchor says, for the append, for the move, and for a verification. It writes nothing and makes no key | `anchorOf` | `log_store.test.ts` |
| A6 | The anchors of two logs do not touch each other | the name of the file | `log_store.test.ts`: "Two data folders with one config folder" |
| A7 | Each new damage and each conflict shows one time in the log of the CLI, and a good anchor resets that. The text of a conflict has the size of the anchor, thus it shows again when another copy of the database moved the anchor | `reportAnchor` | `log_store.test.ts`: the texts in each scenario |
| A8 | The anchor is in the config folder. It is outside the data folder, unless a person gives the two folders one place | `env.provAnchorDir` | `log_store.test.ts`: "An append moves the anchor" |

**Access.** The person of the machine only. No route and no command. The file has the mode 0600.

**Copies.** The anchor: key `origin`, writer `append`, no invalidation. It is never ahead of the log. It is behind the log by the appends whose move failed, and by the ones that other processes ended during the rename of an older checkpoint. The next success moves it.

**A stop of the process.**

| Moment | What is left | What comes next |
| --- | --- | --- |
| Before the commit | The old log and the old anchor | The recorder sends the entries again |
| After the commit, before the move, also when the flush failed | The log is ahead of the anchor | The recorder sends the entries again, and that request moves the anchor, also when its answer is a refusal |
| From the write of the temporary file to the rename | The old anchor, and a `.tmp` file of about 0.3 KB that nobody reads or removes | The same as above |
| Between the rename of a damaged file and the new file | No file, and a `.tmp` file | `UNANCHORED`, then the next append makes the file |

A full disk stops the move: a WARN, and the anchor is behind.

**Two at one time.**

| Pair | Result |
| --- | --- |
| Two moves of one log | The last rename stays. It can be the older checkpoint. The anchor is then behind by each append that the other processes ended between the comparison and the rename: 1 in our runs, and with no bound for a process that stops there. The next success moves it |
| The first append of a log, or a repair, and an append of another process | The second one can see entries and no file. It gives the WARN for an absent anchor, although nothing went away |
| A move and an append of another process | The anchor is read before the log, thus the log is never behind it |
| Two moves of two logs | No relation |
| Two processes find a damaged file | The second one can rename the new file of the first one to `.damaged`, and then it writes its own. The good checkpoint in `.damaged` is then in the place of the damaged text, and the anchor can be behind until the next success. We saw it in 1 of 25 repairs with 3 processes |
| Two copies of one database append | Each one can sign one checkpoint. The next append of the copy that is not in the anchor gives `retry` |

## Risks / Trade-offs

- [A process stops exactly between the comparison and the rename, and an old copy of the database comes back before the next success] → the anchor is behind, and a copy that is newer than it gives `pass`. Only a lock closes this.
- [Two copies of one database append at one moment] → a fork whose two sides both append between a comparison and its rename can lose its sign in the anchor. A lock does not help for a copy on another machine.
- [The old copy is from before the first request] → it has no log. The next request makes a new log with another origin, thus there is no fork. The file of the old origin stays.
- [A restore brings back the config folder too, for example a backup of the full home folder] → the two files agree, and nothing shows. The checkpoints that left the machine show the fork.
- [A person gives the data folder and the config folder one place, for example with one value for `XDG_DATA_HOME` and `XDG_CONFIG_HOME`, or puts `INFLEXA_DATA_DIR` below the config folder] → a restore brings the log and its anchor back together, and nothing shows it. No default of a platform has this layout.
- [An old copy of the database comes back while nobody can read or test the anchor] → the append signs on the old copy, with a WARN. The file stays as evidence, and the next append that can read it gives `retry`.
- [A new signing key and a rollback come together] → the old checkpoint has the signature of the old key, thus it looks like a damage. The text goes to `<name>.damaged`, with a WARN.
- [Only the newest `.damaged` file of a log stays] → permitted. A second damage before a person looks replaces the first one.
- [The config folder is on a volume that refuses the full flush or the barrier of macOS] → no anchor moves, with a WARN. The log goes on.
- [A checkpoint of the log is damaged at the size of the anchor] → it looks like a conflict. The answer is the same, `retry` with nothing signed, and the message names the three causes.
- [After a rollback, the provenance waits until a person puts the newer database back] → permitted, because nothing calls the store. A later change starts a new log with a `successor` record by itself.
- [A person deletes the anchor and puts an old database back] → the log goes on with a WARN and the verdict `UNANCHORED` for one append. The checkpoints that left the machine show the fork.
- [An append costs one more file with a flush] → the full append of the store, p50 on a Mac with other work on it, each with the flush of the log: 10.0 ms in place of 4.7 ms for one entry, and 14.7 to 17.3 ms in place of 9.7 to 11.0 ms for 64 entries (2 runs). The move with the SQLite file took 2.8 to 4.5 ms, and it has no full flush. The recorder sends up to 64 entries in one append, thus this is permitted. We did not measure Linux.
