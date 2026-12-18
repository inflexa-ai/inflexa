import { randomUUIDv7 } from "bun";
import { err, ok, type Result } from "neverthrow";
import type { BuiltinProvFormat } from "@inflexa-ai/tsprov";
import {
    createProvDocumentModel,
    mergeProvChunks,
    PROV_UNIFY_OPTIONS,
    verifyProvenanceChain,
    type ProvChainHeadAnchor,
    type ProvChainLink,
    type ProvSubject,
} from "@inflexa-ai/prov-kernel";
import type { Analysis } from "../../types/analysis.ts";
import { getAnalysisVerificationSnapshot, withAnalysisProvenanceReadSnapshot } from "../../db/primary_query.ts";
import { describeCause } from "../../lib/cause.ts";
import { readChainHeadAnchor, type ChainHeadAnchorError } from "./head_anchor.ts";
import { isAnalysisQuarantined, quarantineAnalysis } from "./quarantine.ts";
import { loadPublicKey } from "./signing.ts";

// The cli's construction of the kernel document model, plus the cli-specific read materialization
// and serialization over SQLite provenance snapshots. Keeping `mergeProvChunks` here keeps
// `cli/src/db/` free of `@inflexa-ai/prov-kernel` runtime dependencies.

/** The integrity fields for an analysis's provenance. All are `null` when unsigned. */
export type AnalysisIntegrity = {
    /** Materialized PROV-JSON document, or `null` when nothing is recorded. */
    provenance: string | null;
    /** `chainHash` of the preceding link, or `null` at genesis or when unsigned. */
    prevChainHash: string | null;
    /** Head link's 64-character lowercase hex SHA-256 chain digest, or `null` when unsigned. */
    chainHash: string | null;
    /** Head link's 128-character lowercase hex Ed25519 signature, or `null` when unsigned. */
    signature: string | null;
};

/**
 * Why reading or serializing an analysis's stored provenance failed.
 * - `corrupt`: quarantined history, corrupt JSON/PROV chunk, legacy column tampering, or rollback/fork against `prov_chain_heads.json`.
 * - `unsealed`: unsealed rows remain in `provenance_pending_events` (flush failed or did not drain); never serve or export partial history.
 * - `storage`: SQLite or anchor-file I/O fault.
 */
export type ProvDocumentReadError =
    | { readonly type: "corrupt"; readonly detail: string; readonly cause?: unknown }
    | { readonly type: "unsealed"; readonly pendingCount: number; readonly detail: string }
    | { readonly type: "storage"; readonly cause: unknown };

/** Maximum number of materialized PROV-JSON documents held in the read-side cache. */
const MAX_MATERIALIZED_CACHE_ENTRIES = 64;

type CachedMaterializedDocument = {
    readonly headSeq: number;
    readonly headChainHash: string;
    readonly json: string;
};

/**
 * Bounded LRU read-side cache keyed by `analysisId` and validated against `(headSeq, headChainHash)`
 * from the live SQLite snapshot. Bypassed by `verifyAnalysisIntegrity`, which always re-verifies
 * and re-parses every stored link.
 */
const materializedCache = new Map<string, CachedMaterializedDocument>();

function getCachedMaterialization(analysisId: string, headSeq: number, headChainHash: string): string | null {
    const hit = materializedCache.get(analysisId);
    if (hit === undefined || hit.headSeq !== headSeq || hit.headChainHash !== headChainHash) return null;
    // Refresh recency in Map iteration order.
    materializedCache.delete(analysisId);
    materializedCache.set(analysisId, hit);
    return hit.json;
}

function setCachedMaterialization(analysisId: string, entry: CachedMaterializedDocument): void {
    materializedCache.delete(analysisId);
    if (materializedCache.size >= MAX_MATERIALIZED_CACHE_ENTRIES) {
        const oldest = materializedCache.keys().next().value;
        if (oldest !== undefined) materializedCache.delete(oldest);
    }
    materializedCache.set(analysisId, entry);
}

