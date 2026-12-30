# Proposal

## Why

An entry of the provenance log is permanent, and a text in it can hold the name of a person: a command line, the title of a report, the address of a download. Only the host knows if its log can hold such texts (inflexa#1406). The kernel 0.15.0 applies the rules of a host to each delta, but the harness has no place where a host gives them. Two more things are wrong for a log with no texts:

- The permanent name of a download fact has the address in its hash. A reader who guesses an address can compute the name and compare it.
- With no command line, only the role of its script tells the script of a command from its data. The harness names a script only when it is in the folder of its own analysis. Thus a script of the project, or of another analysis, looks like data.

## What Changes

- **BREAKING**: `ProvenanceLogOpts.phiFilter` is required. The harness gives it to the kernel for each entry, before the first insert into `cortex_prov_events`. The harness holds no rule about the texts.
- A filter with a wrong version stops the start of the harness. Else each fact becomes a gap for ever.
- **BREAKING**: `ProvenanceLogOpts.digest` goes away. Each log uses the digest of the kernel.
- The name of a download fact comes from its call, the position of its request in the call, its paths, and its versions. `requestKey` leaves the fact.
- A text with half of a character, or a text that gives an error, no longer costs the fact or the act.
- The address of a download loses the secrets of a listed form, as each other text of an entry.
- A text of a fact has the type `ProvText`. The functions that make a name take no `ProvText`, thus a name with such an argument does not compile.
- A command names its script also when the script is a file of the project or of another analysis, and a hook reports that the command read it.
- A command says `unknown` for the programs that it ran, until the sandbox reports them (inflexa#1407).
- The harness takes the kernel 0.15.0, and a snapshot names this version of the dialect.

The provenance records that a host gets through `ArtifactRegistry` do not change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: the filter of the host, the name of a download, the script of a command, the programs of a command, and a text that the kernel refuses.
- `exec-provenance-lineage`: the act of a command has the path of a script outside the analysis, and the record has none.

## Impact

- `src/provenance/recorder.ts`, `src/provenance/event-map.ts`, `src/provenance/event-id.ts`, `src/provenance/exec-frame.ts`, `src/provenance/snapshot.ts`, `src/execution/step-facts.ts`, `src/tools/workspace/execute-command.ts`, `CONTEXT.md`, and `package.json`.
- The harness takes the kernel from npm, thus the kernel 0.15.0 must be on npm before this change can merge.
- No host gives a log today, thus no host changes with this version. A later host must give `phiFilter`.
- No table and no migration. `cortex_prov_events` has no row on any host.
