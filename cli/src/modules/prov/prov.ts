import { existsSync } from "node:fs";
import { ok, err, type Result } from "neverthrow";
import {
    applyProvEventDelta,
    computeChainHash,
    mergeProvChunks,
    seedProvSeenState,
    signHexDigest,
    type ProvEvent,
    type ProvSeenState,
    type ProvSubject,
} from "@inflexa-ai/prov-kernel";
import type { BusEvent, StampedEvent } from "../../types/events.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { IdOrName } from "../../lib/types.ts";
import type { DbError } from "../../db/errors.ts";
import { isDbOpen } from "../../db/primary.ts";
import {
    countPendingProvenanceEvents,
    findAnalysesByRefWithAnchor,
    getAnalysisRecorderSnapshot,
    getProvenanceAnchorCheckSnapshot,
    getProvenanceFlushSnapshot,
    listAnalysesWithPendingProvenance,
    listProvenanceChainHeads,
} from "../../db/primary_query.ts";
import { appendPendingProvenanceEvent, commitProvenanceChainLink, insertProvenanceDrop } from "../../db/primary_mutation.ts";
import { Bus } from "../../lib/bus.ts";
import { describeCause } from "../../lib/cause.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import {
    checkLegacyProvenanceConsistency,
    evictMaterializedProvenanceCache,
    provModel,
    provSubject,
    resetMaterializedProvenanceCacheForTests,
} from "./document.ts";
import { readAllChainHeadAnchors, readChainHeadAnchor, recordChainHeadAnchor } from "./head_anchor.ts";
import { clearAnalysisQuarantine, isAnalysisQuarantined, quarantineAnalysis, resetQuarantineForTests } from "./quarantine.ts";
import { loadOrGenerateKeypair, type ImportedKeypair } from "./signing.ts";
import { runAfter } from "@/lib/timer.ts";

// The provenance recorder: a process-global bus subscriber that spools single-event PROV-JSON
// deltas synchronously into `provenance_pending_events` (WAL-durable immediately) and seals
// coalesced batches asynchronously into the append-only signed `provenance_chain` in O(|batch|).

// --- Recorder ---

const log = getLogger("prov");

/** Maximum commit retries when another process wins the next contiguous `provenance_chain.seq`. */
const MAX_CHAIN_COMMIT_RETRIES = 3;
/** Fixed worker concurrency for multi-analysis flush passes (avoids advisory lock-file storms). */
const MAX_CONCURRENT_FLUSHES = 4;

/** O(1) per-analysis cross-chunk guard state (`hasSubject`, `runStartTimes`, `reports`, `reportVersions`, `planApprovals`). */
const seenStates = new Map<string, ProvSeenState>();
/** Cached PROV subject identity per analysis id (avoids re-reading `analyses` on every event). */
const subjects = new Map<string, ProvSubject>();
/** Analyses with unsealed spooled rows in `provenance_pending_events` or outstanding head-anchor syncs. */
const dirty = new Set<string>();
/** Analyses whose latest SQLite chain commit has not yet synced into `prov_chain_heads.json`. */
const pendingAnchorSync = new Set<string>();

// Flush is single-flight process-wide. `flushInProgress` gates re-entry so two passes never overlap
// on the same analysis; `flushRequested` records wakeups that arrive during a pass so the drain loop
// consumes them without losing one; `pending` is the in-flight pass that callers await.
let flushInProgress = false;
let flushRequested = false;
let pending: Promise<void> = Promise.resolve();
// A read through a function: `scheduleFlush` sets the flag while a pass awaits, which narrowing of
// the reset at the top of the pass cannot observe.
function flushWasRequested(): boolean {
    return flushRequested;
}
let flushScheduled = false;
let flushTimer: (() => void) | null = null;
let subscribed = false;
let beforeChainCommitHook: ((analysisId: string, nextSeq: number) => Promise<void> | void) | null = null;

/** Latch `analysisId` as quarantined and drop cached recorder/materialization state. */
function latchQuarantine(analysisId: string): void {
    quarantineAnalysis(analysisId);
    seenStates.delete(analysisId);
    dirty.delete(analysisId);
    pendingAnchorSync.delete(analysisId);
    evictMaterializedProvenanceCache(analysisId);
}

