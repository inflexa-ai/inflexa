# Proposal

## Why

The CLI reads each error of the key file as "no key", and it replaces a file that does not parse. A person then loses the private key that signed their provenance, with no message. This is the first part of C3 in issue #1109.

## What Changes

- Only an absent key file means "no key". The CLI refuses a damaged or unreadable key file with `keypair_corrupt`, and never removes or replaces it.
- A key file whose two halves do not belong together is damaged: it never signs.
- The refusal names the file and the remedy: in the log, in `prov verify`, in a PROV-JSON `prov export`, and in one notice at the start of the TUI.
- A repaired file works in the running process, and `prov verify` saves the held provenance first.
- A delete of an analysis that keeps the files and exports the provenance refuses while the key is damaged, before it changes anything.
- The first write of the key is durable before the key signs anything.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-signing`: the rule for a damaged or unreadable key file, and the first write.
- `prov-verify`: the verdict and the export error for a damaged key, and the flush before a verification.
- `analysis-service`: the refusal of a delete that exports.

## Impact

`cli/src/modules/prov/signing.ts`, `verify.ts`, `prov.ts` (log text), `cli/src/server/routes/provenance.ts`, `cli/src/server/routes/analyses.ts`, `cli/src/tui/app.launch.tsx`, and `cli/src/lib/fs.ts` (the folder sync moves there from the migrations). No change of the wire, the schema, or the kernel. Out of scope: key ids, the trust file, the `prov key` commands, and the bundle.
