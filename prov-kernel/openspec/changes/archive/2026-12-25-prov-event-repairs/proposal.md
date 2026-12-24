# Proposal

## Why

A provenance log keeps each signed entry for ever, and no recorder writes one yet (inflexa#1106). These rules of the event mapping are wrong today, and each one becomes permanent with the first entry:

- An event can carry the email of a person. A person has only an opaque id.
- `input_added` and `input_removed` have no producer. The product has no list of inputs any more.
- The arguments of a command are joined with a space. Thus `x "A B"` and `x A B` give one record.
- The derivation of a downloaded file from its source has an id that holds the file only. Thus two sources of one file give one relation with two sources mixed.
- The QName of a person replaces characters, and the QName of a source joins its fields. Thus two persons can have one agent, and two sources can have one entity.

## What Changes

- **BREAKING**: the actor of the kind `user` has the member `id` only.
- **BREAKING**: `ProvEvent` loses `input_added` and `input_removed`. `ProvInputRef` and `ProvDocumentModel.inputQName` go away.
- `inflexa:args` is POSIX shell text. A vector of plain elements keeps the text that it has today.
- The id of the derivation of a file from its source also holds the source.
- Two user ids that differ in a character outside `[A-Za-z0-9_-]` give two agents. The kernel refuses a download with an empty field or a `|` in a field that makes its source ambiguous.
- The PHI audit reads the quoted arguments also without their quotes, thus the quotes hide nothing from a rule.
- Each reader of an old document stays: the lineage model still gives the input nodes and the email, and the audit and the de-identification still find an email.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-kernel`: the actor, the removed events, the text of the arguments, the QName of a person and of a source, the id of the derivation, and the audit of the arguments.
- `prov-log-fold`: the corpus also holds the deltas of events that no kernel makes any more.

## Impact

- `src/types.ts`, `src/events.ts`, `src/document.ts`, `src/phi_audit.ts`, and `src/index.ts`. `src/shell_text.ts` is new.
- `SPEC.md` and the golden document. The golden document of today becomes the stored document of the kernel 0.12.0, which the tests of the readers use.
- `vectors/fold.json` gets two cases at the end of its list. No published case changes.
- The CLI: one re-export and the helpers of its tests. No statement that the CLI records loses a fact, and the CLI compiles and passes with the published kernel 0.12.0 too.
- A host that reads `inflexa:args` gets quotes around an element that is not plain. The summary of a run in the CLI shows them.
- An anchored pattern of a caller of the audit now also matches one argument.
