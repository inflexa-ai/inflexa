# Design

## Context

A recorder in the harness will sign one entry for each provenance event (inflexa#1106). An entry is permanent, and a log refuses a second delta for one event. The kernel makes the delta. Thus the kernel must have a place for each fact of the entry before the first entry exists.

The documents that a host stores today come from the same events, with no log. Their names must stay, because a stored document is signed and a later kernel continues it.

## Goals / Non-Goals

**Goals:**

- One file has one name for its maker and for each reader, also when the reader does not know the hash.
- A read says what the reader received, and it says so when nobody knows it.
- Two acts never give one activity.
- An event with no new field gives the bytes of today.

**Non-Goals:**

- The recorder, and the choice of the identity of each file. The kernel takes the identity that the recorder gives.
- A new name for the files of a stored document.
- A time for a command. Its only clock is not stable in a second run of the step.
- An identity for the files of `report_derivation_run`. The event names them by path and hash, as today. The change that records a report decides it, before a host turns the recorder on. A new optional field changes no entry.
- The run of a read by an agent that has a run and no step, for example a planner. `file_read` has the call only. The change that records these reads decides it, with the same condition.

## Decisions

### An identity is an option of the key, and not a second kind of file

`ProvFileKey` is a path with a hash, with an identity, or with both. The identity has the members `analysisId`, `runId`, and `version`. When it is there, the digest of the name is over the RFC 8785 text of `[analysisId, path, version]`, with `null` for an absent member. Else the digest is over `path|hash`, as today. The name of a file with an identity has a marker: `file-id-{digest}`.

- **The hash is not in the name.** The maker of an output knows its hash, and a reader of a later run knows only its path. With the hash in the name, the two give two entities, and the lineage between the two runs is lost.
- **The version tells apart the files that one path held.** Its form is `sha256:{hex}`, `version:{text of the host}`, or `unknown:{place of the read}`. It is absent when a path holds one file only, for example an output of a completed step.
- **The run is an attribute only.** Not each reader knows it.
- **RFC 8785 text and not a join with `|`.** A path and a version can have each character, thus a join needs a condition on them. The text needs none. The kernel refuses a member of the name that is not well-formed Unicode, because it has no canonical form. The run is not in the name.
- **The marker and not the text keeps the two forms apart.** A hash of a host can be each text, thus the text of an identity can be equal to a `path|hash`. A digest has no hyphen, thus `id-` never starts one. The marker also tells the read model which files have an identity.
- **One identity has one content.** The recorder must hold this, and `SPEC.md` gives the condition. The fold does not report two hashes of one identity, because it compares formal times and ends only.
- `ProvUsedInputRef.analysisId` stays for a key with no identity. A key with an identity takes the analysis from it, thus the entity has one source for this attribute.

A key with no hash and no identity is an error, and the types refuse it.

### The facts of a read are on the relation

The version, the ranges, the digest, and the reason `unidentified` are attributes of `used`. Two steps can read two parts of one file, and the file stays one entity.

- **One read is one relation.** The id of `used` has the digest of the four facts. An activity can read two parts of one file. With one id, the fold makes a set of the ranges and a set of the digests, and nobody can tell which digest belongs to which part. Two reads with the same facts are one relation, thus a call that runs again changes nothing.
- `inflexa:digest` is `none` when the event gives no digest. Thus an absent digest is a statement, and a reader can tell it from a kernel that knew no digest.
- **Only a file with an identity has these facts.** The kernel refuses facts on each other file, because the stored documents have none and a dropped fact is a silent loss.
- No ranges and a digest is the whole file. No ranges and no digest does not say the parts: nobody knows them, or they are too many for one entry.
- `inflexa:ranges` is one text, for example `bytes=0-9,20-29` or `pages=2-4`. A list attribute is a set, and the fold sorts the values of two different lists. The first and the last unit are in the range, as in RFC 9110.
- `digest` has the form `{scheme}:{hex}`. The host owns the scheme, because a host can hash a file in blocks.
- The version of the read is the one of the identity when the event gives none. Thus the record has one source for it.
- A command and a script also declare the entity of each file that they read, but only for a file with an identity. In a log, this read can be the only record that names the file. A command declares each output with an identity for the same reason. For each other file the edge alone stays, as today.
- A command that ran a script which it also wrote has one `used` edge to it. An input with the path and the analysis of the script wins over the output: the command read the input, and the output is a later version. A command whose output has no identity keeps the two edges of a stored document.

### The key of a call replaces the parts of its name

`callKey` is a SHA-256 in lowercase hex over the turn or the step, and the call id. The digest of the name is over this text only. It has no `|`, thus it is never equal to `{thread}|{call id}`.

- The recorder makes the key, because only the harness knows the turn. The kernel makes no rule about its parts, but it refuses a key that is not 64 hex characters.
- A command with a key is one activity also when it has no output. Today all commands with no output of one step are one activity, with a set of texts.
- With no key, a download that a step asked for has the step in its name, as a call has.
- **The id of a generation gets the activity.** `inflexa:gen-{fileDigest}-{digest(activity)}`. Two calls can write the same bytes to one path, and each one generated the file. With one id, the fold keeps the later call only, and it reports the first one as amended. The key alone is not sufficient: one call can write a script and run it, and then two activities have one key. PROV permits two generations of one entity by two activities. The id has the activity when the file has an identity or the act has a key. With none of the two, it is the id of today.

### The times

A call, a script, and a download take `startedAtMs`, and their activity starts at it. The kernel records no end, because the event does not know one. A call that runs again can give a later time. With an end, the fold keeps the first start and the last end, which is a false duration. With the start only, it keeps the first one. The activity of a command has no time.

### Whether the reads are complete is an event

`step_reads` puts `inflexa:reads` on the activity of the step: `complete`, or a word that gives the reason. It is not a field of `step_completed`, because a step can end from outside its body, and then the writer of the end does not know the reads. A step without the attribute says nothing about its reads.

### The models and the folders

- `step_completed.model` takes one model or a list. A second field gives two sources of one fact. An empty list is a step that ended before the first reply.
- `session_created.model` is optional. A person opens a session, and no model drives it.
- `inflexa:folder` is a list of the canonical paths `/project/{id}`. A name of a folder can hold the name of a person, thus the event has none. An empty list gives no attribute, thus it becomes the word `none`. `unknown` says that the host gave no answer. A path starts with `/`, thus no path is one of the two words.

### One table has the form of each text that is not free

`FORMS` holds the form of the key, the version, the digest, the ranges, the reason of an unidentified read, the word of `step_reads`, and the path of a folder. `formed` refuses an event with another text. An entry is permanent, and the message of an error can hold the name of a person. The recorder records a `gap` for a refused event (a later change), thus a form that is too narrow loses an event. These are the texts that the hosts of today give:

| Text | Who gives it | Real texts |
| --- | --- | --- |
| The key | The recorder | A SHA-256 in hex |
| The version | The harness, for the bytes that it made | `sha256:` and 64 hex characters (`computeSha256`) |
| | The harness, for a file on a disk | The inode, the size, and two times in nanoseconds (`diskVersionOf`) |
| | A host with an object storage | A version id, an entity tag with its quotes, or a generation number |
| | The recorder, for a read that nobody can identify | The run and the step, or the hash of a call |
| The digest | The harness, or the reader of a host | SHA-256 or BLAKE3, thus 64 hex characters. The scheme can have a hyphen |
| The words | The recorder, and the reason of a host as it is | `complete`, `cut`, `damaged`, and `too_long` with an underscore |
| A folder | The host. The harness refuses each id that is not `isSafeId` | A UUID. The form is the one of `isSafeId` |

The version and the scheme of a digest stay free text for the audit.

`applyProvEventDelta` also refuses an event with a text that is not well-formed Unicode. `divideDelta` does so for each text of the delta. But a read of a file with no identity gives only a digest of its path, thus the delta does not show the text.

### The audit reads the values of JSON text

`inflexa:templateSettings` and `inflexa:templateOverrides` are JSON text. The audit runs each rule on the text, on each string alone, and on `{label}={value}` for each string and each number. The label is the key. For `{ name, value }` it is the name, and for `{ slot, reason }` it is the slot, because these are the forms that the kernel writes. A value of a setting is a scalar or a list of scalars (`ProvTemplateRender.settings`), thus the audit gives no label of a parent to an object below it, and it does not parse a string again. The walk has no recursion and goes to each member one time, because a document can hold text of any depth. A text that is not JSON has one form, the text.

The name of a hash attribute alone never hides a value, because a document can come from another writer. For a hash, a digest, a version, and a commit, the audit takes away the 40 to 128 hex characters at the end and reads the rest. Thus it reads the scheme of a digest and the version of a host. It skips ranges with their form, the version of a file on a disk, which is four numbers, and the two words of a folder. `inflexa:folder` is a path for the allowlist.

## The rules of this change

| Rule | Place | Test | Findings |
| --- | --- | --- | --- |
| R1. The maker and a reader with no hash give one entity | `fileDigest` in `src/document.ts` | `log_fields.test.ts`, "the maker and a reader that does not know the hash give one entity" | C1, T1 |
| R2. Two different `(analysis, path, version)` never give one name, also beside each `(path, hash)` | `fileDigest`, the marker `id-` | `names.test.ts`, "a file with an identity": each text in each member, with an injective digest | C1, T1 |
| R3. A file has a hash or an identity. Each text of an event of a log is well-formed Unicode, thus no digest reads two texts as one | `fileDigest`, and the type `ProvFileKey`. `applyProvEventDelta` for each text of the event | `log_fields.test.ts`, "the kernel refuses" and "two paths that are not well-formed Unicode" | C5, C21 |
| R4. A read of a file with an identity has a digest or `none`. A file with no identity has no facts, and the kernel refuses them | `readAttributes` | `log_fields.test.ts`, "what a read received" and "the kernel refuses" | C4, K4, K9, K10, K11, T4 |
| R5. One read is one relation, and its facts stay together. No fact is in the name of a file | `appendUsed` | `log_fields.test.ts`, "two reads of one file by one script are two relations" | K3, C4, K4 |
| R6. A delta names each file with an identity that a command or a script read or wrote | `appendKeyedRead`, `appendCommandExecuted` | `log_fields.test.ts`, "names each file that it read" and "names each file that it wrote" | K6 |
| R7. Two calls never give one activity: the host gives a SHA-256 of the turn or the step, and the call id | `callDigest`, `commandGroupDigest` | `log_fields.test.ts`, "one call id in two turns" and "two downloads of two steps". `names.test.ts`: a key beside each name with no key | K2, T2 |
| R8. Two activities that write one file with an identity, or with a key, have two generations | `generationId` | `log_fields.test.ts`, "two calls that wrote the same bytes" and "a call and a command with one key". `names.test.ts`, "over each mixture" | K1, C20 |
| R9. Each id of a relation has one pair of ends. The exceptions are the generation of a stored document (one for each file), and a step id that ends with the digest of a file (`SPEC.md` names it) | `src/document.ts` | `names.test.ts`: each event of the corpus, one key for a call of each kind, and each mixture of a hash or an identity with a key or none | K1, K2, C20, K20 |
| R10. An act has a start time only when its event gives one, and never an end time | `startOf` | `log_fields.test.ts`, "the time of an act" | K7 |
| R11. A step says whether its reads are complete, and its end changes nothing of it | `appendStepReads` | `log_fields.test.ts`, "the reads of a step" |  |
| R12. No folder, unknown folders, and no question are three different records | `appendRunStarted` | `log_fields.test.ts`, "the folders of a run" |  |
| R13. An event with no new field gives the statements of the kernel before this change | each builder | The golden document, and each published delta of `fold.json` |  |
| R14. No text that the kernel accepts is in an attribute of a delta and hidden from the audit. The name of a hash attribute alone never hides a value | `freeText` and `jsonForms` in `src/phi_audit.ts` | `phi_audit.test.ts`, "no text of an event is in its delta and hidden from the audit": free text in each text of each event of the corpus. "reads the JSON of a template" | K12, K13, K21, K29, T3, T6, T20, T21 |
| R15. The lookup finds a file by the members of its name, and only a file with an identity has them | `findFileEntity` and `toEntityNode` in `src/lineage.ts` | `lineage.test.ts`, "a file with an identity" | C2, K14 |
| R16. Two steps never give one activity: a run id is a UUID, and a step id has only `[A-Za-z0-9._-]` | The harness. The kernel does not check it | `names.test.ts`: each text as the step id |  |
| R17. One table gives the form of each text of a host that is not free. The kernel refuses each other text, and it takes each text that a host of today gives | `FORMS` and `formed` in `src/document.ts` | `log_fields.test.ts`, "the kernel refuses" and "the kernel takes": a row for each kind of real text | K5, T2, T3, C22, K22, K23, K25 |
| R18. A command used the version of its script that it read, and not the one that it wrote after. An input of another analysis is not this script | `appendCommandExecuted` | `log_fields.test.ts`, "a command that wrote its script again" and "an input of another analysis" | C3, K17, K24 |
| R19. One identity has one content and one run | The recorder (a later change). `SPEC.md` gives the condition | missing, with the recorder | K8, T5, T22 |
| R20. The relation of one read has room in one entry. If the ranges are too long, the event has no ranges and no digest | The recorder (a later change). `SPEC.md` gives the condition. `divideDelta` gives `too-large`, and never silence | `fold.test.ts`, "too-large". The recorder: missing | K28 |

A name with no identity and no key keeps the conditions that `SPEC.md` gives.

The kernel has no caller to authorize, no copy of a state, and no operation that runs beside another one: each builder is a pure function of one event. Thus the change has no table of access, of copies, or of concurrency. No question for the user is open.

## Risks / Trade-offs

- [A recorder gives an identity for a file in one event and only a hash in another one] → The file has two entities. The recorder has one function that makes each key (a later change).
- [The recorder gives one identity for two contents] → The file has two values of `inflexa:hash`, and nothing reports it. The recorder gives a version to each file whose path can hold two contents (a later change).
- [A document with two generations of one file] → No kernel before this change gave two. The lineage model keeps each one, and a walk from the file reaches the two calls (`lineage.test.ts`).
- [The audit now finds a value in a stored document that passed before] → The value was there, and the audit did not see it. The PR names the change.
- [A name of a record holds an id with personal data] → The audit reads the attributes and the name of the agent of a person. It does not read the other names, the pointers of the relations to an entity, an activity, or an agent, `prov:type`, and the times. A model can give a step the id `patient-id-12345678`. The delta of a command then has it only in names. The audit finds it on `inflexa:stepId`, which `step_reads` and `step_completed` put on the step. A rule over the names gives false alarms, because a digest can start with `mrn`.
- [A setting has a very long label and many values] → Each rule is linear in its text, but the audit repeats the label before each value. Thus the time and the memory grow with the product of the two. No template has such a label, but another writer can make one: 65,574 characters take 19 s in Node.
- [A pattern of a caller for digits finds the generation number or the entity tag of an object] → It is a text of a host, and the audit cannot know that no person is in it. A false alarm costs a look.
