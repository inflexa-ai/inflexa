# Proposal

## Why

The recorder of the provenance log (inflexa#1106) must say facts that the kernel cannot say today. An entry of a log is permanent, thus each of these facts needs its place before the first entry:

- A file has its name from the path and the hash. A reader does not always know the hash, and the hash of a project file is a version text of the host. Thus one file can have one name for its maker and another one for its reader.
- A read does not say which version, which parts, and which bytes the reader received. It also cannot say that nobody knows this.
- A call has its name from the thread and the call id. A call id is unique in one agent loop only, thus two calls of two turns are one activity. All commands with no output of one step are one activity also.
- A chat reads files, and no event says it.
- A step can have two models or none, a person can open a session with no model, and a run does not say which folders it can see.
- The PHI audit reads the settings of a template as JSON text. The quotes hide `"mrn": "12345"` from it.

## What Changes

- A file key takes an optional `identity`: the analysis, the run, and the version. The name is then `file-id-{digest}`, from the analysis, the path, and the version, and `hash` is optional.
- A read of a file with an identity takes an optional `read`: the version, the ranges, the digest, and the reason when nobody can identify the file. The facts are on the `used` relation, and each read is one relation. The name of the file holds no fact of a read.
- A call, a script, a download, and a command take an optional `callKey`, which gives their name. The generation of a file with an identity, or by an act with a key, has the activity in its id.
- A call, a script, and a download take an optional start time, and a download takes an optional step.
- One table gives the form of each new text that is not free: the key, the version, the digest, the ranges, the words, and the folders. The kernel refuses an event with another text, and an event of a log that is not well-formed Unicode.
- Two events are new: `file_read` and `step_reads`.
- `run_started` takes an optional list of folders. `step_completed` takes one model or a list. The model of `session_created` is optional.
- The lineage model gives the members of the identity on a file node, and `findFileEntity` finds a file by its identity.
- The PHI audit reads the values of the JSON attributes also without their quotes. The name of a hash attribute hides no value: before a hash, a digest, a version, and a commit, the audit reads the text. The time of each rule grows with the length of a text, and not with the square.

Each field is optional. An event with none of them gives the statements of today, byte for byte.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-kernel`: the identity of a file, the facts of a read, the key and the start time of a call, the fixed forms, the two events, the folders, the models, the lookup of a file, and the audit of JSON text, of the text before a hash, and its time.

## Impact

- `src/types.ts`, `src/events.ts`, `src/document.ts`, `src/lineage.ts`, `src/phi_audit.ts`, `src/predicates.ts`, and `src/index.ts`.
- `SPEC.md` and `CLAUDE.md`. `vectors/fold.json` gets two cases at the end of its list. The golden document and each published case do not change.
- A TypeScript caller that reads `hash` of a `ProvFileKey`, a `ProvUsedInputRef`, or a `ProvCommandInputRef` now gets `string | undefined`. In the CLI only one line of a test did.
- The audit can find a value in a stored document that passed before: in the settings of a template, or in the text before a hash.
