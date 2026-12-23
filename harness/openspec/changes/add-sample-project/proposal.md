# Proposal

## Why

No project holds each file type that the platform supports. Thus nobody can look at each viewer, each dataset, and each group in one place, and a break of the dataset detection shows only in a unit test with bytes made by hand.

## What Changes

- A sample project: one invented study, with a true file or dataset for each supported type, small enough for git.
- One command makes the files again, with the same bytes on one platform.
- One manifest says for each file its type, its dataset and role, its group, its viewer, the numbers that a reader must give, and what a person must see. It names each type that has no file, with the reason.
- One command opens each file with a reader that did not write it, and compares the numbers with the manifest.
- Tests run the listing, the detection of datasets, and the grouping of the harness over the files on a disk, and compare them with the manifest. No model runs.
- A test of the local server reads each file through its file routes.

## Capabilities

### New Capabilities

- `sample-project`: the sample files, their manifest, and what must agree with it.

### Modified Capabilities

None.

## Impact

- `harness/sample-project/`: the generator, the check, the manifest, and the files. The npm package does not hold them.
- `harness/src/input-scan/test/` and `cli/src/server/routes/test/`: one test file each.
- `.gitattributes`: git must not change the line ends of the files.
- The upload of the project to a cloud deployment is not in this change. It belongs to the backend repository.
