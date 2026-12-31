# Design: the bundle before the erase

## Context

A delete of an analysis ends with a signed `redact` that erases its entries (`log_store.ts`, `erase`). Two callers do it: the route of the delete (`analyses.ts`, `deleteLadder`) and the prune (`backstop.ts`, `reclaimDeadAnchors`). Neither writes the entries to a place that stays. The kernel has the format and the verifier of a bundle (`verifyBundle`), and no writer. Nothing calls `append` today, thus each delete of today has no entry to lose.

The decision of the user (2026-12-30): "Delete the files permanently" removes the provenance too. Without it, the files go to the archive with a signed export of all that exists.

## Goals and limits

- Goal: after a delete that keeps the files, a person has a bundle that a third party can verify, or the analysis is still there.
- Not a goal: `prov export` of a bundle, key folders, the folder `log/`, a ZIP file. `inflexa prov verify-file` reads a bundle already.

## Decisions

### The store proves, the writer writes

The store has the keys, the anchor, and the tree. Thus it gets one new function, `proveHistory(analysisId)`. It gives the small files of the bundle and the hash of the newest leaf, for one tree. The writer (`bundle.ts`) takes these, and then it reads the pages with `read`, which exists. It stops at the leaf of the head claim. Thus an entry that comes later is not in the bundle, and no lock is necessary: a tree only grows, and the leaves of an older tree stay.

The checks before the signature are those of an append: the anchor, the root of the stored tree, and the newest leaf. The store also flushes the log to the disk before it signs. The database commits with no flush, and the proof leaves the database: after a loss of power, the log could grow with another leaf at the same place, and then one key has signed two trees of one size. A head claim on a log that went back would be evidence against the person. As for an append, only an anchor that the log does not contain (`conflict`) refuses. An absent, damaged, or unread anchor gives a WARN: it proves no rollback, and a person who removed it can still delete.

### The writer is in the CLI

A managed host needs a writer too, and the format has its owner in the kernel. The writer of the CLI is not that code yet: it reads the pages of `agent.db`, it makes the old document with the export of the CLI, and it has the rules of a folder on the disk of a person (the temporary name, the full flush, the name of the writer). The constants of the format (the manifest, the maximum of a page and of a document, the name of a page) are in the kernel too, and the kernel does not export them. The check after the write finds a difference between the two, because the verifier of the kernel reads each bundle back. It does not find one in the name and the maximum of `document.prov.json`, because the check hides that file. The document is a copy, thus no entry is lost with it.

### The key of today signs the checkpoint again

The stored checkpoint has the signature of the key that made it. When the person has a new key since, nobody can verify that note with the public key of today, and the check below would refuse each delete until the next append. The writer signs the text of the newest tree itself. An Ed25519 signature is deterministic, thus the note is the stored one when the key is the same. There is one path and no case.

- Alternative: use the stored note, and sign only for another key. It has two paths for the same bytes.

### The erase needs inclusion and freshness, and not completeness

Inclusion says that the bundle shows each record, that each commitment is good, and that the log holds each leaf. An absent payload is a reason of inclusion too. Freshness says that the last leaf is the newest one of the tree. The two together say that the bundle has all that the erase takes.

Completeness says if the history has each record one time: a hole of the recorder (`ORDER_HOLE`, `PART_ABSENT`), or a record that is there twice (`ORDER_TWICE`). That is a fact of the history. No new try repairs it, thus with this condition such an analysis could never be deleted with its files kept.

The bundle says it openly: when completeness has a reason, the writer adds `gaps.txt` with the reasons of the verifier. A loss that the recorder declared (`gap`) gives `ORDER_HOLE`, because no key has a `bind` now. The text says "possibly not complete", because a record that is there twice is no loss. The kernel does not read that file, thus it changes no verdict. The answer of the delete has `written_with_gaps`, the answer of a prune has `hasGaps`, and the two messages for the person say it. The check hides the document, thus `gaps.txt` holds the answer about completeness only, and not the full verdict.

Authorship is `not checked` in each bundle before the CLI registers its key, because no `bind` exists.

### The check does not read the document, and it has its own limits

`BUNDLE_LIMITS` protect a browser tab against a file of another person. Here the file is the history of our own log, which we made a moment before. The document is the expensive part: the verifier folds the history a second time. It is a copy, and the erase needs no copy. Thus the reader of the check says that `document.prov.json` is absent, and the writer compares the SHA-256 of the stored document with the newest `snapshot`.

