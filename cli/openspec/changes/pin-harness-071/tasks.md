## 1. Dependency pins

- [x] 1.1 Resolve harness 0.71.0 in the CLI lockfile. Confirm that a frozen install uses it. Until npm has the package, use the local harness build from the 0.71.0 release source.
- [x] 1.2 Use the reader image from PR #1384. Run `src/server/test/data_reader.test.ts` with the pinned reader case active.

## 2. Chat API

- [x] 2.1 Prove that a view reference with chart roles and a comparison reaches the turn through POST chat.
- [x] 2.2 Prove that the thread stream carries the second view and its link setting in a card from the harness.

## 3. Local server

- [x] 3.1 Start the CLI with the isolated stack of slot 26 and `INFLEXA_BROWSER=never` and read its status through the local API. Stop the slot server after the check.
