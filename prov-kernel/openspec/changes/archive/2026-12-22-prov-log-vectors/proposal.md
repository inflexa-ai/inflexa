# Proposal

## Why

The provenance log puts two formats under a signature or a hash: the DSSE envelope of each entry, and the leaf record that the log commits. A TypeScript implementation (this kernel) and a Go implementation (a log service) must produce and accept the same bytes. If each side tests against its own output, the two can agree on a wrong format, or disagree on an input that only one of them refuses. The vectors must exist before the two implementations.

## What Changes

- New directory `prov-kernel/vectors/` with `dsse.json` and `leaf-record.json`: positive vectors with each intermediate value, and negative vectors with the reason of each refusal.
- `prov-kernel/vectors/README.md`: the leaf record format, the DSSE profile, the file format of the vectors, and the way that a Go module takes the files.
- A test that computes each value again and refuses each negative input, with no kernel code.

The runtime code and the exports of the published package do not change. Its `README.md` gets a link to the vectors. The leaf codec, the DSSE code, the predicates, and the key id are later changes.

## Capabilities

### New Capabilities
- `prov-log-formats`: the byte formats of the provenance log that more than one implementation must agree on, and the shared vectors that pin them.

### Modified Capabilities

None.

## Impact

- `prov-kernel/vectors/` (new) and one new test file. No dependency, no export, no CI job: `bun test` runs the test in the existing job.
- The leaf record format becomes public.
