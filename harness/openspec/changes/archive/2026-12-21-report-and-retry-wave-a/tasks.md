# Tasks

## 1. Report title from the brief (#1116)
- [x] 1.1 Test first: a spawn from a parent with a private title gives a child whose title holds none of it, and the title of the brief.
- [x] 1.2 Add `title` to the brief and the tool input, and set the child title to it. Remove `composeTitle`.

## 2. Dispatch token (#1120)
- [x] 2.1 Migration and state functions: `cortex_runs.dispatch_token`, `renewDispatchToken`, `failRunDispatch`, fenced `setRunMandate`.
- [x] 2.2 Test first: a new attempt after a failed start gets a new run with no restart.
- [x] 2.3 Each reservation writes a token, the authorization carries it, and a failed start fails the run when DBOS holds no workflow.
- [x] 2.4 Test: a late dispatcher with a stale token does not change the mandate reference.
- [x] 2.5 The workflow input carries the token. The first step of the body ends a run with no work when the run ended or holds a different token (DBOS test).
- [x] 2.6 The claim protocol: the workflow claims the run row, and each dispatch write and the boot repair refuse a claimed run. A new dispatch revokes the mandate that it replaces (race tests).

## 3. Structured brief
- [x] 3.1 `contracts/report-brief.ts`: schema, `formatReportBriefSeed`, `parseReportBriefSeed`, with tests (round trip, heading item, memory copy, bounds).
- [x] 3.2 The tool input and the seed use the contract. `angle` goes, and `findings` take its place.

## 4. Outline for a thin brief
- [x] 4.1 The report-session prompt and the tool description of `start_report_session`.
- [x] 4.2 Eval cases: a thin brief gives an outline and no block, a brief with findings starts the draft. Update `seed()` of the report cases.

## 5. Quoted reference
- [x] 5.1 The `quote` turn reference, its sanitize, and its context line, with tests.

## 6. Proof
- [x] 6.1 The eval subset of the report-session prompt and the conversation report cases, before and after.
- [x] 6.2 The changelog names each breaking contract.

## 7. Scoped reads for a host

- [x] 7.1 `queryRun` and `openRunAsksOfRuns` take an optional analysis scope, `mapRunRow` is exported, and the two ask reads skip a deleted run thread, with tests.
