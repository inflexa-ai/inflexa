/**
 * Reconcile a step's artifact manifest against the on-disk workspace tree.
 *
 * Runs after the sandbox is destroyed and before any artifact is synced to
 * permanent storage. Two responsibilities:
 *
 *   1. Drop phantom entries — `ProvenanceCollector` records writes but not
 *      deletions, so an agent that writes-then-deletes (or a sandbox-side
 *      `rm`/`mv`) leaves entries pointing at files that no longer exist.
 *      Phantoms are dropped from the manifest and removed from the
 *      collector so the structured registration payload agrees.
 *
 *   2. Hash + size every surviving entry from disk. The exec frame that
 *      `feedExecFrame` folds in reports write paths without a content hash,
 *      and any hash taken at frame time would be racy with respect to what
 *      the file becomes by the time it's registered (long-running scripts
 *      flush after the frame fires; atomic-rename patterns swap content
 *      under a stable byte count). Hashing here makes
 *      `study.artifacts.hash` equal `sha256sum` of the bytes the sync target
 *      will receive at upload time — the equivalence `SyncConfirm` checks.
 */
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import { ResultAsync } from "neverthrow";
import PQueue from "p-queue";

import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import type { ProvenanceCollector } from "../provenance/collector.js";
import type { InputRef } from "../provenance/types.js";
import type { Querier } from "../state/db.js";
import { readDownloadSources } from "../state/downloads.js";
import { readIndexRootFilesStagedBefore, type IndexRootFileKey } from "../state/index-root-files.js";
import type { ResolveWorkspaceRoot } from "../workspace/paths.js";
import type { ProjectView } from "../workspace/project-view.js";
import { openOtherAnalysisFile } from "../workspace/read-access.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { classifyWithinRoot, computeSha256File, computeSha256Handle, hasValidContentHash } from "../lib/fs-helpers.js";
import { recordArtifactReconcileDropped, recordLineageInputDropped } from "../lib/metrics.js";
import { errnoOf } from "../lib/fs-result.js";
import { presentAt } from "../lib/present.js";

export type ReconcileManifestInput = {
    /** Absolute host root of the analysis's workspace tree. */
    workspaceRoot: string;
    /** Analysis (resource) ID. */
    resourceId: string;
    /** Run ID owning this step. */
    runId: string;
    /** Step ID — the writable mount segment for this step's artifacts. */
    stepId: string;
    /** Agent ID — used for metric tagging only. */
    agentId: string;
    /** Draft manifest from `buildManifestFromCollector`. */
    manifest: ArtifactManifestEntry[];
    /** Collector backing the manifest; mutated to reflect drops/rehashes. */
    collector: ProvenanceCollector;
    /** What attests a read beyond the own tree: a staged file of the project, or a file of another analysis. */
    beyond: BeyondReads;
    /**
     * Operational logging seam; omitted falls back to no-op. What this records
     * — which entry or input was dropped, which input could not be hashed — is
     * the sole account of why lineage changed or a step died.
     */
    logger?: Logger;
};

export type BeyondReads = {
    /** The pool of the staging records of the project files. */
    readonly pool: Querier;
    /**
     * The read view of the step, resolved at its start. Each read that the reconcile attests passed the access of the
     * step already, thus the reconcile asks the port for no view, and this view bounds the reads that keep their edge.
     */
    readonly view: ProjectView;
    /** Gives the tree of another analysis, which the attestation opens a file below. */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** The start of the step on the clock of the file system of the analysis trees, in epoch milliseconds. */
    readonly startedAtFsMs: number;
};

export type ReconcileManifestResult = {
    /** Reconciled manifest — phantoms removed, every entry rehashed from disk. */
    manifest: ArtifactManifestEntry[];
    /** Number of entries dropped because their file was missing. */
    droppedCount: number;
};

