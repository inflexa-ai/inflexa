# Tasks

## 1. The generator and the manifest

- [x] 1.1 The study: samples, cells, genes, reference, reads, and pictures from one seed. Verify that the counts of a 10x folder and of the annotated matrix are equal
- [x] 1.2 The writers for each type of the platform, and the reasons for the types with no file. Verify that each type is in the manifest
- [x] 1.3 The hard cases: groups with files that do not fit, an output that fits by accident, an alignment with no index, an empty file, cut files, unknown layouts, a wrong extension, and hard names
- [x] 1.4 The manifest. Verify that two runs give equal bytes

## 2. The check

- [x] 2.1 A reader for each type that did not write the file, compared with the numbers of the manifest. Verify that a changed number fails, and that each cut file fails

## 3. The tests

- [x] 3.1 The files and the manifest agree. Verify with a changed byte
- [x] 3.2 The listing, the datasets, and the groups of the harness match the manifest. Verify that the test fails when the detection of one kind breaks
- [x] 3.3 The local server lists each page with the hidden files, and gives each file. Verify the hash of each body

## Workflow follow-up

- The upload to a deployment, in the backend repository, after its design is accepted.
