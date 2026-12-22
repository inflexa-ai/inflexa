## 1. The launch

- [x] 1.1 `inflexa run --plan` calls `launchPlanRun`, and names each refusal
- [x] 1.2 Remove `triggerAnalysisRun`, its deps, and the link pass of the command

## 2. The crash recovery suite

- [x] 2.1 The kill directly after the commit, with no known divergence
- [x] 2.2 End the admin pool before the removal of the container
