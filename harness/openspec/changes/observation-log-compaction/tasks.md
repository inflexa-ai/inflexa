# Tasks

## 0. Measurement before the removal

- [ ] 0.1 Build one synthetic long chat with planted facts (results with exact values, paths, decisions, constraints, the last request) over several sessions with gaps past the cache TTL. Measure on identical histories, cache rules, and prices: the old exchange (its request text from main, on the chat model) at its budget, and the observer and reflector passes at each cold return (on the observer model). Give the input, cache-write, cache-read, and output tokens, the cost, the view size after each compaction, and the planted facts that each keeps (exact string match). Verify: the numbers are in the PR description, and the repository holds no production text.

## 1. The marker and the view

- [ ] 1.1 Add the marker kind `observation`, `observationMarkerMessage`, and `markerLogOf` (the log of an observation marker, the whole text of a summary marker) to `memory/ai-sdk-message-storage.ts`; delete the writers `markCompactionExchange` and `summaryMarkerMessage`. Verify: the storage tests round-trip an observation marker and read a stored summary and drop marker.
- [ ] 1.2 Make the view rule take an observation marker as the front, and export the front and the unobserved body of a view from `memory/conversation-view.ts`. Verify: the view tests and the `loadRecent` tests for an observation marker after a summary marker.

## 2. The pass

- [ ] 2.1 Write the observer and reflector prompts in `prompts/observation.ts`, replacing `prompts/compaction.ts`. Verify: a test reads the request of the observer and finds the rules for the exact request, the date, and the priority.
- [ ] 2.2 Write `loop/observation.ts`: render the messages, make chunks of at most 50,000 tokens, run the observer for each chunk, and run the reflector over 40,000 tokens. Verify: unit tests with a scripted model for the chunks, the reflection, an empty reflection, an empty observation, and a refused request.
- [ ] 2.3 Replace the exchange in `loop/run-loop.ts` with the pass: the hard cap before each task request, the turn-start pass (cold and tail of 30,000 tokens, or the cap), the marker round, the data parts, and the stop after a failed pass. Change `CompactionRules` and `CompactionPolicy` in `loop/compaction.ts`. Verify: the loop compaction tests for the cold start, the warm start, the small tail, the hard cap, and the refused observer.

## 3. The chat turn

- [ ] 3.1 Build the policy in `app/chat-turn.ts`: the hard cap with the window, the observer of the runtime, the cold decision from `lastActivityAt` and `startedAtMs`, the records after a marker, and the DBOS patch. Store the marker round of a turn-start pass before the opening. Verify: the chat-turn tests for the cold-cache trigger, the hard cap, the report seed, and the stored rows.
- [ ] 3.2 Read `latestTurnAt` in the prepare step of `app/chat-turn-workflow.ts` and in `prepareChatTurn`; give the turn the credential middleware as `passMiddleware`. Verify: a DBOS test replays a turn with a pass and finds one observer request and one marker.
- [ ] 3.3 Add the required `observer` to the conversation deps of `assembleCoreRuntime` and `registerChatTurns`, and to the test kit. Declare the hard caps in `agents/conversation-agent.ts` (180,000) and `agents/report-session-agent.ts` (250,000). Verify: `tsc -p tsconfig.build.json` and the runtime tests.

## 4. Old paths and documents

- [ ] 4.1 Delete the old compaction tests and fixtures that test the exchange, and move each test of the view and the display to the observation marker. Verify: `bun test` of the changed test files.
- [ ] 4.2 Update `CONTEXT.md` (the loop and the memory sections), `CLAUDE.md` (the compaction exception), the `contextWindow` comment of `providers/types.ts`, and the prompt-cache notes. Verify: no reference to the exchange remains (`rg -n "compaction exchange|COMPACTION_MAX_REQUESTS|summaryMarkerMessage" harness/src harness/*.md`).

## 5. The cli and the evals

- [x] 5.1 Do the tasks of the cli change `observation-log-compaction`: the model role `observer`. Verify: the cli typecheck and the cli tests of the changed modules.
- [x] 5.2 Remove the `compact` path of `evals/lib/run.ts`, add an `observe` path that runs one pass on the history of a case, and rewrite the four compaction cases to grade the log. Verify: the evals typecheck, and one targeted run of those cases.
