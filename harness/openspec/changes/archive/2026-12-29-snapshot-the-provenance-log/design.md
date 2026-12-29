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

The design of the log wants a snapshot at the end of a run and when a chat is idle. The two are one rule: the log took no new fact of the analysis from the recorder for 5 minutes. The loop knows it, thus it needs no signal from a run or from a chat, and a new kind of work needs none either.

The time starts when a row ends, which is where the row gets the mark that the log has it. This is the only event that comes one time for each fact. A pass, a request, and an answer of the log come again for the same fact, because the recorder sends again until the log has it. A gap that the log always refuses, and a large fact that it takes only in part, come again each 60 s. If they set the time, the analysis gets no snapshot for as long as this lasts.

- The time is in memory only. A restart in these 5 minutes costs the snapshot, and the next fact gives a new one. A row in a table would keep it, but a snapshot is a cache, and an export with no document is correct and complete without it.
- A recorder does not see the facts of another one. When two of them write one analysis, each one makes its own snapshot. The pass of an idle process can also send a fact that waits from a run of another process, and then it makes a snapshot in the middle of this run. Each one costs a read of the log and one more document, and each one is correct.
- The loop looks for a quiet analysis after each pass and each tick. When the log gives no answer for many analyses, a pass takes some minutes, and a snapshot comes later by this time. No fact waits for it, and a log with no answer gives none to the read of a snapshot either.
- 5 minutes: most pauses in a chat are shorter, thus they cause no read of the full log. An export that comes earlier has an older document or none, and it is complete without it, because it holds each entry.

### Each snapshot folds from the first leaf

The recorder reads each leaf again and never starts from an earlier document. Measured on a Mac with other work on it, with the kernel 0.14.0 and pages of 1,024 leaves: 0.2 s for 3,343 entries (5.8 MB, the largest production run) and 1.2 to 1.4 s for 20,000 (34.5 MB). The longest stop of the event loop is 66 to 89 ms.

- A start from the last document saves this work. But it needs a read of the document, a check of it, and the full fold as a second path: the kernel refuses such a start when a later entry changes a value, which each resumed run does.
- Thus a damaged document cannot reach the next one, because nothing reads it.

### The first page fixes the end

The host gives the number of the newest leaf with each page (`headSeq`), and the first page fixes the end of the read. Without it, a writer that appends during the read could move the end for all time. A page with no leaf before that end is a defect of the host, and there is no snapshot. A log that says that it has no leaf is a defect too, because it took a fact before the read.

A host can answer from memory, and then no read gives the event loop a turn. Thus the recorder gives it one between two pages. The host bounds the page.

### The recorder examines each leaf

The recorder signs what it read, for all time. A page that leaves out one leaf gives a wrong document with no error. Thus the recorder examines each leaf with the functions of the kernel:

1. The leaf follows the one before it (`advanceHead`: the number, the index, and the hash of the leaf before).
2. The envelope is the one that the leaf commits (`computeCommitment`).
3. The record has the kind of its leaf, the origin of the log, and the id of the analysis. The chain of another analysis is correct in itself.

A leaf of a kind that is not `entry`, `snapshot`, or `gap` ends the work. A `redact` says that the analysis is erased, and nobody knows what a new kind means for the document.

The recorder cannot compute the subject key, because its salt is a secret of the log. It compares the key of each leaf with the one before it, thus a wrong key of the last leaf shows too.

The next leaf commits each field of a leaf, but nothing after the last leaf commits it. The recorder proves that the last leaf is correct in itself and that it continues the chain. The host alone vouches that it is the leaf of the log. If the host gives another correct leaf there, the snapshot is a conflict for all time. The recorder has no other source to compare.

The functions of the kernel cost 26 ms for 3,343 entries. The host gives a leaf as its log has it (`leafIndex`, `leaf`, `envelope`, and `nonce` in hex), and it computes nothing.

**No check of a signature.** The log examined the signature and the key before it took the entry, and the leaf commits the envelope. The recorder knows only its own key, and an analysis can have entries of other keys. An entry with no good signature shows in the verdict of an export, with and without a snapshot.

### The last entry is the last leaf of a snapshot

