# Design

## Context

- `provenance/recorder.ts` sends the kept facts to the log of the host. The loop looks each second for the analyses with new facts, and each 60 s for each fact that waits.
- `ProvLogStore` has `originOf` and `append`. The kernel has the fold (`createFoldV1`), the checks of a leaf (`advanceHead`, `computeCommitment`), and the predicate of a `snapshot`.
- More than one recorder can write one analysis. Thus no recorder knows the document, only the log does.
- `prov-kernel/vectors/README.md` owns the format. A verifier compares the document of an export with the fold of the entries. A `snapshot` whose digest or whose leaf is wrong is a `conflict` for all time (`SNAPSHOT_DIFFERS`, `SNAPSHOT_LEAF`). An absent document is only `not checked`.

## Goals / Non-Goals

**Goals:**

- An analysis with no work has a snapshot of all its entries.
- A snapshot that the recorder signs is the fold of the log, also when the host has a defect.

**Non-Goals:**

- A reader of a snapshot. No code of the harness reads the document. A host folds the later entries with the kernel, and it folds all entries when a snapshot is damaged.
- A snapshot with the transform `deidentify`.
- The removal of old documents. They are a cache of the host.

## Decisions

### The loop decides when, and no caller asks

The design of the log wants a snapshot at the end of a run and when a chat is idle. The two are one rule: the recorder sent no fact of the analysis for 60 s. The loop knows when it sent the last fact of an analysis, thus it needs no signal from a run or from a chat, and a new kind of work needs none either.

- The time is in memory only. A restart in these 60 s costs the snapshot, and the next fact gives a new one. A row in a table would keep it, but a snapshot is a cache, and an export with no document is correct and complete without it.
- A recorder does not see the facts of another one. When two of them write one analysis, each one makes its own snapshot. The cost is one more document, and the two are correct.
- 60 s: after a run, an export with the full document is possible one minute later. A longer time makes fewer documents for a chat with pauses, and a longer time in which an export has no document. A chat with 50 pauses in the largest analysis (a document of 1.3 MB) makes 65 MB.

### Each snapshot folds from the first leaf

The recorder reads each leaf again and never starts from an earlier document. Measured on a Mac with the kernel 0.14.0: 0.2 s of work for 3,343 entries (5.9 MB, the largest production run) and about 1 s for 20,000 (33.6 MB), in pages, with the event loop stopped for 47 ms at most.

- A start from the last document saves this work. But it needs a read of the document, a check of it, and the full fold as a second path: the kernel refuses such a start when a later entry changes a value, which each resumed run does.
- Thus a damaged document cannot reach the next one, because nothing reads it.

### The first page fixes the end

The host gives the number of the newest leaf with each page (`headSeq`), and the first page fixes the end of the read. Without it, a writer that appends during the read could move the end for all time. A page with no leaf before that end is a defect of the host, and there is no snapshot.

### The recorder examines each leaf

The recorder signs what it read, for all time. A page that leaves out one leaf gives a wrong document with no error. Thus the recorder does three checks for each leaf, with the functions of the kernel:

1. The leaf follows the one before it (`advanceHead`: the number, the index, and the hash of the leaf before).
2. The envelope is the one that the leaf commits (`computeCommitment`).
3. The record has the kind of its leaf, the origin of the log, and the id of the analysis. The chain of another analysis is correct in itself.

A leaf of a kind that is not `entry`, `snapshot`, or `gap` ends the work. A `redact` says that the analysis is erased, and nobody knows what a new kind means for the document. The recorder does not compare the subject keys: the id of the analysis is in each envelope, and the leaf commits it.

The three cost 26 ms for 3,343 entries. The host gives a leaf as its log has it (`leafIndex`, `leaf`, `envelope`, `nonce`), and it computes nothing.

**No check of a signature.** The log examined the signature and the key before it took the entry, and the leaf commits the envelope. The recorder knows only its own key, and an analysis can have entries of other keys. An entry with no good signature shows in the verdict of an export, with and without a snapshot.

### The last entry is the last leaf of a snapshot

`throughSeq` is the number of the last `entry`. A later `gap` or `snapshot` changes nothing in the document. The `eventId` is `snapshot:<throughSeq>`, thus the same entries give the same record, and the log takes it one time. With no new entry, the recorder stores the same document again and appends the same record, which changes nothing.

Two versions of the harness can give two values of `dialect` for one `throughSeq`. The log then refuses the second one with `replay-differs`. The recorder takes this answer as the end of the work, because the log has a snapshot of these entries.

### The value of `dialect`

It is the version of the PROV dialect, and the kernel owns the dialect. The kernel exports no version, thus the harness has one constant. It is the lower end of the range of the peer dependency (`^0.14.0`), and a test compares the two. Thus each host of one harness version gives one value.

### One snapshot at a time, beside the loop

A read of a large log takes many requests. If the loop waited for them, the facts of each other analysis would wait too. Thus the loop starts one snapshot and goes on, and it starts the next one when the first one ended. A snapshot uses no connection of the database.

