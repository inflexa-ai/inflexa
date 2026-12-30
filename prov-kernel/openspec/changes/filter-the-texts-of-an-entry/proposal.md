# Proposal

## Why

An entry of the provenance log is permanent, and a text in it can hold the name of a person: a command line, the title of a report, the address of a download. Only the host knows if its log can hold such texts (inflexa#1406). The kernel makes the content of each entry, thus the kernel must apply the rules of the host, before the first log exists. Today it has no place for them:

- No table says which keys of a document hold a text. `phi_audit.ts` has its own lists, and a new key can be absent from them.
- Three names come from the address of a download, two of them in the kernel. A reader who guesses an address can compute the name and compare it, also when the address is not in the entry.
- With no command line, nobody can tell the script of a command from its data, and nobody can see the programs that ran.

## What Changes

- One table in the kernel says what each key of a document holds: a fact, a name, or a text. The types of the statement builders and the lists of the PHI audit come from it. A key with no line in the table does not compile, and no delta can have it.
- **BREAKING**: `applyProvEventDelta` takes a required `PhiFilter`: a version, and one rule for each key with a text. A rule keeps the text or leaves it out. A rule that throws leaves it out.
- `keepAllTexts` is the filter of a host that keeps each text.
- A record with a text names the version of the filter (`inflexa:phiFilter`) and the keys that the filter left out (`inflexa:leftOut`).
- No name in a delta comes from a text. For a file with an identity, the source of a download and the link to it get their names from the file. The kernel makes no delta of a file with no identity whose source is an address.
- The link from a command or a script run to its script has `prov:role` `script`, for a script with an identity.
- A command takes an optional list of the programs that ran (`inflexa:program`), or the word `unknown`.
- The lineage model gives the keys that are left out on each node that can have a text.

The documents that a host stores with `applyProvEvent` do not change by one byte, because no file in them has an identity.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-kernel`: the table of the keys, the filter, the marks of the filter, the names of a download, the role of a script, the programs of a command, the lineage model, and the lists of the audit.
- `prov-log-fold`: the delta of one event depends on the filter too.

## Impact

- New: `src/keys.ts` (the table and its types) and `src/phi_filter.ts` (the filter).
- Changed: `src/document.ts`, `src/events.ts`, `src/types.ts`, `src/lineage.ts`, `src/phi_audit.ts`, `src/index.ts`, `scripts/smoke.mjs`.
- `SPEC.md`, `README.md`, `CLAUDE.md`, and `vectors/README.md`. `vectors/fold.json` gets new cases at the end of its list. The golden document and each published case do not change.
- The harness is the only caller of `applyProvEventDelta`. It pins a published kernel, thus it changes after the next release of the kernel. A release is not a part of this change.
