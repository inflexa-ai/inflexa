## Context

A scan for unused code gave the candidates. A search of each name in the harness, the CLI, the evals, and each open branch of the known hosts gave the proof.

## Decisions

- **Two candidates stay.** `queryUnsyncedStepArtifacts` and `updateFileIds` have a caller in a host. The backfill of the message envelopes has a caller in the baseline migration.
- **The count of inserted preferences goes** from the write of the preferences, because only the deleted function read it. The insert does not change.
- **The tests of an agent roster check the tools directly**: the ids are unique, and each tool has a description and an object schema. The deleted registry made definitions that no request used.

## Risks

- A person who imports a deep path of the package gets an import error. The release notes name the modules.
