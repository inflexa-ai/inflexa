# Tasks

## 1. The check of the cursor

- [x] 1.1 Add the tests of the scenarios of the delta spec: the cursors to `src/app/test/thread-stream.test.ts`, the first turn of a conversation and the planner to `src/app/test/chat-turn-workflow.test.ts`, the run agent to `src/workflows/__tests__/dbos/test/run-agent-turn.test.ts`, and the step to `src/workflows/__tests__/dbos/test/run-pause.test.ts`. Verify: each scenario has a test.
- [x] 1.2 Check the turn of the cursor and each claimed turn in `readThread`, and read from before the first turn when the turn is not of the thread. Verify: the test files of 1.1 pass.
- [x] 1.3 Give the rule in the entry "Thread cursor" of `CONTEXT.md`. Verify: the entry names what shows that a turn is of the thread.
- [x] 1.4 Verify: `bun run typecheck`, `bun run lint`, and `bun run format:check` pass.
