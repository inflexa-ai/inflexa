# Design

## Context

Issue #623 records open provenance spec-code mismatches and robustness gaps spanning `prov-kernel`, `cli`, and `harness`, and PR #1090 (`inflexa#1076`) added `cd cli && bun run test:crash-recovery` with a live failing-first reproduction of the uncheckpointed `launch-window` gap (`KNOWN_DIVERGENCES` pointing at `#623`).

### Empirical probes on HEAD (`origin/main` @ `5944a42fe`)

Before designing, real code paths were probed directly under Bun 1.4.2 against `@inflexa-ai/tsprov` and on-disk WAL SQLite:

1. **Full-document flush scaling (current `cli/src/modules/prov/prov.ts`):**
   - Single-document `unified()` + `serialize("json")` cost grows linearly with document size: `5 steps` (21.7 KB) = `7.9 ms`, `100 steps` (409.6 KB) = `68.7 ms`, `400 steps` (1.65 MB, 17,126 raw uncompacted records in `liveDocs`) = `89.1 ms` synchronously blocking the event loop (while `computeChainHash` is `0.96 ms`, Ed25519 sign `0.14 ms`, SQLite write `0.61 ms`).
   - Across `100` sequential single-step flushes: full-document rewriting took **`712.5 ms`** and hashed **`20,316,153 bytes`** (`~20.3 MB`) to produce a `402 KB` document (`O(N^2)` work and I/O).
   - Delta-chunk flushing across the same `100` flushes took **`16.9 ms`** (**42x faster**) and hashed **`501,851 bytes`** (**40x less I/O**, `O(N)` total / `O(|batch|)` per flush).
2. **Delta-chunk merge byte-equality:**
   - Merging per-flush PROV-JSON delta chunks through `merged.update(ProvDocument.deserialize(chunk, "json"))` + `merged.unified(PROV_UNIFY_OPTIONS).serialize("json")` produced **exact byte-for-byte equality (`BYTE EQUAL: true`)** with monolithic event application across `analysis_created`, `run_started`, superseded `step_completed`/`run_completed` terminal outcomes, duplicate `session_created(report)`, and duplicate `report_version_recorded`.
   - Exactly 3 sites in `prov-kernel/src/document.ts` read existing document state during event application: `occurrenceTime` (`prov:startTime` on `run_started`), first-declaration guard on `session_created(report)`, and first-declaration guard on `report_version_recorded`. Tracking those QName sets in O(1) eliminates holding a growing `ProvDocument` in RAM and eliminates `getRecords()` array copies.
3. **On-disk WAL spool-and-seal latency:**
   - Synchronously spooling per-event delta PROV-JSON into on-disk SQLite (`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL`) averaged **`171 microseconds` (`0.17 ms`) per event** across `800` events, with `1.93 ms` per signed flush (`100` flushes).
4. **SQLite append-only trigger with `ON DELETE CASCADE`:**
   - Verified on Bun's SQLite: `BEFORE UPDATE` blocks all updates; `BEFORE DELETE ... WHEN EXISTS (SELECT 1 FROM analyses WHERE id = OLD.analysis_id)` blocks direct deletes of `provenance_chain` rows while allowing `DELETE FROM analyses` to cascade cleanly (`0` orphaned rows).
5. **Uncheckpointed launch-window reproduction (`inflexa#1076`):**
   - `SIGKILL` after `cortex_runs` `insertRun` and before `DBOS.startWorkflow` leaves `cortex_runs.status = 'running'` with no `dbos.workflow_status` row and `58` missing QNames because `reconcileOrphanedRuns` waits `5 min` (`ORPHANED_RUN_GRACE_MS`) and only marks runs `failed`, and no durable launch payload survives the crash.

## Goals / Non-Goals

**Goals:**
- Resolve all 10 open items of issue #623 in one cohesive architecture across `prov-kernel`, `harness`, and `cli`.
- Establish a single owner for each persisted state: `provenance_chain` for sealed history, `provenance_pending_events` for un-sealed crash-durable writes, `provenance_drops` for builder failures, `prov_trusted_keys.json` for origin trust pins, `prov_chain_heads.json` for external monotonic rollback anchoring, and `cortex_run_launch_intents` for in-flight post-authorization run launches.
- Achieve `O(1)` per-event recording and `O(|batch|)` per-flush signing/persistence while preserving full genesis-to-tip chain history and byte-identical materialized PROV-JSON.
- Eliminate the post-authorization launch-window divergence, remove `launch-window` from `KNOWN_DIVERGENCES`, and pass `cd cli && bun run test:crash-recovery` cleanly (`9/9`).
- Keep zero `node:` imports in `prov-kernel/src/`, keep `verify_file.ts` client-safe for `tui/`, never rebuild SQLite `analyses`, and never touch `harness/src/tools/script/` or `harness/src/lib/host-workers.ts`.

**Non-Goals:**
- Adding new npm package dependencies (builds strictly on existing `@noble/hashes`, WebCrypto, `bun:sqlite`, `pg`, `zod`, `neverthrow`, `@inflexa-ai/tsprov`).
- Persisting `RequestSession` or raw user auth tokens in Postgres (`harness/CLAUDE.md` forbids serializing `RequestSession`).
- Changing the wire format of signed PROV-JSON records (`prov-kernel/SPEC.md` chain rule `H_n = SHA-256(bytes(H_{n-1}) || bytes(json_n))` and golden fixture stay intact).
- Adding a silent chain-reset or evidence-erasure command.

## Decisions

### 1. Spec & comment alignment (Items 1–3)

- **Item 1 (`prov-run-events` unify policy):** Update `cli/openspec/specs/prov-run-events/spec.md` to specify `PROV_UNIFY_OPTIONS` (`formalAttributeConflict: "last"`, `singleValued: ["inflexa:status", "inflexa:durationMs"]`) with the explicit first-wins `occurrenceTime` guard on `prov:startTime`, matching `prov-kernel/src/document.ts:55-58` and `prov-kernel/SPEC.md:681-700`.
- **Item 2 (`prov-verify` file verification):** Update `cli/openspec/specs/prov-verify/spec.md:50` to state that `verify-file` recomputes `payloadDigest = SHA-256(file_bytes)` (not a chain hash), verifies the Ed25519 signature over the digest bytes, and enforces origin key pinning per Decision 3 below.
- **Item 3 (stale comments):** Fix `cli/src/modules/harness/prov_bridge.ts:240-243,390-396` and `harness/src/execution/reconcile-manifest.ts:285-286` so comments state accurately that `fillInputHashesFromDisk` drops unattestable inputs (throwing only on real stat/hash/DB faults), guaranteeing that every surviving tracked input carries a content hash.

### 2. Unified append-only delta chain & O(|batch|) incremental flush (Items 4 & 10)