/**
 * Evict all in-memory provenance state (`seenStates`, `subjects`, `dirty`, `pendingAnchorSync`,
 * quarantine latch, and read-side materialization cache) for a deleted analysis.
 */
export function evictAnalysisProvenanceState(analysisId: string): void {
    seenStates.delete(analysisId);
    subjects.delete(analysisId);
    dirty.delete(analysisId);
    pendingAnchorSync.delete(analysisId);
    clearAnalysisQuarantine(analysisId);
    evictMaterializedProvenanceCache(analysisId);
}

/** Serialize a bus event safely for `provenance_drops`, falling back if any field is non-JSON. */
function safeEventJson(event: StampedProvEvent): string {
    try {
        return JSON.stringify(event);
    } catch {
        return JSON.stringify({ type: event.type, analysisId: event.analysisId, unserializable: true });
    }
}

/** Synchronously persist a drop record to `provenance_drops`, logging without throwing on DB fault. */
function recordDrop(analysisId: string, event: StampedProvEvent, errorMessage: string): void {
    const normalizedMessage = errorMessage.length > 0 ? errorMessage : "unknown provenance error";
    insertProvenanceDrop({
        analysisId,
        eventType: event.type,
        errorMessage: normalizedMessage,
        eventJson: safeEventJson(event),
    }).match(
        () => undefined,
        (e) => log.error({ analysisId, type: event.type, err: e.type, cause: e.cause }, "failed to record provenance drop"),
    );
}

/**
 * Compare committed SQLite `provenance_chain` heads against `prov_chain_heads.json` and enqueue
 * any analysis whose SQLite head is ahead of its external anchor (e.g., after a SIGKILL between
 * SQLite commit and anchor write). Returns true when at least one stale anchor was queued.
 */
function reconcileStaleChainHeadAnchors(): boolean {
    const anchorsResult = readAllChainHeadAnchors();
    if (anchorsResult.isErr()) {
        log.warn({ err: anchorsResult.error.type }, "failed to read chain-head anchors during crash reconciliation");
        return false;
    }
    const headsResult = listProvenanceChainHeads();
    if (headsResult.isErr()) {
        log.warn({ err: headsResult.error.type, cause: headsResult.error.cause }, "failed to scan provenance_chain heads during crash reconciliation");
        return false;
    }
    const anchors = anchorsResult.value;
    let added = false;
    for (const head of headsResult.value) {
        if (isAnalysisQuarantined(head.analysisId)) continue;
        const anchor = anchors.get(head.analysisId);
        if (anchor === undefined || anchor.seq < head.seq) {
            pendingAnchorSync.add(head.analysisId);
            dirty.add(head.analysisId);
            added = true;
        }
    }
    return added;
}

/**
 * Scan `provenance_pending_events` for unsealed deltas and `provenance_chain` for heads ahead of
 * `prov_chain_heads.json` left by a prior crash, and schedule an async seal/anchor-sync pass. Call
 * only when SQLite is already open (e.g. after `db()` in server boot) so passive commands obey the
 * no-litter policy.
 */
export function recoverPendingProvenance(): void {
    let added = false;
    listAnalysesWithPendingProvenance().match(
        (ids) => {
            for (const analysisId of ids) {
                if (isAnalysisQuarantined(analysisId)) continue;
                dirty.add(analysisId);
                added = true;
            }
        },
        (e) => log.warn({ err: e.type, cause: e.cause }, "failed to scan pending provenance spool at startup"),
    );
    if (reconcileStaleChainHeadAnchors()) added = true;
    if (added) scheduleFlush();
}

/**
 * Subscribe the recorder to the bus. Explicit init (not an import side effect), mirroring
 * `initBusLogging` — importing this module never starts recording. Must run before any analysis
 * mutation can emit (so it is wired at CLI startup, alongside `initBusLogging`). When SQLite is
 * already open, also schedules recovery for any pending spool rows left by a prior crash. Idempotent.
 */
export function initProvenanceRecording(): void {
    if (!subscribed) {
        subscribed = true;
        Bus.on("inflexa", onEvent);
    }
    if (isDbOpen()) recoverPendingProvenance();
}

