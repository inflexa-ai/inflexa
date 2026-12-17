# Proposal

## Why

Inflexa combines DBOS durable workflows with the four-part PROV idempotency contract in `prov-kernel/SPEC.md`, yet current checks only cancel and resume workflows inside a single process. Without an automated suite that terminates real host processes with `SIGKILL` during multi-step runs and pending approval pauses, crash-recovery resumption, canonical PROV byte equality, repeated LLM token cost, uncheckpointed launch windows, and approval-pause expiry/standing-grant survival remain unmeasured.

## What Changes

- Add a single-command `SIGKILL` crash-recovery and PROV byte-equality verification suite (`cd cli && bun run test:crash-recovery`, backed by `cli/scripts/crash_recovery/`).
- Run an uninterrupted baseline multi-step analysis (dependent steps producing and consuming files through the real CLI `bootHarnessRuntime`, real DBOS over Postgres, real SQLite PROV recorder, and a parent-owned local OpenAI-compatible mock LLM server) followed by a `SIGKILL` step-boundary battery across sampled execution boundaries (file tool write, mid-flight LLM request, sandbox exec, post-step summary, child step completion, parent result handoff, downstream step exec, workflow-completion flush tail, and the uncheckpointed launch window between `cortex_runs` reservation and DBOS workflow launch).
- Compare each recovered run's stored PROV-JSON document against the uninterrupted baseline for QName-set equality, canonical PROV-JSON byte equality (after validating and normalizing only the explicitly permitted differences of `prov-kernel/SPEC.md`), raw-order normalized byte equality, and `verifyAnalysisIntegrity` validity, reporting every divergence clearly without hiding it.
- Measure and report per-trial and aggregate resumption rate to a terminal state under the original `runId`, repeated LLM calls and tokens, wall-clock overhead, and the fraction of kills landing in an uncheckpointed launch window.
- Run an approval-pause `SIGKILL` arm over real child processes and Postgres (`cortex_asks`, `cortex_ask_grants`) that records a standing `always` grant, sends `SIGKILL` during a pending tool-approval ask, restarts the host, and verifies that the pending ask transitions to `expired` while the standing grant survives and auto-approves subsequent matching calls.
- Emit a structured summary table (Markdown to stdout, with optional `--json` / `--md` output paths) and add deterministic unit tests for the PROV normalizer, comparator, metric aggregator, and table renderer under `cli/scripts/crash_recovery/test/`.
- Leave all production code (`cli/src/modules/prov/`, DBOS workflows, and approval code) untouched; this change measures only and surfaces real behavior (such as the uncheckpointed launch window) as evidence for follow-up issue #623.

## Capabilities

### New Capabilities
- `sigkill-crash-recovery-verification`: One-command `SIGKILL` multi-process crash-recovery battery, `prov-kernel/SPEC.md`-compliant canonical PROV byte-equality and QName-set comparison, recovery cost/launch-window metrics, approval-pause `SIGKILL` verification arm, and structured summary table output.

### Modified Capabilities
<!-- None: no production requirements change. -->

## Impact

- New suite modules and unit tests under `cli/scripts/crash_recovery/` plus one script entry (`test:crash-recovery`) in `cli/package.json`.
- Zero changes to production runtime code under `cli/src/`, `harness/src/`, or `prov-kernel/src/`.
- No new npm dependencies: uses existing `Bun.spawn`, `Bun.serve`, `@inflexa-ai/harness`, `cli/src/test_support/stack_child.ts`, `neverthrow`, `zod`, and either `CORTEX_TEST_PG_URL` (`--pg-url`) or an ephemeral `pgvector/pgvector:pg18` Docker container.
- Fast unit tests under `cli/scripts/crash_recovery/test/` run in `cd cli && bun run test` with no Docker or Postgres requirement; the full live battery runs on demand via `cd cli && bun run test:crash-recovery`.
