import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import { randomUUIDv7 } from "bun";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import type { ProvChainHeadAnchor } from "@inflexa-ai/prov-kernel";

import { env } from "../../lib/env.ts";
import { errnoCode } from "../../lib/fs.ts";
import { holdsTokenFileLock, withTokenFileLock, type TokenFileLock, type TokenFileLockError } from "../../lib/lock.ts";
import { ASCII_DIGITS, consistsOf } from "../../lib/text.ts";

// External monotonic chain-head anchor (`<configDir>/inflexa/prov_chain_heads.json`).
// Lives outside the SQLite database file so restoring an older backup of `agent.db` or truncating
// `provenance_chain` is detected on both verification and flush: a rolled-back DB can never
// overwrite or advance past an existing anchor whose hash it no longer extends.

const LOWER_HEX_CHARS = `${ASCII_DIGITS}abcdef`;
const LOCK_OPTS = { waitMs: 5_000, pollMs: 20, staleMs: 30_000, ensureParentDir: true } as const;

const headEntrySchema = z.object({
    seq: z.number().int().positive(),
    chainHash: z.string().refine((s) => s.length === 64 && consistsOf(s, LOWER_HEX_CHARS), "expected 64-char lowercase hex chainHash"),
});

const chainHeadsFileSchema = z.object({
    version: z.literal(1),
    heads: z.record(z.string(), headEntrySchema),
});

type ChainHeadsFile = z.infer<typeof chainHeadsFileSchema>;

/** Why reading or updating `prov_chain_heads.json` failed. */
export type ChainHeadAnchorError =
    | { readonly type: "anchor_corrupt"; readonly path: string; readonly detail: string }
    | { readonly type: "anchor_rollback"; readonly analysisId: string; readonly anchorSeq: number; readonly actualSeq: number }
    | { readonly type: "anchor_fork"; readonly analysisId: string; readonly seq: number }
    | { readonly type: "lock_timed_out"; readonly path: string }
    | { readonly type: "io_failed"; readonly path: string; readonly cause: unknown };

let chainHeadsPathOverride: string | null = null;

/** Resolve the chain-heads anchor file path — tests override via {@link resetChainHeadsForTests}. */
export function chainHeadsPath(): string {
    return chainHeadsPathOverride ?? env.provChainHeadsPath;
}

/** Test-only: override (or restore) the path of `prov_chain_heads.json`. */
export function resetChainHeadsForTests(overridePath?: string | null): void {
    chainHeadsPathOverride = overridePath ?? null;
}

function mapLockError(lockPath: string, error: TokenFileLockError): ChainHeadAnchorError {
    return error.type === "timed_out" ? { type: "lock_timed_out", path: lockPath } : { type: "io_failed", path: lockPath, cause: error.cause };
}

function readChainHeadsFile(path: string): Result<ChainHeadsFile, ChainHeadAnchorError> {
    let raw: string;
    try {
        raw = readFileSync(path, "utf-8");
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") return ok({ version: 1, heads: {} });
        return err({ type: "io_failed", path, cause });
    }
    const parsed = JSON.parseWith(raw, chainHeadsFileSchema);
    if (parsed === null) {
        return err({ type: "anchor_corrupt", path, detail: "JSON is malformed or does not match the v1 chain-heads schema" });
    }
    return ok(parsed);
}

function writeChainHeadsAtomic(path: string, lock: TokenFileLock, file: ChainHeadsFile): Result<void, ChainHeadAnchorError> {
    const tmp = `${path}.${randomUUIDv7()}.tmp`;
    try {
        writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        const held = holdsTokenFileLock(lock);
        if (held.isErr() || !held.value) {
            rmSync(tmp, { force: true });
            return err({ type: "io_failed", path, cause: new Error("lost chain-heads lock before atomic rename") });
        }
        renameSync(tmp, path);
        return ok(undefined);
    } catch (cause) {
        try {
            rmSync(tmp, { force: true });
        } catch {
            // temp may not exist
        }
        return err({ type: "io_failed", path, cause });
    }
}

function lookupHead(heads: Record<string, ProvChainHeadAnchor>, analysisId: string): ProvChainHeadAnchor | undefined {
    return Object.hasOwn(heads, analysisId) ? heads[analysisId] : undefined;
}

/** Single-snapshot SQLite view read inside the `prov_chain_heads.json` advisory lock. */
export type AnchorCheckSnapshot = {
    /** Whether the parent `analyses` row still exists in SQLite (`false` means deleted concurrently). */
    readonly analysisExists: boolean;
    /** Stored `provenance_chain.chain_hash` at `nextSeq`, or `null` when absent. */
    readonly hashAtNext: string | null;
    /** Stored `provenance_chain.chain_hash` at `existingSeq`, or `null` when `existingSeq` is `null` or absent. */
    readonly hashAtExisting: string | null;
};

/**
 * Read the external monotonic chain-head anchor for `analysisId`, or `null` when none exists yet.
 * Fails closed (`anchor_corrupt`) when `prov_chain_heads.json` is malformed.
 */
export function readChainHeadAnchor(analysisId: string): Result<ProvChainHeadAnchor | null, ChainHeadAnchorError> {
    const path = chainHeadsPath();
    return readChainHeadsFile(path).map((file) => lookupHead(file.heads, analysisId) ?? null);
}