/** The `prov.*` subset of {@link StampedEvent} — the events the recorder records. Every one carries `analysisId`; the session-scoped events it ignores carry `sessionId` instead. */
type StampedProvEvent = Extract<BusEvent, { type: `prov.${string}` }> & { __infId: string };

/**
 * Narrow a bus event to the `prov.*` subset. The `prov.` prefix IS the discriminant, so
 * `startsWith("prov.")` corresponds exactly to the `prov.${string}` template type — that equivalence
 * is what makes this type predicate sound.
 */
function isProvEvent(event: StampedEvent): event is StampedProvEvent {
    return event.type.startsWith("prov.");
}

/** A prov bus member with its envelope stripped — the stamp id dropped and the `prov.` prefix removed. */
type KernelEventOf<E> = E extends { type: `prov.${infer K}` } ? Omit<E, "type" | "__infId"> & { type: K } : never;

/**
 * Strip the bus envelope off a prov member, yielding the kernel event `applyProvEventDelta` consumes.
 * The `ProvEvent` return type is the exhaustiveness guard: a NEW member whose stripped shape has no
 * kernel counterpart makes the return statement fail to compile.
 */
function toKernelEvent(event: StampedProvEvent): ProvEvent {
    // SAFETY: The cast only re-labels `type` after the mechanical prefix strip; the conditional type above
    // carries every payload field through unchanged, and the return type checks the result.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `slice` gives `string`, and no type can express that dropping the `prov.` prefix of a template-literal member gives its `infer K`
    return { ...event, type: event.type.slice("prov.".length) } as KernelEventOf<StampedProvEvent>;
}

type LoadedSeenState =
    | { readonly kind: "ok"; readonly seen: ProvSeenState; readonly subject: ProvSubject }
    | { readonly kind: "skip" }
    | { readonly kind: "corrupt" }
    | { readonly kind: "transient_error"; readonly detail: string };

/**
 * Load (or return cached) O(1) cross-chunk state for `analysisId`. Reads `prov_chain_heads.json`
 * FIRST (reverse of writer order) and then reads `(analysis, links, pendingRows, legacy*)` inside
 * ONE SQLite read transaction (`getAnalysisRecorderSnapshot`) so concurrent commits cannot tear
 * state and post-rollback/corrupt-anchor events quarantine BEFORE spooling into
 * `provenance_pending_events`.
 */
