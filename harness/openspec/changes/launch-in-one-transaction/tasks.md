## 1. Database

- [ ] 1.1 The migration of D8, with its test
- [ ] 1.2 `insertRun` gives a collision as a value. Delete `state/retry-attempts.ts`, `reserveRunById`, `renewDispatchToken`, `failRunDispatch`, `claimRun`, `setRunMandate`, and `reconcileOrphanedRuns`

## 2. The launch

- [ ] 2.1 `RunLauncher.launchWith` and its test: the commit, the rollback, a repeated id, 8 concurrent launches, and a start from a step
- [ ] 2.2 `authorize` gives `{ runSession, mandateId }`
- [ ] 2.3 The launch of a plan and of an ad hoc step through `launchWith`, with the revoke of an unused authorization
- [ ] 2.4 `retryRun` with the attempt id as the run id
- [ ] 2.5 The approval event in the body of the run. Remove the claim from the body
- [ ] 2.6 The poll of the run queue, with a measurement of the delay and of the cost

## 3. The boot

- [ ] 3.1 The check of the database, and the removal of the repair

## 4. The CLI

- [ ] 4.1 `inflexa run --plan` launches through `launchPlanRun`
- [ ] 4.2 The crash recovery suite: the kill directly after the commit resumes, `KNOWN_DIVERGENCES` is empty, and the suite ends its admin pool before it removes the container

## 5. Documents

- [ ] 5.1 `CONTEXT.md`, `CLAUDE.md`, and the specs of the CLI that name the reservation
