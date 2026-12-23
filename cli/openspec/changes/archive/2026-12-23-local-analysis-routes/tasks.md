# Tasks

## 1. The routes

- [x] 1.1 `GET {A}/evidence` and `GET {A}/evidence/catching-up` over `memory.readView` of the runtime handle. Verify with a route test of each scenario
- [x] 1.2 `GET {A}/timeline` over `queryAnalysisTimeline`. Verify with a route test of each scenario
- [x] 1.3 `POST {A}/run/:runId/retry`, with one map of the launch refusals for the approval and the retry. Verify with a route test of each refusal and of the stop
- [x] 1.4 Compare each answer of a real server with the answer of the managed route on the same database