/**
 * Read all external monotonic chain-head anchors in one file read (used by crash recovery to
 * detect committed SQLite chain heads whose anchor update was interrupted before completion).
 * Fails closed (`anchor_corrupt`) when `prov_chain_heads.json` is malformed.
 */
export function readAllChainHeadAnchors(): Result<ReadonlyMap<string, ProvChainHeadAnchor>, ChainHeadAnchorError> {
    const path = chainHeadsPath();
    return readChainHeadsFile(path).map((file) => new Map<string, ProvChainHeadAnchor>(Object.entries(file.heads)));
}

/**
 * Advance the external monotonic head anchor for `analysisId` under an advisory file lock.
 *
 * Reads `{ analysisExists, hashAtNext, hashAtExisting }` in ONE SQLite snapshot inside the lock so:
 * - A concurrent analysis deletion (`!analysisExists`) returns `ok(undefined)` without writing an
 *   orphaned entry or raising a false-positive `anchor_rollback` (even when a prior anchor exists
 *   pending `pruneChainHeadAnchor`).
 * - A rolled-back or forked database on an existing analysis can never overwrite or advance past an
 *   earlier anchor whose hash it no longer extends.
 */
export async function recordChainHeadAnchor(
    analysisId: string,
    next: ProvChainHeadAnchor,
    lookupSnapshot: (nextSeq: number, existingSeq: number | null) => Result<AnchorCheckSnapshot, unknown>,
): Promise<Result<void, ChainHeadAnchorError>> {
    const path = chainHeadsPath();
    const lockPath = `${path}.lock`;
    const locked = await withTokenFileLock(lockPath, LOCK_OPTS, (lock): Result<void, ChainHeadAnchorError> => {
        const readResult = readChainHeadsFile(path);
        if (readResult.isErr()) return err(readResult.error);
        const file = readResult.value;
        const existing = lookupHead(file.heads, analysisId);

        const snapResult = lookupSnapshot(next.seq, existing?.seq ?? null);
        if (snapResult.isErr()) {
            return err({ type: "io_failed", path, cause: snapResult.error });
        }
        const snap = snapResult.value;
        if (!snap.analysisExists) {
            // Analysis row (and its cascaded provenance_chain rows) was deleted while flush was in
            // flight. Never write/resurrect an anchor or raise a false rollback alarm.
            return ok(undefined);
        }
        if (snap.hashAtNext === null) {
            return err({ type: "anchor_rollback", analysisId, anchorSeq: existing?.seq ?? next.seq, actualSeq: 0 });
        }
        if (snap.hashAtNext !== next.chainHash) {
            return err({ type: "anchor_fork", analysisId, seq: next.seq });
        }

        if (existing !== undefined) {
            if (next.seq < existing.seq) {
                if (snap.hashAtExisting === existing.chainHash) {
                    return ok(undefined);
                }
                return err({ type: "anchor_rollback", analysisId, anchorSeq: existing.seq, actualSeq: next.seq });
            }
            if (next.seq === existing.seq) {
                if (next.chainHash !== existing.chainHash) {
                    return err({ type: "anchor_fork", analysisId, seq: existing.seq });
                }
                return ok(undefined);
            }
            if (snap.hashAtExisting !== existing.chainHash) {
                return err({ type: "anchor_fork", analysisId, seq: existing.seq });
            }
        }
        const nextMap = new Map<string, ProvChainHeadAnchor>(Object.entries(file.heads));
        nextMap.set(analysisId, { seq: next.seq, chainHash: next.chainHash });
        const updated: ChainHeadsFile = {
            version: 1,
            heads: Object.fromEntries(nextMap),
        };
        return writeChainHeadsAtomic(path, lock, updated);
    });
    return locked.mapErr((e) => mapLockError(lockPath, e)).andThen((r) => r);
}

/**
 * Remove all `analysisIds` from `prov_chain_heads.json` in one advisory-lock acquisition after
 * analyses are deleted at the server/module layer (never called from `cli/src/db/`). Idempotent
 * when the file or entries are absent, and never checks existence outside the lock.
 */
export async function pruneChainHeadAnchors(analysisIds: readonly string[]): Promise<Result<void, ChainHeadAnchorError>> {
    if (analysisIds.length === 0) return ok(undefined);
    const removeSet = new Set(analysisIds);
    const path = chainHeadsPath();
    const lockPath = `${path}.lock`;
    const locked = await withTokenFileLock(lockPath, LOCK_OPTS, (lock): Result<void, ChainHeadAnchorError> => {
        const readResult = readChainHeadsFile(path);
        if (readResult.isErr()) return err(readResult.error);
        const file = readResult.value;
        let removedAny = false;
        const remainingEntries: [string, ProvChainHeadAnchor][] = [];
        for (const [id, entry] of Object.entries(file.heads)) {
            if (removeSet.has(id)) {
                removedAny = true;
            } else {
                remainingEntries.push([id, entry]);
            }
        }
        if (!removedAny) return ok(undefined);
        return writeChainHeadsAtomic(path, lock, { version: 1, heads: Object.fromEntries(remainingEntries) });
    });
    return locked.mapErr((e) => mapLockError(lockPath, e)).andThen((r) => r);
}

/** Remove a single `analysisId` from `prov_chain_heads.json`. */
export async function pruneChainHeadAnchor(analysisId: string): Promise<Result<void, ChainHeadAnchorError>> {
    return pruneChainHeadAnchors([analysisId]);
}
