# Tasks

## 1. The thread store

- [ ] 1.1 `thread-store.ts` loses the three verbs, the subtree walk, and `includeArchived`. The tests of the verbs go, and `thread-store.test.ts` proves that an archived row is in no listing and in no read by id.
- [ ] 1.2 The tests that need an archived thread use one fixture that sets `deleted_at`. The touched test files are green.
- [ ] 1.3 A migration drops `cortex_tool_outputs_thread_idx`. A test on a migrated database finds no such index.

## 2. The local server

- [ ] 2.1 The thread list route, its client, and its types lose `includeArchived` and `archivedAt`, and the API version goes up. `conversation.test.ts` of the server and of the client are green.

## 3. The text for the agents

- [ ] 3.1 `conversation.ts` speaks of the files of the project. The tests of the prompts are green.
- [ ] 3.2 The skills name no reference inventory, no opt-in download, and no staged data. A search for these words in `skills/` gives no hit about data.
- [ ] 3.3 The hints of the CLI do not tell a person to add inputs.

## 4. After the change of the data profile is on main

- [ ] 4.1 `planner.ts` describes the profiles of the project. The tests of the planner are green.
- [ ] 4.2 The search types get their new names. `file-search.test.ts` and `workspace-search.test.ts` are green.
- [ ] 4.3 The mutator keeps its refusal of a write below `data/inputs`, for the analyses of earlier versions. The `mutator` tests are green.

## 5. Checks

- [ ] 5.1 The typecheck, the lint, the format, and the build of the harness, and the typecheck of the CLI and of `evals/`.
- [ ] 5.2 One eval run of the touched cases before and after.
