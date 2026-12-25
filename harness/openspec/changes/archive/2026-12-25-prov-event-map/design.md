# Design

## Context

The provenance of an analysis moves into a signed, append-only log. The log refuses a second content for one `eventId`, and a reader finds a loss by the hole in the `order` of a `scope`. Thus the names must be correct before the first entry.

Today the harness reports its acts through `ProvenanceSeam` (`src/provenance/seam.ts`), and each host maps them to the events of the kernel. The two event unions there have no turn, no time for most acts, and no read of a chat. They stay until each host moves to the log, and this change does not touch them.

`applyProvEventDelta` of `@inflexa-ai/prov-kernel` makes the delta of one event. It takes an identity for a file, a key for a call, and the facts of a read (inflexa#1268).

## Goals / Non-Goals

**Goals:**

- One place decides the name, the group, and the content of each entry.
- One place decides the name of each file.
- A fact that no one gave a name does not compile.

**Non-Goals:**

- The store of the entries, the `order`, the signature, and the append. The next change adds them.
- The places that report the facts. Each one comes later, and the types here say what it must know.
- One copy of the kernel in a build of a host. The front door of the harness does not import these files yet. The change that adds the recorder to the front door also makes sure of the one copy.
- The agent of a step. inflexa#1064 decides it.

## Decisions

### One function from a fact to an entry

`entryOf(fact, actors, digest?)` in `event-map.ts` gives `{ analysisId, eventId, scope }` with a `delta`, or with a `gap` and its reason. One exhaustive `switch` gives the name, the scope, and the event of the kernel together, thus the name and the content cannot disagree, and a new kind of fact with no name is a type error.

- **The delta is here and not in the store.** The kernel wants a clock and an id for each act. The two come from the fact. With the delta in another place, that place must know which facts have a time.
- **A new union and not the ones of `seam.ts`.** The old ones miss the turn, the time, the command, and the reads, and they go away with the last host that uses them. The types of the kernel are used where the shape is the same.
- **A failure is a value.** The event of the kernel is made after the name is known. Thus a host that throws, a text that the kernel refuses, and a bad time each give a `gap` with the correct `eventId`, and never a throw into the work of a person.
- **`digest` is the one of the host.** A host whose analyses already have a document gives the digest of that document, thus the agents and the reports keep their names. A call and a file do not: the log names them from a key and an identity, which that document does not have.
- **The action id of a fact is the hash of its analysis and its `eventId`.** Each analysis has the `eventId` `created`, and two analyses must not share one activity.
- **The size of an entry is a matter of the store.** The kernel divides a large delta into parts, and it refuses one record above its limit. The store of the next change divides the delta, thus it makes that gap.
- `gap` reasons of this change: `bad-id`, `refused`, and `interrupted`.

### The ids

`#(a, b)` is the SHA-256, in lowercase hex, of the RFC 8785 text of the list `[a, b]`. The lists hold texts, `null`, and lists only, and for these `JSON.stringify` gives the RFC 8785 text. It also gives a text for a lone surrogate, thus each fact has an `eventId`, also one that the kernel refuses.

- A path, a step id, a call id, and a turn id have no maximum length, and an `eventId` has a maximum of 256 bytes. Thus they are always in a `#`.
- A run id and a thread id stay readable. An id with a character outside `[A-Za-z0-9_-]`, or with more than 100 characters, becomes the character `#` and its hash. The character keeps it apart from an id that is itself 64 hex characters.
- `C` names one tool call: `#(run id, step id, call id)` in a step, and `#(turn id, call id)` for each other call. A model provider makes the call id, and it is unique in one agent loop only. `C` is also the `callKey` of the kernel, thus two calls are two activities.
- A set is sorted by the text of its members, and a member that is there two times counts one time.

| Fact | `eventId` | Scope | Actor |
| --- | --- | --- | --- |
| The analysis was created | `created` | `analysis` | the person |
| A plan was approved | `run:R/approved` | `run:R` | the person |
| A run started | `run:R/started` | `run:R` | the starter |
| A run ended | `run:R/end:body` or `run:R/end:external` | `run:R` | nobody |
| A step ended | `run:R/step:#(S)/end` | `run:R` | the program |
| The reads of a step are complete, or not | `run:R/step:#(S)/reads` | `run:R` | the program |
| A command ran | `run:R/step:#(S)/command:#(call id)` | `run:R` | the program |
| A step wrote a file | `run:R/step:#(S)/file:#(path, hash)` | `run:R` | the program |
| A step read a file | `run:R/step:#(S)/read:#(analysis, path, version)` | `run:R` | the program |
| A turn wrote a file | `call:C/file:#(path, hash)` | `chat:T` | the person |
| A turn read a file | `call:C/read:#(analysis, path)` | `chat:T` | the person |
| A script ran | `call:C/script:#(set of path, hash)` | `chat:T` | the person |
| Files were downloaded | `call:C/download:#(request key, set of path, version)` | `chat:T`, in a step `run:R` | the person, in a step the program |
| A session started | `session:T/created` | `chat:T` | the person |
| A block of a report was added, changed, removed, or moved | `call:C/add:#(block id)`, `change`, `remove`, `move` | `chat:T` | the person |
| The title of a report was set | `call:C/title` | `chat:T` | the person |
| A report table was derived | `session:T/table:#(path)` | `chat:T` | the person |
| A report was previewed | `call:C/preview` | `chat:T` | the person |
| A version of a report was recorded | `call:C/version` | `chat:T` | the person |
| A call was cut | `call:C/interrupted` | `chat:T` | none, a gap |
| A turn was cut | `turn:#(turn id)/interrupted` | `chat:T` | none, a gap |

- **A turn of a run agent during its run has the scope `run:R`, and the starter of the run as its actor.** The run agent acts for the run, and on a host with no account the stored run names no person.
- The kernel writes no actor for the end of a run, because the start of the run names it. Thus the fact holds no person, and the function does not ask the host.
- The start of a turn decides if it is a turn of a run, thus a call that runs again has the same scope. The fact always says it: `runId` is the run or `null`.
- The exit code `-1` is the record of today for a command whose machine died, and for a process that a signal ended. The entry does not tell the two apart.
- The two ends of a run are two facts, because in a rare crash the body and an outside writer each end it. The later one wins in the document.
- A command has no hash of its outputs in its id: all commands with no output have one set of outputs.
- A script that ran two times is one call. Thus its two sets of files are two facts, and the document has one activity, which made the files of the two. The fold reports its second start time as amended.
- A write has the hash in its id. When two calls of one step write the same bytes to one path, the two writes are one fact, also with other bytes between them, and the log names the first call. The file is one version, and it has one maker.
- A read of a turn has no version in its id, because the file can change between two runs of one call. The log then keeps the first stored fact, and the store of the next change drops the second one. A read of a step has the version when the name of the file has one. Thus a step that runs again and reads another version of a file of the project gives a second fact. An output has one name, thus a second read of it is the first fact again.
- A range is never in an id. A step gives one fact for each file that it read, and the caller puts each range that the step received into the one list of the fact. When nobody can join the digests of the ranges, the fact has no digest. When the version of a file changed during one run of the step, nobody can say which bytes the step received. The caller then gives the reason `version-changed`, thus the file is one that nobody can identify, and the step has one fact for it.

### The name of a file

The kernel names a file by the analysis that made it, its path, and its version. The hash is an attribute, because not each reader knows it. `file-name.ts` selects the three.

**The place of a path** (`placeOf`). A path of the own tree, `/{analysis}/...`, and a path in the output folder of an analysis in the project give one place: the analysis and the path in its tree. The function resolves the path as a file system does, from the root of the analysis, thus each spelling gives one place.

- The folder of an analysis that is inside the folder of another one wins. The comparison is on whole segments.
- An output folder can be the root of a source folder, and then each file of a person is below it. Thus a path maps back only when the rest starts with `runs/{UUID}/`, `report-sessions/{id}/`, or `conversation-sessions/{id}/`, which only the harness makes. `reports/` is not in the list: no code of the harness makes it, and it is a usual name for a folder of a person.
- Two analyses with the same output folder: nobody can say which one made the file, thus it stays a file of the project.
- A path that is in no analysis and in no source folder has no place, for example `/usr/lib/x.py`. The caller records nothing for it. The id of an analysis in a log is a UUID, thus `/usr` is never one.
- The list of the other analyses in a view has a limit, thus a view can leave out the maker of a project path. The path is then a file of the project, or a file of the analysis of an outer folder. `placeOf` cannot see that. The change that records the reads makes the port of the host name the analysis of each project path that it asks for. No caller exists before it.

**What the harness knows of the bytes** (`fileOf(place, bytes)`). The name is permanent, and it depends on this knowledge. Thus the knowledge is a closed union, and no value that changes a name has a default: a caller that does not know a value must say so.

| `bytes` | What the caller knows |
| --- | --- |
| `written` | The hash, the size, and if they are the last bytes of the path (`isLast`). A step that removed the file left no last bytes, thus each write to it is an earlier version |
| `own` | The same for a read of a file that the own step wrote: the write that made the bytes gives the name |
| `downloaded` | The version of the host |
| `read` | The size and the version that the host gave, or `null`, and one of three values for the item of the place: the item, `none` when the place has no item and its step ended before the read, or `not-ended` when nobody can show that the step ended |
| `unidentified` | Why nobody can identify the bytes, and who read them |

**The evidence for a name with no version.** This name says that the bytes are the last ones of a step that ended. Only `ownFile` gives it, and each of its callers holds the evidence:

| `bytes` | Evidence | Who will have it |
| --- | --- | --- |
| `written`, `own` | `isLast`: the file on the disk at the end of the step has this hash | The end of a step that completes, which compares the hashes for its items already |
| `read` with an item | The end of a step writes the items of the step, after its last command | The lookup of the item, from before the read |
| `read` with `none` | The row of the step has an end from before the read, and the machine of the step is gone. A step that failed or that a cancel ended can have a machine for some more time | The lookup of the item, which also gives the state of the step. For the synthesis, it is the reserved row of the run |
| `downloaded`, `unidentified`, `read` with `not-ended` | They never give this name | |

- A read of a step compares the end of the other step with its own start, because the reads are known only at the end of the reader. A read of a call looks before it reads the bytes.
- When the harness has no row of the step, the value is `not-ended`.
- A step that fails, that is blocked, or that a cancel ends compares no hash. Thus it can give no `isLast`, and the change that records the steps stores only its end, and that its reads are cut. A download of the step has its own entry already. No maker names a file of such a step, and each reader after its end gives it the name with no version.
- A cancel does not stop a write of the harness process that started before it. Such a write can come some milliseconds after the end of the step.

**The version.**

| File | Analysis | Version |
| --- | --- | --- |
| A file below `runs/{UUID}/`: an output, a member of a dataset, the synthesis | the maker | none. A step that ended never writes again, thus the path is one file |
| An earlier version of it in its step, for example an edited script, for the maker and for a command of the step that read it. A write with the last bytes of the path is not an earlier version | the maker | its hash |
| A file that a chat or a report session wrote | the maker | its hash |
| A file at one of these paths whose size is not the size of the item, and a file of a step that did not end | the analysis of the path | `version:` and the version of the read |
| A file of the project | none | `version:` and the version of the read |
| Each other file of an analysis, for example below `imports/` | the analysis | `version:` and the version of the read |
| A read that nobody can identify | as above | `unknown:` and the step or the call. A command gives its call for a file of its own step, because the step can write the file again between two commands |

- No row uses a time: the item has the clock of the database, and the file has the clock of its file system.
- When nobody knows which write of the own step made the bytes of a read, the read is `unidentified`.
- A read of a file of a step that still runs, for example by a chat, has another name than the write that made the bytes. The step can write the file again, and nobody can say which of its writes the reader saw.
- An output of a command that a later command replaced has no hash, because the end of the step is the first moment that hashes a file. Thus the entry of the first command does not name it. The record of today drops it too.
- A hash is `sha256:` and 64 lowercase hex characters, as each hash of the harness. An item with another text has no hash for this function, thus a hash is never a version of a host.
- A member of a dataset has no size to compare, because its item holds the size of the whole folder. Thus a changed member keeps the name of its maker at each size.
- A file below `runs/{UUID}/` with no item has the name of an output of that run, for example a file of a failed step. A file that a person saves there gets this name too, and with it the run as its maker. The path is the only evidence, and with the version of the host the file has another name after each move.
- The run of the maker comes from the path. Thus the maker and each reader give the same run. A changed file has no run, because nobody knows who changed it.
- The size is the only thing that tells a changed output from the one of its maker: the item has a version of the host only after the host stored the file, the same file on a disk has another one, and nobody reads a file only to hash it. Thus an output, or a file of a chat, that somebody replaced with a file of the same size keeps the name of its maker. Each read has the version that the reader received, on the relation, thus two reads of such a file show two versions. This is the limit of the first row.
- The source of a read comes from the name: `project`, `artifact` for a file that the harness made, and `input` for each other file of an analysis (`sourceOf`). An input of a command that is in the folder of its own step is `own` (`entryOf`, which knows the step). The caller cannot give another one.

### The host names the actors

`ProvActors` has `program()`, `person(userId)`, `starterOf(userId)`, and `providerOf(modelId)`. The harness knows the id of the model that answered. Only the host knows the vendor. Without one, the name is `unknown/{model}`.

### The dependency is a peer

A host has the kernel for its log, thus one version must serve the two. `tsprov` stays the peer of the kernel, and the harness never imports it.

## The rules of this change

| Rule | Place | Test | Findings |
| --- | --- | --- | --- |
| E1. The same fact gives the same `eventId` and scope, whatever its other values are | `event-map.ts` | "the name of a fact has only the values that identify it" | |
| E2. Two facts never have one `eventId`, with each text in each id | `event-id.ts`, `event-map.ts` | "two facts never have one eventId" | |
| E3. Each kind of fact has a name and a scope | the `switch` in `event-map.ts`, with a `never` default | The golden table is a record over each kind, thus a kind with no row is a type error | |
| E4. Each `eventId` and scope has at most 256 bytes and no control character | `idText`, `hashOf` in `event-id.ts` | "the log takes each golden entry", with ids of 300 characters and a control character | |
| E5. Two calls never give one activity | `callKeyOf` in `event-id.ts` | "one call id in two turns", "one call id in two runs with one step id, and in two steps of one run", "the key of a command", "two acts of one call", "the creations of two analyses" | K6, K7, K30 |
| E6. Each time in a delta comes from the fact | `entryOf` | "two clocks", and no golden delta holds the year 1970 | |
| E7. No failure throws, and each one is a gap with the name of its fact | `entryOf` | "a fact with no entry is a gap" | |
| E8. A run id that is not a UUID gives a gap | `entryOf` | "a run id that is not a UUID" | |
| E9. The kernel takes each kind of entry: the delta, the division, the signature, and the fold | `event-map.ts` | "the log takes each golden entry" | C48 |
| E10. An actor is what the host gives for its role, and the host is asked for this role only. A person is an opaque id | `event-map.ts` | "the entry of each fact", on two hosts, and "the table of a report is an act of the person" | C32, K29, K35 |
| E11. Each value of a fact is in its delta or in its name. Two exceptions: the entry of a report table does not name its call and its turn, but the entry of the script that made the table does. The entry of a command holds its script as a file that it read, thus it does not say which of two scripts with one file name ran | `event-map.ts` | "each value of the fact is in the delta", "the write of a file names the activity that made it", "a script says if it came to its end" | C23, C40, K6, K9, K23, K36 |
| N1. One output has one name for its maker and each reader, with each spelling of its path | `placeOf`, `ownFile` | "one output has one name", "each spelling of a path", "a command that ran a script, and then its edit" | C2, K1, K2, K12, K27, T2 |
| N2. Two contents of one path have two names when the hash of the maker, the size of an output or of a file of a chat, or the version of each other file tells them apart. A name with no version belongs to the last bytes of a step that ended, with the limits above, and each kind of `Bytes` that gives it holds the evidence | `ownFile` and its callers | "the step wrote A, B, and C, and then the step removed the file", "a read of a file of a step that did not end", and a test for each row of the table | C22, K21, K31, K37, K40 |
| N3. One identity has one content and one run, with the limits of N2 | `file-name.ts` | "one name has one content and one run", over each path, each content, and each kind of knowledge | |
| N4. A read that nobody can identify has a reason, also for a file of its own step, and two of them are two files | the kind `unidentified`, the only one with a reason | "a read that nobody can identify", "a file of its own step that changed during a command" | C21, K22, K32 |
| N5. The source of a project file is `project`, and only a folder of the harness gives a path of the project its maker | `sourceOf`, `isOfHarness` | "the source of a file", "an output folder at the root of a source folder" | C3, C24, K13, K28 |
| N6. Each file of a command, a step, a script, a call, and a download has an identity, thus a script that a command wrote and ran has one `used` relation | the type `NamedFile` | "a command that ran the script that it wrote" | |
| N7. The caller says what it knows. No default stands for an unknown value in a name or in a scope | the union `Bytes`, `runId` of `InTurn` | "no value that changes a name has a default", which the typecheck does | C21, K21, K31, K34, K38 |

Each function is pure. Thus the change has no copy of a state, no operation that runs beside another one, and no caller to authorize.

## Risks / Trade-offs

- [A later change needs another form of an `eventId`] → After the first host writes a log, the old and the new form are two facts. No host writes one yet, thus the forms can change until then.
- [A file that a chat wrote outside its session folder, for example `notes.md`, is read through the project] → It has two names: the maker's, and a file of the project. The path does not show who made it, and a false maker is worse.
- [A file of a chat or of a report session has no item for a reader, because the write of the item failed, or the file changed after the start of the step] → The reader has only the version of the host. The file then has two names, and the read shows its version.
- [A file below `imports/` that an old version of the harness wrote] → No code of the harness writes there now. The old file has no item and no hash, thus its name has the version of the host, and the file has another name after its move. A file that a chat writes there has an item with its hash, and it keeps its name.
- [A person has a folder with the name of a session folder at the root of an output folder, for example `report-sessions/2025/`] → Its files get the analysis as their maker. The id of a session is a text of the host, thus the path does not tell the two apart.
- [A disk that ignores the case of a path] → `Runs/...` and `runs/...` are two names. The items of the harness make the same difference.
- [A command line, a path, or a title holds a secret or the name of a person] → The entry holds it, as the document of today does. The fact is the exact command, and a changed command is a false record.
- [A derivation of a report table holds its files by path and hash, with no identity] → The kernel makes no file entity for it. The change that records the reports decides it, because the field is an addition.
- [A hash in an `eventId` has no salt] → A reader who guesses a path or a step name can confirm it. The entry itself holds the path.
- [The kernel release is late] → This change cannot merge before it, because the lockfile needs the released version. Nothing else waits for it.