/** Evict any cached materialized PROV-JSON for `analysisId` (called on analysis deletion or quarantine). */
export function evictMaterializedProvenanceCache(analysisId: string): void {
    materializedCache.delete(analysisId);
}

/** Test-only: clear the read-side materialization cache. */
export function resetMaterializedProvenanceCacheForTests(): void {
    materializedCache.clear();
}

/**
 * Validate consistency between `provenance_chain` and pre-migration `analyses.provenance*` columns.
 * Returns a human-readable tamper/corruption detail when inconsistent, or `null` when valid:
 * - Non-empty `provenance_chain` MUST have all four legacy `analyses.provenance*` columns `NULL`.
 * - Empty `provenance_chain` permits ONLY all-`NULL` legacy columns or a clean unsigned legacy row
 *   (`provenance IS NOT NULL` with `prev_chain_hash`, `chain_hash`, and `signature` all `NULL`).
 */
export function checkLegacyProvenanceConsistency(snapshot: {
    readonly links: readonly { readonly seq: number }[];
    readonly legacyProvenance: string | null;
    readonly legacyPrevChainHash: string | null;
    readonly legacyChainHash: string | null;
    readonly legacySignature: string | null;
}): string | null {
    const hasLegacyIntegrity = snapshot.legacyPrevChainHash !== null || snapshot.legacyChainHash !== null || snapshot.legacySignature !== null;
    if (snapshot.links.length > 0) {
        if (snapshot.legacyProvenance !== null || hasLegacyIntegrity) {
            return "inconsistent legacy analyses.provenance* columns remain alongside non-empty provenance_chain";
        }
        return null;
    }
    if (hasLegacyIntegrity) {
        return snapshot.legacyProvenance === null
            ? "partial legacy provenance integrity columns present without analyses.provenance payload"
            : "signed or partial legacy analyses.provenance* integrity columns present with empty provenance_chain";
    }
    return null;
}