function ensureSeenState(analysisId: string): LoadedSeenState {
    if (isAnalysisQuarantined(analysisId)) return { kind: "corrupt" };

    const cachedSeen = seenStates.get(analysisId);
    const cachedSubject = subjects.get(analysisId);
    if (cachedSeen !== undefined && cachedSubject !== undefined) {
        return { kind: "ok", seen: cachedSeen, subject: cachedSubject };
    }

    const anchorResult = readChainHeadAnchor(analysisId);
    if (anchorResult.isErr()) {
        if (anchorResult.error.type === "anchor_corrupt") {
            // Fail closed directly without inserting arbitrary/unknown IDs into `corruptAnalyses`.
            log.error({ analysisId, detail: anchorResult.error.detail }, "external chain-head anchor is corrupt; failing closed");
            seenStates.delete(analysisId);
            evictMaterializedProvenanceCache(analysisId);
            return { kind: "corrupt" };
        }
        log.error({ analysisId, err: anchorResult.error.type }, "failed to read external chain-head anchor; refusing to reset chain");
        return { kind: "transient_error", detail: `anchor_read_failed: ${anchorResult.error.type}` };
    }
    const anchor = anchorResult.value;

    const snapshotResult = getAnalysisRecorderSnapshot(analysisId);
    if (snapshotResult.isErr()) {
        log.error(
            { analysisId, err: snapshotResult.error.type, cause: snapshotResult.error.cause },
            "failed to read provenance recorder snapshot; refusing to reset chain",
        );
        return { kind: "transient_error", detail: `storage_read_failed: ${snapshotResult.error.type}` };
    }
    const snapshot = snapshotResult.value;
    if (snapshot === null) {
        log.warn({ analysisId }, "prov event for unknown analysis; skipping");
        return { kind: "skip" };
    }

    if (anchor !== null) {
        if (snapshot.links.length < anchor.seq) {
            log.error(
                { analysisId, anchorSeq: anchor.seq, actualSeq: snapshot.links.length },
                "provenance chain rollback detected on cold load; quarantining analysis",
            );
            latchQuarantine(analysisId);
            return { kind: "corrupt" };
        }
        const anchoredLink = snapshot.links[anchor.seq - 1];
        if (anchoredLink === undefined || anchoredLink.seq !== anchor.seq || anchoredLink.chainHash !== anchor.chainHash) {
            log.error({ analysisId, seq: anchor.seq }, "provenance chain fork detected on cold load; quarantining analysis");
            latchQuarantine(analysisId);
            return { kind: "corrupt" };
        }
    }

    const legacyInconsistency = checkLegacyProvenanceConsistency(snapshot);
    if (legacyInconsistency !== null) {
        log.error({ analysisId, detail: legacyInconsistency }, "inconsistent legacy provenance columns on cold load; quarantining analysis");
        latchQuarantine(analysisId);
        return { kind: "corrupt" };
    }

    const chunks: string[] = [];
    if (snapshot.links.length > 0) {
        for (const row of snapshot.links) chunks.push(row.payloadJson);
    } else if (snapshot.legacyProvenance !== null) {
        chunks.push(snapshot.legacyProvenance);
    }
    for (const row of snapshot.pendingRows) chunks.push(row.deltaJson);

    const seeded = seedProvSeenState(analysisId, chunks);
    if (seeded.isErr()) {
        log.error({ analysisId, cause: seeded.error.cause }, "stored provenance is corrupt; quarantining analysis (fail-closed)");
        latchQuarantine(analysisId);
        return { kind: "corrupt" };
    }

    const subject = provSubject(snapshot.analysis);
    seenStates.set(analysisId, seeded.value);
    subjects.set(analysisId, subject);
    if (snapshot.pendingRows.length > 0) {
        dirty.add(analysisId);
        scheduleFlush();
    }
    return { kind: "ok", seen: seeded.value, subject };
}

function onEvent(event: StampedEvent): void {
    if (!isProvEvent(event)) return;

    const loaded = ensureSeenState(event.analysisId);
    if (loaded.kind === "skip") return;
    if (loaded.kind === "corrupt") {
        recordDrop(event.analysisId, event, "corrupt_chain");
        return;
    }
    if (loaded.kind === "transient_error") {
        recordDrop(event.analysisId, event, loaded.detail);
        return;
    }

    // Build ONLY this event's delta PROV-JSON in O(1) directly against `loaded.seen`.
    // `applyProvEventDelta` never mutates `seen` on error, and a SQLite spool failure below evicts
    // `seenStates` so the next event rebuilds cleanly from the single-snapshot DB state. A builder
    // fault never unwinds into `Bus.emit` and always writes a durable row into `provenance_drops`.
    let deltaJson: string;
    try {
        const applied = applyProvEventDelta(provModel, loaded.seen, toKernelEvent(event), loaded.subject);
        if (applied.isErr()) {
            const detail = describeCause(applied.error.cause);
            log.error({ type: event.type, analysisId: event.analysisId, err: applied.error.cause }, "prov builder failed; recording drop");
            recordDrop(event.analysisId, event, detail);
            return;
        }
        deltaJson = applied.value;
    } catch (cause) {
        const detail = describeCause(cause);
        log.error({ type: event.type, analysisId: event.analysisId, err: cause }, "prov builder threw; recording drop");
        recordDrop(event.analysisId, event, detail);
        return;
    }

    // Synchronously spool the event delta into SQLite WAL so a SIGKILL before async signing still
    // preserves the event for recovery on the next process start.
    const spooled = appendPendingProvenanceEvent(event.analysisId, deltaJson);
    if (spooled.isErr()) {
        if (spooled.error.type === "constraint_violation" && spooled.error.constraint === "foreign_key") {
            // Analysis row was deleted concurrently; evict cached state without logging a spurious drop error.
            evictAnalysisProvenanceState(event.analysisId);
            return;
        }
        log.error({ type: event.type, analysisId: event.analysisId, err: spooled.error.type, cause: spooled.error.cause }, "failed to spool prov event");
        seenStates.delete(event.analysisId);
        recordDrop(event.analysisId, event, `spool_failed: ${spooled.error.type}`);
        return;
    }

    dirty.add(event.analysisId);
    scheduleFlush();
}

