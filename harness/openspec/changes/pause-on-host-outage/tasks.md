## 1. The headers hook

- [x] 1.1 The failing test: an outage at the hook retries on the timer, beside a refused credential that waits for the person
- [x] 1.2 `headersRefusalError` keeps `transient`, and the comments of `request-headers.ts`

## 2. The typed error

- [x] 2.1 The failing tests: a build, a tool call, a tool call with a restart during the pause, an MCP connect, an MCP call, and a nested call of a script
- [x] 2.2 `HostOutage` and `isHostFailure`, `pauseCauseOf`, the tool adapter, the loop, the MCP connections, and `run_script`
- [x] 2.3 The export

## 3. The places that record nothing

- [x] 3.1 The failing tests: a replay of a build, a stop during the wait, and the first reads of a run and of a step
- [x] 3.2 `waitOut`, and `buildPausing` over the whole pause
- [x] 3.3 The builds of the sub-agents

- [x] 3.4 A stop of a turn whose build waits closes the turn: two failing tests first, then the close in the wrapper of the workflow

## 4. The record and the texts

- [x] 4.1 One error record with the code `work_outage`
- [x] 4.2 The contract texts of `PauseCause`, `GateFailure`, and `ResolveProjectView`
- [x] 4.3 Typecheck, lint, and the tests of the changed files