export async function reconcileManifestWithDisk(input: ReconcileManifestInput): Promise<ReconcileManifestResult> {
    const { workspaceRoot, resourceId, runId, stepId, agentId, manifest, collector } = input;
    const logger = (input.logger ?? createNoopLogger()).named("reconcile-manifest").with({ runId, stepId, agentId });
    const stepRoot = path.join(workspaceRoot, "runs", runId, stepId);

    const reconciled: ArtifactManifestEntry[] = [];
    let droppedCount = 0;

    for (const entry of manifest) {
        const absPath = path.join(stepRoot, entry.path);
        // Bounds check: an entry.path containing `..` segments resolves
        // outside stepRoot (e.g. `../../etc/passwd` → `/etc/passwd`). Without
        // this guard a stat outside the step's writable mount could either
        // ENOENT and silently drop a real artifact, or — worse — succeed
        // against a host file the step never produced.
        if (!absPath.startsWith(stepRoot + path.sep) && absPath !== stepRoot) {
            logger.warn("skipping out-of-bounds entry", { path: entry.path });
            continue;
        }
        // Physical bound: the check above compares path strings, and `entry.path`
        // can name a symlink the step planted — the `stat`/`computeSha256File`
        // below both follow it. A real target outside the analysis tree is not
        // attestable; same verdict as the lexical skip above. An `absent`
        // verdict (a dangling link, a missing file) falls through to the stat,
        // which drops it as a phantom. The sandbox is destroyed before
        // reconcile runs, so the tree is quiescent and a checked link cannot be
        // swapped under the hash.
        if ((await classifyWithinRoot(workspaceRoot, absPath)) === "escaped") {
            logger.warn("skipping symlink-escape entry", { path: entry.path });
            continue;
        }
        let info;
        try {
            info = await stat(absPath);
        } catch (err) {
            if (errnoOf(err) === "ENOENT") {
                logger.debug("dropping phantom entry", { path: entry.path });
                collector.removeRecord(entry.path);
                droppedCount++;
                recordArtifactReconcileDropped({ agentId });
                continue;
            }
            throw err;
        }

        // Drop directories — they can slip in via tracer frames that don't
        // distinguish file vs directory writes (e.g. `mkdir`). `computeSha256File`
        // uses `createReadStream`, which throws `EISDIR` on directories and would
        // fail the whole step's reconciliation.
        if (!info.isFile()) {
            logger.debug("dropping non-file entry", { path: entry.path });
            collector.removeRecord(entry.path);
            droppedCount++;
            recordArtifactReconcileDropped({ agentId });
            continue;
        }

        // The registration payload reads output hashes from `entries` (this
        // returned manifest), not from the collector — the managed registration
        // adapter builds the structured payload from it. So we
        // don't need to mirror the rehash back into the collector; the
        // collector's outputHash for an output path goes unread after this.
        const hash = await computeSha256File(absPath);
        collector.keepUnchangedFileToolWrite(entry.path, hash);
        reconciled.push({ ...entry, hash, size: info.size });
    }

    await fillInputHashesFromDisk(collector, workspaceRoot, resourceId, runId, stepId, agentId, logger, input.beyond);

    return { manifest: reconciled, droppedCount };
}

/**
 * Content-attest the step's inputs (see the artifact-manifest spec). The path-only provenance frame
 * gives every input ref an empty hash; inputs are immutable for the step (the
 * analysis tree is mounted read-only, the step writes only under its own
 * `runs/{runId}/{stepId}`), so a hash from disk now equals the bytes the script
 * read. Mutates the live refs in place — they are shared with the records the
 * registration payload reads.
 *
 * `artifacts`-source reads are the step's OWN files (mutating, dropped by the
 * registration translator), so they are not attested and not hashed here.
 *
 * The invariant is that no hashless edge is ever registered; a ref that cannot
 * be hashed is therefore dropped from lineage, whatever put it out of reach:
 * a read resolving to a directory (an `ls` of a mount), one resolving OUTSIDE
 * the analysis tree (the sandbox can legitimately open paths above its mount —
 * `/{resourceId}/..` is the container root), and one naming a path that is not
 * there at all. None of the three is drift, and failing the step over any of
 * them killed real analyses in the field.
 *
 * A missing path in particular is far likelier to be a read that never happened
 * than an artifact that vanished: the capture layers report *attempted* opens,
 * not completed ones — the Python audit hook fires ahead of the open, R's
 * `trace()` at call entry — so every failed open is reported exactly like a
 * successful one. Nothing was consumed, so there is no edge to attest.
 *
 * Fail-fast is retained for a `stat` that fails any OTHER way: the file is there
 * and cannot be read, which says something is wrong with the tree itself.
 *
 * The checks and the stats run one ref at a time, in ref order, thus the drops keep that
 * order. The hashes run after them in a queue of {@link INPUT_HASH_WIDTH}, and each one
 * first asks {@link inputHashCache}: a step reads the same inputs as the steps before it.
 * The first failure in ref order is the one thrown: a hash failure, or the stat failure
 * that ended the checks. Each ref that gets a hash also gets the size of its stat.
 */