Measured with a synthetic history of commands with three files each, about 3.6 KB for each line, one run each on a Mac with other work on it, with no document:

| Entries | History | Time | Peak of the memory | Result with 256 MiB as the memory limit | With 2 GiB |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 4 MiB | 0.1 s | 111 MiB | `pass` | `pass` |
| 160,000 | 561 MiB | 15.6 s | 730 MiB | `pass` | `pass` |
| 320,000 | 1,125 MiB | 39.2 s | 1,047 MiB | `pass` | `pass` |
| 640,000 | 2,256 MiB | 79.6 s | 1,740 MiB | `LIMIT` at entry 367,280 | `pass` |

With the limits of the kernel and with the document, the check stopped at 148,342 entries. The cost is linear: about 0.12 s and 2 to 3 MiB for each 1,000 entries. Thus the check of the CLI gives no limit, and each history that `agent.db` can hold gets its check. The file is our own, thus its size is no attack.

- Alternative: a limit, and a question to the person above it ("the export cannot be checked here"). It needs a reason in the 409, a field in the second request, a dialog in the TUI, and the same for a prune. No history above the limit is known, and the check can read it.

A long check is silent, thus the client says one time after 3 seconds that it still works: a notice in the TUI, and a line of `inflexa prune`. The timer is in the client, because the answer of the delete is one response and no stream.

**The reader must be async.** With a sync reader, `verifyBundle` never gives the event loop back: a timer of 5 ms did not run for the full 15.5 s of 160,000 entries, thus the server answers nobody. With an async reader, the event loop runs between two pages of 4 MiB.

