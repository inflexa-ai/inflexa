# Tasks

## 1. The items

- [x] 1.1 A migration lets a step have a dataset, and `upsertStepItems` writes its shape and its count. Verify with the tests of the state
- [x] 1.2 `queryDatasets` for an analysis and an index root, with `otherFiles`, in one statement for each page. Verify with a 10x folder that holds other files, and with a sibling folder of a similar name
- [x] 1.3 The origin of a member of a dataset of a step. Verify with a chunk and with a file that is no member

## 2. The step

- [x] 2.1 The datasets of the output of a step, from the manifest and the first bytes. Verify with real folders on disk: a store, a 10x folder with a README, and three 10x files directly in `output/`
- [x] 2.2 The request for the notes lists a dataset as one entry, and its note lands on the item. Verify that a store of 500 files costs one line
- [x] 2.3 The registration writes one item for a dataset and none for its members, and the registry gets each file. Verify the counts

- [x] 2.4 The outputs of a step in the run stream hold one entry for a dataset. Verify the paths of the part

## 3. The surfaces

- [x] 3.1 `show_file` names a dataset by its folder. Verify the card
- [x] 3.2 The local server gives the dataset of a folder in the folder list and in the list of the artifacts
- [x] 3.3 The pin of a report holds no dataset. Verify with a step that wrote a file and a store
- [x] 3.4 Two eval cases for the notes of a step that wrote a dataset

## Workflow follow-up

- Give the exact shape of the read and of the field to the managed host and to the web clients.
- Land it with the change of the managed host that stops the upload by items.
