# Tasks

## 1. The refused login and the ended session

- [x] 1.1 Verify with a test that the recorder loses a fact when the server refuses the login (42501, 55000, 22023) or ends the session (25P04) and its messages are not in English
- [x] 1.2 Take a session for each insert of `record`, and count an error as a refusal only when the session still answers. Verify that the tests of 1.1 pass, and that a refused row does not wait
- [x] 1.3 Give the session back to the pool after a kept fact and after a refused row, and close it after an error that can pass. Verify the three with a test
- [x] 1.4 Listen to each session of the pool in one place, for `createPool` and for the pool that `bootHarness` gets. Verify with a plain pool, whose session is older than the boot, that the end of the session in an act stops nothing
- [x] 1.5 Run the recorder against a server with Russian messages, direct and through PgBouncer, and verify that each fact is kept

## 2. The signer that throws

- [x] 2.1 Verify with a test that a signer that throws gets each request of the page, and start no new request for the page after the first failure. Verify that the facts wait and that none is a gap
