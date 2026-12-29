## 1. Store

- [x] 1.1 Red tests: a save of the facts keeps each word, a protected drive, no row made after a removal
- [x] 1.2 Save the facts and the search rows, for a refresh and for the workflow that holds the row
- [x] 1.3 `absent`, words that wait count one time, the described groups with their words

## 2. Profile

- [x] 2.1 Red tests: the facts are there while the model runs and after it fails, no model with no change after a failure
- [x] 2.2 The profile saves the facts first, through the code of the refresh
- [x] 2.3 The waits go, and unchanged facts end after the listing
- [x] 2.4 The text of the state of a profile

## 3. Queue

- [x] 3.1 Red test with two processes: the limit of a server, and one profile for each organization on it
- [x] 3.2 The new queue with its partition key. A test that the next attempt has the key of the organization, and one that a profile of the old queue runs and that its next attempt goes into the new queue with the key

## 4. Embedder

- [x] 4.1 The CLI makes the row before the facts
