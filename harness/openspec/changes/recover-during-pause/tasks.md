## 1. The failing test

- [x] 1.1 `run-pause.test.ts`: a recovery during a pause, with a host that refuses the catalog under a suspended mandate. The step that waits and its sibling fail before the change.

## 2. The read

- [x] 2.1 `readRunCredentialState` in `state/paused-work.ts`, with a test for each condition of the design

## 3. The wait

- [x] 3.1 `WorkPause.untilRenewed`, and `buildPausing` that waits and builds again
- [x] 3.2 The step and the wake turn of the run agent give it, and the assembly gives the whole `WorkPause` to the run agent (`runtime/assemble.ts`)
- [x] 3.3 Tests: a refusal with no suspended credential fails the build, a cancel ends the wait, and a database error does not end it

## 4. The contract

- [x] 4.1 The text of `CredentialRefused` names a suspended credential
- [x] 4.2 Typecheck, lint, and the tests of the changed files
