# Proposal

## Why

Issue #623 identified remaining spec-code mismatches and robustness gaps across provenance recording, chain persistence, export attestation, crash durability, actor privacy, lineage querying, and flush scalability. In addition, the `SIGKILL` crash-recovery suite (`inflexa#1076`, PR #1090) reproduced the uncheckpointed launch-window gap where killing the host between `cortex_runs` reservation and DBOS workflow launch strands the run at `running` with no workflow row and missing provenance records.

## What Changes

- **Spec and comment alignment (items 1–3):**
  - Update `prov-run-events` to match the kernel's `formalAttributeConflict: "last"` + `singleValued` unify policy (with the first-wins `prov:startTime` guard on `run_started`).
  - Update `prov-verify` so `verify-file` accurately specifies `payloadDigest = SHA-256(file_bytes)` verification alongside origin key pinning.
  - Fix inverted comments in `cli/src/modules/harness/prov_bridge.ts` and `harness/src/execution/reconcile-manifest.ts` to reflect that `fillInputHashesFromDisk` drops unattestable inputs rather than failing the step on them.
- **Append-only delta chain history & O(|batch|) incremental flush (items 4 & 10):**
  - Add SQLite migration 15 introducing `provenance_chain` (append-only signed PROV-JSON delta links from genesis `seq = 1`, backfilling existing `analyses.provenance*` rows and clearing those columns so `provenance_chain` is the single stored owner), `provenance_pending_events` (synchronous WAL event spool), and `provenance_drops` (durable builder-drop ledger).
  - Replace full-document rewrite per flush with O(1)-per-event delta spooling and O(|batch|) signed delta flush, plus an external monotonic head anchor (`prov_chain_heads.json`) to detect whole-DB rollback.
  - Extend `verifyAnalysisIntegrity` and `@inflexa-ai/prov-kernel` with full genesis-to-tip chain verification (`verifyProvenanceChain`).
- **Attestation origin trust and key pinning (item 5):**
  - **BREAKING:** Add RFC 7638 Ed25519 public-key fingerprinting (`publicKeyFingerprint`), pinned-key checking in `verifyAttestation`, a local trusted keyring (`prov_trusted_keys.json`), `inflexa prov key <show|trust|ls|rm>` commands, and fail-closed `inflexa prov verify-file` with `--key` / `--allow-untrusted` options.
- **Crash-durable recording, durable drop logging, and launch-window recovery (item 6):**
  - Spool every provenance event synchronously to SQLite WAL (`provenance_pending_events`) inside `onEvent` so `SIGKILL` before async signing never loses recorded events; drain pending events on boot and before every read/verify/export.
  - Persist builder exceptions durably in `provenance_drops` and surface drops in `prov verify` so records never vanish silently.
  - Add Postgres `cortex_run_launch_intents` in `harness` so post-authorization launches survive `SIGKILL` before `DBOS.startWorkflow` and resume under the original `runId` in `bootHarness`; remove `launch-window` from `KNOWN_DIVERGENCES` in `cli/scripts/crash_recovery/report.ts` so all crash-recovery trials pass strictly.
- **Fail-closed corrupt provenance handling (item 7):**
  - Remove the silent chain-reset fallback in `cli/src/modules/prov/prov.ts` on both corrupt deserialization and DB read errors; preserve corrupt rows intact as tamper evidence, quarantine writes, and surface corruption on `verify`, `export`, and `lineage`.
- **Opaque user agent identity without email PII (item 8):**
  - **BREAKING (new documents):** Key `currentUserActor()` off an opaque identifier derived from the Auth0 ID token `sub` claim (hashed via SHA-256) and omit `inflexa:email`, aligning with `prov-kernel/SPEC.md` and zero-PHI audit expectations.
- **Run-level provenance inspection via `computeReachable` (item 9):**
  - Add `inflexa prov run <analysis> [runId]` (and `GET {A}/provenance/runs/:runId` / `GET {A}/provenance/runs`) backed by `@inflexa-ai/prov-kernel`'s `computeReachable` to answer "what did this run do?" cleanly across steps, commands, file-tool writes, inputs, outputs, models, actors, and plan approvals.

## Capabilities

### New Capabilities

- `prov-key-pinning`: Ed25519 key fingerprinting, local trusted keyring persistence, key management CLI commands, and origin-pinned export attestation verification.
- `prov-run-summary`: Run-scoped provenance reachability query (`inflexa prov run` and local server routes) backed by `computeReachable`.

### Modified Capabilities

- `prov-run-events`: Align unify policy spec to `"last"` + `singleValued`; switch CLI user-agent identity requirement from email to opaque `sub`-derived id with no `inflexa:email`; require durable drop logging and WAL spooling.
- `prov-chain`: Replace single-link columns with append-only `provenance_chain` delta history, full genesis-to-tip verification, rollback anchoring, fail-closed corruption quarantine, and O(|batch|) incremental flush.
- `prov-verify`: Fix stale `verify-file` spec text from chain hash to `payloadDigest`, add origin key-pinning verification and `untrusted-key` / `incomplete` outcomes, and require pending-spool drain before DB verification.
- `prov-signing`: Add trusted keyring path (`env.provTrustedKeysPath`) and chain-head anchor path (`env.provChainHeadsPath`) alongside `env.provKeyPath`.
- `data-model-storage`: Add SQLite migration 15 (`provenance_chain`, `provenance_pending_events`, `provenance_drops`, append-only triggers, and backfill/clear of legacy `analyses.provenance*` columns without rebuilding `analyses`).
- `sigkill-crash-recovery-verification`: Remove `launch-window` from `KNOWN_DIVERGENCES` once launch-window recovery passes strictly (`9/9` pass).

## Impact

- **`prov-kernel/`**: `src/document.ts`, `src/signing.ts`, `src/verify.ts`, `src/types.ts`, `src/index.ts`, `SPEC.md`, and unit tests (zero `node:` imports preserved).
- **`harness/`**: Postgres migration for `cortex_run_launch_intents`, `src/state/runs.ts`, `src/tools/execute-analysis.ts`, `src/workflows/execute-analysis.ts`, `src/runtime/boot.ts`, `src/execution/reconcile-manifest.ts` (comment fix only), and DBOS/unit tests. Untouched: `src/tools/script/` and `src/lib/host-workers.ts`.
- **`cli/`**: `src/db/primary_migrations.ts`, `src/db/primary_query.ts`, `src/db/primary_mutation.ts`, `src/lib/env.ts`, `src/modules/auth/whoami.ts`, `src/modules/prov/*`, `src/modules/harness/prov_bridge.ts`, `src/modules/harness/dev/run.ts`, `src/api/provenance.ts`, `src/server/routes/provenance.ts`, `src/client/provenance.ts`, `src/client/commands/prov.ts`, `src/cli/index.ts`, `src/tui/commands.tsx`, `scripts/crash_recovery/*`, and tests.
