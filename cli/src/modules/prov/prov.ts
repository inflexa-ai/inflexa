import { ok, err, type Result } from "neverthrow";
import {
    PROV_ATTR_AGENT,
    PROV_ATTR_DELEGATE,
    ProvActivity,
    ProvAgent,
    ProvAssociation,
    ProvDelegation,
    QualifiedName,
    type ProvDocument,
    type ProvRecord,
} from "@inflexa-ai/tsprov";
import { applyProvEvent, computeChainHash, signHexDigest, PROV_UNIFY_OPTIONS, type ProvEvent } from "@inflexa-ai/prov-kernel";
import type { BusEvent, StampedEvent } from "../../types/events.ts";
import type { ProvActor } from "../../types/prov.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { IdOrName } from "../../lib/types.ts";
import type { DbError } from "../../db/errors.ts";
import { Bus } from "../../lib/bus.ts";
import { bakedEnv } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { findAnalysesByRef, findAnalysesByRefWithAnchor, getAnalysisIntegrity } from "../../db/primary_query.ts";
import { updateAnalysisProvenance } from "../../db/primary_mutation.ts";
import { loadStoredDocument, provModel } from "./document.ts";
import { damagedKeyMessage, loadOrGenerateKeypair } from "./signing.ts";
import { currentUserSubject } from "../auth/whoami.ts";
import pkg from "../../../package.json";
import { WaitGroup } from "@/lib/wg.ts";
import { runAfter } from "@/lib/timer.ts";

// The provenance recorder: a process-global bus subscriber that keeps each open analysis's PROV
// document in memory (append-only) and persists it to `analyses.provenance`. Recording is decoupled
// from the analysis mutations that drive it — they emit typed `prov.*` events and forget; this listens.

// --- Actors ---

/**
 * The agent responsible for a user-initiated action: an opaque id of the logged-in user, or an
 * anonymous person when unauthenticated. Absence rides the ok channel — a failed/empty auth means
 * anonymous, never an error (the action still happened and must be recorded).
 *
 * The id is a pseudonym of one account, not a secret: the hash has no salt, so that each machine gives the same
 * agent. Thus a reader who has the subject, or who can guess it, can confirm that it matches.
 */
export function currentUserActor(): ProvActor {
    const subject = currentUserSubject();
    if (subject === null) return { kind: "anonymous" };
    return { kind: "user", id: `u-${new Bun.CryptoHasher("sha256").update(subject).digest("hex").slice(0, 16)}` };
}

/** The agent for a change inflexa makes autonomously: the CLI itself, stamped with its version and source commit. */
export function systemActor(): ProvActor {
    return { kind: "system", label: "inflexa cli", version: pkg.version, commit: bakedEnv.gitCommit };
}

// --- Recorder ---

const log = getLogger("prov");

// One live document per analysis touched this process. The analysis lock means a process drives a
// single analysis interactively, but keying by id keeps the recorder correct without relying on that.
/** `null`: the stored history of the analysis does not parse. It stays as it is, and the process records no new event of the analysis. */
const liveDocs = new Map<string, ProvDocument | null>();
// Last known chain hash per analysis — loaded from the DB on first touch, updated after each signed
// flush so subsequent flushes chain correctly without a re-read.
const chainHashes = new Map<string, string | null>();
// Analyses whose live doc has appends not yet written to the column, awaiting the next flush.
const dirty = new Set<string>();
// Per-analysis append revision, bumped on EVERY append (via `markDirty`). A flush records the
// revision of the bytes it serialized and clears `dirty` only if that revision still holds when the
// (async) sign+persist returns. An append that lands mid-flush advances the revision, so the flush
// that snapshotted the earlier bytes leaves the analysis dirty and the drain re-serializes the tail.
// Without this guard the trailing `dirty.delete` would swallow an append that arrived during the
// flush's await window — e.g. a run's terminal `run_completed`, then lost to the DB once the process
// exits (the shutdown drain also reads `dirty`).
const revision = new Map<string, number>();
// Flush is single-flight process-wide. `flushInProgress` gates re-entry so two passes never overlap
// and thus never read the same `prev` chain hash and fork the chain; `flushRequested` records wakeups
// that arrive during a pass so the drain loop consumes them without losing one; `pending` is the
// in-flight pass the shutdown drain awaits.
let flushInProgress = false;
let flushRequested = false;
let pending: Promise<void> = Promise.resolve();
// A read through a function: `scheduleFlush` sets the flag while a pass awaits, which the narrowing of the
// reset at the top of the pass cannot see.
function flushWasRequested(): boolean {
    return flushRequested;
}
let flushScheduled = false;
let flushTimer: (() => void) | null = null;
let subscribed = false;