function describeReadAnchorError(error: ChainHeadAnchorError): ProvDocumentReadError {
    switch (error.type) {
        case "anchor_corrupt":
            return { type: "corrupt", detail: `external chain-head anchor at ${error.path} is corrupt: ${error.detail}` };
        case "anchor_rollback":
            return { type: "corrupt", detail: `chain rollback detected: anchor expects seq >= ${error.anchorSeq}, found ${error.actualSeq}` };
        case "anchor_fork":
            return { type: "corrupt", detail: `chain fork detected at seq ${error.seq}` };
        case "lock_timed_out":
            return { type: "storage", cause: new Error(`timed out waiting for chain-head anchor lock at ${error.path}`) };
        case "io_failed":
            return { type: "storage", cause: new Error(`could not read external chain-head anchor at ${error.path}: ${describeCause(error.cause)}`) };
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled chain-head anchor error: ${String(exhaustive)}`);
        }
    }
}

/**
 * The cli's historical QName digest: `Bun.hash(s).toString(36)`. Every file/command/agent QName in
 * an existing local document embeds this derivation, and documents are immutable and signed —
 * switching to the kernel's default digest would fork the identifier space, so re-emission after
 * an upgrade would mint new QNames for the same files and `unified()` would keep both. Pinned by
 * the kernel-compat fixture test; never change this expression.
 */
export function cliProvDigest(s: string): string {
    return Bun.hash(s).toString(36);
}

/**
 * The one document model every cli producer and reader shares. `digest` is the continuity-pinned
 * historical derivation above; `mintActionId` keeps lifecycle action ids on the cli's single
 * time-sortable id scheme (`randomUUIDv7`).
 */
export const provModel = createProvDocumentModel({ digest: cliProvDigest, mintActionId: randomUUIDv7 });

/** The kernel subject for an analysis — the identity fields its PROV subject entity carries. */
export function provSubject(analysis: Analysis): ProvSubject {
    return { analysisId: analysis.id, name: analysis.name, slug: analysis.slug };
}

/**
 * Read, validate, and materialize an analysis's provenance integrity snapshot:
 * 1. Reject already-quarantined analyses immediately.
 * 2. Read `prov_chain_heads.json` FIRST (reverse of writer order). Global `anchor_corrupt` fails
 *    closed directly without inserting arbitrary IDs into `corruptAnalyses`.
 * 3. Inside ONE SQLite read transaction (`withAnalysisProvenanceReadSnapshot`), read lightweight
 *    head/anchor/legacy/pending metadata FIRST, enforce external anchor rollback/fork checks,
 *    legacy column consistency, and zero unsealed pending rows, and consult `materializedCache`
 *    BEFORE reading `payload_json` rows so cache hits do O(1) SQLite I/O.
 */
function readAnchorIfNotQuarantined(id: string): Result<ProvChainHeadAnchor | null, ProvDocumentReadError> {
    if (isAnalysisQuarantined(id)) {
        evictMaterializedProvenanceCache(id);
        return err({ type: "corrupt", detail: "stored provenance for this analysis is quarantined due to corruption or rollback" });
    }

    const anchorResult = readChainHeadAnchor(id);
    if (anchorResult.isErr()) {
        if (anchorResult.error.type === "anchor_corrupt") {
            evictMaterializedProvenanceCache(id);
        }
        return err(describeReadAnchorError(anchorResult.error));
    }
    return ok(anchorResult.value);
}

function readValidatedIntegrity(id: string): Result<AnalysisIntegrity | null, ProvDocumentReadError> {
    const anchorResult = readAnchorIfNotQuarantined(id);
    if (anchorResult.isErr()) return err(anchorResult.error);
    const anchor = anchorResult.value;

    const dbResult = withAnalysisProvenanceReadSnapshot<Result<AnalysisIntegrity, ProvDocumentReadError>>(id, anchor?.seq ?? null, (meta, loadPayloads) => {
        if (anchor !== null) {
            if (meta.head === null || meta.head.seq < anchor.seq) {
                quarantineAnalysis(id);
                evictMaterializedProvenanceCache(id);
                return err({
                    type: "corrupt",
                    detail: `provenance chain rollback detected: stored head seq ${meta.head?.seq ?? 0} is behind external anchor seq ${anchor.seq}`,
                });
            }
            if (meta.hashAtAnchor !== anchor.chainHash) {
                quarantineAnalysis(id);
                evictMaterializedProvenanceCache(id);
                return err({
                    type: "corrupt",
                    detail: `provenance chain fork detected at seq ${anchor.seq}: stored chain hash does not match external anchor`,
                });
            }
        }

        const legacyInconsistency = checkLegacyProvenanceConsistency({
            links: meta.head === null ? [] : [{ seq: meta.head.seq }],
            legacyProvenance: meta.legacyProvenance,
            legacyPrevChainHash: meta.legacyPrevChainHash,
            legacyChainHash: meta.legacyChainHash,
            legacySignature: meta.legacySignature,
        });
        if (legacyInconsistency !== null) {
            quarantineAnalysis(id);
            evictMaterializedProvenanceCache(id);
            return err({ type: "corrupt", detail: legacyInconsistency });
        }

        if (meta.pendingCount > 0) {
            return err({
                type: "unsealed",
                pendingCount: meta.pendingCount,
                detail: `${meta.pendingCount} unsealed provenance event(s) remain in provenance_pending_events`,
            });
        }

        if (meta.head !== null) {
            const cached = getCachedMaterialization(id, meta.head.seq, meta.head.chainHash);
            if (cached !== null) {
                return ok({
                    provenance: cached,
                    prevChainHash: meta.head.prevChainHash,
                    chainHash: meta.head.chainHash,
                    signature: meta.head.signature,
                });
            }
            const merged = mergeProvChunks(loadPayloads());
            if (merged.isErr()) {
                quarantineAnalysis(id);
                evictMaterializedProvenanceCache(id);
                return err({
                    type: "corrupt",
                    detail: "stored PROV-JSON chunk in provenance_chain is corrupt",
                    cause: merged.error.cause,
                });
            }
            setCachedMaterialization(id, { headSeq: meta.head.seq, headChainHash: meta.head.chainHash, json: merged.value });
            return ok({
                provenance: merged.value,
                prevChainHash: meta.head.prevChainHash,
                chainHash: meta.head.chainHash,
                signature: meta.head.signature,
            });
        }

        if (meta.legacyProvenance !== null) {
            const validated = mergeProvChunks([meta.legacyProvenance]);
            if (validated.isErr()) {
                quarantineAnalysis(id);
                evictMaterializedProvenanceCache(id);
                return err({
                    type: "corrupt",
                    detail: "stored unsigned legacy PROV-JSON in analyses.provenance is corrupt",
                    cause: validated.error.cause,
                });
            }
            return ok({
                provenance: validated.value,
                prevChainHash: null,
                chainHash: null,
                signature: null,
            });
        }

        return ok({
            provenance: null,
            prevChainHash: null,
            chainHash: null,
            signature: null,
        });
    });

    if (dbResult.isErr()) {
        return err({ type: "storage", cause: dbResult.error });
    }
    if (dbResult.value === null) return ok(null);
    return dbResult.value;
}

/**
 * Cryptographically verify the entire genesis-to-tip `provenance_chain` (hashes, Ed25519
 * signatures, external rollback anchor, chunk parseability, and zero unsealed spool rows) and
 * materialize the PROV-JSON document from the exact same SQLite read snapshot.
 *
 * Used by every export/attestation path (`exportAnalysisProvenance` and `readProvenanceExport`) so
 * an altered `payload_json` or forged link can never be signed into a fresh `.sig.json` attestation.
 */
export async function getVerifiedAnalysisProvenance(id: string): Promise<Result<string | null, ProvDocumentReadError>> {
    const anchorResult = readAnchorIfNotQuarantined(id);
    if (anchorResult.isErr()) return err(anchorResult.error);
    const anchor = anchorResult.value;

    const snapshotResult = getAnalysisVerificationSnapshot(id);
    if (snapshotResult.isErr()) {
        return err({ type: "storage", cause: snapshotResult.error });
    }
    const snapshot = snapshotResult.value;
    if (snapshot === null) return ok(null);

    const legacyInconsistency = checkLegacyProvenanceConsistency(snapshot);
    if (legacyInconsistency !== null) {
        quarantineAnalysis(id);
        evictMaterializedProvenanceCache(id);
        return err({ type: "corrupt", detail: legacyInconsistency });
    }

    if (snapshot.links.length === 0) {
        if (anchor !== null) {
            quarantineAnalysis(id);
            evictMaterializedProvenanceCache(id);
            return err({
                type: "corrupt",
                detail: `provenance chain rollback detected: stored head seq 0 is behind external anchor seq ${anchor.seq}`,
            });
        }
        if (snapshot.pendingCount > 0) {
            return err({
                type: "unsealed",
                pendingCount: snapshot.pendingCount,
                detail: `${snapshot.pendingCount} unsealed provenance event(s) remain in provenance_pending_events`,
            });
        }
        if (snapshot.legacyProvenance !== null) {
            const validated = mergeProvChunks([snapshot.legacyProvenance]);
            if (validated.isErr()) {
                quarantineAnalysis(id);
                evictMaterializedProvenanceCache(id);
                return err({
                    type: "corrupt",
                    detail: "stored unsigned legacy PROV-JSON in analyses.provenance is corrupt",
                    cause: validated.error.cause,
                });
            }
            return ok(validated.value);
        }
        return ok(null);
    }

    const kernelLinks: ProvChainLink[] = snapshot.links.map((row) => ({
        seq: row.seq,
        payloadKind: row.payloadKind,
        payloadJson: row.payloadJson,
        prevChainHash: row.prevChainHash,
        chainHash: row.chainHash,
        signature: row.signature,
    }));

    const publicKeyResult = await loadPublicKey();
    const publicKey = publicKeyResult.isOk() ? publicKeyResult.value : null;

    const verified = await verifyProvenanceChain(kernelLinks, publicKey, anchor !== null ? { anchor } : undefined);
    if (verified.status === "tampered") {
        quarantineAnalysis(id);
        evictMaterializedProvenanceCache(id);
        return err({ type: "corrupt", detail: verified.detail });
    }

    const merged = mergeProvChunks(snapshot.links.map((l) => l.payloadJson));
    if (merged.isErr()) {
        quarantineAnalysis(id);
        evictMaterializedProvenanceCache(id);
        return err({
            type: "corrupt",
            detail: "stored PROV-JSON chunk in provenance_chain is corrupt",
            cause: merged.error.cause,
        });
    }

    if (snapshot.pendingCount > 0) {
        return err({
            type: "unsealed",
            pendingCount: snapshot.pendingCount,
            detail: `${snapshot.pendingCount} unsealed provenance event(s) remain in provenance_pending_events`,
        });
    }

    if (publicKeyResult.isErr()) {
        return err({
            type: "corrupt",
            detail: `local provenance signing keypair is corrupt (${publicKeyResult.error.type}); refusing to export unverified chain`,
        });
    }
    if (publicKey === null) {
        return err({
            type: "corrupt",
            detail: "local provenance signing key is missing; refusing to export unverified provenance_chain",
        });
    }
    if (verified.status !== "valid") {
        return err({
            type: "corrupt",
            detail: "detail" in verified ? verified.detail : `provenance chain verification failed (${verified.status})`,
        });
    }

    const head = snapshot.links.at(-1);
    if (head !== undefined) {
        setCachedMaterialization(id, { headSeq: head.seq, headChainHash: head.chainHash, json: merged.value });
    }
    return ok(merged.value);
}

/**
 * Materialize an analysis's PROV-JSON document from ordered `provenance_chain` links, falling back
 * to a validated unsigned legacy `analyses.provenance` column when the chain is empty, or `null`
 * when nothing is recorded (or the analysis id is unknown). Fails closed on quarantined, rolled-back,
 * corrupt, or unsealed histories.
 */
export function getAnalysisProvenance(id: string): Result<string | null, ProvDocumentReadError> {
    return readValidatedIntegrity(id).map((integrity) => integrity?.provenance ?? null);
}

/**
 * Materialize an analysis's PROV-JSON document alongside its head chain-integrity fields from one
 * validated SQLite snapshot, or `null` when the analysis row does not exist.
 */
export function getAnalysisIntegrity(id: string): Result<AnalysisIntegrity | null, ProvDocumentReadError> {
    return readValidatedIntegrity(id);
}

function formatSerializedProvenance(analysis: Analysis, json: string | null, format: BuiltinProvFormat): Result<string, ProvDocumentReadError> {
    if (format === "json" && json !== null) {
        return ok(json);
    }
    return provModel
        .loadDocument(provSubject(analysis), json)
        .map((doc) => doc.unified(PROV_UNIFY_OPTIONS).serialize(format))
        .mapErr((e): ProvDocumentReadError => ({
            type: "corrupt",
            detail: "stored PROV-JSON could not be deserialized for export",
            cause: e.cause,
        }));
}

/**
 * Serialize an analysis's provenance for read/formatting callers. For JSON format, returns the
 * already-validated materialized PROV-JSON bytes directly (no double deserialization).
 */
export function serializeProvenance(analysis: Analysis, format: BuiltinProvFormat): Result<string, ProvDocumentReadError> {
    return getAnalysisProvenance(analysis.id).andThen((json) => formatSerializedProvenance(analysis, json, format));
}

/**
 * Verify full genesis-to-tip chain integrity via {@link getVerifiedAnalysisProvenance} and
 * serialize the exact verified document bytes for export and attestation signing.
 */
export async function serializeVerifiedProvenance(analysis: Analysis, format: BuiltinProvFormat): Promise<Result<string, ProvDocumentReadError>> {
    const verified = await getVerifiedAnalysisProvenance(analysis.id);
    return verified.andThen((json) => formatSerializedProvenance(analysis, json, format));
}