// Coalesce a burst of spooled deltas (e.g. create + N inputs, or step registration burst) into one
// signed `provenance_chain` link per flush pass.
function scheduleFlush(): void {
    flushRequested = true;
    if (flushScheduled || flushInProgress) return;
    flushScheduled = true;
    flushTimer = runAfter(0, () => {
        flushScheduled = false;
        flushTimer = null;
        launchFlush();
    });
}

/** Start a flush pass unless one is already running (which will itself drain the new wakeup). */
function launchFlush(): void {
    if (flushTimer !== null) {
        flushTimer();
        flushTimer = null;
    }
    flushScheduled = false;
    if (flushInProgress) return;
    pending = runFlush();
}

/** Options controlling whether {@link flushProvenanceAsync} inspects SQLite when the DB is not yet open. */
export type FlushProvenanceOptions = {
    /**
     * When true, skip opening SQLite if no connection is open and nothing is dirty in memory.
     * Used by the process shutdown hook so passive/standalone commands (`--help`, `prov verify-file`)
     * never create `agent.db` on exit (no-litter policy).
     */
    readonly onlyIfDbOpen?: boolean;
};

/**
 * Drive the flush loop to quiescence and await it, sealing both in-memory dirty analyses, any
 * outstanding external head-anchor syncs, and any unsealed rows surviving in
 * `provenance_pending_events` from a prior crash. Every flush is SIGNED — unsigned provenance is
 * never written; a persistent signing/persist fault leaves rows safely in `provenance_pending_events`
 * and exits the loop once a pass makes no progress so shutdown never hangs.
 */
export async function flushProvenanceAsync(options: FlushProvenanceOptions = {}): Promise<void> {
    if (options.onlyIfDbOpen === true && !isDbOpen() && dirty.size === 0 && pendingAnchorSync.size === 0) {
        await pending;
        return;
    }

    for (const analysisId of pendingAnchorSync) {
        if (!isAnalysisQuarantined(analysisId)) dirty.add(analysisId);
    }

    if (isDbOpen() || existsSync(env.dbPath)) {
        listAnalysesWithPendingProvenance().match(
            (ids) => {
                for (const analysisId of ids) {
                    if (!isAnalysisQuarantined(analysisId)) dirty.add(analysisId);
                }
            },
            (e) => log.warn({ err: e.type, cause: e.cause }, "failed to scan pending provenance spool before flush"),
        );
        reconcileStaleChainHeadAnchors();
    }

    if (dirty.size === 0) {
        await pending;
        return;
    }

    let previousDirty = Infinity;
    do {
        launchFlush();
        await pending;
        if (dirty.size >= previousDirty) break;
        previousDirty = dirty.size;
    } while (dirty.size > 0);
    if (dirty.size > 0) log.error({ analyses: [...dirty] }, "provenance flush could not drain — signing, persist, or anchor sync is failing");
}

/**
 * Single-flight flush loop with fixed-width concurrency (`MAX_CONCURRENT_FLUSHES`): drains passes
 * until no wakeup is outstanding. Each analysis appears at most once per pass (`dirty` is a Set),
 * so concurrent {@link persistPendingBatch} calls touch disjoint chains while bounding lock-file
 * contention on `prov_chain_heads.json.lock`.
 */
async function runFlush(): Promise<void> {
    if (flushInProgress) return;
    flushInProgress = true;
    try {
        do {
            flushRequested = false;
            const queue = [...dirty];
            const workerCount = Math.min(MAX_CONCURRENT_FLUSHES, queue.length);
            let cursor = 0;
            const workers = Array.from({ length: workerCount }, async () => {
                for (;;) {
                    const idx = cursor++;
                    if (idx >= queue.length) return;
                    const analysisId = queue[idx];
                    if (analysisId !== undefined) {
                        await persistPendingBatch(analysisId);
                    }
                }
            });
            await Promise.all(workers);
        } while (flushWasRequested());
    } finally {
        flushInProgress = false;
    }
}

