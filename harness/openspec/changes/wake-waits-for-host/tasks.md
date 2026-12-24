## 1. Red tests

- [x] 1.1 `chat-turn-workflow.test.ts`: an outage at the claim, an outage after the claim with a credential in the cache, no credential after the outage, a stop during the outage with two items, a recovered turn of a person, an outage of the start hook with and without a stop, and an outage at the start of a sub-agent child. Run them and keep the failures.

## 2. The wait

- [x] 2.1 `pause.ts`: `readWhenHostAnswers` takes an optional signal and gives it to the wait.
- [x] 2.2 `chat-turn-workflow.ts`: `runTurnWorkflow` reads the credential through `readWhenHostAnswers`, a cancel of the workflow leaves the body, and a stopped turn ends `aborted` before its open. The start hook uses the same wait.
- [x] 2.3 `chat-turn-workflow.ts`: `wakeThread` goes on with the claim at an outage.
- [x] 2.4 `sub-agent.ts`: the child reads its credential through its own pause.
- [x] 2.5 The comments of `HostOutage`, `CredentialFor`, and `OnTurnStarted` name the outage.

## 3. Checks

- [x] 3.1 The types, the lint, and the tests of the chat turn, the inbox, the background, the loop, and the pause.