async function fillInputHashesFromDisk(
    collector: ProvenanceCollector,
    workspaceRoot: string,
    resourceId: string,
    runId: string,
    stepId: string,
    agentId: string,
    logger: Logger,
    beyond: BeyondReads,
): Promise<void> {
    const resourceRoot = path.resolve(workspaceRoot);
    const toHash: { readonly ref: InputRef; readonly hostPath: string; readonly info: Stats; readonly attestation: Record<string, unknown> }[] = [];
    const projectReads: BeyondRead[] = [];
    const otherAnalysisReads: BeyondRead[] = [];
    let statFailure: { readonly cause: unknown; readonly fields: Record<string, unknown> } | undefined;

    for (const ref of collector.getTrackedInputs()) {
        if (ref.source === "own") continue;
        if (hasValidContentHash(ref.hash) && ref.size !== undefined) continue;

        // Every drop is logged as it happens, and the one remaining throw is
        // logged before it is raised. The thrown message reaches `failStep` as one
        // opaque string and everything downstream of that is scrubbed, so naming
        // the site and the offending ref HERE is the only account of why a step
        // died — or of which edge its lineage lost. The read's `source` in
        // particular says whether the step declared this input at all.
        const attestation = { path: ref.path, source: ref.source, refRunId: ref.runId, refStepId: ref.stepId, refAnalysisId: ref.analysisId };

        if (ref.source === "project") {
            projectReads.push({ ref, attestation });
            continue;
        }
        if (ref.analysisId !== undefined && ref.analysisId !== resourceId) {
            otherAnalysisReads.push({ ref, attestation });
            continue;
        }

        // `ref.path` is the absolute container path `/{resourceId}/...`; strip the
        // mount segment and map the tail onto the host workspace root. `path.join`
        // normalizes any `..`, and the bound confines the read to the analysis tree.
        // An out-of-tree resolution is dropped, not thrown: it is not an attestable
        // lineage edge, but it is also not drift — mirrors the out-of-bounds output
        // skip in `reconcileManifestWithDisk` and the directory drop below.
        const containerPrefix = `/${resourceId}`;
        if (ref.path !== containerPrefix && !ref.path.startsWith(containerPrefix + "/")) {
            logger.warn("dropping out-of-tree input from lineage", { ...attestation, boundSite: "container-prefix" });
            recordLineageInputDropped({ agentId, reason: "container-prefix" });
            collector.dropInput(ref);
            continue;
        }
        const hostPath = path.join(resourceRoot, ref.path.slice(containerPrefix.length + 1));
        if (hostPath !== resourceRoot && !hostPath.startsWith(resourceRoot + path.sep)) {
            logger.warn("dropping out-of-tree input from lineage", { ...attestation, hostPath, boundSite: "workspace-root" });
            recordLineageInputDropped({ agentId, reason: "workspace-root" });
            collector.dropInput(ref);
            continue;
        }
        // Physical bound: the two checks above compare path strings, and a
        // symlink at `hostPath` turns an in-tree string into an out-of-tree
        // target that `stat`/`computeSha256File` would follow. An escaping
        // target is not an attestable edge — drop it from lineage exactly like
        // the lexical out-of-tree reads above; it is not drift. An `absent`
        // verdict (a dangling link) falls through to the ENOENT drop below.
        if ((await classifyWithinRoot(resourceRoot, hostPath)) === "escaped") {
            logger.warn("dropping out-of-tree input from lineage", { ...attestation, hostPath, boundSite: "realpath" });
            recordLineageInputDropped({ agentId, reason: "symlink-escape" });
            collector.dropInput(ref);
            continue;
        }

        let info;
        try {
            info = await stat(hostPath);
        } catch (err) {
            if (errnoOf(err) === "ENOENT") {
                // Warn, not debug: a capture layer named a file this step never
                // consumed, and the count of those is how a reader tells a noisy
                // hook from an artifact that genuinely vanished under the step.
                logger.warn("dropping input not present at reconcile from lineage", { ...attestation, hostPath, dropSite: "input-enoent" });
                recordLineageInputDropped({ agentId, reason: "missing" });
                collector.dropInput(ref);
                continue;
            }
            statFailure = { cause: err, fields: { ...attestation, hostPath, throwSite: "input-stat", ...logger.errorFields(err) } };
            break;
        }
        if (!info.isFile()) {
            // A directory read (e.g. `ls` / `list.files` of a mount) is tracked by
            // the inotify frame but is not a content-attestable file artifact. Drop
            // it from lineage rather than failing the step — mirrors the output-side
            // non-file drop above. A genuinely missing FILE (ENOENT) still fails fast
            // as drift; a directory is not drift.
            logger.debug("dropping non-file input from lineage", attestation);
            recordLineageInputDropped({ agentId, reason: "directory" });
            collector.dropInput(ref);
            continue;
        }

        // A registration refuses an input with a hash and no size. A ref that a read tool hashed from the bytes it
        // read keeps that hash, and takes its size from this stat.
        if (hasValidContentHash(ref.hash)) {
            ref.size = info.size;
            continue;
        }
        toHash.push({ ref, hostPath, info, attestation });
    }

    await attestProjectReads(
        projectReadsInView(projectReads, beyond.view, collector, agentId, logger),
        beyond.pool,
        { runId, stepId },
        collector,
        agentId,
        logger,
    );
    await attestOtherAnalysisReads(otherAnalysisReads, beyond, collector, agentId, logger);

    const queue = new PQueue({ concurrency: INPUT_HASH_WIDTH });
    // Two refs to one file in this step share one read.
    const inFlight = new Map<string, Promise<string>>();
    const hashes = await Promise.allSettled(
        toHash.map(({ hostPath, info }) => {
            const key = inputHashKey(hostPath, info);
            const cached = inputHashCache.get(key);
            if (cached !== undefined) return Promise.resolve(cached);
            const pending =
                inFlight.get(key) ??
                queue.add(async () => {
                    const hash = await computeSha256File(hostPath);
                    rememberInputHash(key, hash);
                    return hash;
                });
            inFlight.set(key, pending);
            return pending;
        }),
    );
    for (const [index, settled] of hashes.entries()) {
        const { ref, info, hostPath, attestation } = presentAt(toHash, index, "the input that was hashed");
        if (settled.status === "rejected") {
            logger.error("cannot attest input — hash failed", { ...attestation, hostPath, throwSite: "input-hash", ...logger.errorFields(settled.reason) });
            throw settled.reason;
        }
        ref.hash = settled.value;
        ref.size = info.size;
    }
    if (statFailure !== undefined) {
        logger.error("cannot attest input — stat failed", statFailure.fields);
        throw statFailure.cause;
    }
}

