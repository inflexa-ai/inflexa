# Tasks

## 1. The guard

- [x] 1.1 Write the failing tests of the runner and of `db()`, and record their output
- [x] 1.2 Add `supportedVersion`, and call it in `db()` and in the runner
- [x] 1.3 Close a refused connection with no checkpoint

## 2. The message

- [x] 2.1 Write the failing test of the real command against a newer database
- [x] 2.2 Give the output of the child as the reason of a failed detached start
- [x] 2.3 Test that the TUI start gets the same text

## 3. The first review

- [x] 3.1 Test the version at each `db()` call, with an error type of its own
- [x] 3.2 Close the connection of a late refusal with no checkpoint
- [x] 3.3 Stop the `store`, `sandbox`, and `setup` commands on the refusal
- [x] 3.4 Make the reclaim and the debris pass fail closed

## 4. The second review

- [x] 4.1 Write the failing test of a write beside a process that holds the write lock
- [x] 4.2 Make each transaction `immediate`, and delete `TransactionMode`
- [x] 4.3 Close the connection of each failed open with no checkpoint, and read the version again after a lock timeout
- [x] 4.4 Give the message of the refusal in the store flights
- [x] 4.5 Test the database in `setup` after the validation of the answers

## 5. The third review

- [x] 5.1 Write the failing tests: a data route, a request with no credential, and a flush that waits
- [x] 5.2 Add one gate before the data routes, and take the message out of `internalError` and of `GET /store`
- [x] 5.3 Claim the pending adds after the wait, in `withTransaction`
- [x] 5.4 Put the approvals of a dead `queued` flight back into the pending set
- [x] 5.5 Claim the adds and write their flights in one transaction
- [x] 5.6 Start no flush child while a reclamation runs

## 6. Proof

- [x] 6.1 Run the tests of `src/db`, `src/server/test/serve.test.ts`, and `src/client/test/server.test.ts`, then lint and typecheck
- [x] 6.2 Run the real command by hand, and record the output
