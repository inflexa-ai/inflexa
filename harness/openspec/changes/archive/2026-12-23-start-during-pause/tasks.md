## 1. The failing tests

- [x] 1.1 `run-pause.test.ts`: S1 waits in `paused`, S2 ends, and S3 depends on S2. One case refuses the view of the run body, and one the view of the step
- [x] 1.2 `run-agent-turn.test.ts`: a wake turn whose seed gets a refused view

## 2. The wait

- [x] 2.1 `throughSuspension` in `workflows/pause.ts`, and `buildPausing` over it
- [x] 2.2 The three reads use it
- [x] 2.3 One read of the view for the profiles and for the project map of a seed
- [x] 2.4 Unit tests: a refusal inside a `Result` failure waits, a refusal with no suspended credential fails, and a different failure does not wait

## 3. The contract

- [x] 3.1 The text of `ResolveProjectView` names `CredentialRefused`
- [x] 3.2 Typecheck, lint, and the tests of the changed files