/**
 * Seal all currently spooled `provenance_pending_events` rows for `analysisId` into one new signed
 * delta link in `provenance_chain` (`O(|batch|)`), then advance the external monotonic head anchor.
 */
async function persistPendingBatch(analysisId: string): Promise<void> {
    if (isAnalysisQuarantined(analysisId)) {
        dirty.delete(analysisId);
        pendingAnchorSync.delete(analysisId);
        return;
    }

    let kp: ImportedKeypair | null = null;
    for (let attempt = 1; attempt <= MAX_CHAIN_COMMIT_RETRIES; attempt++) {
        // 1. Read external monotonic head anchor FIRST (reverse of writer order) and SQLite state
        //    inside ONE O(|batch|) read transaction BEFORE sealing a new link.
        const anchorResult = readChainHeadAnchor(analysisId);
        if (anchorResult.isErr()) {
            if (anchorResult.error.type === "anchor_corrupt") {
                log.error({ analysisId, detail: anchorResult.error.detail }, "external chain-head anchor is corrupt; aborting flush");
                dirty.delete(analysisId);
                pendingAnchorSync.delete(analysisId);
                seenStates.delete(analysisId);
                evictMaterializedProvenanceCache(analysisId);
            } else {
                log.error({ analysisId, err: anchorResult.error.type }, "failed to read external chain-head anchor; leaving pending");
            }
            return;
        }
        const anchor = anchorResult.value;

        const snapshotResult = getProvenanceFlushSnapshot(analysisId, anchor?.seq ?? null);
        if (snapshotResult.isErr()) {
            log.error({ analysisId, err: snapshotResult.error.type, cause: snapshotResult.error.cause }, "failed to read provenance flush snapshot");
            return;
        }
        const snapshot = snapshotResult.value;
        if (snapshot === null) {
            evictAnalysisProvenanceState(analysisId);
            return;
        }
        const { head, hashAtAnchor, pendingRows } = snapshot;

        if (anchor !== null) {
            if (head === null || head.seq < anchor.seq) {
                log.error(
                    { analysisId, anchorSeq: anchor.seq, actualSeq: head?.seq ?? 0 },
                    "provenance chain rollback detected against external head anchor; quarantining analysis",
                );
                latchQuarantine(analysisId);
                return;
            }
            if (hashAtAnchor !== anchor.chainHash) {
                log.error({ analysisId, seq: anchor.seq }, "provenance chain fork detected against external head anchor; quarantining analysis");
                latchQuarantine(analysisId);
                return;
            }
        }

        const legacyInconsistency = checkLegacyProvenanceConsistency({
            links: head === null ? [] : [{ seq: head.seq }],
            legacyProvenance: snapshot.legacyProvenance,
            legacyPrevChainHash: snapshot.legacyPrevChainHash,
            legacyChainHash: snapshot.legacyChainHash,
            legacySignature: snapshot.legacySignature,
        });
        if (legacyInconsistency !== null) {
            log.error({ analysisId, detail: legacyInconsistency }, "inconsistent legacy provenance columns during flush; quarantining analysis");
            latchQuarantine(analysisId);
            return;
        }

        // 2. If no pending rows remain, retry any outstanding anchor sync without loading/generating
        //    a signing key, and re-check pending rows after the async anchor write so concurrent
        //    `onEvent` spool writes are never stranded.
        const lastPending = pendingRows.at(-1);
        if (lastPending === undefined) {
            if (pendingAnchorSync.has(analysisId) && head !== null) {
                const synced = await recordChainHeadAnchor(analysisId, head, (nextSeq, existingSeq) =>
                    getProvenanceAnchorCheckSnapshot(analysisId, nextSeq, existingSeq),
                );
                if (synced.isErr()) {
                    if (synced.error.type === "anchor_rollback" || synced.error.type === "anchor_fork") {
                        log.error({ analysisId, err: synced.error }, "external chain-head anchor mismatch during sync retry; quarantining analysis");
                        latchQuarantine(analysisId);
                        return;
                    }
                    if (synced.error.type === "anchor_corrupt") {
                        log.error({ analysisId, err: synced.error }, "external chain-head anchor is corrupt during sync retry");
                        dirty.delete(analysisId);
                        pendingAnchorSync.delete(analysisId);
                        evictMaterializedProvenanceCache(analysisId);
                        return;
                    }
                    log.warn({ analysisId, err: synced.error.type }, "retry of external chain-head anchor sync failed; keeping dirty");
                    return;
                }
                pendingAnchorSync.delete(analysisId);
            } else {
                pendingAnchorSync.delete(analysisId);
            }
            const remaining = countPendingProvenanceEvents(analysisId);
            if (remaining.isOk() && remaining.value === 0) {
                dirty.delete(analysisId);
            } else {
                dirty.add(analysisId);
                flushRequested = true;
            }
            return;
        }

        // 3. Unsigned legacy → seq = 1 transition: when no chain links exist yet, prepend any
        //    pre-signing unsigned `analyses.provenance` payload so earlier records are preserved
        //    losslessly and cleared atomically with the seq = 1 commit.
        const legacyUnsigned = head === null ? snapshot.legacyProvenance : null;
        const chunksToMerge = legacyUnsigned !== null ? [legacyUnsigned, ...pendingRows.map((r) => r.deltaJson)] : pendingRows.map((r) => r.deltaJson);
        const mergedResult = mergeProvChunks(chunksToMerge);
        if (mergedResult.isErr()) {
            log.error({ analysisId, cause: mergedResult.error.cause }, "stored provenance chunk is corrupt during flush; quarantining analysis");
            latchQuarantine(analysisId);
            return;
        }
        const payloadJson = mergedResult.value;

        // 4. Load/generate the signing key only when sealing actual pending rows, then compute
        //    chain hash and Ed25519 signature over ONLY this batch's merged delta chunk.
        if (kp === null) {
            const kpResult = await loadOrGenerateKeypair();
            if (kpResult.isErr()) {
                log.error({ analysisId, err: kpResult.error.type }, "signing key unavailable; provenance not persisted");
                return;
            }
            kp = kpResult.value;
        }
        const activeKp = kp;
        const nextSeq = (head?.seq ?? 0) + 1;
        const prevChainHash = head?.chainHash ?? null;
        const signed = await computeChainHash(prevChainHash, payloadJson).andThen((chainHash) =>
            signHexDigest(activeKp.privateKey, chainHash).map((signature) => ({ chainHash, signature })),
        );
        if (signed.isErr()) {
            log.error({ analysisId, err: signed.error }, "signing failed; provenance batch stays in pending spool");
            return;
        }
        const { chainHash, signature } = signed.value;

        if (beforeChainCommitHook !== null) {
            await beforeChainCommitHook(analysisId, nextSeq);
        }

        // 5. Commit the signed link, drain `id <= lastPending.id`, and clear legacy columns in one
        //    `IMMEDIATE` SQLite transaction.
        const committed = commitProvenanceChainLink({
            seq: nextSeq,
            payloadJson,
            prevChainHash,
            chainHash,
            signature,
            analysisId,
            maxPendingId: lastPending.id,
            clearLegacyColumns: legacyUnsigned !== null,
        });

        if (committed.isErr()) {
            if (committed.error.type === "constraint_violation" && committed.error.constraint === "unique") {
                // ALWAYS invalidate cached `seenStates` on a cross-process seq conflict (including on
                // the final attempt) so the next event or flush rebuilds cleanly from SQLite.
                seenStates.delete(analysisId);
                if (attempt < MAX_CHAIN_COMMIT_RETRIES) {
                    log.warn({ analysisId, seq: nextSeq, attempt }, "provenance chain seq race; reloading head and pending spool");
                    continue;
                }
                log.error({ analysisId, seq: nextSeq, attempt }, "provenance chain seq race exhausted retries; leaving pending");
                return;
            }
            if (committed.error.type === "constraint_violation" && committed.error.constraint === "foreign_key") {
                // Analysis row was deleted while flush was in flight.
                evictAnalysisProvenanceState(analysisId);
                return;
            }
            log.error({ analysisId, err: committed.error.type, cause: committed.error.cause }, "failed to commit provenance chain link");
            return;
        }

        // 6. Advance the external monotonic head anchor under advisory file lock.
        const anchored = await recordChainHeadAnchor(analysisId, { seq: nextSeq, chainHash }, (checkNextSeq, existingSeq) =>
            getProvenanceAnchorCheckSnapshot(analysisId, checkNextSeq, existingSeq),
        );
        if (anchored.isErr()) {
            if (anchored.error.type === "anchor_rollback" || anchored.error.type === "anchor_fork") {
                log.error({ analysisId, err: anchored.error }, "external chain-head anchor mismatch after commit; quarantining analysis");
                latchQuarantine(analysisId);
                return;
            }
            if (anchored.error.type === "anchor_corrupt") {
                log.error({ analysisId, err: anchored.error }, "external chain-head anchor is corrupt after commit");
                dirty.delete(analysisId);
                pendingAnchorSync.delete(analysisId);
                evictMaterializedProvenanceCache(analysisId);
                return;
            }
            // Keep `analysisId` in `pendingAnchorSync` and `dirty` so the next flush pass retries the anchor update.
            pendingAnchorSync.add(analysisId);
            dirty.add(analysisId);
            log.warn({ analysisId, err: anchored.error.type }, "failed to advance external chain-head anchor; keeping dirty for retry");
            return;
        }
        pendingAnchorSync.delete(analysisId);

        // Keep the analysis dirty if new events arrived in `provenance_pending_events` while we
        // awaited signing or anchor update; the single-flight drain loop seals them immediately.
        const remaining = countPendingProvenanceEvents(analysisId);
        if (remaining.isOk() && remaining.value === 0) {
            dirty.delete(analysisId);
        } else {
            dirty.add(analysisId);
            flushRequested = true;
        }
        return;
    }
}