/** Record an append against `analysisId`: advance its revision, mark it dirty, and wake the flush. */
function markDirty(analysisId: string): void {
    revision.set(analysisId, (revision.get(analysisId) ?? 0) + 1);
    dirty.add(analysisId);
    scheduleFlush();
}

/**
 * Subscribe the recorder to the bus. Explicit init (not an import side effect), mirroring
 * `initBusLogging` — importing this module never starts recording. Must run before any analysis
 * mutation can emit (so it is wired at CLI startup, alongside `initBusLogging`). Idempotent.
 */
export function initProvenanceRecording(): void {
    if (subscribed) return;
    subscribed = true;
    Bus.on("inflexa", onEvent);
}

/** The `prov.*` subset of {@link StampedEvent} — the events the recorder records. Every one carries `analysisId`; the session-scoped events it ignores carry `sessionId` instead. */
type StampedProvEvent = Extract<BusEvent, { type: `prov.${string}` }> & { __infId: string };

/**
 * Narrow a bus event to the `prov.*` subset. The `prov.` prefix IS the discriminant, so
 * `startsWith("prov.")` corresponds exactly to the `prov.${string}` template type — that equivalence
 * is what makes this type predicate sound. Narrowing up front lets the live-doc lookup and the
 * dirty-mark — identical across every prov event — hoist out of the switch below, and is the sole
 * reason `event.analysisId` is reachable before it (a session-scoped event has no `analysisId`).
 */
function isProvEvent(event: StampedEvent): event is StampedProvEvent {
    return event.type.startsWith("prov.");
}

/** A prov bus member with its envelope stripped — the stamp id dropped and the `prov.` prefix removed. */
type KernelEventOf<E> = E extends { type: `prov.${infer K}` } ? Omit<E, "type" | "__infId"> & { type: K } : never;

/**
 * Strip the bus envelope off a prov member, yielding the kernel event `applyProvEvent` consumes.
 * The `ProvEvent` return type is the exhaustiveness guard: a NEW member whose stripped shape has no
 * kernel counterpart makes the return statement fail to compile — a forgotten kernel mapping is a
 * build error, not a silently dropped record. Every member walks this one path, the analysis
 * lifecycle, the execution, and the report acts alike, so the guard covers the whole contract.
 */
function toKernelEvent(event: StampedProvEvent): ProvEvent {
    // SAFETY: The cast only re-labels `type` after the mechanical prefix strip; the conditional type above
    // carries every payload field through unchanged, and the return type checks the result.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `slice` gives `string`, and no type can express that dropping the `prov.` prefix of a template-literal member gives its `infer K`
    return { ...event, type: event.type.slice("prov.".length) } as KernelEventOf<StampedProvEvent>;
}

/**
 * Append an act. On a repeat of a held activity that has a model, the recorder skips already-held agents so the repeat does
 * not add a new build onto `inflexa:agent-system`. When the event also carries a null or `unknown/<model>` entry, the repeat
 * skips the held activity and any `unknown/<model>` agent, association, or delegation, while still adding new files, reads,
 * and known models.
 */
