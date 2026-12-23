# Proposal

## Why

An auditor must verify a provenance history offline (inflexa#1104). For that, the log service and the verifier must agree on one file layout, and on one signed statement of the newest leaf. Today `vectors/README.md` has neither. The log service can write the first bundle only after this text is on main.

This is the first of three changes. It defines what a writer must know. The verifier, and each relation that it examines, come in the next two.

## What Changes

- `vectors/README.md` gets the head claim (`https://inflexa.ai/prov/head/v1`): the log key says which leaf is the last one of a subject at one tree size.
- `vectors/README.md` gets the bundle (`inflexa.ai/prov/bundle/v1`): its files, their exact text, and their maximum sizes. It has a chain folder for the analysis, for each signer key, and for the log itself. A line of a history can have no payload, for a payload that an erasure removed.
- The list "Open until the verifier" names each relation that the review of the format found open. The relations come with the verifier.
- The `order` of an event starts at 0 in each scope and has no hole. A `gap` names each number that has no entry.
- A new `operator` type `replay`: the entries of a range of leaves are a replay of older documents. An old reader calls the type unknown.
- New vectors for the cases that the review of the format found absent. No published vector changes.
- The program that makes the vectors comes into the repository, and a test shows that it makes each committed file. `fold.json` is the exception, because its deltas come from the events of the kernel.
- The kernel gets a reader of a leaf record from its bytes. The usual text decoder removes a byte order mark, and a wrong record then passes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-log-formats`: the README owns the head claim and the bundle. The order of a scope has no hole. The vectors have a source in the repository.
- `prov-log-codec`: the kernel reads a leaf record from bytes, and it knows the `operator` type `replay`.

## Impact

- `prov-kernel/vectors/`: the README, `predicates.json`, and `leaf-record.json` (new rows only).
- `prov-kernel/scripts/vectors/`: new. It is not in the npm package.
- `prov-kernel/src/`: `leaf_record.ts`, `predicates.ts`, and one export in `index.ts`.
- The log service takes the new vector files when it adds the type `replay` and when its test reads `recordHex`. Its present reader accepts that type as unknown.
- No dependency changes, and no release.