/** A read beyond the own tree, with the fields of its log records. */
type BeyondRead = { readonly ref: InputRef; readonly attestation: Record<string, unknown> };

/**
 * The project reads whose source the read view of the start of the step holds. A record of a source outside the view
 * must not give its hash to the step, thus each other read loses its edge with a warning.
 */
function projectReadsInView(reads: readonly BeyondRead[], view: ProjectView, collector: ProvenanceCollector, agentId: string, logger: Logger): BeyondRead[] {
    const held = new Set(view.project.indexRoots.map((indexRoot) => indexRoot.indexRootId));
    return reads.filter((read) => {
        // The canonical path is `/project/{indexRootId}/{path in index root}`.
        if (held.has(read.ref.path.split("/")[2] ?? "")) return true;
        logger.warn("dropping a project input outside the read view of the step", { ...read.attestation, dropSite: "project-out-of-view" });
        recordLineageInputDropped({ agentId, reason: "project-out-of-view" });
        collector.dropInput(read.ref);
        return false;
    });
}

/**
 * Attest each read of a project file with the staging record of its path, and read no byte of the file. A record
 * names the bytes at its path only when it has a hash and it was staged before the start of the step, on the clock of
 * the database. A file that the download ledger names with the hash of its record also has an edge when it was staged
 * during the step, because a download never replaces a file, thus the step read no other bytes at that path. Each other
 * read loses its edge with a warning: no record, a staging in flight, or a staging during the step. A failed query of
 * the records or the ledger fails the reconcile, the same as a failed stat of an input of the own tree.
 */