function appendAct(doc: ProvDocument, event: ProvEvent): void {
    if (!("model" in event) || event.model === undefined) {
        applyProvEvent(provModel, doc, event);
        return;
    }
    const isUnknown = (value: string | null): boolean => value === null || value.startsWith("unknown/");
    const isModelUnknown = typeof event.model === "string" || event.model === null ? isUnknown(event.model) : event.model.some(isUnknown);
    const act = provModel.freshDocument({ analysisId: event.analysisId });
    applyProvEvent(provModel, act, event);
    if (!act.getRecords(ProvActivity).some((activity) => holdsActivity(doc, activity))) {
        applyProvEvent(provModel, doc, event);
        return;
    }
    const unknownModelAgents = new Set<string>();
    if (isModelUnknown) {
        for (const agent of act.getRecords(ProvAgent)) {
            if (agent.identifier !== null && agent.getAttribute("inflexa:model").some((value) => String(value).startsWith("unknown/"))) {
                unknownModelAgents.add(agent.identifier.uri);
            }
        }
    }
    for (const record of act.getRecords()) {
        if (!isHeldInRepeat(doc, record, isModelUnknown, unknownModelAgents)) doc.addRecord(record);
    }
}

function isHeldInRepeat(doc: ProvDocument, record: ProvRecord, skipHeldActivity: boolean, unknownModelAgents: ReadonlySet<string>): boolean {
    if (record instanceof ProvActivity) return skipHeldActivity && holdsActivity(doc, record);
    if (record instanceof ProvAssociation) {
        return record.getAttribute(PROV_ATTR_AGENT).some((agent) => agent instanceof QualifiedName && unknownModelAgents.has(agent.uri));
    }
    if (record instanceof ProvDelegation) {
        return record.getAttribute(PROV_ATTR_DELEGATE).some((delegate) => delegate instanceof QualifiedName && unknownModelAgents.has(delegate.uri));
    }
    if (record instanceof ProvAgent) {
        return record.identifier !== null && (unknownModelAgents.has(record.identifier.uri) || doc.getRecord(record.identifier).length > 0);
    }
    return false;
}

/** True when the document holds the activity with its type, its end, and its status. A step that ends again with another time or status is a new end. */
function holdsActivity(doc: ProvDocument, activity: ProvActivity): boolean {
    const endOf = (one: ProvActivity): string => `${Date.parse(String(one.getEndTime()))} ${one.getAttribute("inflexa:status").join()}`;
    if (activity.identifier === null) return false;
    return doc.getRecord(activity.identifier).some(
        // The reads of a step declare its activity before its end, and only the end gives the type.
        (held) => held instanceof ProvActivity && held.getAssertedTypes().length > 0 && endOf(held) === endOf(activity),
    );
}

function onEvent(event: StampedEvent): void {
    // Session-scoped events are not ours — drop them before the shared work; the doc lookup, its
    // guard, and the dirty-mark are common to every prov event.
    if (!isProvEvent(event)) return;
    const doc = liveDocForAnalysis(event.analysisId);
    if (!doc) return;

    // A builder throw MUST NOT unwind into the emitter. Bus is a raw EventEmitter that runs listeners
    // un-isolated, and several prov emit sites are UNGUARDED — notably the ArtifactRegistry `register()`
    // path (`prov_bridge.ts`), whose harness caller treats a throw as an attestation failure and fails
    // the step, orphaning its outputs. So a defect in one builder must drop that single record (log +
    // skip the dirty-mark), never crash the emitting mutation/step.
    try {
        appendAct(doc, toKernelEvent(event));
    } catch (err) {
        log.error({ type: event.type, analysisId: event.analysisId, err }, "prov builder threw; record dropped");
        return;
    }

    markDirty(event.analysisId);
}

