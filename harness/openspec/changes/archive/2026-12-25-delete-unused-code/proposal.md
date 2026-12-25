## Why

Functions, clients, and one tool registry of the harness have no caller, except their own tests. A reader must understand them, and a change must keep them green, for nothing.

## What Changes

- The clients of IUPHAR and PubChem that no tool uses, with their fixtures and tests. The tools of the `pubchem` connector have their own client and stay.
- The read of one UniProt entry. The search of UniProt stays.
- The tool registry, which only tests used. The loop makes the definitions of the tools itself.
- The execution id, the step level, the old import path of the NCBI helpers, and single functions of the memory, the state, and the contracts.
- **BREAKING** for an import by a deep path of the package: these modules and functions are gone. No known host imports one.

## Capabilities

### Modified Capabilities

- `run-state-persistence`: `promoteFailedToPartial` goes.
- `uniprot-tools`: the search client has no neighbor any more.
- `literature-search`: the place of the XML parsers.

## Impact

`harness/src` only. No table, no route, and no behavior of an agent changes.