async function attestProjectReads(
    reads: readonly BeyondRead[],
    pool: Querier,
    step: { readonly runId: string; readonly stepId: string },
    collector: ProvenanceCollector,
    agentId: string,
    logger: Logger,
): Promise<void> {
    const entries = reads.map((read) => {
        // The canonical path is `/project/{indexRootId}/{path in index root}`.
        const [, , indexRootId = "", ...rest] = read.ref.path.split("/");
        return { read, file: { indexRootId, path: rest.join("/") } };
    });
    const files = entries.map((entry) => entry.file);
    const facts = await ResultAsync.combine([readIndexRootFilesStagedBefore(pool, files, step), readDownloadSources(pool, files)]);
    if (facts.isErr()) {
        logger.error("cannot attest project inputs — the read of the staging records failed", { throwSite: "project-records", op: facts.error.op });
        throw new Error("the staging records of the project inputs could not be read", { cause: facts.error });
    }
    const [records, downloads] = facts.value;
    const keyOf = (file: IndexRootFileKey): string => `${file.indexRootId}/${file.path}`;
    const recordOf = new Map(records.map((record) => [keyOf(record), record]));
    const downloadOf = new Map(downloads.map((download) => [keyOf(download), download]));
    for (const { read, file } of entries) {
        const download = downloadOf.get(keyOf(file));
        const record = recordOf.get(keyOf(file)) ?? download;
        if (record === undefined) {
            logger.warn("dropping a project input with no staging record from before the step", { ...read.attestation, dropSite: "project-record" });
            recordLineageInputDropped({ agentId, reason: "project-record" });
            collector.dropInput(read.ref);
            continue;
        }
        read.ref.hash = `sha256:${record.sha256}`;
        read.ref.size = record.sizeBytes;
        if (download?.sha256 === record.sha256) read.ref.download = download.source;
    }
}

/**
 * Attest each read of a file of another analysis from the bytes at its canonical path, opened below the tree of that
 * analysis with no block, then the change time of the same descriptor. A change time at or after the start of the step
 * means that no hash names the bytes that the step read. Such a read, a file that is gone or not regular, and a path that
 * the view of the start of the step does not hold lose their edge with a warning, and the step does not fail.
 */
async function attestOtherAnalysisReads(
    reads: readonly BeyondRead[],
    beyond: BeyondReads,
    collector: ProvenanceCollector,
    agentId: string,
    logger: Logger,
): Promise<void> {
    const queue = new PQueue({ concurrency: INPUT_HASH_WIDTH });
    const opened = await Promise.all(
        reads.map((read) =>
            queue.add(async () =>
                openOtherAnalysisFile(beyond.resolveWorkspaceRoot, beyond.view, read.ref.path, async ({ handle }) => {
                    const hash = await computeSha256Handle(handle);
                    const after = await handle.stat();
                    return { hash, size: after.size, ctimeMs: after.ctimeMs };
                }),
            ),
        ),
    );
    for (const [index, outcome] of opened.entries()) {
        const read = presentAt(reads, index, "the read of another analysis");
        if (outcome.isErr() || outcome.value.kind !== "ok") {
            const why = outcome.isErr() ? outcome.error.type : outcome.value.kind;
            logger.warn("dropping an input of another analysis that the step cannot read again", {
                ...read.attestation,
                why,
                dropSite: "other-analysis-unread",
            });
            recordLineageInputDropped({ agentId, reason: "other-analysis-unread" });
            collector.dropInput(read.ref);
            continue;
        }
        const { hash, size, ctimeMs } = outcome.value.value;
        if (ctimeMs >= beyond.startedAtFsMs) {
            logger.warn("dropping an input of another analysis that changed after the start of the step", {
                ...read.attestation,
                dropSite: "other-analysis-changed",
            });
            recordLineageInputDropped({ agentId, reason: "other-analysis-changed" });
            collector.dropInput(read.ref);
            continue;
        }
        read.ref.hash = hash;
        read.ref.size = size;
    }
}

/** How many input files one reconcile hashes at one time. Each slot streams one file. */
const INPUT_HASH_WIDTH = 4;

/** The most hashes {@link inputHashCache} keeps. One entry is a key and a digest, a few hundred bytes. */
const INPUT_HASH_CACHE_LIMIT = 10_000;

/**
 * The hash of each input file that a reconcile of this process hashed, oldest first. The key holds the
 * host path, the device, the inode, the size, the mtime, and the ctime of the stat: an edit in place
 * changes the mtime or the ctime, and a replacement changes the inode, thus a hit is the same bytes.
 */
const inputHashCache = new Map<string, string>();

function inputHashKey(hostPath: string, info: Stats): string {
    return JSON.stringify([hostPath, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]);
}

function rememberInputHash(key: string, hash: string): void {
    inputHashCache.delete(key);
    inputHashCache.set(key, hash);
    if (inputHashCache.size > INPUT_HASH_CACHE_LIMIT) {
        const oldest = inputHashCache.keys().next();
        if (oldest.done !== true) inputHashCache.delete(oldest.value);
    }
}

/** Test hook: forget each cached input hash. */
export function __clearInputHashCacheForTest(): void {
    inputHashCache.clear();
}
