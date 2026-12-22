# Proposal

## Why

Fold v1 (#1105) fixes the bytes of a document. With tsprov 0.6.0, a document that holds an anonymous relation has other bytes after a read and a write, thus a fold of a snapshot and a tail is not equal to a fold of all entries. tsprov 0.7.0 makes the two equal. After the release of fold v1, each change of these bytes needs a new fold version.

## What Changes

- **BREAKING** The peer range of `@inflexa-ai/tsprov` becomes `^0.7.0`. A new document has other bytes: a number is text, each anonymous relation has its own blank-node id, and the ids are numbered one section after the other.
- A stored document of 0.6.0 opens, verifies, and gives the same lineage. A fixture with the text, the signature, and the lineage of 0.6.0 guards this.
- `SPEC.md` and the golden document state the new bytes.
- The harness loses its dependency on tsprov, which no code uses since #1126. The import ban of its lint configuration stays, with the correct reason.

- The comparator of the crash recovery (`cli/scripts/crash_recovery/prov_compare.ts`) accepts a duration as a number and as text, because the CLI jobs of CI compare the golden document of this kernel.

The other CLI part (its pins, and one sentence of `prov-harness-bridge`) is a later pull request, because the CLI installs the kernel from npm.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `prov-kernel`: the wire format names the encoding of numbers and anonymous relations, a snapshot and a tail give the bytes of the whole history, and a stored document of an earlier serializer stays readable, and the PHI audit gives equal findings for the two forms.

## Impact

- `prov-kernel/package.json`, `SPEC.md`, the fixtures, and the tests. In the runtime code, only the PHI audit changes: it gives the same findings for the two forms of a document, and it accepts the array form of 0.6.0.
- `harness/package.json` and `harness/oxlint.config.ts`.
- `cli/scripts/crash_recovery/prov_compare.ts`. The pins of the CLI do not change.
- Releases, in this order: the kernel and the harness, then the CLI. Each published harness from 0.32.0 to 0.62.0 depends on exactly tsprov 0.6.0. Thus the CLI must move its harness pin together with the pins of the kernel and tsprov, or its install holds two copies of tsprov.
