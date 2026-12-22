# Proposal

## Why

The vectors of the provenance log formats exist, but no product code reads or writes the formats. The recorder, the verifier, and the CLI log each need one implementation in TypeScript. The formats of the predicates, the key id, and the trust file have no owner yet, and the log service already builds against a comment of an issue.

## What Changes

- New code in `prov-kernel` for the leaf record: read, write, the next record of a subject, and the check of one step of a chain.
- New code for the entry: sign a Statement into a DSSE envelope, and open an envelope with a set of trusted keys.
- The predicates of the kinds `entry`, `snapshot`, `gap`, `key`, `redact`, and `operator`, and the subject id of the leaf of each kind.
- The key id of an Ed25519 key (RFC 9278), and the check of a public key before anything trusts it.
- The reader of the trust file, and the verifier keys of a log from its origin.
- An in-memory log for tests, at its own import path. It is not in the front door of the package.
- `vectors/README.md` gets the rules of the predicates, the key id, and the trust file. No log has a record yet, thus the two vector files get the new rules: one canonical text, tags in the salted hashes, and real key ids. The predicates and the keys get their own vector files.
- The test of the vectors runs the kernel code. The second reader inside that test goes away.
- New dependencies: `@inflexa-ai/tlog`, which owns the tree hashes, the note, and the checkpoint, and `@noble/curves`, for the check of a public key. tlog has `@noble/curves` already.

The chain hash, the attestation, and the signing primitives do not change.

## Capabilities

### New Capabilities
- `prov-log-codec`: the read and write behavior of the kernel for leaf records, signed entries, predicates, keys, and the trust file, and the in-memory log for tests.

### Modified Capabilities
- `prov-log-formats`: the vectors cover the predicates and the keys also, and the README owns also the rules of the predicates, the subject ids, the key id, and the trust file.

## Impact

- `prov-kernel/src/`: new modules and new exports. No export changes.
- `prov-kernel/package.json`: two dependencies, `@inflexa-ai/tlog` and `@noble/curves`, each at an exact version. The hosts get them through the kernel.
- Out of scope: the verifier of a bundle, the fold, the recorder, and the removal of the chain hash.