Solving chain history (#4) and flush scalability (#10) together eliminates the `O(N^2)` storage and CPU trap of storing full snapshots per link:

- **SQLite Migration 15 (`cli/src/db/primary_migrations.ts`, no rebuild of `analyses`):**
  1. `provenance_chain`:
     - Columns (house order): `seq INTEGER NOT NULL CHECK (seq >= 1)`, `created_at INTEGER NOT NULL`, `payload_kind TEXT NOT NULL CHECK (payload_kind IN ('delta', 'legacy_snapshot'))`, `payload_json TEXT NOT NULL`, `prev_chain_hash TEXT`, `chain_hash TEXT NOT NULL`, `signature TEXT NOT NULL`, `analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE`, `PRIMARY KEY (analysis_id, seq)`.
     - Explicit table `CHECK`: `CHECK ((seq = 1 AND payload_kind = 'delta' AND prev_chain_hash IS NULL) OR (seq = 1 AND payload_kind = 'legacy_snapshot') OR (seq > 1 AND payload_kind = 'delta' AND prev_chain_hash IS NOT NULL))`.
     - Rowid table (not `WITHOUT ROWID`) because `payload_json` can be large text.
  2. `provenance_pending_events`:
     - Columns: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `created_at INTEGER NOT NULL`, `delta_json TEXT NOT NULL`, `analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE`.
     - Index: `idx_prov_pending_analysis ON provenance_pending_events(analysis_id, id)`.
  3. `provenance_drops`:
     - Columns: `id TEXT PRIMARY KEY`, `created_at INTEGER NOT NULL`, `event_type TEXT NOT NULL`, `error_message TEXT NOT NULL`, `event_json TEXT NOT NULL`, `analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE`.
     - Index: `idx_prov_drops_analysis ON provenance_drops(analysis_id, created_at)`.
  4. **Backfill in Migration 15 (atomic transaction, BEFORE creating `trg_prov_chain_insert_order`):**
     - For every existing `analyses` row where `provenance IS NOT NULL AND provenance_chain_hash IS NOT NULL AND provenance_signature IS NOT NULL`:
       - Insert into `provenance_chain (seq = 1, created_at = updated_at, payload_kind = 'legacy_snapshot', payload_json = provenance, prev_chain_hash = provenance_prev_chain_hash, chain_hash = provenance_chain_hash, signature = provenance_signature, analysis_id = id)`.
       - Clear `analyses.provenance = NULL, provenance_chain_hash = NULL, provenance_signature = NULL, provenance_prev_chain_hash = NULL`.
     - Pre-signing unsigned legacy rows (`provenance IS NOT NULL AND (provenance_chain_hash IS NULL OR provenance_signature IS NULL)`) keep `analyses.provenance` intact (and `provenance_chain` empty) so `verifyAnalysisIntegrity` continues returning `{ status: "unsigned" }` without fabricating a signature on upgrade.
  5. **Triggers (created AFTER Migration 15 backfill):**
     - `trg_prov_chain_no_update`: `BEFORE UPDATE` aborts (`provenance_chain is append-only`).
     - `trg_prov_chain_no_delete`: `BEFORE DELETE ... WHEN EXISTS (SELECT 1 FROM analyses WHERE id = OLD.analysis_id)` aborts direct deletes while allowing `DELETE FROM analyses` cascade.
     - `trg_prov_chain_insert_order`: `BEFORE INSERT` forbids `payload_kind = 'legacy_snapshot'` at runtime (`NEW.payload_kind != 'delta'` aborts) and enforces contiguous chaining:
       - When `NEW.seq = 1`: `NEW.prev_chain_hash IS NULL`.
       - When `NEW.seq > 1`: `NEW.prev_chain_hash = (SELECT chain_hash FROM provenance_chain WHERE analysis_id = NEW.analysis_id AND seq = NEW.seq - 1)` (aborts if `seq - 1` is missing or hash mismatches).
- **Unsigned legacy row → new event transition (Correction 1):**
  - When an analysis has no `provenance_chain` rows and a non-null unsigned legacy `analyses.provenance`:
    - `loadSeenState` parses that legacy `analyses.provenance` (plus any rows already in `provenance_pending_events`) to seed `ProvSeenState`. If the legacy `analyses.provenance` is corrupt JSON/PROV, fail closed (Rule R7): latch `corruptAnalyses`, leave `analyses.provenance` untouched, record drop in `provenance_drops`, and never overwrite.
    - When `persistPendingBatch` seals the first signed link (`seq = 1`, `payload_kind = 'delta'`, `prev_chain_hash = NULL`), it reads the unsigned legacy `analyses.provenance` if `headSeq === 0`, merges `[legacyProvJson, ...pendingDeltas]` via `mergeProvChunks`, computes `chainHash = computeChainHash(null, mergedJson)` and its Ed25519 signature, and in ONE `IMMEDIATE` SQLite transaction inserts `provenance_chain(seq = 1, payload_kind = 'delta', prev_chain_hash = NULL, ...)`, deletes `provenance_pending_events WHERE id <= maxId`, and clears `analyses.provenance = NULL, provenance_chain_hash = NULL, provenance_signature = NULL, provenance_prev_chain_hash = NULL` so earlier unsigned records are preserved losslessly and `provenance_chain` becomes the sole owner.
- **O(1) event application & O(|batch|) flush (`prov-kernel` + `cli/src/modules/prov/prov.ts`):**
  - Add pure helpers in `@inflexa-ai/prov-kernel`:
    - `ProvSeenState` (`hasSubject: boolean`, `runStartTimes`, `reports`, `reportVersions` sets) + `seedProvSeenState(analysisId: string, chunks: readonly string[]): Result<ProvSeenState, ProvReadError>` + `applyProvEventDelta(model, seen, event, subject?): Result<string, ...>` (applies one event into a fresh minimal `ProvDocument`, emitting `inflexa:analysis-<id>` whenever `!seen.hasSubject` even if the first event is not `analysis_created` — Correction 4 — and consulting/updating `seen` for the 3 document-read guards, returning minified PROV-JSON for that event alone).
    - `mergeProvChunks(chunks: readonly string[]): Result<string, ProvReadError>` (merges ordered PROV-JSON chunks with `PROV_UNIFY_OPTIONS` into the unified document bytes; when `chunks.length === 1`, validates parse and preserves exact bytes for pre-kernel continuity).
    - `verifyProvenanceChain(links: readonly ProvChainLink[], publicKey: CryptoKey | null, opts?: { anchor?: ProvChainHeadAnchor }): Promise<VerifyResult>` (walks `seq = 1..n`, verifies contiguous sequence, genesis `prevChainHash === null` for `'delta'` at `seq = 1`, `link[k].prevChainHash === link[k-1].chainHash`, `computeChainHash` match, Ed25519 signature on EVERY link, and optional external head anchor invariant: `headSeq >= anchor.seq && linkAt(anchor.seq).chainHash === anchor.chainHash`).
  - `onEvent(event)` runs synchronously:
    1. Ensure `seenState` loaded for `analysisId` (fail closed if corrupt/unreadable — Decision 5).
    2. Run `applyProvEventDelta` into a scratch copy of `seen` (commit `seen` only if apply + SQLite spool both succeed).
    3. Synchronously `INSERT INTO provenance_pending_events` (WAL-durable immediately!).
    4. Schedule coalesced async flush (`runAfter(0, launchFlush)`).
  - Async flush (`persistPendingBatch(analysisId)`):
    1. Check the external monotonic head anchor (`prov_chain_heads.json`, C1): if an anchor exists for `analysisId`, verify that SQLite's current chain extends it (`headSeq >= anchor.seq && linkAt(anchor.seq).chainHash === anchor.chainHash`). If the DB was rolled back or forked relative to the anchor, latch `corruptAnalyses.add(analysisId)` immediately (fail closed) and refuse to advance or overwrite the anchor!
    2. Read current head `(headSeq, headHash)` from `provenance_chain`, unsigned legacy `analyses.provenance` when `headSeq === 0`, and pending spool rows `(id <= maxId)` from `provenance_pending_events`. If no pending rows remain, return cleanly.
    3. Merge ONLY the pending delta chunks (prepended with unsigned legacy `analyses.provenance` when `headSeq === 0`) via `mergeProvChunks` → `chunkJson` (`O(|batch|)`).
    4. Compute `chainHash = computeChainHash(headHash, chunkJson)` and `signature = signHexDigest(kp.privateKey, chainHash)`.
    5. In ONE `IMMEDIATE` SQLite transaction: `INSERT INTO provenance_chain (seq = headSeq + 1, ...)` and `DELETE FROM provenance_pending_events WHERE analysis_id = ? AND id <= ?` (and clear legacy `analyses.provenance*` when sealing an unsigned legacy row at `seq = 1`). On cross-process sequence conflict (`constraint_violation`), invalidate `seenStates.delete(analysisId)` (Correction 5), **reload pending rows from `provenance_pending_events`** alongside `(headSeq, headHash)` (skipping commit if the winning process already drained them — C2), and retry up to 3 times.
    6. Advance external monotonic head anchor (`prov_chain_heads.json`, under file lock, atomic temp+rename, validating inside the lock that the stored DB history at `existing.seq` still matches `existing.chainHash` before replacing `existing` — C1 — with `resetChainHeadsForTests` path-override hook matching `resetSigningForTests`). Head-anchor pruning on analysis deletion lives at the module layer (`cli/src/server/routes/analyses.ts`), never inside `cli/src/db/`.
- **Read-side materialization (`getAnalysisProvenance` & `getAnalysisIntegrity`):**
  - `getAnalysisProvenance` and `getAnalysisIntegrity` materialize ordered `payload_json` rows from `provenance_chain` via `mergeProvChunks` (falling back to unsigned legacy `analyses.provenance` only when `provenance_chain` is empty), cached in memory keyed by `(analysisId, headSeq)` for hot reads. This keeps `cli/scripts/crash_recovery/run_worker.ts:301,315` and every provenance reader working without changes after Migration 15 clears `analyses.provenance` (Correction 3).

### 3. Attestation origin trust & key pinning (Item 5)

- **Key fingerprint (`prov-kernel/src/signing.ts`):**
  - `publicKeyFingerprint(jwk: ProvPublicKeyJwk): Result<string, ProvSigningError>` validates `{ kty: "OKP", crv: "Ed25519", x: <32-byte base64url> }` and computes RFC 7638 JWK Thumbprint `sha256:${hex(SHA-256('{"crv":"Ed25519","kty":"OKP","x":"' + x + '"}'))}` using `@noble/hashes` (sync, zero `node:` imports).
- **Origin-aware `verifyAttestation` (`prov-kernel/src/verify.ts`):**
  - Extend `VerifyResult` with `{ status: "untrusted-key"; actualFingerprint: string; detail: string }`.
  - Extend `verifyAttestation(provJson, attestation, opts?: { trustedFingerprints?: readonly string[] })`:
    1. Always verifies `publicKey` import, `payloadDigest`, and Ed25519 signature first (a tampered payload/signature still reports `"tampered"`, never masquerading as `"untrusted-key"`).
    2. When `opts?.trustedFingerprints` is supplied, computes `actualFingerprint = publicKeyFingerprint(attestation.publicKey)` and returns `{ status: "untrusted-key", actualFingerprint, detail }` if `actualFingerprint` is not in `opts.trustedFingerprints`.
- **Local trust store & CLI commands (`cli/`):**
  - Persist pinned signer keys at `env.provTrustedKeysPath` (`<configDir>/inflexa/prov_trusted_keys.json`, mode `0600`, atomic temp+rename, parent `0700`), with `resetTrustedKeysForTests(overridePath?)` matching `resetSigningForTests` (Correction 6).
  - Format: `{ version: 1, keys: [{ name, fingerprint, publicKey, addedAt }] }` where `publicKey` is `ProvPublicKeyJwk | null` (`null` for bare fingerprint-only pins — C4).
  - Corrupt `prov_trusted_keys.json` fails closed (`verify-error` / exit 1), never silently treated as empty.
  - Local machine key (`env.provKeyPath`) is implicitly trusted as `"self"` when present.
  - CLI commands:
    - `inflexa prov key show [--json]`
    - `inflexa prov key trust <name> <key-file-or-fingerprint>` (accepts `sha256:<hex>`, public JWK JSON, `prov_key.json` reading only `publicKey`, or `.sig.json`)
    - `inflexa prov key ls [--json]`
    - `inflexa prov key rm <name-or-fingerprint>`
  - `inflexa prov verify-file <path> [--key <file-or-fingerprint>] [--allow-untrusted]`:
    - `--key` pins verification strictly to that single key/fingerprint.
    - Without `--key`, checks against local machine key + `prov_trusted_keys.json` (fail-closed by default — Decision 2A; `--allow-untrusted` opts into integrity-only check explicitly).
  - Update `cli/src/tui/commands.tsx:222-336` (`noticeKindFor`) and `formatVerifyResult` to handle `"untrusted-key"` and `"incomplete"` exhaustively (Correction 6).
  - `verify_file.ts` stays client-safe (imports only `node:fs`, `@inflexa-ai/prov-kernel`, `lib/env.ts`, `lib/fs.ts`, `zod`, `neverthrow`, and client-safe `modules/prov/trust.ts` / `signing.ts` — no `db/`, `server/`, `bus.ts`, or `harness`; note `oxlint.config.ts` client-import allowlist must only permit pure/client-safe files or move shared pure trust/fingerprint helpers under `lib/` if `tui/` imports them).

### 4. Crash-durable recording, drop ledger, and launch-window recovery (Item 6)

- **6a — No silent builder drops:**
  - Inside `onEvent`, if `applyProvEventDelta` throws, do NOT propagate into `Bus.emit` (protecting `ArtifactRegistry.register()` and mutations), do NOT mutate `seenState`, log structured error, and synchronously insert a row into `provenance_drops(id, created_at, event_type, error_message, event_json, analysis_id)`.
  - `verifyAnalysisIntegrity` checks `countProvenanceDrops(analysisId)`: after crypto chain verification passes, if `droppedCount > 0`, returns `{ status: "incomplete", droppedCount, detail }` (exit 1 on `prov verify`; `"tampered"` still takes precedence if the chain itself is invalid).
- **6b — Crash-durable WAL spool:**
  - Every `onEvent` synchronously writes its event delta to `provenance_pending_events` before returning.
  - `initProvenanceRecording()` kicks off a background flush for any pending rows left by a prior `SIGKILL`; every read/verify/export/lineage/run route (`GET /verify`, `POST /export`, `GET /lineage`, `GET /runs*`, `readProvenanceExport`) awaits `flushProvenanceAsync()` first so `GET /verify` also sees sealed history.
- **6c — Uncheckpointed launch-window recovery (`harness` + `cli`):**
  - Postgres migration in `harness/src/state/migrations/`:
    ```sql
    CREATE TABLE cortex_run_launch_intents (
        run_id TEXT PRIMARY KEY REFERENCES cortex_runs(run_id) ON DELETE CASCADE,
        input_json JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ```
  - State helpers in `harness/src/state/runs.ts`: `saveRunLaunchIntent(pool, runId, input)`, `deleteRunLaunchIntent(pool, runId)`, `listPendingRunLaunchIntents(pool)` (joining `cortex_runs WHERE status = 'running'`), `pruneTerminalRunLaunchIntents(pool)`.
  - Launch path in BOTH `harness/src/tools/execute-analysis.ts` (`launchReservedRun`) and `cli/src/modules/harness/dev/run.ts` (`triggerAnalysisRun`):
    1. Reserve `cortex_runs` (and `insertRunAgent` + `subscribeThread`).
    2. `runAuthorizer.authorize(...)` → `runSession`.
    3. Build `wfInput` (same `ExecuteAnalysisInput` already serialized by DBOS into `dbos.workflow_status.inputs`; never contains `RequestSession`).
    4. `saveRunLaunchIntent(pool, runId, wfInput)`. If this write fails, compensate (revoke + mark `cortex_runs` `failed` + return `launch_failed`).
    5. `runLauncher.launch(executeAnalysis, { workflowId: runId }, wfInput)`.
    6. Best-effort `deleteRunLaunchIntent(pool, runId)` on success (and inside `executeAnalysis` `validateAndInit` as backup; and on launch-failure compensation).
  - Boot recovery in `harness/src/runtime/boot.ts` (Step 7, after `launchDbos` and BEFORE `reconcileOrphanedRuns`):
    - Reuses existing `runtime.executeAnalysis` and `deps.core.conversation.runLauncher` directly — no new `BootHarnessDeps` field (Correction 7).
    - `resumePendingRunLaunches(pool, runtime.executeAnalysis, deps.core.conversation.runLauncher, bootLog)`:
      - Prunes terminal intents (`cortex_runs.status != 'running'`).
      - For each `running` intent: if `dbos.workflow_status` already contains `workflow_uuid = run_id`, delete the intent; else parse `input_json` and invoke `runLauncher.launch(runtime.executeAnalysis, { workflowId: run_id }, input)` (DBOS deduplicates by `workflowID`, so concurrent multi-replica boots remain idempotent), then delete the intent.
      - If `input_json` fails validation, log error, mark `cortex_runs` `failed`, delete the corrupt intent, and continue boot.
    - `reconcileOrphanedRuns(pool)` still runs afterward to fail pre-authorization orphans (`NOT EXISTS` in `dbos.workflow_status` AND `NOT EXISTS` in `cortex_run_launch_intents` AND older than `ORPHANED_RUN_GRACE_MS`).
  - Crash-recovery suite (`cli/scripts/crash_recovery/`):
    - Remove `launch-window` from `KNOWN_DIVERGENCES` in `report.ts` (`KNOWN_DIVERGENCES = []`).
    - In `run.ts`, poll `hasRunLaunchIntentPoll(pool, RUN_ID)` for the `launch-window` kill point (eliminating the 0.1ms pre-intent poll race while `verifyWindow` still asserts exact Postgres truth `cortex_runs` present AND `dbos.workflow_status` absent!), and pass `WORKER_WAIT_MS` to `p2` so the recovered run executes to completion (`9/9` pass).
    - In `run_worker.ts:301,315`, ensure `getAnalysisIntegrity` / `getAnalysisProvenance` materializes PROV-JSON from `provenance_chain` after Migration 15 clears `analyses.provenance` (Correction 3).

### 5. Fail-closed corrupt provenance handling (Item 7)

- Remove both silent-reset paths in `cli/src/modules/prov/prov.ts` (`loadDocument` error at lines 179–187 AND `getAnalysisIntegrity` DB-read error at lines 171–177).
- If loading an analysis's chain or pending spool fails (corrupt JSON, invalid PROV structure, or DB read error):
  - Latch `analysisId` as quarantined in memory (`corruptAnalyses.add(analysisId)` on parse/schema corruption; transient DB errors fail the single event without resetting the chain).
  - Never delete `chainHashes`, never seed a fresh chain, and never overwrite or truncate `provenance_chain`.
  - Record dropped incoming events for a corrupt analysis into `provenance_drops` with reason `"corrupt_chain"` (best-effort) and log an error.
  - `verifyAnalysisIntegrity` returns `{ status: "tampered", detail: ... }` (or `"verify-error"` on DB fault); `export`, `lineage`, and `prov run` fail explicitly naming the corruption.

### 6. Opaque user agent identity (Item 8)

- Add `currentUserSubject()` in `cli/src/modules/auth/whoami.ts` reading `decodeIdTokenClaims(auth.idToken)?.sub` (while keeping `currentUserEmail()` for chat turn author and license UI display).
- Change `currentUserActor()` in `cli/src/modules/prov/prov.ts` to derive an opaque user id from `sub` with **no** `inflexa:email` attribute:
  - Recommended format (Q5 Option A): `u-${sha256Hex(sub).slice(0, 16)}` → `inflexa:agent-user-u-<16hex>`. Hashing `sub` guarantees zero PII even for enterprise SAML/OIDC connections whose `sub` embeds an email address (e.g. `samlp|okta|alice@hospital.org`), stays stable across email changes, is fixed-length and QName-safe, and passes `inflexa prov audit-phi` natively without `--deidentify`.
  - Missing `sub` (unauthenticated or missing claim) returns `{ kind: "anonymous" }`.
  - Existing historical signed documents keep verifying unchanged; `prov export --deidentify` remains available for legacy email-bearing documents.

### 7. Run-level provenance query via `computeReachable` (Item 9)

- New run-scoped projection in `cli/src/modules/prov/run_summary.ts` (or `lineage.ts` if kept cohesive), using `@inflexa-ai/prov-kernel`'s `computeReachable`:
  1. Resolve `<runId>` against `activity: "run"` nodes in the derived `LineageModel` (exact `runId`, full/localpart QName `inflexa:run-<id>` / `run-<id>`, or unique prefix/suffix abbreviation of `runId`; ambiguous → `conflict` with candidates; not found → `not_found` listing known run ids).
  2. Compute the strictly run-scoped subgraph via `computeReachable`:
     - Activity spine: `computeReachable(model, [runQn], { direction: "forward", edgeKinds: ["informed"] })` → `{ run, steps, commands, file_tool calls }`.
     - Generated outputs: `computeReachable(model, [runQn], { direction: "forward", edgeKinds: ["informed", "generated"] })` → spine + all files generated by the run (never leaks into downstream runs that later consumed those files, because `"used"` is excluded from forward expansion).
     - Direct inputs: 1-hop `used` edges from each activity in the spine (excluding the `analysis-*` subject entity).
     - Plan approval: 1-hop backward `informed` edge from `runQn` → `inflexa:ApprovePlan` activity and its associated user agent.
     - Actors & models: 1-hop `associated` edges from activities in the spine (and approval).
  3. Render in `tree` (default human run summary: run metadata, approval, models, steps → commands/calls → inputs & outputs & unresolved script gaps), `json`, `dot`, and `mermaid`.
- HTTP routes under `{A}/provenance`:
  - `GET {A}/provenance/runs` — lists recorded runs in the analysis's PROV document (runId, status, start/end, duration, planSummary).
  - `GET {A}/provenance/runs/:runId?format=tree|json|dot|mermaid` — flushes recorder, resolves `<runId>`, returns the run summary view.
- CLI command: `inflexa prov run <analysis> [runId] [--format tree|json|dot|mermaid]` (omitting `[runId]` lists the recorded runs of the analysis!).

## Risks / Trade-offs

- **[Risk] Pre-intent-commit crash window (`insertRun` → `authorize` → `saveRunLaunchIntent`)**: A `SIGKILL` before `cortex_run_launch_intents` commits (including between `insertRun` and `RunAuthorizer.authorize` returning, or in the narrow gap between `authorize` returning and `saveRunLaunchIntent` committing) leaves no recoverable `ExecuteAnalysisInput` in Postgres, and `harness/CLAUDE.md` forbids serializing `RequestSession`. *Mitigation:* Boot recovery (`resumePendingRunLaunches`) guarantees resumption from the moment `cortex_run_launch_intents` commits onward; any pre-intent-commit orphan is cleaned up by `reconcileOrphanedRuns` after `ORPHANED_RUN_GRACE_MS` (and synchronous `saveRunLaunchIntent` errors compensate immediately via revoke + mark `failed`).
- **[Risk] External head anchor file vs intentional DB restore/copy**: If a user intentionally copies an older `agent.db` backup over a newer one on the same machine, `prov_chain_heads.json` will report `tampered` (chain rolled back) for analyses whose DB `seq < anchor.seq`. *Mitigation:* That is the exact rollback-detection property requested by #623; fresh analyses on a wiped DB mint new UUIDv7 ids and are unaffected. Surfaced as Q1 for user choice.
- **[Risk] Strict-by-default `verify-file` UX for third-party sharing**: A recipient who runs bare `inflexa prov verify-file export.json` from a collaborator without first pinning the sender's key gets exit 1 (`untrusted-key`). *Mitigation:* The error message prints the signer's exact `sha256:<hex>` fingerprint and the exact `inflexa prov key trust` and `--allow-untrusted` commands; local exports signed by this machine's own key verify with zero setup. Surfaced as Q2 for user choice.
- **[Risk] Legacy pre-migration single-link chains**: Existing local DBs created before Migration 15 have only the latest flush's `(provenance, prev_chain_hash, chain_hash, signature)` without earlier links. *Mitigation:* Migration 15 preserves them at `seq = 1` with `payload_kind = 'legacy_snapshot'` so existing analyses keep verifying while every new flush chains strictly from `seq = 1` onward; brand-new analyses enforce `prev_chain_hash IS NULL` at `seq = 1` via DB trigger and verifier.
- **[Risk] Synchronous spool write adds SQLite I/O to `onEvent`**: Measured at `0.17 ms` per event on on-disk WAL SQLite (~`2 ms` for a 10-event step registration burst), strictly bounded and far faster than the previous `70-90 ms` synchronous event-loop stall during full-doc `unified()`.

## Responsibility Map

This map is the approved contract for implementation and reviews (C318 decided 2026-12-18: 1A, 2A, 3A, 4A, 5A, 6A, Q7 as proposed, with technical corrections 1–7 applied).

### Rules

| Rule ID | Rule | Enforcement (`file:line`) | Test | Finding IDs |
| --- | --- | --- | --- | --- |
| R1 | Spec-code alignment: `cli/openspec/specs/prov-run-events/spec.md` matches `PROV_UNIFY_OPTIONS` (`formalAttributeConflict: "last"`, `singleValued: ["inflexa:status", "inflexa:durationMs"]`, first-wins `prov:startTime`), `prov-verify/spec.md` states `payloadDigest` (not chain hash) for `verify-file`, `prov_bridge.ts` + `reconcile-manifest.ts` comments accurately state that `fillInputHashesFromDisk` drops unattestable inputs, and JSDoc/delta specs accurately describe 128-char hex Ed25519 signatures and the `db/primary_query.ts` vs `modules/prov/document.ts` boundary. | `cli/openspec/changes/provenance-robustness/specs/{prov-run-events,prov-verify,data-model-storage}/spec.md`, `cli/src/modules/harness/prov_bridge.ts:240-244,390-396`, `harness/src/execution/reconcile-manifest.ts:285-286`, `cli/src/modules/prov/document.ts:15-25`, `cli/src/db/primary_query.ts:597-731`, `cli/src/db/primary_mutation.ts:1033-1081` | Spec review + `prov.test.ts`, `prov_bridge.test.ts`, `reconcile-manifest.test.ts` | F7, F17, DB-17 |
| R2 | Append-only chain history, schema integrity & unsigned legacy transition: Every signed flush appends one immutable row `(analysis_id, seq, created_at, payload_kind, payload_json, prev_chain_hash, chain_hash, signature)` to `provenance_chain`. Table `CHECK` enforces `typeof(seq) = 'integer' AND seq >= 1`, non-empty text columns (`length(...) > 0`) on `provenance_chain`, `provenance_pending_events`, and `provenance_drops`, and `(seq = 1 AND payload_kind = 'delta' AND prev_chain_hash IS NULL) OR (seq = 1 AND payload_kind = 'legacy_snapshot') OR (seq > 1 AND payload_kind = 'delta' AND prev_chain_hash IS NOT NULL)`. `idx_prov_drops_analysis` indexes `(analysis_id, created_at, id)` to avoid temp B-tree sorts. SQLite triggers (created AFTER Migration 15 backfill) forbid `UPDATE` on `provenance_chain`, forbid direct `DELETE` while parent `analyses` row exists (permitting `ON DELETE CASCADE`), forbid runtime inserts with `payload_kind = 'legacy_snapshot'`, and enforce contiguous `seq` with `prev_chain_hash` equality. Signed pre-migration rows backfill to `seq = 1` (`legacy_snapshot`) and clear `analyses.provenance*`; unsigned pre-migration rows keep `analyses.provenance` until a new event arrives, at which point flush materializes `[legacyDoc, ...pendingDeltas]` into `seq = 1` (`delta`, `prev_chain_hash = NULL`) and clears `analyses.provenance*` in one `IMMEDIATE` transaction. Any inconsistent `analyses.provenance*` state (signed legacy triple with empty chain, partial integrity columns without payload, or legacy columns remaining alongside a non-empty chain) fails closed as `tampered`/`corrupt`. Migration 15 documents its lock level and production-size duration; `analyses` is NOT rebuilt. | `cli/src/db/primary_migrations.ts:712`, `cli/src/db/primary_mutation.ts:986,1033,1081`, `cli/src/db/primary_query.ts:523,539,597,663,730`, `cli/src/modules/prov/prov.ts:548-585`, `cli/src/modules/prov/verify.ts:95-124`, `cli/src/modules/prov/document.ts:89-110` | `cli/src/db/test/primary_migrations.test.ts`, `cli/src/db/test/provenance_chain.test.ts`, `cli/src/modules/prov/test/prov.test.ts`, `cli/src/modules/prov/test/verify.test.ts` | DB-08, DB-09, DB-11, DB-12 |
| R3 | Full genesis-to-tip chain verification & race-free external rollback anchoring: `verifyProvenanceChain` walks every link `seq = 1..n`, enforcing contiguous `seq`, genesis `prevChainHash === null` on `'delta'` `seq = 1`, `link[k].prevChainHash === link[k-1].chainHash`, hex formatting, recomputed `SHA-256(bytes(prev) \|\| bytes(payload_json)) === chainHash`, and external `anchor` rollback/fork checks (`links.length >= anchor.seq && links[anchor.seq - 1].chainHash === anchor.chainHash`) BEFORE returning `no-key` when `publicKey === null`, then enforces valid Ed25519 signature on EVERY link. Because writers commit SQLite first and update `prov_chain_heads.json` second, EVERY reader (`verifyAnalysisIntegrity`, `ensureSeenState`, `getAnalysisProvenance`, `getAnalysisIntegrity`) reads `prov_chain_heads.json` FIRST and then reads all SQLite provenance tables inside ONE read transaction (single WAL snapshot). `recordChainHeadAnchor` (using shared `withTokenFileLock` from `cli/src/lib/lock.ts`) always checks `lookupStoredHashAt(next.seq)` inside the lock even when `existing === undefined` (never resurrecting an anchor for a deleted analysis), `pruneChainHeadAnchors(analysisIds)` batches deletions under one lock without an unlocked `existsSync` early return (logging warnings on failure), `persistPendingBatch` retries failed anchor updates (`pendingAnchorSync`) rather than clearing `dirty`, and cold-load `ensureSeenState` validates the anchor before spooling event 1. | `prov-kernel/src/verify.ts:125`, `cli/src/lib/lock.ts:530,592`, `cli/src/modules/prov/head_anchor.ts:101,114,182`, `cli/src/modules/prov/verify.ts:74-162`, `cli/src/modules/prov/prov.ts:199-281,464-622`, `cli/src/modules/prov/document.ts:165-206`, `cli/src/server/routes/analyses.ts:805-808`, `cli/src/modules/anchor/backstop.ts:255-261` | `prov-kernel/src/test/verify.test.ts`, `cli/src/modules/prov/test/head_anchor.test.ts`, `cli/src/modules/prov/test/verify.test.ts`, `cli/src/modules/prov/test/prov.test.ts`, `cli/src/modules/anchor/test/backstop.test.ts`, `cli/src/server/routes/test/analyses.test.ts` | 05, F4, F8, F15, F16, DB-01, DB-07, DB-10, T4, T5 |
| R4 | O(1) event spool & O(\|batch\|) incremental flush with multi-batch byte-equality: `ProvSeenState` tracks `hasSubject: boolean`, `runStartTimes`, `reports`, `reportVersions`, and `planApprovals` so `applyProvEventDelta` emits `inflexa:analysis-<id>` on the first delta chunk and keeps repeated `plan_approved` idempotent without changing wire QNames. `ensureSeenState` loads `(analysis, chainRows, pendingRows, legacyCols)` inside ONE SQLite read transaction. Each `onEvent` passes `loaded.seen` directly to `applyProvEventDelta` in O(1) (no per-event Set cloning; `applyProvEventDelta` never mutates `seen` on error, and spool errors evict `seenStates`; `foreign_key` spool errors evict cleanly without `recordDrop`) and synchronously spools into `provenance_pending_events`. `runFlush` bounds concurrent per-analysis flush tasks to a fixed width (4) and `launchFlush` cancels any armed timer. `persistPendingBatch` validates the external anchor, merges ONLY pending spool rows up to `maxId` (plus unsigned legacy `analyses.provenance` when `headSeq === 0`), signs once, and commits atomically; on cross-process `unique` `constraint_violation`, it ALWAYS invalidates `seenStates.delete(analysisId)` (even on the final attempt) and reloads both head and pending rows up to 3 attempts. `evictAnalysisProvenanceState(analysisId)` clears all in-memory maps and read cache on analysis deletion. `mergeProvChunks` preserves section and ascending `_:idN` relation order across chunks so 1-level, 2-level, and N-level per-batch merges match monolithic `applyProvEvent` byte-for-byte. Read materialization uses a bounded `(analysisId, headSeq, headChainHash)` cache (bypassed by `verifyAnalysisIntegrity`) and `serializeProvenance` returns validated JSON without double-deserialization. | `prov-kernel/src/document.ts:314,355`, `prov-kernel/src/events.ts:201`, `cli/src/modules/prov/prov.ts:94,199-444,450-634`, `cli/src/modules/prov/document.ts:52-80,223-320`, `cli/src/db/primary_mutation.ts:986,1033`, `cli/src/db/primary_query.ts:663,730` | `prov-kernel/src/test/document.test.ts`, `cli/src/modules/prov/test/prov.test.ts`, `cli/src/db/test/provenance_chain.test.ts` | 03, 08, F2, F3, F6, F10, F11, F20, DB-02, DB-10, DB-13, DB-14 |
| R5 | Origin key pinning & fail-closed local key handling: `publicKeyFingerprint` computes canonical RFC 7638 Ed25519 JWK thumbprint (`sha256:<64hex>`), validating 32-byte `x` and rejecting private `d`. `verifyAttestation` checks canonical key form and cryptographic integrity first (`tampered` takes precedence), then enforces trusted fingerprint membership (`untrusted-key` with `actualFingerprint`). `loadPublicKey()` returns `Result<CryptoKey | null, ProvSigningError>` (only `ENOENT` maps to `ok(null)` -> `no-key`; corrupt `prov_key.json` fails closed with `verify-error` / exit 1 in both `verifyAnalysisIntegrity` and `verify-file`). `loadLocalKeyIdentity()` reports corrupt local keypair as `local_key_corrupt` with the active `provKeyPath()` (not hardcoded `env.provKeyPath`), and `prov key show --json` emits minimal `{ kty, crv, x }` consistently on first and later runs. Mutations to `prov_trusted_keys.json` (`addTrustedKey`, `removeTrustedKey`) serialize under shared `withTokenFileLock` (mode `0600`). Bare `inflexa prov verify-file` fails closed by default against local key + `prov_trusted_keys.json` (and exits 1 on missing `.sig.json` sidecar), supporting `--key` and `--allow-untrusted` (rejecting their combination; `safeFlags: []` in agent policy). `cli/src/tui/commands.tsx` (`noticeKindFor`) handles `"untrusted-key"` exhaustively. `verify_file.ts` stays client-safe. | `prov-kernel/src/signing.ts:100,120,165,184,196`, `prov-kernel/src/verify.ts:44,91,325,360`, `cli/src/lib/lock.ts:592`, `cli/src/modules/prov/signing.ts:89,176,207`, `cli/src/modules/prov/trust.ts:117,166,240,276,295,319`, `cli/src/modules/prov/verify_file.ts:38`, `cli/src/modules/prov/verify.ts:135-148,177-206`, `cli/src/modules/prov/key_commands.ts:10-90`, `cli/src/cli/index.ts:1328-1339`, `cli/src/tui/commands.tsx:222` | `prov-kernel/src/test/signing.test.ts`, `prov-kernel/src/test/verify.test.ts`, `cli/src/modules/prov/test/signing.test.ts`, `cli/src/modules/prov/test/verify.test.ts`, `cli/src/client/test/import_boundary.test.ts`, `cli/src/cli/test/agent_policy_tree.test.ts` | F5, F13, F19, F21, DB-15, DB-16, T1, T2, T3, T4 |
| R6 | Zero silent builder drops & fail-closed unsealed-spool gate: A builder throw in `onEvent` never unwinds into `Bus.emit` and never mutates `seenState`, AND synchronously persists a row into `provenance_drops`. Every provenance route (`GET /verify`, `POST /export`, `GET /lineage`, `GET /runs`, `GET /runs/:runId`, and `readProvenanceExport`) drains pending spool first. `verifyAnalysisIntegrity` verifies crypto chain + external anchor first (`tampered` precedence), then fails closed with `verify-error` if unsealed rows remain in `provenance_pending_events`, then returns `{ status: "incomplete", droppedCount, detail }` if `droppedCount > 0` (exit 1 on `prov verify`). Export, report preview export, lineage, and run-summary reads ALSO fail closed with explicit `unsealed` error whenever unsealed rows remain in `provenance_pending_events` after flush (never exporting or serving partial histories). `cli/src/tui/commands.tsx` (`noticeKindFor`) handles `"incomplete"` exhaustively. | `cli/src/modules/prov/prov.ts:113,283-335,378`, `cli/src/modules/prov/document.ts:215-221`, `cli/src/modules/prov/verify.ts:109-122,155-160`, `cli/src/server/routes/provenance.ts:43-210`, `cli/src/modules/harness/prov_bridge.ts:624-650`, `cli/src/client/commands/prov.ts:45-83`, `cli/src/tui/commands.tsx:222`, `cli/src/db/primary_mutation.ts:1081`, `cli/src/db/primary_query.ts:539,597` | `cli/src/modules/prov/test/prov.test.ts`, `cli/src/modules/prov/test/verify.test.ts`, `cli/src/server/routes/test/provenance.test.ts`, `cli/src/client/commands/test/prov.test.ts`, `cli/src/tui/test/commands.test.ts` | 02, F19, DB-03 |
| R7 | Fail-closed corrupt provenance validation & explicit reporting: `parseProvJsonChunk` validates PROV-JSON container structure (plain-object top-level, string-valued `prefix`, plain-object record sections, plain-object record entries / non-empty object arrays, recursive `bundle` validation) before `ProvDocument.deserialize` so malformed records like `{"entity":42}` never silently disappear into `{}`. Neither a corrupt stored PROV-JSON chunk (including corrupt unsigned legacy `analyses.provenance`), an external head-anchor rollback/fork/corruption, nor a SQLite read failure ever deletes `chainHashes`, seeds a fresh document over existing rows, or overwrites `provenance_chain` or `analyses.provenance`. Corrupt analyses latch quarantined in memory, preserve all existing rows untouched, log incoming drops to `provenance_drops`, and fail `verify`, `POST /export`, `readProvenanceExport`, `GET /lineage`, `GET /runs`, and `GET /runs/:runId` explicitly — `getAnalysisProvenance`/`getAnalysisIntegrity`/`serializeProvenance` return a distinct `ProvDocumentReadError` (`corrupt` vs `unsealed` vs `storage`), and all four HTTP routes return an explicit `apiError` message naming stored provenance corruption rather than a generic 500. No reset command. | `prov-kernel/src/document.ts:126-307`, `cli/src/modules/prov/quarantine.ts:6-22`, `cli/src/modules/prov/prov.ts:82-88,199-295`, `cli/src/modules/prov/document.ts:165-320`, `cli/src/modules/prov/export.ts:54-67`, `cli/src/modules/prov/lineage.ts:737`, `cli/src/modules/prov/run_summary.ts:586-615`, `cli/src/modules/prov/verify.ts:74-162`, `cli/src/server/routes/provenance.ts:71-208`, `cli/src/modules/harness/prov_bridge.ts:624-650` | `prov-kernel/src/test/document.test.ts`, `cli/src/modules/prov/test/prov.test.ts`, `cli/src/modules/prov/test/verify.test.ts`, `cli/src/server/routes/test/provenance.test.ts`, `cli/src/modules/harness/test/prov_bridge.test.ts` | 01, 04, F1, F6, F19, DB-03, DB-08 |
| R8 | Durable post-authorization launch intent, approval recovery, multi-replica safety & atomic compensation: `cortex_run_launch_intents` enforces `CHECK (length(run_id) > 0)`, `CHECK (jsonb_typeof(input_json) = 'object')`, optional `approval_json JSONB CHECK (approval_json IS NULL OR jsonb_typeof(approval_json) = 'object')`, `owner_executor_id`, `attempts`, and `updated_at` (with lock-level/duration migration docs and Postgres `EXPLAIN (ANALYZE, BUFFERS)` evidence). `saveRunLaunchIntent` sanitizes NUL characters before `$2::jsonb` and records `owner_executor_id` + optional plan-approval metadata (`{ threadId, approvedAtMs, approvedBy }`). On `runLauncher.launch` failure in BOTH `harness/src/tools/execute-analysis.ts` and `cli/src/modules/harness/dev/run.ts`, `abortRunLaunchIntent` atomically deletes the intent and marks `cortex_runs` `failed` in ONE Postgres transaction BEFORE calling `RunAuthorizer.revoke` (if the DB transaction fails, `revoke` is skipped so boot recovery never launches a revoked mandate). On boot (`bootHarness` after `launchDbos` and before `reconcileOrphanedRuns`), `resumePendingRunLaunches` runs ONE combined `pruneResolvedRunLaunchIntents` DELETE (idempotently emitting any surviving `approve-plan` event for already-launched running rows), fails exhausted/expired intents atomically (`attempts >= 5` or age >= `10 min`, matching `reconcileOrphanedRuns`'s exclusion bound so a permanently failing intent never wedges `idx_cortex_runs_active_plan`), and claims pending intents in bounded batches (`LIMIT 50`) using `FOR UPDATE OF li SKIP LOCKED` + `AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ...)` + multi-replica grace (`owner_executor_id = $self` immediate; foreign replica `>= 15s` old), batch-failing corrupt intents in one transaction, launching valid intents, and idempotently emitting persisted `approve-plan` provenance events via `deps.core.provenance`. `validateAndInit` retains backup intent cleanup. `launch-window` is removed from `KNOWN_DIVERGENCES`, dead `computeExpectedLaunchWindowMissingQNames` is deleted, and `cd cli && bun run test:crash-recovery` passes `9/9`. | `harness/src/state/migrations/20261218120000_record_run_launch_intents.ts`, `harness/src/state/runs.ts:335-588`, `harness/src/app/approve-plan.ts:102-112`, `harness/src/tools/execute-analysis.ts:651-686`, `harness/src/workflows/execute-analysis.ts:1407`, `harness/src/runtime/boot.ts:228-344`, `cli/src/modules/harness/dev/run.ts:296-330`, `cli/scripts/crash_recovery/{report.ts,run.ts,prov_compare.ts}` | `harness/src/state/test/reconcile-orphaned-runs.test.ts`, `harness/src/app/test/approve-plan.test.ts`, `harness/src/tools/test/execute-analysis.test.ts`, `harness/src/workflows/test/execute-analysis.test.ts`, `cli/src/modules/harness/dev/test/run.test.ts`, `cli/scripts/crash_recovery/test/report.test.ts`, live `cd cli && bun run test:crash-recovery` (`9/9` pass) | 06, 07, F9, F18, F22, DB-04, DB-05, DB-06, DB-09, DB-10, DB-11, DB-12 |
| R9 | Opaque user agent key with zero email PII: `currentUserActor()` derives its actor `id` exclusively from `currentUserSubject()` (`u-${sha256(sub).slice(0, 16)}` → `inflexa:agent-user-u-<16hex>`) and omits `inflexa:email`. Unauthenticated or missing `sub` yields `{ kind: "anonymous" }`. Every newly recorded CLI provenance document passes `auditProvPhi` with 0 findings without `--deidentify`. | `cli/src/modules/auth/whoami.ts:68-80`, `cli/src/modules/prov/actor.ts:13-18` | `cli/src/modules/auth/test/auth.test.ts`, `cli/src/modules/prov/test/prov.test.ts`, `cli/src/modules/harness/test/prov_bridge.test.ts` | T6 |
| R10 | Run-scoped provenance query via `computeReachable`: `inflexa prov run <analysis> [runId]` (and `GET {A}/provenance/runs` / `GET {A}/provenance/runs/:runId`) drains the recorder, uses `@inflexa-ai/prov-kernel`'s `computeReachable`, isolates the target run without leaking sibling or downstream runs, surfaces steps, commands, file-tool calls, direct inputs, generated outputs, models, actors, plan approval, and unresolved script gaps consistently across `tree`/`json`/`dot`/`mermaid` using one shared `hasUnresolvedScriptGap` predicate, exact tree box connectors, and shared `localpart`/`shortHash` from `lineage.ts`. `inflexa prov run <analysis>` (without `runId`) validates `--format` strictly (`tree` or `json`). `prov lineage` stays focused on file generation/usage (no `--all-edges`). Every new command and flag has its C318-approved `AgentPolicy` pinned in `agent_policy_tree.test.ts`. | `cli/src/modules/prov/run_summary.ts:118-615`, `cli/src/modules/prov/lineage.ts:127,416`, `cli/src/api/provenance.ts`, `cli/src/server/routes/provenance.ts:148-210`, `cli/src/client/provenance.ts`, `cli/src/client/commands/prov.ts:85-130`, `cli/src/cli/index.ts:1311-1326` | `cli/src/modules/prov/test/run_summary.test.ts`, `cli/src/server/routes/test/provenance.test.ts`, `cli/src/client/commands/test/prov.test.ts`, `cli/src/cli/test/agent_policy_tree.test.ts` | 09, F12, F14, F19 |

### Access

| Caller | Action | Owner of data | Answer |
| --- | --- | --- | --- |
| `prov.ts` bus subscriber (`onEvent`) | Synchronous `INSERT` to `provenance_pending_events` or `provenance_drops` | Local SQLite DB (`agent.db` / `agent.dev.db`) | Permitted for existing analysis rows; quarantined analyses write only to `provenance_drops`, never `provenance_chain` |
| `prov.ts` async flusher (`persistPendingBatch`) | Atomic `INSERT` to `provenance_chain` + `DELETE` drained `provenance_pending_events`, then monotonic update to `prov_chain_heads.json` | Local SQLite DB + `<configDir>/inflexa/prov_chain_heads.json` | Permitted only with valid Ed25519 signature over `computeChainHash`; never writes unsigned links or overwrites existing rows |
| Local server provenance routes (`POST /export`, `GET /verify`, `GET /lineage`, `GET /runs*`) | Drain pending spool, read `provenance_chain` & `provenance_drops` | Local SQLite DB + `<configDir>/inflexa/prov_key.json` + `prov_chain_heads.json` | Read-only after spool drain (except `POST /export` writing output + `.sig.json` only after signing succeeds) |
| Standalone `inflexa prov verify-file` / TUI `prov.verify-export` | Read `<path>`, `<path>.sig.json`, local public key (`prov_key.json`), and `prov_trusted_keys.json` | User filesystem + `<configDir>/inflexa/` | Strictly read-only, no DB or server access; fails closed on corrupt keyring or untrusted key (unless `--allow-untrusted`) |
| `inflexa prov key trust` / `rm` | Mutate `prov_trusted_keys.json` | `<configDir>/inflexa/prov_trusted_keys.json` | Human operator only (proposed `blocked` for conversation agent so agent cannot self-pin untrusted keys) |
| `execute-analysis.ts` / `dev/run.ts` / `boot.ts` | Write/read/delete `cortex_run_launch_intents` | Harness Postgres DB | Stores only post-authorization `ExecuteAnalysisInput` (`RunSession`, never `RequestSession`); deleted once workflow is launched or terminal |

### Copies

| State / Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| `prov.ts` in-memory `seenStates` (`hasSubject`, `runStartTimes`, `reports`, `reportVersions`, `planApprovals`) | `analysisId` | `ensureSeenState` (single read tx) + `onEvent` (in-place O(1)) | Evicted on DB spool failure, ANY cross-process `unique` `constraint_violation` (including final retry), corrupt latch, analysis deletion (`evictAnalysisProvenanceState`), or `resetProvenanceRecorderForTests` | 0 within single-writer process (rebuilt from single-snapshot `provenance_chain` + unsigned legacy `analyses.provenance` + `provenance_pending_events` on cold touch or retry) |
| `quarantine.ts` in-memory `corruptAnalyses` quarantine set | `analysisId` | `ensureSeenState` / flush parse or anchor failure | Evicted only on analysis deletion (`evictAnalysisProvenanceState`) or test reset | 0 (latches immediately on first detected corruption or anchor mismatch) |
| `prov.ts` in-memory `pendingAnchorSync` set | `analysisId` | `persistPendingBatch` when `recordChainHeadAnchor` fails transiently | Cleared once `recordChainHeadAnchor` succeeds for current SQLite head, on quarantine, on analysis deletion, or test reset | Until next flush pass (remains in `dirty` so `flushProvenanceAsync` retries) |
| Read-side materialized PROV-JSON cache (`document.ts`, bounded 64 entries) | `(analysisId, headSeq, headChainHash)` | `getAnalysisProvenance` / `getAnalysisIntegrity` | Keyed by `(analysisId, headSeq, headChainHash)` read from current SQLite snapshot; evicted on `evictAnalysisProvenanceState` and test reset; NEVER used by `verifyAnalysisIntegrity` | 0 (head seq & hash verified against current SQLite snapshot before hit) |
| External rollback anchor `prov_chain_heads.json` | `analysisId` | Flusher (after `provenance_chain` SQLite commit) + `deleteAnalysis` / `reclaimDeadAnchors` batched prune | Monotonic max on `seq`; updated atomically under shared `withTokenFileLock`, verifying `lookupStoredHashAt(next.seq)` inside the lock even when `existing === undefined` | At most 1 committed flush on crash between SQLite commit and anchor write (retried via `pendingAnchorSync` in-process; safe across crash because `db.headSeq >= anchor.seq`) |
| `prov_trusted_keys.json` | Key `name` / `fingerprint` | `addTrustedKey` / `removeTrustedKey` | Updated atomically (temp + rename, mode `0600`) under shared `withTokenFileLock` | 0 |
| `cortex_run_launch_intents` row | `run_id` | `launchReservedRun` / `triggerAnalysisRun` | Deleted on launch success, atomically with `failed` status on launch failure (before `RunAuthorizer.revoke`), in `executeAnalysis` `validateAndInit`, and in `bootHarness` `resumePendingRunLaunches` (or failed/deleted when `attempts >= 5` or age `>= 10 min`) | Milliseconds in normal execution; until next `bootHarness` on `SIGKILL` inside launch window |

### Concurrency

| Operation A | Operation B | Result |
| --- | --- | --- |
| `onEvent` synchronously spooling event `id = k+1` into `provenance_pending_events` | `persistPendingBatch` awaiting async Ed25519 signing for spooled rows `id <= k` | `persistPendingBatch` deletes ONLY `WHERE id <= k` in its commit transaction; event `k+1` remains in `provenance_pending_events`, `flushRequested` is set, and the single-flight drain loop immediately seals `k+1` in the next link (`seq + 2`) with zero loss |
| Process A committing `provenance_chain` link `seq = n+1` | Process B concurrently signing & attempting to commit `seq = n+1` for the same `analysisId` | SQLite PK `(analysis_id, seq)` + `BEFORE INSERT` trigger reject Process B's insert with `constraint_violation`; Process B unconditionally invalidates `seenStates.delete(analysisId)`, reloads both `(headSeq = n+1, headHash)` AND remaining `provenance_pending_events` (skipping commit if Process A already drained them — C2), re-signs any remaining pending rows, and retries (up to 3 attempts) — chain never forks and events never duplicate |
| Flusher committing SQLite `seq = k+1` then updating `prov_chain_heads.json` | Concurrent `verifyAnalysisIntegrity`, `ensureSeenState`, or `getAnalysisProvenance` | Readers read `prov_chain_heads.json` FIRST and then read SQLite inside ONE read transaction (reverse of writer order), guaranteeing `db.headSeq >= anchor.seq` with zero false-positive rollback verdicts and zero torn reads |
| In-flight `persistPendingBatch` entering `recordChainHeadAnchor` | Concurrent `deleteAnalysis` + `pruneChainHeadAnchors` deleting the analysis and pruning its anchor | `recordChainHeadAnchor` checks `lookupStoredHashAt(next.seq)` inside the advisory lock even when `existing === undefined`; seeing `null`, it returns `ok` without writing, preventing orphaned anchor resurrection. `pruneChainHeadAnchors` acquires the lock without an unlocked `existsSync` check |
| Process A updating `prov_chain_heads.json` or `prov_trusted_keys.json` | Process B concurrently mutating the same file | Serialized by shared `withTokenFileLock` (`cli/src/lib/lock.ts`, dead-holder reclaim, lock ownership check before atomic rename, mode `0600`) — neither update is clobbered |
| `GET /verify`, `POST /export`, `GET /lineage`, `GET /runs*`, or `readProvenanceExport` | In-flight or failing `persistPendingBatch` flush | Caller awaits `flushProvenanceAsync()` (bounded width 4, single-flight coalesced); if pending rows still remain unsealed or the analysis is quarantined/rolled back, every route fails closed with an explicit error |
| Live Replica A between `saveRunLaunchIntent` and `runLauncher.launch` (or inside failure compensation) | Booting Replica B running `resumePendingRunLaunches` | Foreign-executor intents younger than `15s` are skipped by Replica B (`owner_executor_id = $self` recovers immediately for same-executor restart); eligible intents are claimed atomically via `FOR UPDATE OF li SKIP LOCKED` with `NOT EXISTS (dbos.workflow_status)` and `LIMIT 50`; DBOS deduplicates on `workflowID = run_id` and `ProvSeenState.planApprovals` deduplicates recovered `approve-plan` events |
| `deleteAnalysis(id)` deleting parent `analyses` row | `trg_prov_chain_no_delete` on `provenance_chain` | SQLite removes the `analyses` row before firing cascade deletes; trigger condition `WHEN EXISTS (SELECT 1 FROM analyses WHERE id = OLD.analysis_id)` evaluates false during cascade so `provenance_chain`, `provenance_pending_events`, and `provenance_drops` cascade cleanly, while direct deletes against a live analysis abort |

### Resolved Decisions (C318, 2026-12-18)

All user decisions for items 4–10 and `AgentPolicy` classifications are resolved:

1. **Q1 → Option 1A:** Unified append-only signed PROV-JSON delta chain (`provenance_chain` in SQLite migration 15, O(|batch|) flush, append-only + contiguous-chain triggers created after backfill, table `CHECK` on `seq`/`payload_kind`/`prev_chain_hash`) PLUS external monotonic head anchor (`<configDir>/inflexa/prov_chain_heads.json`, with `resetChainHeadsForTests` and module-layer pruning on `deleteAnalysis`).
2. **Q2 → Option 2A:** RFC 7638 Ed25519 key fingerprinting (`sha256:<hex>`), local trusted keyring (`prov_trusted_keys.json`, with `resetTrustedKeysForTests`), `inflexa prov key <show|trust|ls|rm>`, and fail-closed `inflexa prov verify-file <path> [--key <file|fingerprint>] [--allow-untrusted]` by default (unpinned key returns `untrusted-key` / exit 1).
3. **Q3 → Option 3A:** Synchronous WAL spool (`provenance_pending_events`), durable drop ledger (`provenance_drops`), Postgres `cortex_run_launch_intents` with `bootHarness` recovery reusing `runtime.executeAnalysis` + `deps.core.conversation.runLauncher`, and distinct `VerifyResult` status `{ status: "incomplete", droppedCount, detail }` exiting non-zero on `prov verify` (`"tampered"` takes precedence).
4. **Q4 → Option 4A:** Strictly fail-closed corrupt chain quarantine (both corrupt PROV-JSON/legacy rows and DB read errors), preserving corrupt rows untouched, logging incoming drops to `provenance_drops`, no reset command.
5. **Q5 → Option 5A:** Omit `inflexa:email` unconditionally; derive opaque user actor id from hashed Auth0 `sub`: `u-${sha256(sub).slice(0, 16)}` → `inflexa:agent-user-u-<16hex>`.
6. **Q6 → Option 6A:** Dedicated `inflexa prov run <analysis> [runId] [--format tree|json|dot|mermaid]` backed by `computeReachable` (omitting `runId` lists recorded runs); keep `prov lineage` focused on generation/usage file lineage (no `--all-edges`).
7. **Q7 → Approved `AgentPolicy` table:**
   - `inflexa prov run`: `auto`, `safeFlags: ["format"]`
   - `inflexa prov key show`: `auto`, `safeFlags: ["json"]`
   - `inflexa prov key ls`: `auto`, `safeFlags: ["json"]`
   - `inflexa prov key trust` and `inflexa prov key rm`: `blocked`
   - `inflexa prov verify-file`: `auto`, `safeFlags: []` (both `--key` and `--allow-untrusted` excluded from `safeFlags`, escalating to `approval` per Round 1 security finding `T1`).

No open questions remain.

### Query Plan Evidence (`[DB-12]`)

#### SQLite `EXPLAIN QUERY PLAN` (Migration 15, after `ANALYZE`)

Dataset: `200` `analyses`, `10,450` `provenance_chain` links (`500` on target `a-000`), `225` `provenance_pending_events` (`25` on `a-000`), `1,045` `provenance_drops` (`50` on `a-000`). **Zero `USE TEMP B-TREE` across every query.**

```text
=== getAnalysisVerificationSnapshot [stmt 1: analyses + pending/drop counts] ===
  3|0|39|SEARCH analyses USING INDEX sqlite_autoindex_analyses_1 (id=?)
  15|0|0|CORRELATED SCALAR SUBQUERY 1
  20|15|39|SEARCH provenance_pending_events USING COVERING INDEX idx_prov_pending_analysis (analysis_id=?)
  33|0|0|CORRELATED SCALAR SUBQUERY 2
  38|33|46|SEARCH provenance_drops USING COVERING INDEX idx_prov_drops_analysis (analysis_id=?)
  rows=1, avg_exec_ms=0.0019 (200 runs)

=== getAnalysisVerificationSnapshot [stmt 2: provenance_chain ordered] ===
  4|0|82|SEARCH provenance_chain USING INDEX sqlite_autoindex_provenance_chain_1 (analysis_id=?)
  rows=500, avg_exec_ms=0.3350 (200 runs)

=== getAnalysisRecorderSnapshot [stmt 1-3: analyses, chain, pending] ===
  3|0|39|SEARCH analyses USING INDEX sqlite_autoindex_analyses_1 (id=?)
  4|0|82|SEARCH provenance_chain USING INDEX sqlite_autoindex_provenance_chain_1 (analysis_id=?)
  4|0|46|SEARCH provenance_pending_events USING INDEX idx_prov_pending_analysis (analysis_id=?)

=== getProvenanceFlushSnapshot [stmt 1-4: analyses, head, hashAtAnchor, pending] ===
  3|0|39|SEARCH analyses USING INDEX sqlite_autoindex_analyses_1 (id=?)
  5|0|82|SEARCH provenance_chain USING INDEX sqlite_autoindex_provenance_chain_1 (analysis_id=?)
  3|0|39|SEARCH provenance_chain USING INDEX sqlite_autoindex_provenance_chain_1 (analysis_id=? AND seq=?)
  4|0|46|SEARCH provenance_pending_events USING INDEX idx_prov_pending_analysis (analysis_id=?)

=== listProvenanceDrops (idx_prov_drops_analysis(analysis_id, created_at, id)) ===
  4|0|54|SEARCH provenance_drops USING INDEX idx_prov_drops_analysis (analysis_id=?)
  rows=50, avg_exec_ms=0.0119 (200 runs)

=== listAnalysesWithPendingProvenance ===
  7|0|91|SCAN provenance_pending_events USING COVERING INDEX idx_prov_pending_analysis
  rows=101, avg_exec_ms=0.0118 (200 runs)

=== commitProvenanceChainLink [drain pending events] ===
  3|0|36|SEARCH provenance_pending_events USING COVERING INDEX idx_prov_pending_analysis (analysis_id=? AND id<?)
```

#### Postgres `EXPLAIN (ANALYZE, BUFFERS)` (PostgreSQL 18, after `VACUUM ANALYZE`)

Dataset: `10,000` `cortex_runs` (`9,500` completed, `500` running), `9,850` `dbos.workflow_status`, `60` `cortex_run_launch_intents` (`25` fresh pending, `5` attempt-exhausted, `5` expired, `5` corrupt, `10` terminal-run stale, `10` already-launched running stale). Measured inside `BEGIN; EXPLAIN (ANALYZE, BUFFERS) ...; ROLLBACK;`:

- **`reconcileOrphanedRuns`** (`20` rows updated, **1.315 ms**, `shared hit=545`): uses `Bitmap Index Scan on idx_cortex_runs_active_plan` (`500` running rows) -> `Hash Anti Join` on `cortex_run_launch_intents` -> `Hash Right Anti Join` on `dbos.workflow_status`.
- **`pruneResolvedRunLaunchIntents`** (`20` rows deleted, **1.948 ms**, `shared hit=417`): rewritten from `OR EXISTS` + `RETURNING EXISTS` (which caused two sequential scans of `workflow_status`: `3.576 ms` / `585` buffers) to one `LEFT JOIN dbos.workflow_status` CTE (**45% faster, single pass**).
- **`failExhaustedRunLaunchIntents`** (`10` rows deleted & failed, **0.245 ms**, `shared hit=293`): `Nested Loop Anti Join` using `cortex_runs_pkey` and `workflow_status_pkey`.
- **`claimPendingRunLaunchIntents`** (`limit=10`, first page **0.250 ms** / `shared hit=188`; cursor page with `ROW(created_at, run_id) > ROW(...)` **0.230 ms** / `shared hit=195`): `Bitmap Index Scan on idx_cortex_runs_active_plan` + `Index Scan using workflow_status_pkey` + `LockRows` (`FOR UPDATE OF li SKIP LOCKED`).
- **`abortRunLaunchIntent`** (`1` row deleted & failed, **0.053 ms**, `shared hit=26`): `Index Scan using cortex_runs_pkey`.
- **`failCorruptRunLaunchIntents`** (`5` rows batch deleted & failed, **0.105 ms**, `shared hit=94`): `Index Scan using cortex_runs_pkey`.

