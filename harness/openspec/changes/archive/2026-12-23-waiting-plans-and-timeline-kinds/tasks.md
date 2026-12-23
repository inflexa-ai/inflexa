# Tasks

## 1. Database

- [x] 1.1 One migration adds `cortex_plans.thread_id`, `cortex_runs.approved_at`, `cortex_items.first_thread_id`, and `cortex_run_pauses`. A test runs it over a database with rows, and the rows keep no new value.
- [x] 1.2 `upsertPlan` writes the thread, and `insertRun` writes the time of the approval.
- [x] 1.3 `queryWaitingPlans`, with a test for each scenario. Measure it over 200 analyses with many plans.
- [x] 1.4 `recordPause` writes the record of a pause, with a test for each scenario, and one with two concurrent writers.
- [x] 1.5 The three branches of the timeline, with a test for each scenario.
- [x] 1.6 `upsertSessionItem` keeps the thread of the first write, also when a second chat writes the path.
- [x] 1.7 The purge deletes the records of the pauses, by the cascade of the run.

## 2. The writers

- [x] 2.1 The planner writes the thread of the chat. A test runs a planner instance.
- [x] 2.2 The launch writes the time of the approval. The tests cover an approval, a tool call, and a retry.
- [x] 2.3 A run that pauses and resumes over DBOS leaves one record.

## 3. The surface

- [x] 3.1 The package root exports `queryWaitingPlans` with its types.

## 4. Proof

- [x] 4.1 The types, the lint, and the tests of the changed packages pass. CI runs the full suites.