Measured with `keepHistory` on a real `agent.db` in WAL mode, with 100,000 entries and a history of 357 MiB, one run on a Mac with other work on it: 13.5 s for the flush, the proof, the write with each `fsync`, and the check. The peak of the memory of the process was 1,033 MiB, and it was 298 MiB before. The longest stop of the event loop was 144 ms. The scope of these numbers is `keepHistory` with no `document.prov.json`. The delete also runs the trial and the erase of the log, each one as one transaction (inflexa#1423 has their times), and a document of a snapshot is one read of up to 256 MiB: 128 MiB took about 0.1 s for the read and its SHA-256.

### A folder gets its name last

Each history of a delete is one folder, and one function writes it (`writeFolder`): the bundle, and the old document of an analysis with no folder. The writer makes `<name>.<random id>.tmp`, writes and flushes each file and each folder, lets the verifier read a bundle back, and renames it. Then it flushes the folder above. When it makes `deleted-analyses`, it flushes the data folder before the write. The writer makes the temporary folder, `history`, and `legacy` one by one, and none of them with its parents: a workspace that goes away in that moment must not come back with only the export in it. Thus a folder with the name of an export is complete and good, and no other state exists to look for. When a flush after the rename fails, the writer removes the folder and gives an error. If the removal fails too, a good export stays, and the erase does not start.

The lock of a project is only in one process (`project.ts`, `projectTails`), and a prune takes no lock file. Two servers, of the dev channel and of the release, can work on one data folder. Thus the name has the random id of its write: `<slug>-<id>.<random id>` in `deleted-analyses`, and `.tmp` after it until the folder is complete. Two writes never have one name. No write replaces an older export, and a removal by the path takes only the folder of its own write. A database that a person restored can delete the same analysis again with a shorter history. The older bundle is then the only place of the longer one.

A name that a second writer can have loses a history. A prune that stops removes what it wrote. When another process has its own bundle at that path by then, that bundle goes too, and the erase of the other process takes the entries. A look at the row does not find this case, because the row is there until that erase.

In a workspace, no code removes a complete export, and a person looks for it there. Thus its name is `provenance-bundle`, or the first free one after it (`-2`). A rename onto a folder that is not empty fails (`ENOTEMPTY`), thus no writer replaces the bundle of another one. A stop leaves one temporary folder behind: in the workspace it goes to the archive, and a delete with the files removes it.

The flushes stop the event loop, also in the folder of a person on a slow drive. A bundle has a flush for the temporary folder, for `history`, for `legacy`, and for the folder above, and the move has three. They stay: the erase takes the only other copy. The export of an analysis with no entry in the log has none in the workspace, as before this change.

A delete that stops at the purge, or because the export is not the newest history, removes the history that it wrote to the data folder: the analysis stays for sure, and it still has that history. A stop of the process, and each other error of the last step, leave it: an error of a commit is no proof that the row is there.

- Cost: a delete that stopped after the bundle and runs again can have two bundles. The two are good.
- Alternative: a name with the hash of the newest leaf, and no second write for the same hash. Then a folder with that name needs its own check, and a bad one needs an answer.

### One step for the two callers: flush, then write

The route and the prune call one function, `keepHistory`. It empties the recorder, refuses when a record of the analysis still waits in memory (`isProvenanceStored` of inflexa#1417), also with `export=none`, and writes all that a delete keeps: the bundle, or the old document of an analysis with no entry. Thus no caller can forget the flush, and no other code of a delete writes an export. It gives the hash of the exported leaf and the chain hash of the old document, and the delete of the store takes the two.

### A prune leaves only the histories that have no other copy

A prune writes each history before its first purge. When it then stops, for example because the last history cannot be written, it removes each history that it wrote for an analysis that stays. Without this, each new try adds one more copy of all of them. Each answer after a first delete, also an error, names the histories that stay, because no later prune knows those analyses.

A delete that fails has two cases. When the comparison refuses, the delete wrote nothing, thus the analysis stays and its history goes. The store gives one error for each such refusal, and the callers ask `isNewerThanExport`. After each other error, nobody knows if the row is there: a commit that failed can still be on the disk after a loss of power. Then the history stays, and the answer names it. Thus the message says "the signed provenance that this prune wrote", and not "of the deleted analyses".

The comparison of the erase comes after all purges of a prune. Thus an entry that comes during the purges stops the prune when the conversations are gone already. The next prune writes the history again and completes. A comparison before each purge would only make that window smaller, and the busy gate runs again before each purge.

### The old document of an analysis with no folder

An analysis with no entry in the log can have a signed document from before the log. With an absent folder, or in a prune, no workspace can hold it. It goes to a folder of `deleted-analyses` as `provenance.json` with its attestation, with the same writer as a bundle. Before this change, a lost folder gave two files `<slug>-<id>.json`: a stop between them left a document with no attestation, and two processes could take one name. `export=none` does not stop this: that value asks for no file in the workspace, and here the document has no other copy. No link in the workspace of a person is on this path. The answer of a delete names the file `provenance.json` and not its folder, because `inflexa prov verify-file` reads that file. For a bundle, it names the folder.

The export needs the signing key. Thus a damaged key refuses such a delete and such a prune, also with no entry in the log. An analysis with no entry and no document needs no key. The person repairs the key, or deletes the files too.

### An analysis with no row has no history to keep

Another process can delete the analysis at each moment, thus "no row" is a normal state. When a step of the write fails and the row is gone, `keepHistory` answers `absent`. A prune then purges and deletes nothing for that analysis and continues with the others, and a delete answers 404. When the row goes away after the write, the last step finds no row, and the history stays.

The export of an old document (`serializeProvenance`) makes a new document for an analysis that has none. For a row that went away after the look, that is a document with only the analysis in it, and it would get a signature in the place of the stored one. Thus the export refuses an analysis with no row.

### The removal takes only what the CLI wrote

A delete with the files removes the earlier exports of the analysis from `deleted-analyses`. That folder is in the data folder, and a person can put a file there. Thus the removal takes a name only when it is `<slug>-<id>` and then a form that the CLI gives: `.<random id>` or `.<random id>.tmp`, and `.json` or `.json.sig.json` from a CLI before this change. The random id is a UUID of version 7, as the CLI makes it. In a folder of an export, it takes the files of the format one by one, and a folder only when it is empty. It looks at each path itself and not at the target of a link. When `deleted-analyses` is a link and holds such a name, the delete refuses and names it. The question before the delete names the removal.

It runs after the purge and before the erase. The disposal and the purge can fail, and the analysis must then still have each export: an older one can be the only place of a longer history. A trial that removes nothing runs before the disposal. It finds a link in the place of `deleted-analyses`, thus that refusal comes while the files and the conversations are there. One flush of `deleted-analyses` follows, because the erase after it is flushed too.

- Alternative: one recursive removal of each name with the id in it. It takes the file of a person with a similar name, or a note that a person put into a bundle.

### A file system with no flush of a folder

Linux gives `EINVAL` for the flush of a folder on a file system that has none, for example a shared folder of a virtual machine. No new try changes that, thus with an error there no analysis on it could be deleted with its files kept. `syncFolderResult` takes `EINVAL` as "nothing to flush". Each other error is an error. The copy of the database before migration 14 uses the same function. On such a file system, a loss of power can take that copy away, and the migration still runs: with a refusal, no CLI on that file system could start.

### The erase compares what the export has

`deleteAnalysis(analysisId, history)`: `{ exportedHead, chainHash }`, or `"given-up"` for a person who deletes the files too. `exportedHead` is a hash, or `null` for "the log had no entry". `chainHash` is the one of the old document, or `null` for "no signed document". The parameter is necessary, thus a caller that forgets it does not compile. The comparison is in the plan of the `redact`, and the size of the log decides the commit, thus an entry between the two signs again and compares again. For an analysis with no entry, the foreign key refuses the delete when a first entry came, and the next look compares. An exported leaf, and no entry in the log now, is a refusal too. Each write of the old document gives its row another chain hash, thus the row goes only with the exported hash: in the `WHERE` of its delete, and in the transaction of the `redact`. The writer reads the hash before it reads the document, thus a write between the two refuses the erase. A record that waits in memory is in no table, thus no comparison of the database finds it, and it would go with the row. The store asks the recorder for it after the signatures, in the synchronous step of the commit (`isNewerInMemory`). A look before an `await` has a window: an event that comes during a signature.

When it differs, the delete is an error of the last step: the message says that the analysis stays and where the archived files are, and the person deletes again. The busy gate and the lock let no work start, and the flush comes before the bundle. Thus only the last event of a cancelled run can come so late (K92 of inflexa#1417).

- Alternative: write the bundle again in the same request. The folder is in the archive then, thus the writer needs a second place and a loop, for a case of one event.

### What each delete writes

| Files | Folder | Entry in the log | It writes |
| --- | --- | --- | --- |
| kept | on disk | yes | `<workspace>/provenance-bundle`, it moves with the folder |
| kept | absent or lost | yes | `deleted-analyses/<slug>-<id>.<random id>` |
| kept | on disk | no | `<workspace>/provenance.json` or `.provn`, by `export` |
| kept | absent or lost | no | the old document, when one is stored: `deleted-analyses/<slug>-<id>.<random id>/provenance.json` |
| deleted | each | each | nothing, and it removes the earlier exports of the analysis from `deleted-analyses` |
| prune | gone | yes | `deleted-analyses/<slug>-<id>.<random id>` |
| prune | gone | no | the old document, when one is stored: `deleted-analyses/<slug>-<id>.<random id>/provenance.json` |

With an entry in the log, the value of `export` has no effect. It asks for a rendering of the old document, and the bundle holds that document with its signature (`legacy/provenance.json`).

### The move of the workspace is flushed

The bundle is in the workspace folder, and the folder moves to the archive before the erase. A file system with no journal (FAT, exFAT on a USB drive) can lose a folder when the power goes in the middle of a move. Thus the delete flushes three folders after the move: `analyses_archived`, the folder above it, because `analyses_archived` can be new, and `analyses`. A failure stops before the purge.

## The responsibility map

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| B1 | A delete that keeps the files, and a prune, erase an entry only when a bundle with it is on the disk and passed the check | `keepHistory` (`bundle.ts`), called by `deleteLadder` and `reclaimDeadAnchors`. The type of `deleteAnalysis` asks each caller | `analyses.test.ts`: "Files kept" for each `export` and each folder. `anchors.test.ts`: "A prune keeps the history" |
| B2 | A record that waits in memory, for each `export`, and a history that cannot be written or that fails its check, change nothing: 409 with the reason | `keepHistory`, before the disposal and the first purge | `analyses.test.ts`: "The bundle cannot be written". `anchors.test.ts` |
| B3 | A newer entry, a newer old document, and a record in memory stop the erase, and the next delete exports it. The three are compared in the synchronous step of the commit | `planErase` and the size of the log, `deleteAnalysisRow` and `hasOtherProvenance` in `primary_mutation.ts`, and `isNewerInMemory` in `log_store.ts` before each of the two commits | `log_store.test.ts`: "An entry after the export", three moments, one with a second process. "A document after the export", with the memory. "a record that the recorder takes during the signature", for each signature. `prov_log_schema.test.ts` and `projects.test.ts`: the answer `changed`. `anchors.test.ts` of the routes: "A first entry during a prune" |
| B4 | The parts of a bundle are for one tree, and an entry that comes during the write is not in it | `proveHistory`, `writeHistory` | `bundle.test.ts`: "An entry during the write", "The bundle of an analysis" |
| B5 | Nothing is signed on a damaged tree, or on a log that does not contain its anchored tree (`conflict`). The other verdicts of the anchor sign with a WARN, as an append does | `proveHistory`, with `anchorBefore` and the root check of `leavesOf` | `log_store.test.ts`: "A log that the store does not sign" |
| B6 | The public key of today verifies the bundle, also after a new key | `proveHistory` | `bundle.test.ts`: "A new signing key" |
| B7 | A folder with the name of an export is complete and checked, and nothing replaces it. In the data folder, no two writes have one name, thus a removal by the path takes only the folder of its own write. A success of the writer says that it is flushed, with each folder above that is new. No folder is made with its parents, thus a folder that went away does not come back | `writeFolder`, `writeParts` | `bundle.test.ts`: a fault at each write, at each flush, at the rename, and after it, for a bundle in each of its two places and for an old document. The workspace goes away before each folder. "A stop during the write". "A bundle of an earlier delete". Two writers at one time. `anchors.test.ts` of the routes: "A stopped prune and the history of another process" |
| B8 | A document goes in only when the newest `snapshot` names it | `writeParts` | `bundle.test.ts`: "A document of another snapshot" |
| B9 | A delete with the files leaves no export of the analysis in the data folder, and it takes nothing that the CLI did not write | `removeExports`, called by `deleteLadder` after the purge, and as a trial before the disposal | `bundle.test.ts`: "The person changes the decision", with the trial and the flush, and "no link is followed". `analyses.test.ts`: "The person changes the decision", and an export that is not removed |
| B10 | The old document is in the bundle, with its stored bytes and an attestation of the key of today, as each export of today | `writeParts`, with `exportAnalysisProvenance` | `bundle.test.ts`: "An analysis from before the log" |
| B11 | A history of each length can be deleted with its files kept, and the server answers other requests during the check | `checked`, `readPart` | The measurement above. `bundle.test.ts`: "A long history" |
| B12 | A history with a gap says so in the bundle, in the answer, and to the person, also when a prune stops | `checked`, `folderFate`, `anchorPrune`, `placesOf` of the route | `bundle.test.ts`: "A hole of the recorder". `commands.test.ts`, `anchors.test.ts` of the commands |
| B13 | A delete that keeps the files, and a prune, lose no old document of an analysis with no folder | `keepHistory` | `bundle.test.ts`: "the old document goes to the data folder". `anchors.test.ts`: "A prune keeps the history" |
| B14 | A tree that the proof of a bundle names is on the disk before its signature | `prove` in `log_store.ts` | `log_store.test.ts`: "A disk that refuses the flush" |
| B15 | In the data folder, a delete and a prune leave a history only of an analysis that is gone, or of one whose delete failed with no proof that it stays. The answer of a prune names each history that stays, also when the prune stops, and it calls no such analysis deleted | `reclaimDeadAnchors`, `deleteLadder`, `isNewerThanExport`, `placesOf` of the route | `anchors.test.ts` of the routes: "A history of a prune cannot be written", a prune that stops at a delete, "A first entry during a prune" with three tries, and a prune that skips an anchor or does not delete the anchors. `analyses.test.ts`: "An entry after the bundle" |
| B16 | An analysis with no row stops no prune, and no export makes a document in the place of its stored one | `keepHistory`, `serializeProvenance` in `document.ts`, `reclaimDeadAnchors`, `deleteLadder` | `bundle.test.ts`: "An analysis that goes away". `anchors.test.ts` of the routes: "Another process deletes an analysis during a prune". `analyses.test.ts`: "an analysis that another process deleted before its history gives 404" |

**Access.** The person of the machine only, through the delete and the prune. The bundle holds the commands, the names, the models, the id of the person, the salt, and the nonces: with them a third party can verify, and with them each person who has the folder can connect the rows of the log with their content. In `deleted-analyses`, only the owner can read it (0700). In the workspace, it has the mode of the other files.

**Copies.**

| Copy | Key | Writer | When it goes |
| --- | --- | --- | --- |
| The bundle, or the folder of the old document | the analysis and the random id of the write. In a workspace: `provenance-bundle`, then `-2` | `writeFolder` | never by the CLI, but for `deleted-analyses` and a delete with the files |
| `<name>.<random id>.tmp` | the random id of the write | `writeFolder` | at a failure. After a stop: at a delete with the files, else never |
| `document.prov.json` | the newest `snapshot` | the recorder writes the row, `writeBundle` copies it | with its bundle |

**At one time.**

| Pair | Result |
| --- | --- |
| The writer and an append to the same analysis | The bundle ends at its head claim. The erase compares and refuses |
| The writer and an append to another analysis | The leaves of an older tree stay, thus no effect |
| Two deletes of one analysis | The lock of the project in one process, and the lock file of the analysis for two (`analysis_guard.ts`) |
| Two writers for one analysis, for example a delete and the prune of another process | Each one has its own folder, and the two bundles are good. A writer that stops removes only its own. In one workspace, one of them can get an error at the rename, and then its delete refuses |
| The writer and an erase by another process | `read` gives an error, thus no bundle, and nothing changes |
| A delete and a prune | The lock of the project in one process. For two processes, the second one finds no row, before its history or at its last step: a delete answers "not found", and a prune continues. A history that it wrote before stays |
| A delete with the files, and a prune of another process | The prune can give its export the final name between the removal and the commit of the delete. That export stays, against B9. Accepted: the two decisions of a person disagree, and no lock is over the two processes |
| The check and other requests of the server | The reader is async, thus the server answers between two pages |

**A stop after each step** (files kept, an entry in the log). In each case before the commit, the row and the entries are there, and the same delete again is good.

| After | On the disk |
| --- | --- |
| a file of the temporary folder | The temporary folder. No code reads it |
| the rename | A good bundle in the workspace. The next try adds `-2` |
| the move of the workspace | The archive with its bundle. The next try finds no folder, and writes a second bundle to `deleted-analyses` |
| the purge | The same. An error of the purge, and a refusal of the comparison, remove what is in `deleted-analyses`, a stop of the process does not |
| the commit of the erase | The bundle, and no entry. The `redact` is in the log |

A full disk: the write of a file fails, the temporary folder goes, and the delete refuses. The person can free some space, or delete the files too.

## Risks

- [A damaged entry refuses each delete with the files kept] → the message has the reason of the verifier. The person can delete the files too, or copy them first. A bundle that hides the damage is not possible.
- [A delete needs the free space of the history a second time] → about 1.1 times the entries. The delete refuses before its first step.
- [The check of a very long history needs much memory in the process of the server] → it grows with the entries, and it has no limit. When the system stops the process, no step of the delete ran, and the person can delete the files too.
- [A delete that stopped after the move leaves the files and the bundle in `analyses_archived`, and then the person deletes the files too] → they stay there, as the archive of each stopped delete stays today. The answer of the first try named that place.
- [A closed log has entries of the analysis] → the bundle is of the open log only. No code makes a second log today. The change that adds the `successor` must write one bundle for each log with a text of the analysis, before the erase that takes them all.
- [The CLI registers its key later] → the bundle then needs the folder `keys/0/`. That change adds it to `writeBundle`, and authorship becomes a `pass`. The verifier then accepts a loss that the recorder declared, thus the change must also read `verdict.gaps` for `gaps.txt`. The test "a loss that the recorder declared" holds this.

## The answers to the questions

Linus answered them on 2026-12-31, and the decisions above have them:

1. No limit for the check of our own history, and one line for the person when it takes longer than some seconds.
2. The erase needs inclusion and freshness, and the bundle and the message say openly that the recorder has a gap.
3. The old document of an analysis with no folder goes to `deleted-analyses`.
4. A delete with the files removes the exports of the analysis from `deleted-analyses`: only the files that the CLI wrote for that analysis, by their exact names, with no link followed, and named in the question before the delete.