`throughSeq` is the number of the last `entry`. A later `gap` or `snapshot` changes nothing in the document. It can be one part of a divided fact whose next part waits: the fold does not look at the field `part`, thus the document is the fold of the entries through that leaf, as the verifier makes it. The `eventId` is `snapshot:<throughSeq>`, thus the same entries give the same record, and the log takes it one time. With no new entry, the recorder stores the same document again and appends the same record, which changes nothing.

Two versions of the harness can give two values of `dialect` for one `throughSeq`. The log then refuses the second one with `replay-differs`. The recorder takes this answer as the end of the work, because the log has a snapshot of these entries. It cannot see if only the `dialect` is different. Thus it writes one record of the level info with the digest of its document.

### The value of `dialect`

It is the version of the PROV dialect, and the kernel owns the dialect. The kernel exports no version, thus the harness has one constant. It is the lower end of the range of the peer dependency (`^0.14.0`), and a test compares the two. Thus each host of one harness version gives one value.

### One snapshot at a time, beside the loop

A read of a large log takes many requests. If the loop waited for them, the facts of each other analysis would wait too. Thus the loop starts one snapshot and goes on, and it starts the next one when the first one ended. A snapshot uses no connection of the database.

At a stop, the recorder reads no other page. It waits for a request that started until the limit of the stop at most, as for each request (`answerOf`). The host and the signer can still finish such a request later. A document that comes so late is one that nothing names. A signature is one request of the recorder and two calls of the kernel (the public key, and then the signature), thus the second call can come after the limit. Nobody reads its answer.

### The limit of the memory

The recorder stops the fold when the fold keeps more than 128 MiB. The estimate of the kernel counts one byte for some characters that need two bytes in UTF-8. Thus the document has 256 MiB at most, which is the maximum of the format. 20,000 entries keep 22 MB. Measured near the limit: 110,000 entries (190 MB of envelopes) keep 123 MB and give a document of 81 MB in 5.3 to 7.0 s, and the longest stop of the event loop is 60 to 232 ms on a loaded Mac.

### The document goes to the host before its record

A crash between the two leaves a document that nothing names. The other order leaves a record with no document, and an export then has `NO_DOCUMENT` until the next snapshot.

The host must refuse the document after it erased the analysis. Else a snapshot that the recorder makes at that moment writes the erased content again. The harness cannot know this moment, thus the contract of `writeDocument` says it. For the same reason, the contract of `read` says that the host gives a `retry` for an erased analysis: its leaves have no envelope and no nonce any more. The host must also refuse a document with another digest than the one of the call. Else a second writer can put other bytes under the digest that a signed snapshot names. A purge of the harness is no such moment: the log keeps each entry after it.

## The responsibility map

