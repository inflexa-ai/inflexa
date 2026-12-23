# Design

## Context

The payload of an entry is RFC 8785 text, thus the fields of each delta are sorted. The predicates are published (`vectors/README.md`). The proposal gives the motivation.

## Goals / Non-Goals

**Goals:**

- One document for one set of entries, for each reader and for each later year.
- A reader can fold one page at a time.

**Non-Goals:**

- The checks of the log: signatures, analysis ids, one content for each event, missing parts, holes in `order`. The verifier (inflexa#1104) does them.
- The recorder (inflexa#1106), and the import of the old documents (inflexa#1108).
- A PROV bundle. No Inflexa product writes one.

## Decisions

**D1. The fold is a pure function of the set of the entries.** Each single attribute is a register that keeps the value with the greatest key. Each other attribute is a union. Thus no sort and no list of the entries is necessary, and an entry can arrive at any time. Alternative: the issue proposed the slots of the log. With it, the arrival of two scopes decides a single attribute that both write.

**D2. The document is RFC 8785 text.** The log loses the insertion order, thus the sorted form is the only form that does not add information. `canonical.ts` is fixed by the published vectors. Alternative: the serializer of tsprov. Its output order is not in a contract.

**D3. A snapshot with a conflict gives `history`.** A snapshot does not say which scope and which `order` gave a value. Thus the fold cannot decide if a different value of the tail wins. Alternative: a new field in the snapshot. The predicate is published, and a full fold of the largest production run takes less than 0.1 s.

**D4. The delta has no seen state.** Two recorders must give one delta for one `eventId`, else the log answers `event_conflict`. The fold does the work of the guards: F4 for the start time, and the union for the entities.

**D5. A refusal stops the document.** A skipped entry is a loss that nobody sees. The condition is that one delta decides its refusal, thus `divideDelta` finds it before the signature. For this reason the prefix table is a constant.

**D6. In a delta, `replaced` decides the first declaration of a version.** `applyProvEventDelta` declares the version before the builder looks for it. Alternatives: the same rule in the builder, but then a document of today that lacks the first record loses the edges of the version. A deterministic id for the generation of a version changes the bytes of the documents of today.

**D7. The limit of a delta is 1 MiB less 4 KiB.** The real size of the other fields can change in a retry (`writer`), and then the parts would change.

## Risks / Trade-offs

- A run that resumes after a snapshot needs the full history → the bundle holds the history from the first leaf.
- An attribute that the later event does not give keeps the value of the earlier event, for example the duration of a pause → the same as today. The harness gives the duration.
- Each single attribute has its own register. Thus two downloads of one file from two sources give one derivation, with the source of one and the repository path of the other. The report names the source. The documents of today do the same. The fix is a source in the id of the relation, in the builder, before the recorder (inflexa#1106) writes a log. It needs no fold v2.
- A union is sorted again for each entry that adds a value. Thus the time is quadratic for one attribute that gets a new value from each entry: 8,000 such entries take 1.5 s. No builder makes such an attribute, and a faster form gives the same bytes.
- Only the caller makes sure that `divideDelta` sees a delta before the signature → the recorder must call it, and `vectors/README.md` says that a writer does not sign a refused delta.
- CI runs the corpus with the locked `tsprov` only, not with each version of the peer range → another version can write another delta, and the bytes of the fold stay the same. A test with more versions is a change of the CI policy.
- Between two scopes, the scope name decides and not the time → the report names the attribute, and the entries keep the two values.

## The responsibility map

### The rules of the bytes

A *single* attribute has one value. These are: each formal attribute of PROV-JSON (`prov:activity`, `prov:entity`, `prov:agent`, `prov:endTime`, ...), `inflexa:status`, and `inflexa:durationMs`. Each other attribute is a *set*. The list is a constant of the fold, and it does not read `PROV_UNIFY_OPTIONS`.

The *key* of an entry is (`scope`, `order`, `eventId`). The comparison of text is by UTF-16 code units, as in RFC 8785.

| # | Rule | Enforced by | Test (`src/test/fold.test.ts`) | Findings |
| --- | --- | --- | --- | --- |
| F1 | The document is the RFC 8785 text of the merged records. The bytes have no other source of an order. | `src/fold.ts:203` | corpus; the text is equal to `canonicalText` of its value | |
| F2 | The arrival has no effect: each permutation of the entries gives the same bytes and the same report. | `src/fold.ts:149`, `src/fold.ts:157` | T5: 2 and 3 writers, with one, two, and three scopes, each permutation of small histories, random ones of large histories | K3 |
| F3 | Two values of one single attribute: the entry with the greatest key gives the value. | `src/fold.ts:149` | corpus: amended attribute; two scopes; each formal attribute; no other attribute of the kernel | K2, K11, K17 |
| F4 | `prov:startTime` is the exception: the entry with the smallest key gives the value. This is the first-wins guard of `SPEC.md`, "Unify semantics". | `src/fold.ts:149` | corpus: run started two times | |
| F5 | Two values with one key (two records of one delta): the greatest text gives the value, and the smallest for F4. | `src/fold.ts:149` | unit case | |
| F6 | A set attribute holds each value of each entry. A value that is not a list is a list of one. If each entry gives the same list, the list stays as written, with its order and its duplicates. Else it is the union, sorted by the canonical text of a value, with no duplicate. A list of one is written as its value, and an empty list is no attribute. | `src/fold.ts:157` | corpus: two versions of the system agent; `inflexa:tool` keeps the call order | X1, K1, K3 |
| F7 | Records merge by section and id. No record and no attribute goes away, except the values that F3 to F5 replace. | `src/fold.ts:180` | the fold of the golden history has the content of `golden-document.json`; each statement of each delta is in the document | |
| F8 | A relation with an `_:` id has no name. Equal content is one relation. The new ids are `_:id1`, `_:id2`, ... with one count for the document: the sections in the order of their names, and in a section the relations in the order of their canonical text. | `src/fold.ts:221` | corpus: an input removed and added again; permutations | |
| F9 | The report names each single attribute that got more than one value: section, id, attribute. It is sorted, with one row for each attribute, thus the document bounds it. After a snapshot, it names only what the added entries amended. A reader that needs the full report folds from the first leaf. | `src/fold.ts:226` | corpus; the report after a snapshot | T17 |
| F10 | `part` has no effect. A divided delta gives the bytes of the whole delta. | `src/fold.ts:180` | T5: each history also with random division; one delta above 1 MiB through `divideDelta` | X4, X5, K6, K7 |
| F11 | The same entry two times has no effect. | `src/fold.ts:149`, `src/fold.ts:157` | permutations with duplicates | |
| F12 | `fold(prefix)` is the snapshot. `fold(snapshot, tail)` is `fold(all)`, or the error `history`. It is never another document. | `src/fold.ts:230` | T5: each cut of each history | X1, K1, X2, K4 |
| F20 | A text is accepted as a snapshot when its own fold is the same text, else the error is `snapshot`. The check does not show that a history exists: a document does not hold the keys, the entries, or their sizes. The caller first does the check of the signature and the digest. | `src/fold.ts:234` | the texts that are not a snapshot; the document with the deepest value | X2, X16 |
| F13 | The error `history` occurs only when a tail entry gives another value for a single attribute of the snapshot. This is the normal case for each resume of a run after a snapshot: the new status and the new end time replace those of the pause. Thus a bundle holds the history from the first leaf. | `src/fold.ts:198` | T5: the cut between a pause and a completion; no `history` for a history with no amended attribute | |
| F14 | One function (`readDelta`) decides each refusal, from ONE delta. The fold and `divideDelta` call it. It refuses: a section that is not an object, a record that is not an object, a `bundle`, a prefix that is not in the prefix table, a blank node as an element or as the value of a formal attribute, a list in the list of an attribute, and a value with no canonical text at its depth in a payload. A list of one is written as its value, thus a list in a list has the text of another value. A refused delta gives no document. It is never skipped. | `src/fold.ts:111` | one case for each | X1, K1, K5, X3, K13, T2 |
| F18 | The prefix table is a constant of fold v1: `inflexa` is `https://inflexa.ai/prov#`. A delta with another prefix or another IRI is refused before the signature. The document always has this table, thus no pair of deltas can disagree. | `src/fold.ts:18` | corpus | K12 |
| F19 | A delta that `divideDelta` accepts is never refused by the fold, together with each other accepted delta. | `src/fold.ts:267` | random pairs of accepted deltas, with random wrong ones in the input | |
| F15 | Memory is bounded by the document. The fold keeps no entry and no list of event ids. | `src/fold.ts:85` | a measurement and no test, because a limit on the heap is not stable in CI: 10 times the history, the same state | K14, T3, K8 |
| F16 | tsprov cannot change the fold in silence. The fold does not import it, and the corpus holds the deltas as data. | `src/fold.ts:1` | a test of the import; corpus | K2, K9 |
| F17 | tsprov cannot change a new delta in silence. | the corpus | corpus: the events give the committed deltas; proof with tsprov 0.6.0, which must fail | K10, X17 |

### The order rule for each case

| Case | Result |
| --- | --- |
| One scope | The greatest `order` gives a single value. The arrival has no effect. |
| Two scopes, different records | All of them are in the document. No order exists between them. |
| Two scopes, one single attribute with two values | The greater scope name gives the value: `chat:...` < `import...` < `run:...`. The report names it. Example: two chats download one file, and one generation edge stays. |
| Parts | Each part merges alone. A prefix that ends between two parts holds the records of its parts. |
| A duplicate | No effect. |
| Two events with one `scope` and one `order` (a writer defect) | The greater `eventId` gives each value, thus the status and the end time come from one event. |
| An amended attribute | F3, and the report names it. |
| A late pause after a completion | The pause has the smaller `order`, thus the completion stays. If the snapshot holds the completion, the fold of the tail gives `history`, and the full fold gives the completion. |
| An attribute that the later event does not give | The value of the earlier event stays, as today. Example: a completion with no `durationMs`. |

### The public API (for inflexa#1104 and inflexa#1106)

File `src/fold.ts`:

```ts
/** The value of the field `fold` of a snapshot. */
export const FOLD_V1 = "inflexa.ai/prov/fold/v1";

/** The predicate of an `entry` fits here as it is. */
export type FoldEntry = { eventId: string; scope: string; order: number; delta: JsonObject };

export type AmendedAttribute = { section: string; id: string; attribute: string };

export type Folded = {
    /** The exact text of the document. Its UTF-8 bytes are what a snapshot signs. */
    document: string;
    /** With a snapshot, only the attributes that the tail amended. */
    amended: AmendedAttribute[];
};

export type FoldError =
    /** An entry has a delta that `divideDelta` refuses also. `path` is for example `activity.inflexa:run-1`. */
    | { type: "delta"; eventId: string; path: string }
    /** The snapshot is not a document of this fold version. */
    | { type: "snapshot" }
    /** The tail changes a value of the snapshot. The caller must fold the full history. */
    | { type: "history" };

export type Fold = {
    /** The caller can add the entries in each order, and one page at a time. After an error it does nothing. */
    add(entry: FoldEntry): void;
    result(): Result<Folded, FoldError>;
};

export function createFoldV1(snapshot?: string): Fold;

/** Divides a delta by whole records. `part` is absent when one part is sufficient. */
export function divideDelta(delta: JsonObject): Result<{ part?: string; delta: JsonObject }[], DivideDeltaError>;
export type DivideDeltaError = { type: "delta"; path: string } | { type: "too-large"; path: string };
```

File `src/events.ts`:

```ts
/** The delta of one event. It depends on the model options, the event, and the names only. */
export function applyProvEventDelta(model: ProvDocumentModel, event: ProvEvent, names?: Pick<ProvSubject, "name" | "slug">): Result<JsonObject, ProvEventError>;
export type ProvEventError = { type: "prov_apply_failed"; cause: unknown };
```

**The verifier calls** `createFoldV1()` with no snapshot, `add(statement.predicate)` for each `entry` statement through `throughSeq`, and `result()`. Then it compares the SHA-256 of `document` with the `sha256` of the snapshot, and `document` with the file. If `snapshot.fold` is not `FOLD_V1`, its result is `FOLD_VERSION_UNKNOWN`. The fold does not do these checks, thus the verifier must: the signature, the analysis id, one content for each event and part, the missing parts, and the holes in `order`.

### The division

- The limit of one delta is 1 MiB less 4 KiB. The 4 KiB hold the longest other fields. The limit does not depend on the real fields, because `writer` can differ in a retry, and a retry must give the same parts.
- The records go in the canonical order into the last part, and a record with no room there starts a new part. The room is the exact size of the canonical text. All records of one id stay in one part. Each part holds the `prefix` section, and no part holds an empty section.
- A record above the limit, or more than 999 parts, gives `too-large`. The second case has no test, because it needs a delta of more than 500 MB. The recorder then writes a `gap`.

### The delta of one event

- Each delta declares the analysis entity. The name and the slug are in it only when the caller gives them. A name that changes between two retries makes a conflict, thus the recorder gives them only from durable state.
- `mintActionId` and `now` of the model must come from the `eventId` and from the payload. This is work of inflexa#1106.

Three builders read the document before they write (`document.ts:467`, `:973`, `:1050`). No other builder calls `getRecord`. A delta starts from a new document, thus:

| Builder | What it reads | In a delta |
| --- | --- | --- |
| `run_started` (`occurrenceTime`) | if the run has a start time | The delta always has the start time. F4 keeps the first one. |
| `session_created` of a report | if the report entity exists | The delta always has the generation and the attribution. Today an act that comes before the session start removes them (the lazy mint), thus the arrival changes the facts. In a delta it does not. A retry has the same `eventId`, thus it adds no second edge. |
| `report_version_recorded` | if the version entity exists | New rule for a delta: the generation, the attribution, and the specialization are in it only when `replaced` is false. Without it, a replaced version has two generation edges (seen in the probe). The harness makes the version id from the step key (`record-version.ts`), thus a retry of the first record reads as created. |

The new rule does not reach `applyProvEvent`: the document of today decides from its own records. If the entry of the first record is missing, the log has a `gap`, and the version has no generation in the fold.

### Copies and concurrency

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| The snapshot | subject, `throughSeq` | a recorder, inflexa#1106 | none: it is the fold of a fixed prefix | the tail after `throughSeq`, which the reader adds |

| Two operations | Result |
| --- | --- |
| Two recorders append entries of one scope | F2, F3: the same bytes for each arrival |
| Two recorders append entries of two scopes | F2: the same bytes for each arrival |
| Two recorders append one event | The log keeps one. If the reader has the two, F11 |
| An append during the read of a snapshot maker | The maker folds through its `throughSeq`, thus the new entry is in the tail |

Access: the functions are pure. They read no store and no key.

### A fold v2, later

- A new name, a new function beside `createFoldV1`, and a new corpus file. `src/fold.ts` and its corpus stay as they are.
- These changes need a v2: the list of the single attributes, the key, the numbers of the `_:` relations, a PROV bundle, or a change of the prefix table.
- These changes do not need one: a new event, a new attribute that is a set, a new tsprov.

### Questions for the user

None is open. The approval of the pull request confirms the differences from the issue that the proposal names.
