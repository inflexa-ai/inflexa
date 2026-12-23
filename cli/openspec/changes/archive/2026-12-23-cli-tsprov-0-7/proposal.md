# Proposal

## Why

Fold v1 (#1105) fixes the bytes of a document, and it needs tsprov 0.7.0 (#1134). The kernel takes it since prov-kernel 0.12.0. The CLI still pins tsprov 0.6.0 with a kernel whose peer range is `^0.5.1`, and its harness pin brings a tsprov of its own.

## What Changes

- The CLI pins `@inflexa-ai/tsprov` 0.7.0, `@inflexa-ai/prov-kernel` ^0.12.0, and `@inflexa-ai/harness` ^0.63.0, and the lock file obeys them. The three move together: a harness before 0.63.0 depends on exactly tsprov 0.6.0, thus an install would hold two copies, and two copies break class identity.
- A document that an earlier version stored verifies as before, and it gives the same lineage. The next write of such a document gives each number as text (`"$":"640"`), with the same value.
- The comparator of the crash recovery accepts a duration as text only. The number form was a temporary permission, for the time between the kernel release and this change.
- A PROV-N export holds each digit of a number and its type: a size is `inflexa:size=10`, where tsprov 0.6.0 wrote `"10" %% xsd:float`.
- tsprov 0.7.0 refuses a value that PROV-N cannot hold, for example a text with half of a surrogate pair. The export then gives a typed error that names PROV-JSON, and a delete steps over it. tsprov 0.6.0 wrote a text that does not hold the value.
- The dev dependency `@types/luxon` goes away, because tsprov 0.7.0 brings it.
- `prov-harness-bridge` no longer says that the harness uses tsprov. The harness has no dependency on it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-run-events`: a stored document of tsprov 0.6.0 stays readable with equal values, and a rewrite gives the numbers as text.
- `sigkill-crash-recovery-verification`: the comparator accepts a duration as canonical text only.
- `prov-verify`: a PROV-N export that cannot hold a value is refused by name, and a delete steps over it.
- `prov-harness-bridge`: the harness has no dependency on tsprov.

## Impact

- `cli/package.json`, `cli/bun.lock`, `cli/scripts/crash_recovery/prov_compare.ts`, the tests, and the export (`document.ts` and `export.ts` of `cli/src/modules/prov`, and the export route).
- The lock file also takes the dependency tree of harness 0.63.0.
- The CLI of main uses exports of the harness that are later than 0.63.0. CI links the working copy of the harness, thus CI does not show it. A release of the CLI needs a later harness release first.
