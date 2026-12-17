# Tasks

## 1. PROV Normalization and Comparison

- [x] 1.1 Implement `cli/scripts/crash_recovery/prov_compare.ts` with Zod-validated PROV-JSON parsing, `prov-kernel/SPEC.md` permitted-difference validation and normalization (rules R4, R5), and dual canonical/raw-order byte + QName-set diffing (rule R6); verify with `cd cli && bun run test scripts/crash_recovery/test/prov_compare.test.ts` covering permitted normalizations, forbidden `cmd`/`call` timestamps, malformed timestamps, missing/extra QNames, attribute drift, and insertion-order drift.

## 2. Metrics Aggregation and Summary Reporting

- [x] 2.1 Implement `cli/scripts/crash_recovery/report.ts` computing per-trial and aggregate metrics (overall and checkpointed resumption rate, QName/canonical/raw-order equality rates, repeated LLM calls and tokens, wall-clock overhead, launch-window kill fraction), approval-pause arm verdict, known-divergence exit-code evaluation (marking known entries such as `launch-window` as `known (#623)` and failing non-zero on any unlisted divergence), and Markdown + JSON summary rendering with explicit permitted-differences disclosure (rules R1, R7, R8, R9, R10); verify with `cd cli && bun run test scripts/crash_recovery/test/report.test.ts`.

## 3. Ephemeral Postgres and Process Lifecycle

- [x] 3.1 Implement `cli/scripts/crash_recovery/pg_lifecycle.ts` supporting both `--pg-url` / `CORTEX_TEST_PG_URL` (creating and dropping only suite-prefixed trial databases) and ephemeral `pgvector/pgvector:pg18` Docker container boot/teardown, plus bounded child-process watchdog and `SIGKILL` cleanup registry (rules R2, R3); verify with `cd cli && bun run test scripts/crash_recovery/test/pg_lifecycle.test.ts`.

## 4. Mock LLM Server and Child Workers

- [x] 4.1 Implement `cli/scripts/crash_recovery/mock_llm.ts` (parent-owned loopback OpenAI-compatible SSE server with deterministic token counts per role, per-trial call accounting, and mid-flight kill hook) and verify via unit tests in `cli/scripts/crash_recovery/test/mock_llm.test.ts` (rule R8).
- [x] 4.2 Implement `cli/scripts/crash_recovery/run_worker.ts` (real `bootHarnessRuntime`, real SQLite PROV recorder, deterministic fake `SandboxClient` writing to the real analysis workspace, fixed `analysisId`/`runId`, launch-window delay option, and `verifyAnalysisIntegrity` output) and `cli/scripts/crash_recovery/approval_worker.ts` (real `registerChatTurns` + `launchDbos` standing-grant setup, pending-ask pause, post-`SIGKILL` expiry verification, and standing-grant survival verification per rules R2, R9, R11); verify with `cd cli && bun run typecheck && bun run lint`.

## 5. Orchestrator Entry Point and Verification

- [x] 5.1 Implement `cli/scripts/crash_recovery/run.ts` (CLI argument parsing for `--pg-url`, `--json`, `--md`; baseline + step-boundary `SIGKILL` battery + approval-pause arm; explicit known-divergence table with `launch-window -> inflexa#623`; cleanup hooks on exit/`SIGINT`/`SIGTERM`; stdout Markdown summary; non-zero exit on unexpected divergence) and register `"test:crash-recovery": "bun scripts/crash_recovery/run.ts"` in `cli/package.json`.
- [x] 5.2 Run `cd cli && bun run typecheck && bun run lint && bun run dupes && bun run test scripts/crash_recovery/test/` and update `design.md` Responsibility Map `file:line` cells to their exact enforcement sites; verify zero modified production files under `cli/src/`, `harness/src/`, and `prov-kernel/src/` (rule R11).
- [x] 5.3 Run the full live suite `cd cli && bun run test:crash-recovery` end to end and verify every checkpointed boundary trial and approval-pause check passes, the uncheckpointed launch window is measured and reported clearly, no orphan processes or Docker containers remain, and capture the summary table for the PR description and lane report.
