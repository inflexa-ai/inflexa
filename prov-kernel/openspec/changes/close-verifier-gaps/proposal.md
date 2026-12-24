# Proposal

## Why

The last review of the proof bundle verifier (#1210) found small gaps. None of them gives a wrong verdict, but one of them tells a person to look for a record that cannot help. Issue: #1258.

## What Changes

- The text of a verdict says that a record of the operator can declare a loss only beside a reason that a loss can explain. A third root of one size, two roots of a size above the checkpoint, and two roots of the size 0 no longer have this hint.
- A reason of the verdict has a new optional field, `isBeyondLoss`. The states, the codes, and the counts of the receipts stay as they are.
- The verifier keeps only the range of a `replay`, and not its time.
- The estimate of the memory of the fold counts a value one time when a second list has it, and a list that becomes a `Set` has a cost of its own. No document changes. The estimate can be smaller or larger than before, thus a history near the limit of the memory can get its answer in place of a `LIMIT`, or a `LIMIT` in place of its answer.
- The check that a schema kept each field also refuses a field that the schema added.
- The spec and `vectors/README.md` name the subjects of the folders in the list of what takes from the memory, and the spec says what a limit of the memory does to a declaration of the operator.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-bundle-verifier`: the hint of a `fork`, and the scenarios of the limits.

## Impact

`prov-kernel/src` (`checkpoint.ts`, `verdict.ts`, `verdict_text.ts`, `bundle.ts`, `fold.ts`, `canonical.ts`), its tests, and `vectors/README.md`. No vector, no format, no dependency, and no version changes.
