# Tasks

## 1. The file

- [x] 1.1 Add `env.provAnchorDir` with its line in the path table. Verify that `docs:gen` passes
- [x] 1.2 Add `getProvLogCheckpointAt`. Verify with `src/db/test/prov_log_schema.test.ts`: only the exact size in its own log, and a search of the key

## 2. The store

- [x] 2.1 Compare the log with the anchor before the signature. Verify with an old copy of `agent.db`, with no entry, with one that grew to the size of the anchor, with one that grew past it, with a new try, and with a second signature
- [x] 2.2 Move the anchor after the flush, and repair it. Verify with no file, noise, one changed byte at each place, a new key, a folder at the path, a device at the path, a folder that refuses a write, a refused flush, and an anchor that another process changes during a signature, a flush, and a move
- [x] 2.3 Give the verdict for a later verification. Verify that the question changes no file and makes no key

## 3. The proof

- [x] 3.1 Measure an append of 1 and of 64 entries with the anchor and without it. Write the numbers into the design
