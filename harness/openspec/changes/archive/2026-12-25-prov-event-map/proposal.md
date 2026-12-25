# Proposal

## Why

The provenance of an analysis moves into a permanent log (inflexa#1106). Each fact becomes one signed entry, and an entry can never change. Thus three values must be correct from the first entry: the name of the fact (`eventId`), its group (`scope`), and its content. Today no code gives them: most chat and report acts have no unique name, some have no time, and one file can have more than one name.

## What Changes

- One pure function takes a fact and gives its entry: the `eventId`, the `scope`, and the delta of the document, or a `gap` with its reason. The same fact always gives the same `eventId`.
- One table gives the name of a file. A file has one name for the step that made it and for each reader, before and after it moves to the storage of the host.
- A host gives the actors: the program, the person by an opaque id, who counts as the starter of a run, and the vendor of a model.
- The harness gets a peer dependency on `@inflexa-ai/prov-kernel`, which makes the delta.

Nothing calls the function yet. The store of the entries, the recorder, and the places that report the facts are later changes. The provenance of today does not change.

## Capabilities

### New Capabilities

- `provenance-recorder`: how a fact of the harness becomes an entry of the provenance log. This change gives the names and the content of an entry.

### Modified Capabilities

None.

## Impact

- Harness: three new files in `src/provenance/`, the peer dependency, and the text of one lint rule. No user sees a change.
- A consumer of the package installs `@inflexa-ai/prov-kernel`. The version with the fields of a log entry (inflexa#1261, inflexa#1268) is not on npm yet, thus the lockfile and CI wait for that release.