/** Test-only: install a hook invoked immediately before `commitProvenanceChainLink` for deterministic race/barrier tests. */
export function setBeforeChainCommitHookForTests(hook: ((analysisId: string, nextSeq: number) => Promise<void> | void) | null): void {
    beforeChainCommitHook = hook;
}

/** Test-only: drop all in-memory seen states, quarantine flags, read cache, and pending flushes so a fresh DB starts from a clean recorder. */
export function resetProvenanceRecorderForTests(): void {
    seenStates.clear();
    subjects.clear();
    dirty.clear();
    pendingAnchorSync.clear();
    beforeChainCommitHook = null;
    resetQuarantineForTests();
    resetMaterializedProvenanceCacheForTests();
    flushTimer?.();
    flushTimer = null;
    flushScheduled = false;
    flushInProgress = false;
    flushRequested = false;
    pending = Promise.resolve();
}

// --- Analysis resolution for the prov command actions ---

/** Why a prov analysis reference failed to resolve — ambiguity carries what the user needs to re-ask with an exact id. */
export type ProvAnalysisRefError =
    { type: "not_found" } | { type: "ambiguous"; candidates: { id: string; name: string; createdAt: number; anchorPath: string | null }[] };

/**
 * Resolve an id-or-name ref to exactly ONE analysis for the prov actions, via the db resolver's
 * id-first ordering. An exact-id hit is THE match (ids are unique) even when other analyses share
 * the ref as a name; a lone row resolves; several rows with no id hit is a genuine name/slug
 * collision and fails with the candidates — a prov command must never silently pick the newest of
 * same-named analyses, or every downstream claim (lineage, export, verification) is quietly about
 * the wrong document. Each candidate carries its anchor folder's last-known path, the fact a user
 * actually recognizes when names collide; it is `null` when the anchor row is gone (a normal
 * local-state desync, never an error). Storage faults stay on the `DbError` channel.
 */
export function resolveAnalysisForProv(ref: IdOrName): Result<Analysis, DbError | ProvAnalysisRefError> {
    return findAnalysesByRefWithAnchor(ref).andThen((rows): Result<Analysis, DbError | ProvAnalysisRefError> => {
        const [first] = rows;
        if (first === undefined) return err({ type: "not_found" });
        // The query sorts an exact-id hit first, so inspecting the head row suffices.
        if (first.analysis.id === ref || rows.length === 1) return ok(first.analysis);
        return err({
            type: "ambiguous",
            candidates: rows.map((r) => ({ id: r.analysis.id, name: r.analysis.name, createdAt: r.analysis.createdAt, anchorPath: r.anchorPath })),
        });
    });
}