These rows are new, or they replace the row with the same number in the design of `prov-event-store`. The other rows stay.

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| P6 | The document of a snapshot is the fold of each entry from the first leaf through `throughSeq`, and the first page fixes the end. The recorder reads the log only, and never an earlier snapshot | `foldLog` in `snapshot.ts` | Two recorders on one analysis, an append during the read, a divided entry, and an entry after a damaged snapshot. The two relations of the verifier (`SNAPSHOT_LEAF` and `SNAPSHOT_DIFFERS`), from the leaves of the log and the fold of the kernel |
| N1 | No snapshot when a leaf is absent, comes again, or is out of order, and none when the pages end before the end or do not give the end. -1 is no end, because the log took a fact before the read | `foldLog` | A page without a leaf, the same page again, two leaves in the wrong order, an empty page before the end, a page with no number of the newest leaf, with -1, and with -3 |
| N2 | No snapshot when an envelope is not the one of its leaf, when a record has another kind, origin, or analysis, when a leaf has another subject key than the one before it, when a leaf is a `redact` or of a new kind, when a record is not readable or is no statement, or when the fold refuses an entry. The host alone vouches for the last leaf | `foldLog` | Another envelope, another nonce, another key in the last leaf, the leaves of another analysis and of another origin, a record with another kind than its leaf, another type of payload, a `redact`, an entry that is no PROV-JSON |
| N3 | One set of entries gives one record. A copy and `replay-differs` end the work with no warning, and `replay-differs` gives one record of the level info | the `eventId`, `makeSnapshot` in `recorder.ts` | Two recorders after one last entry. A record with another `dialect` in the log |
| N4 | A snapshot comes not before 5 minutes after the last row of the analysis ended in this process, and a new fact starts the time again. Each row ends one time, thus nothing that comes again moves the time | `sendRows` sets the time where the rows get their mark, `startSnapshot` reads it | A fact in the quiet time, a fact that comes while the snapshot is made, a gap that the log refuses at each pass, a log that takes the first page only, and a large fact that the log takes only in part |
| N5 | The document is with the host before the record goes to the log. If the host does not take it, no record is signed | `makeSnapshot` | The order of the two calls, and a host that refuses the document |
| N6 | A snapshot stops no fact, of no analysis | `startSnapshot`, for which the loop does not wait, and the turn between two pages in `foldLog` | A read that hangs, and a fact of another analysis. A host that answers at once |
| N7 | One snapshot at a time. After the stop begins, no new one starts and no new page is read. After the limit of the stop, the recorder starts no request to the host or to the signer. A signature that started before it can still make its second call of the signer, and nobody reads the answer | `startSnapshot`, `makeSnapshot`, `answerOf` | Two quiet analyses, a stop between two pages, a stop at the last page, a stop during the write of the document, and a stop while another analysis is quiet |
| N8 | The fold keeps 128 MiB at most | `foldLog` | A fold that goes over a small limit |
| N9 | A failure is one warning, and no fact is lost | `startSnapshot` | Each function of the host and the signer with an error or a throw, and each one with no answer. The next fact then gives a snapshot |
| N10 | `dialect` is the lower end of the range of the kernel | the constant in `snapshot.ts` | The constant against `package.json` |
| N11 | The host refuses the document of an erased analysis and a document with another digest, and it gives a `retry` for a read of an erased analysis | The contract of `ProvLogStore` | None: it is a duty of the host |

**Access:**

| Caller | Action | Owner of the data | Answer |
| --- | --- | --- | --- |
| The loop of the recorder | reads the leaves of an analysis | the log of the host | The host decides with its own credential, as for `append`. No session of a person is there |
| The loop of the recorder | stores a document | the host | The same credential. The document holds nothing that the log does not hold |
| Any other code of the harness | - | - | No function of the recorder makes or gives a snapshot |

**Copies:**

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| The document at the host | the digest of its bytes | `makeSnapshot` | none: the key names the bytes, and a newer snapshot names another document | until 5 minutes after the next fact, and with no limit after a restart or a failure. The record says through which leaf it goes |
| The time when the last row ended | the analysis | `sendRows` | the start of its snapshot, or a restart | lost at a restart, which costs one snapshot |

**Concurrency:**

| Pair | Result |
| --- | --- |
| A snapshot and an append of the same analysis | The document ends at the leaf that was the newest one at the first page. The recorder that sent the new fact makes the next snapshot |
| Two snapshots of one analysis in two processes | The same last entry: one record. Another last entry: two correct records |
| A snapshot and a purge | No relation: the log keeps its entries |
| A snapshot and an erasure at the host | The host refuses the document or the record (N11) |
| A snapshot and a stop | The rule N7 |
| A snapshot and the 60 s pass | The two share the queue of the signatures and `sentAt`. A row that ends during the snapshot starts the time again, thus the next snapshot has it (N4) |

**Questions for the user:** none that stops the build. The quiet time of 5 minutes, the absent check of the signatures, and the absent reader are approved (2026-12-29).

## Risks / Trade-offs

- [A restart or a failure of the host in the quiet time] → no snapshot until the next fact of the analysis. An export then says that its document is behind or absent, and each entry is still there with its proof.
- [A chat with many pauses makes many documents] → the host can delete each one that is not the newest.
- [An analysis with more than about 100,000 entries has no new snapshot] → one warning after each quiet time. A reader folds the entries in pages.
- [Each snapshot reads the full log over the network] → 5.8 MB for the largest production run, one time after a quiet time of 5 minutes.
