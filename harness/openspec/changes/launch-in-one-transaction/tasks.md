## 1. Database

- [x] 1.1 The migration of D8, with its test
- [x] 1.2 `insertRun` gives a collision as a value. Delete `state/retry-attempts.ts`, `reserveRunById`, `renewDispatchToken`, `failRunDispatch`, `claimRun`, `setRunMandate`, and `reconcileOrphanedRuns`

## 2. The launch

- [x] 2.1 `RunLauncher.launchWith` and its test: the commit, the rollback, a repeated id, 8 concurrent launches, and a start from a step
- [x] 2.2 `authorize` gives `{ runSession, mandateId }`
- [x] 2.3 The launch of a plan and of an ad hoc step through `launchWith`, with the revoke of an unused authorization
- [x] 2.4 `retryRun` with the attempt id as the run id
- [x] 2.5 The approval event in the body of the run. Remove the claim from the body
- [x] 2.6 The poll of the run queue, with a measurement of the delay and of the cost

## 3. The boot

- [x] 3.1 The check of the database, and the removal of the repair

## 4. The CLI

- [x] 4.1 `inflexa run --plan` launches through `launchPlanRun`
- [x] 4.2 The crash recovery suite: the kill directly after the commit resumes, `KNOWN_DIVERGENCES` is empty, and the suite ends its admin pool before it removes the container

- [x] 4.3 The specs of the CLI that describe the launch of `inflexa run --plan` (`cli/openspec`, the change `replay-through-the-shared-launch`)

## 5. Documents

- [x] 5.1 `CONTEXT.md`, `CLAUDE.md`, and the specs of the CLI that name the reservation