/** The analysis's live document — cached, else rebuilt from its stored PROV-JSON, else seeded fresh. `null` when the analysis row has vanished, or when the stored history does not read. */
function liveDocForAnalysis(analysisId: string): ProvDocument | null {
    const cached = liveDocs.get(analysisId);
    if (cached !== undefined) return cached;

    // First touch this process: the Analysis row supplies the subject entity's name/slug when seeding
    // a fresh document; the integrity columns supply the prior chain hash for chaining subsequent flushes.
    const found = findAnalysesByRef(analysisId);
    if (found.isErr()) {
        log.error({ analysisId, type: found.error.type, err: found.error.cause }, "failed to look up analysis row; record dropped");
        return null;
    }
    const analysis = found.value[0];
    if (!analysis) {
        log.warn({ analysisId }, "prov event for unknown analysis; skipping");
        return null;
    }
    // A fresh document in the place of a history that does not read would replace that history at the next flush.
    const stored = getAnalysisIntegrity(analysisId);
    if (stored.isErr()) {
        log.error({ analysisId, type: stored.error.type, err: stored.error.cause }, "failed to read the stored provenance; record dropped");
        return null;
    }
    const integrity = stored.value;
    const docResult = loadStoredDocument(analysis, integrity?.provenance ?? null);
    if (docResult.isErr()) {
        log.error(
            { analysisId, err: docResult.error.cause },
            "stored provenance is corrupt; it stays, and no new event of the analysis is recorded until its repair and a restart of inflexa",
        );
        liveDocs.set(analysisId, null);
        return null;
    }
    const doc = docResult.value;
    liveDocs.set(analysisId, doc);
    // Seed the chain hash from the stored value so the next flush chains correctly.
    if (integrity?.chainHash) chainHashes.set(analysisId, integrity.chainHash);
    return doc;
}

// Coalesce a burst of appends (e.g. create + N inputs) into one async flush. The in-memory document
// is authoritative between flushes; a crash in that window loses the un-flushed tail — the accepted
// trade-off for keeping recording off the synchronous mutation path (the A decision).
function scheduleFlush(): void {
    flushRequested = true;
    // A pass already running will drain this wakeup itself (its loop re-reads `dirty` while
    // `flushRequested` is set); a timer already armed will start one. Either way, do NOT arm a second
    // timer — single-flight is enforced in `runFlush`, and a bare re-arm here would let two passes
    // overlap and read the same `prev` chain hash.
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
    if (flushInProgress) return;
    pending = runFlush();
}

/**
 * Drive the flush loop to quiescence and await it. Every flush is SIGNED — unsigned provenance is
 * never written; a signing/persist failure skips only that analysis (its `dirty` flag is retained so
 * a later append retries it) and never degrades to an unsigned column. Shutdown registers this via
 * {@link onShutdown} so un-flushed provenance is signed and persisted before `process.exit()`.
 *
 * Safe to call concurrently and re-enter: {@link runFlush}'s single-flight guard coalesces, so this
 * only ever awaits the one in-flight pass. It returns once `dirty` is empty, or once a pass makes no
 * progress (a persistent signing/persist fault) — looping past that would hang shutdown, and since we
 * refuse to write unsigned bytes there is nothing left to attempt but to surface it.
 */
export async function flushProvenanceAsync(): Promise<void> {
    let previousDirty = Infinity;
    do {
        launchFlush();
        await pending;
        // Stop if a pass cleared nothing (persistent signing/persist failure); a late append that
        // re-dirties shrinks `dirty` on the next pass, so a strictly-not-smaller size means no progress.
        if (dirty.size >= previousDirty) break;
        previousDirty = dirty.size;
    } while (dirty.size > 0);
    if (dirty.size > 0) log.error({ analyses: [...dirty] }, "provenance flush could not drain — signing or persist is failing");
}

/** Whether no record of the analysis waits in memory. A flush that fails leaves its records there. */
export function isProvenanceStored(analysisId: string): boolean {
    return !dirty.has(analysisId);
}

/**
 * One single-flight flush loop: drain passes until no wakeup is outstanding. `flushRequested` is
 * consumed at the top of each pass; an append during the pass sets it again (via {@link markDirty}),
 * so the loop runs once more and serializes that append's tail — this is what makes an append landing
 * mid-flush survive rather than being swallowed by a trailing `dirty.delete`. The per-analysis
 * snapshot (revision + bytes) is captured SYNCHRONOUSLY in the loop body — no `await` between reading
 * `dirty` and serializing — so an append can never interleave into a half-built snapshot, and each
 * analysis appears at most once per pass (`dirty` is a Set) so the concurrent {@link persistSnapshot}
 * calls touch disjoint chains. Single-flight (this guard) plus that disjointness is what stops two
 * flushes reading the same `prev` chain hash and forking the chain.
 */