At a stop, the recorder reads no other page. It waits for a request that started until the limit of the stop at most, as for each request (`answerOf`). The host can still finish such a request later. A document that comes so late is one that nothing names.

### The limit of the memory

The recorder stops the fold when the fold keeps more than 128 MiB. The estimate of the kernel counts one byte for some characters that need two bytes in UTF-8. Thus the document has 256 MiB at most, which is the maximum of the format. 20,000 entries keep 23 MB.

### The document goes to the host before its record

A crash between the two leaves a document that nothing names. The other order leaves a record with no document, and an export then has `NO_DOCUMENT` until the next snapshot.

The host must refuse the document after it erased the analysis. Else a snapshot that the recorder makes at that moment writes the erased content again. The harness cannot know this moment, thus the contract of `writeDocument` says it. A purge of the harness is no such moment: the log keeps each entry after it.

## The responsibility map

These rows are new, or they replace the row with the same number in the design of `prov-event-store`. The other rows stay.

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| P6 | The document of a snapshot is the fold of each entry from the first leaf through `throughSeq`, and the first page fixes the end. The recorder reads the log only, and never an earlier snapshot | `foldOf` in `snapshot.ts` | Two recorders on one analysis, an append during the read, a divided entry, and a damaged snapshot in the log. The verifier of the kernel accepts the bundle |
| N1 | No snapshot when a leaf is absent, comes again, or is out of order, and none when the pages end before the end | `foldOf` | A page without a leaf, the same page again, two leaves in the wrong order, an empty page before the end |
| N2 | No snapshot when an envelope is not the one of its leaf, when a record has another kind, origin, or analysis, when a leaf is a `redact` or of a new kind, or when a record is not readable | `foldOf` | Another envelope, another nonce, the leaves of another analysis and of another origin, a record with another kind than its leaf, a `redact` |
| N3 | One set of entries gives one record. A copy and `replay-differs` end the work with no warning | the `eventId`, `snapshotOf` in `recorder.ts` | Two recorders after one last entry. A record with another `dialect` in the log |
| N4 | A snapshot comes 60 s after the last fact that this recorder sent, and a new fact starts the time again | `loop` | A fact in the quiet time, and a fact that comes while the snapshot is made |
| N5 | The document is with the host before the record goes to the log. If the host does not take it, no record is signed | `snapshotOf` | The order of the two calls, and a host that refuses the document |
| N6 | A snapshot stops no fact, of no analysis | `loop` starts it and does not wait | A read that hangs, and a fact of another analysis |
| N7 | One snapshot at a time. After the stop begins, no new page is read. After the limit of the stop, nothing goes to the host or to the signer | `loop`, `foldOf`, `answerOf` | A stop between two pages, and a stop during a read that hangs |
| N8 | The fold keeps 128 MiB at most | `foldOf` | A fold that goes over a small limit |
| N9 | A failure is one warning, and no fact is lost | `loop` | A host that throws in `read` and in `writeDocument`, and a signer that throws |
| N10 | `dialect` is the lower end of the range of the kernel | the constant in `snapshot.ts` | The constant against `package.json` |
| N11 | The host refuses the document of an erased analysis | The contract of `ProvLogStore` | None: it is a duty of the host |

**Access:**

| Caller | Action | Owner of the data | Answer |
| --- | --- | --- | --- |
| The loop of the recorder | reads the leaves of an analysis | the log of the host | The host decides with its own credential, as for `append`. No session of a person is there |
| The loop of the recorder | stores a document | the host | The same credential. The document holds nothing that the log does not hold |
| Any other code of the harness | - | - | No function of the recorder makes or gives a snapshot |

**Copies:**

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| The document at the host | the digest of its bytes | `snapshotOf` | none: the key names the bytes, and a newer snapshot names another document | until 60 s after the next fact, and with no limit after a restart or a failure. The record says through which leaf it goes |
| The time of the last sent fact | the analysis | `loop` | the start of its snapshot, or a restart | lost at a restart, which costs one snapshot |

**Concurrency:**

| Pair | Result |
| --- | --- |
| A snapshot and an append of the same analysis | The document ends at the leaf that was the newest one at the first page. The recorder that sent the new fact makes the next snapshot |
| Two snapshots of one analysis in two processes | The same last entry: one record. Another last entry: two correct records |
| A snapshot and a purge | No relation: the log keeps its entries |
| A snapshot and an erasure at the host | The host refuses the document or the record (N11) |
| A snapshot and a stop | The rule N7 |
| A snapshot and the 60 s pass | The two share no state except the queue of the signatures |

**Questions for the user:** none that stops the build. Linus confirms: the 60 s, the absent check of the signatures, and that the harness has no reader of a snapshot.

## Risks / Trade-offs

- [A restart or a failure of the host in the quiet time] → no snapshot until the next fact of the analysis. An export then says that its document is behind or absent, and each entry is still there with its proof.
- [A chat with many pauses makes many documents] → the host can delete each one that is not the newest.
- [An analysis with more than about 100,000 entries has no new snapshot] → one warning after each quiet time. A reader folds the entries in pages.
- [Each snapshot reads the full log over the network] → 5.9 MB for the largest production run, one time in a quiet minute.
