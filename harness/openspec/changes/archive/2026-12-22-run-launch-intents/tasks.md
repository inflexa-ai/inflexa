# Tasks

## 1. State

- [x] 1.1 Add the migration of the launch-intent table and verify that a replay of the migrations and an insert from an older image pass in the migration tests
- [x] 1.2 Add the store, list, claim, fail, and delete operations of the intents, and spare a current intent in the orphan repair. Verify each rule M2, M3, M4, M7, M8, M13 with state tests against the real engine tables, M13 in both orders with two connections, and M14 with an ended workflow under a boot claim and under a current intent

## 2. Launcher

- [x] 2.1 Keep the intent in the DBOS launcher for a launch with a dispatch token, and pass the token from the plan-run launch. Verify M1, M2, M3 with launcher tests, and M12 with a launch whose authorization passes the grace

## 3. Boot

- [x] 3.1 Start or fail the runs of the intents at the boot, before the orphan repair. Verify M4 to M8 and M10 with tests of the pass against the real engine
- [x] 3.2 Run the orphan repair on the sweep timer and verify M9 with a boot test
- [x] 3.3 Add a test that stops a real child process with SIGKILL in the launch window and boots the same executor again, one case that resumes and one case that fails
- [x] 3.4 Update CONTEXT.md (`Workflow recovery`) and the boot comment, and verify them against the code

## 4. Integration

- [x] 4.1 Run the crash-recovery suite of the CLI with an empty list of known divergences (change `run-launch-intents` in `cli/openspec`) and verify that it exits 0
- [x] 4.2 Run lint, typecheck, build, and the tests of the changed packages and verify that they pass