async function runFlush(): Promise<void> {
    if (flushInProgress) return;
    flushInProgress = true;
    try {
        do {
            flushRequested = false;
            const wg = new WaitGroup();
            for (const analysisId of [...dirty]) {
                const doc = liveDocs.get(analysisId);
                if (!doc) {
                    dirty.delete(analysisId);
                    revision.delete(analysisId);
                    continue;
                }
                // Last-write-wins merge ({@link PROV_UNIFY_OPTIONS}, shared with the export path): a
                // re-emitted terminal record (recovery replay → identical; resume → newer) resolves to
                // one survivor rather than throwing, so a conflict can never leave the analysis dirty
                // and permanently unpersistable.
                const snapshotRevision = revision.get(analysisId) ?? 0;
                let json: string;
                try {
                    json = doc.unified(PROV_UNIFY_OPTIONS).serialize("json");
                } catch (err) {
                    // Isolate a serialize/unify fault to its own analysis. This runs SYNCHRONOUSLY in the
                    // pass loop, so an uncaught throw would abort the whole pass (skipping every other
                    // dirty analysis) AND reject `pending` — which, in the timer-driven path (`launchFlush`
                    // sets `pending` with no `.catch`), surfaces as an unhandled rejection that can crash
                    // the process. Leave the doc dirty (as a sign/persist failure does) so a later append
                    // retries it, and press on; a persistently-poisoned doc simply stops making progress,
                    // which `flushProvenanceAsync`'s no-progress guard already tolerates.
                    log.error({ analysisId, err }, "provenance serialize failed; leaving dirty for retry");
                    continue;
                }
                wg.go(persistSnapshot(analysisId, json, snapshotRevision));
            }
            await wg.wait();
        } while (flushWasRequested());
    } finally {
        flushInProgress = false;
    }
}

/**
 * Sign and persist one already-serialized snapshot. Single-flight (see {@link runFlush}) guarantees no
 * other pass mutates this analysis's chain hash between the `prev` read and the `set` below, so the
 * chain never forks. On any signing/persist failure the analysis stays dirty (retried later) and NO
 * unsigned bytes are written. On success, `dirty` is cleared ONLY when the snapshot revision still
 * holds — an append that landed after the snapshot keeps the analysis dirty for the next pass.
 */
async function persistSnapshot(analysisId: string, json: string, snapshotRevision: number): Promise<void> {
    const kpResult = await loadOrGenerateKeypair();
    if (kpResult.isErr()) {
        const { error } = kpResult;
        const reason = error.type === "keypair_corrupt" ? damagedKeyMessage(error) : undefined;
        const cause = "cause" in error ? error.cause : undefined;
        log.error({ analysisId, type: error.type, err: cause, reason }, "signing key unavailable; provenance not persisted");
        return;
    }
    const kp = kpResult.value;

    const prev = chainHashes.get(analysisId) ?? null;
    const result = await computeChainHash(prev, json).andThen((chainHash) =>
        signHexDigest(kp.privateKey, chainHash).map((signature) => ({ chainHash, signature })),
    );
    if (result.isErr()) {
        log.error(
            { analysisId, type: result.error.type, err: "cause" in result.error ? result.error.cause : undefined },
            "signing failed; provenance not persisted",
        );
        return;
    }
    const { chainHash, signature } = result.value;
    updateAnalysisProvenance(analysisId, json, chainHash, signature).match(
        () => {
            chainHashes.set(analysisId, chainHash);
            // Clear dirty only if no append landed after this snapshot; otherwise the tail (records
            // not in `json`) stays dirty and the drain re-serializes the mutated document.
            if ((revision.get(analysisId) ?? 0) === snapshotRevision) dirty.delete(analysisId);
        },
        (e) => log.error({ analysisId, type: e.type, err: e.cause }, "failed to persist provenance"),
    );
}

/** Test-only: drop all in-memory live documents, chain hashes, and pending flushes so a fresh DB starts from a clean recorder. */
export function resetProvenanceRecorderForTests(): void {
    liveDocs.clear();
    chainHashes.clear();
    dirty.clear();
    revision.clear();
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
