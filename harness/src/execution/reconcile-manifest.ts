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
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { err, ok, ResultAsync, type Result } from "neverthrow";
import PQueue from "p-queue";

import type { AgentSession } from "../auth/types.js";
import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import type { ProvenanceCollector } from "../provenance/collector.js";
import { projectFileHash, unknownVersionHash, type InputRef } from "../provenance/types.js";
import { indexedPathsOf } from "../input-scan/companions.js";
import type { Querier } from "../state/db.js";
import { readDownloadSources, type ProjectFile } from "../state/downloads.js";
import { readItemsBefore, readWrittenItemsBefore } from "../state/items.js";
import type { ResolveWorkspaceRoot } from "../workspace/paths.js";
import type { ProjectView } from "../workspace/project-view.js";
import { openOtherAnalysisFile } from "../workspace/disk-roots.js";
import { toIndexRootFilePath, type BatchOutcome, type FindOutcome, type ReadableFile, type ReadAccess } from "../workspace/read-access.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { classifyWithinRoot, computeSha256, computeSha256File, computeSha256Handle, hasValidContentHash } from "../lib/fs-helpers.js";
import { recordArtifactReconcileDropped, recordLineageInputDropped } from "../lib/metrics.js";
import { errnoOf, type FsError } from "../lib/fs-result.js";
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
    /** What attests a read beyond the own tree: a file of the project, or a file of another analysis. */
    beyond: BeyondReads;
    /**
     * Operational logging seam; omitted falls back to no-op. What this records
     * — which entry or input was dropped, which input could not be hashed — is
     * the sole account of why lineage changed or a step died.
     */
    logger?: Logger;
};

export type BeyondReads = {
    /** The pool of the items and the downloads of the project files. */
    readonly pool: Querier;
    /** The read view of the step, resolved at its start. It bounds the reads that keep their edge. */
    readonly view: ProjectView;
    /** Gives the version that a project file has now, under `session`. */
    readonly readAccess: ReadAccess;
    readonly session: AgentSession;
    /** Gives the tree of another analysis, which the attestation opens a file below. */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** The start of the step on the clock of the file system of the analysis trees, in epoch milliseconds. */
    readonly startedAtFsMs: number;
    /** The most time that the host has to find the read files. After it, the version of each one is unknown. */
    readonly findDeadlineMs?: number;
};

export type ReconcileManifestResult = {
    /** Reconciled manifest — phantoms removed, every entry rehashed from disk. */
    manifest: ArtifactManifestEntry[];
    /** Number of entries dropped because their file was missing. */
    droppedCount: number;
};

type ReconcileOutputsInput = Omit<ReconcileManifestInput, "beyond" | "resourceId">;

function reconcileLogger({ logger, runId, stepId, agentId }: ReconcileOutputsInput): Logger {
    return (logger ?? createNoopLogger()).named("reconcile-manifest").with({ runId, stepId, agentId });
}

export async function reconcileManifestWithDisk(input: ReconcileManifestInput): Promise<ReconcileManifestResult> {
    const { workspaceRoot, resourceId, runId, stepId, agentId, collector } = input;
    const outputs = await reconcileOutputsWithDisk(input);
    await fillInputHashesFromDisk(collector, workspaceRoot, resourceId, runId, stepId, agentId, reconcileLogger(input), input.beyond);
    return outputs;
}

/** The outputs of the manifest alone. It attests no input, thus it reads only the directory of the step. */
export async function reconcileOutputsWithDisk(input: ReconcileOutputsInput): Promise<ReconcileManifestResult> {
    const { workspaceRoot, runId, stepId, agentId, manifest, collector } = input;
    const logger = reconcileLogger(input);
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

    return { manifest: reconciled, droppedCount };
}

/**
 * Content-attest the step's inputs (see the artifact-manifest spec). Mutates the live refs in
 * place — they are shared with the records the registration payload reads.
 *
 * This table is the one description of what happens to each read. Other comments point here.
 * "Drop" removes the edge from the lineage, writes a log record, and continues. "Throw" fails the
 * reconcile.
 *
 * | Read | Outcome |
 * | --- | --- |
 * | `own` source | skip |
 * | Own tree or other analysis: a ref that has a hash and a size | skip |
 * | Own tree: outside the tree, by its path or through a symlink | drop |
 * | Own tree: `ENOENT` at the stat or at the hash | {@link attestStoredReads} |
 * | Own tree: not a regular file, for example a directory | drop |
 * | Own tree: a different fault of the stat, or a fault of the hash | throw, with a log record |
 * | Own tree: a fault of `realpath` that {@link classifyWithinRoot} rethrows | throw, with no log record here |
 * | Own tree: each other | the size of the stat, and the hash of the disk when the ref has none |
 * | Project: an index root outside the read view of the start of the step | drop |
 * | Project: a file whose version now is that of its download | that version, its size, and its source |
 * | Project: a member of a dataset whose item is older than the start of the step | the version and the size of the dataset |
 * | Project: a file whose version now is that of its item from before the start | that version, and its size |
 * | Project: a file with no earlier item, no download, and no version of a read tool, whose version came to its path before the start | that version, and its size |
 * | Project: each other ref that has a hash | skip |
 * | Project: a folder, or a path that the host does not hold and that no item and no download names | drop |
 * | Project: a failed query of the items or the downloads | throw, with a log record |
 * | Project: each other, also when the host does not answer in time | the path, with {@link unknownVersionHash} |
 * | Other analysis: {@link openOtherAnalysisFile} finds no file | {@link attestStoredReads} |
 * | Other analysis: {@link openOtherAnalysisFile} refuses the path | drop |
 * | Other analysis: a fault of the read, or a change time at or after the start of the step | the path, with {@link unknownVersionHash} |
 * | Other analysis: each other | the hash and the size of the disk |
 * | Not on the disk: the host does not hold it, or refuses it | drop |
 * | Not on the disk, own tree: the host does not answer in time | drop |
 * | Not on the disk, own tree: a ref that has a hash | its hash, and the size that the host gives |
 * | Not on the disk: a file with the size and a hash in its item from before the start of the step | that hash, and its size |
 * | Not on the disk, own tree: each other file | the hash and the size of the bytes that the host gives |
 * | Not on the disk, other analysis: a file whose item, or the item of its dataset, is from before the start of the step | the same |
 * | Not on the disk, other analysis: each other file, also when the host does not answer in time | the path, with {@link unknownVersionHash} |
 * | Not on the disk, own tree: a file whose version changes before the read of its bytes | drop |
 * | Not on the disk: a failed query of the items | throw, with a log record |
 *
 * Thus each ref that is left has a hash, except an `own` ref. A ref that comes here with a hash has it from a read tool, which
 * names the bytes that it read. A project ref of a tool has the scheme `version:`.
 *
 * The reasons:
 * - Not on the disk: a host can move the folder of a finished step into a storage, at any time. The port of the host then
 *   gives the file. Only the port says that a file is there: an item stays when a person deletes the file.
 * - Own tree: a missing path, a directory, or a path outside the tree is not drift, and failing the
 *   step over one killed real analyses in the field. The sandbox can legitimately open paths above
 *   its mount. The capture layers report *attempted* opens, not completed ones — the Python audit
 *   hook fires ahead of the open, R's `trace()` at call entry — so a missing path is far likelier a
 *   read that never happened than a file that vanished.
 * - A throw is each other fault of the file system in the own tree, also `ENOTDIR` and `ELOOP`, or a
 *   failed query.
 *
 * The checks and the stats run one ref at a time, in ref order, thus their drops keep that order.
 * The hashes of the own tree run after them, in a queue of {@link INPUT_HASH_WIDTH}, and each one first asks
 * {@link inputHashCache}: a step reads the same inputs as the steps before it. The reads that are not on
 * the disk come last. When more than one read throws, the `realpath` fault comes first, then the query of
 * the project files, then the first stat or hash fault in ref order. A stat fault ends the checks. A fault that a different throw hides has no log record.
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
    const notOnDisk: BeyondRead[] = [];
    const otherAnalysisReads: BeyondRead[] = [];
    let statFailure: { readonly cause: unknown; readonly fields: Record<string, unknown> } | undefined;

    for (const ref of collector.getTrackedInputs()) {
        if (ref.source === "own") continue;

        // The thrown message reaches `failStep` as one opaque string and
        // everything downstream of that is scrubbed, so a log record that names
        // the site and the offending ref HERE is the only one that says which read
        // ended the step — or which edge its lineage lost. The read's `source` in
        // particular says whether the step declared this input at all.
        const attestation = { path: ref.path, source: ref.source, refRunId: ref.runId, refStepId: ref.stepId, refAnalysisId: ref.analysisId };

        if (ref.source === "project") {
            projectReads.push({ ref, attestation });
            continue;
        }
        if (hasValidContentHash(ref.hash) && ref.size !== undefined) continue;
        if (ref.analysisId !== undefined && ref.analysisId !== resourceId) {
            otherAnalysisReads.push({ ref, attestation });
            continue;
        }

        // `ref.path` is the absolute container path `/{resourceId}/...`; strip the
        // mount segment and map the tail onto the host workspace root. `path.join`
        // normalizes any `..`, and the bound confines the read to the analysis tree.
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
        // target that `stat`/`computeSha256File` would follow. An `absent`
        // verdict (a dangling link) falls through to the stat below.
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
                notOnDisk.push({ ref, attestation: { ...attestation, hostPath } });
                continue;
            }
            statFailure = { cause: err, fields: { ...attestation, hostPath, throwSite: "input-stat", ...logger.errorFields(err) } };
            break;
        }
        if (!info.isFile()) {
            // The inotify frame tracks an `ls` / `list.files` of a mount as an open.
            logger.debug("dropping non-file input from lineage", attestation);
            recordLineageInputDropped({ agentId, reason: "directory" });
            collector.dropInput(ref);
            continue;
        }

        // A ref that a read tool hashed from the bytes it read keeps that hash, and takes its size from this stat.
        if (hasValidContentHash(ref.hash)) {
            ref.size = info.size;
            continue;
        }
        toHash.push({ ref, hostPath, info, attestation });
    }

    await attestProjectReads(projectReadsInView(projectReads, beyond.view, collector, agentId, logger), beyond, { runId, stepId }, collector, agentId, logger);
    notOnDisk.push(...(await attestOtherAnalysisReads(otherAnalysisReads, beyond, { runId, stepId }, collector, agentId, logger)));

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
            if (errnoOf(settled.reason) === "ENOENT") {
                notOnDisk.push({ ref, attestation: { ...attestation, hostPath } });
                continue;
            }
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
    await attestStoredReads(notOnDisk, beyond, { runId, stepId }, resourceId, collector, agentId, logger);
}

/** A read that needs more than the disk of the own tree, with the fields of its log records. */
type BeyondRead = { readonly ref: InputRef; readonly attestation: Record<string, unknown> };

const FIND_DEADLINE_MS = 60_000;

/** The host and the step read two clocks, and a storage gives whole seconds. */
const CLOCK_MARGIN_MS = 2_000;

/** Find each path at the host. A host that does not answer in time gives an error, thus it never holds the end of the step. */
async function findInTime(
    { readAccess, session, findDeadlineMs = FIND_DEADLINE_MS }: BeyondReads,
    paths: readonly string[],
): Promise<Result<readonly FindOutcome[], FsError>> {
    if (paths.length === 0) return ok([]);
    const cause = new Error(`the host gave no answer in ${String(findDeadlineMs)} ms`);
    const late: Result<never, FsError> = err({ type: "read_failed", op: "readAccess.findEach", cause });
    const answered = new AbortController();
    try {
        return await Promise.race([readAccess.findEach(session, paths), wait(findDeadlineMs, late, { signal: answered.signal })]);
    } finally {
        answered.abort();
    }
}

type UnknownVersionCause = "changed" | "gone" | "refused" | "unread" | "undated";

/** Keep a read whose bytes no version names, by its path. */
function recordUnknownVersion(
    { ref, attestation }: BeyondRead,
    step: { readonly runId: string; readonly stepId: string },
    logger: Logger,
    why: UnknownVersionCause,
    size?: number,
): void {
    ref.hash = unknownVersionHash(step);
    ref.size = size;
    logger.warn("recording an input whose version nobody knows", { ...attestation, why });
}

/**
 * The project reads whose index root the read view of the start of the step holds. An item outside the view must not
 * give its version to the step. {@link fillInputHashesFromDisk} owns the outcome of each other read.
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
 * Name each read of a project file by a version, and read no byte of the file. An item names the version from before the
 * start of the step, on the clock of the database, and the host names the version now. A version never comes back, thus
 * the step read no other bytes when the two are equal. A download never replaces a file, thus the version of its ledger
 * row does the same for a file that arrived during the step.
 *
 * A listing sees an upload only after some minutes. Thus a file with no item from before the start takes the time of the
 * host in place of the item. That time can be the start of a long upload, which replaced an earlier version during the
 * step. Thus it never counts for a path that had another version.
 *
 * The item of a dataset stands for each of its members that no download gave. The host is not asked about it, because a version of the dataset
 * needs a listing of all its members. {@link fillInputHashesFromDisk} owns the outcome of each other read.
 */
async function attestProjectReads(
    reads: readonly BeyondRead[],
    beyond: BeyondReads,
    step: { readonly runId: string; readonly stepId: string },
    collector: ProvenanceCollector,
    agentId: string,
    logger: Logger,
): Promise<void> {
    const entries = reads.map((read) => {
        // The canonical path is `/project/{indexRootId}/{path in index root}`.
        const [, , indexRootId = "", ...rest] = read.ref.path.split("/");
        const file: ProjectFile = { indexRootId, path: rest.join("/") };
        return { read, file, indexed: indexedPathsOf(file.path).map((path): ProjectFile => ({ indexRootId, path })) };
    });
    const facts = await ResultAsync.combine([
        readItemsBefore(
            beyond.pool,
            entries.flatMap(({ file, indexed }) => [file, ...indexed]),
            step,
        ),
        readDownloadSources(
            beyond.pool,
            entries.map(({ file }) => file),
        ),
    ]);
    if (facts.isErr()) {
        logger.error("cannot attest project inputs — the read of the items failed", { throwSite: "project-items", op: facts.error.op });
        throw new Error("the items of the project inputs could not be read", { cause: facts.error });
    }
    const [items, downloads] = facts.value;
    const keyOf = (file: ProjectFile): string => `${file.indexRootId}/${file.path}`;
    const itemOf = new Map(items.map((item) => [keyOf(item), item]));
    const downloadOf = new Map(downloads.map((download) => [keyOf(download), download]));
    const known = entries.map(({ read, file, indexed }) => {
        // An index has no item of its own when its data file is there: the two are one dataset.
        const ofIndex = indexed.map((path) => itemOf.get(keyOf(path))).find((item) => item?.shape === "indexed");
        return { read, file, item: itemOf.get(keyOf(file)) ?? ofIndex, download: downloadOf.get(keyOf(file)) };
    });

    const asked = known.filter(({ item, download }) => item === undefined || item.shape === "file" || download !== undefined);
    const found = await findInTime(
        beyond,
        asked.map(({ file }) => toIndexRootFilePath(file.indexRootId, file.path)),
    );
    if (found.isErr()) logger.warn("the host gave no version of the project inputs", { op: found.error.op, ...logger.errorFields(found.error.cause) });
    const outcomeOf = new Map<string, FindOutcome>();
    for (const [index, outcome] of (found.isOk() ? found.value : []).entries())
        outcomeOf.set(keyOf(presentAt(asked, index, "the project input of the outcome").file), outcome);

    const notFiles = { absent: 0, directories: 0 };
    for (const { read, file, item, download } of known) {
        const outcome = outcomeOf.get(keyOf(file));
        const there = outcome?.kind === "file" ? outcome.file : undefined;
        const now = there?.version;
        const placed = download !== undefined && download.version === now ? download : undefined;
        // A download names its file and not the dataset of the file, thus the row of the ledger comes first.
        const ofItem = item !== undefined && !item.isChangedSince && (item.shape !== "file" || item.version === now) ? item : undefined;
        const isFirst = item === undefined && download === undefined;
        const cameAt = there === undefined ? NaN : Date.parse(there.changedAt);
        const cameBefore = there !== undefined && cameAt + CLOCK_MARGIN_MS < beyond.startedAtFsMs;
        const hasToolVersion = read.ref.hash.startsWith(projectFileHash(""));
        const dated = isFirst && cameBefore && !hasToolVersion ? { version: there.version, sizeBytes: there.size } : undefined;
        const named = placed ?? ofItem ?? dated;
        if (named !== undefined) {
            read.ref.hash = projectFileHash(named.version);
            read.ref.size = named.sizeBytes;
            if (placed !== undefined) read.ref.download = placed.source;
            continue;
        }
        if (read.ref.hash !== "") continue;
        // The capture also reports an open that failed, and the listing of a folder.
        const isFolder = outcome?.kind === "directory";
        if (isFolder || (outcome?.kind === "not_found" && isFirst)) {
            const site = isFolder ? "project-directory" : "project-absent";
            notFiles[isFolder ? "directories" : "absent"] += 1;
            logger.debug("dropping a project input that is no file", { ...read.attestation, dropSite: site });
            recordLineageInputDropped({ agentId, reason: site });
            collector.dropInput(read.ref);
            continue;
        }
        recordUnknownVersion(read, step, logger, causeOf(outcome, item?.isChangedSince === true, isFirst && Number.isNaN(cameAt)), there?.size);
    }
    if (notFiles.absent + notFiles.directories > 0) logger.warn("dropped the project inputs that are no files", notFiles);
}

/** Why no version names a project read that keeps its path. */
function causeOf(outcome: FindOutcome | undefined, isChangedSince: boolean, isUndated: boolean): UnknownVersionCause {
    if (isChangedSince) return "changed";
    switch (outcome?.kind) {
        case undefined:
            return "unread";
        case "file":
            return isUndated ? "undated" : "changed";
        case "directory":
            return "changed";
        case "not_found":
            return "gone";
        case "out_of_scope":
            return "refused";
        default: {
            const unhandled: never = outcome;
            throw new Error(`unhandled outcome: ${JSON.stringify(unhandled)}`);
        }
    }
}

/**
 * Attest each read of a file of another analysis from the bytes at its canonical path, opened below the tree of that
 * analysis with no block, then the change time of the same descriptor. A change time at or after the start of the step
 * means that no hash names the bytes that the step read. It gives the reads whose file is not on the disk.
 * {@link fillInputHashesFromDisk} owns the outcome of each other read.
 */
async function attestOtherAnalysisReads(
    reads: readonly BeyondRead[],
    beyond: BeyondReads,
    step: { readonly runId: string; readonly stepId: string },
    collector: ProvenanceCollector,
    agentId: string,
    logger: Logger,
): Promise<BeyondRead[]> {
    const notOnDisk: BeyondRead[] = [];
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
        if (outcome.isOk() && outcome.value.kind === "not_found") {
            notOnDisk.push(read);
            continue;
        }
        if (outcome.isErr()) {
            recordUnknownVersion({ ref: read.ref, attestation: { ...read.attestation, fault: outcome.error.type } }, step, logger, "unread");
            continue;
        }
        if (outcome.value.kind !== "ok") {
            logger.warn("dropping an input of another analysis that the step cannot read again", {
                ...read.attestation,
                why: outcome.value.kind,
                dropSite: "other-analysis-unread",
            });
            recordLineageInputDropped({ agentId, reason: "other-analysis-unread" });
            collector.dropInput(read.ref);
            continue;
        }
        const { hash, size, ctimeMs } = outcome.value.value;
        if (ctimeMs >= beyond.startedAtFsMs) {
            recordUnknownVersion(read, step, logger, "changed", size);
            continue;
        }
        read.ref.hash = hash;
        read.ref.size = size;
    }
    return notOnDisk;
}

/**
 * Attest each read whose file is not on the disk: the port of the host finds the file, and its item from before the start
 * of the step gives the hash. A file with no such hash is read through the port. The item of a dataset holds a digest over
 * all members, which is the hash of no file, thus a member is read too. {@link fillInputHashesFromDisk} owns the outcome
 * of each read.
 */
async function attestStoredReads(
    reads: readonly BeyondRead[],
    beyond: BeyondReads,
    step: { readonly runId: string; readonly stepId: string },
    ownId: string,
    collector: ProvenanceCollector,
    agentId: string,
    logger: Logger,
): Promise<void> {
    if (reads.length === 0) return;
    const isOwn = ({ ref }: BeyondRead): boolean => ref.analysisId === undefined || ref.analysisId === ownId;
    const drop = (read: BeyondRead, why: "absent" | "directory" | "unread", cause: Record<string, unknown> = {}): void => {
        collector.dropInput(read.ref);
        if (!isOwn(read)) {
            logger.warn("dropping an input of another analysis that the step cannot read again", {
                ...read.attestation,
                ...cause,
                why,
                dropSite: "other-analysis-unread",
            });
            recordLineageInputDropped({ agentId, reason: "other-analysis-unread" });
        } else if (why === "directory") {
            logger.debug("dropping non-file input from lineage", read.attestation);
            recordLineageInputDropped({ agentId, reason: "directory" });
        } else if (why === "absent") {
            // Warn, not debug: a capture layer named a file this step never
            // consumed, and the count of those is how a reader tells a noisy
            // hook from an artifact that genuinely vanished under the step.
            logger.warn("dropping input not present at reconcile from lineage", { ...read.attestation, dropSite: "input-enoent" });
            recordLineageInputDropped({ agentId, reason: "missing" });
        } else {
            logger.warn("dropping an input that the host does not read", { ...read.attestation, ...cause, dropSite: "input-unread" });
            recordLineageInputDropped({ agentId, reason: "unread" });
        }
    };

    /** The file of another analysis was there, thus its read stays. */
    const lose = (read: BeyondRead, why: UnknownVersionCause, cause: Record<string, unknown> = {}, size?: number): void => {
        if (isOwn(read)) drop(read, "unread", cause);
        else recordUnknownVersion({ ref: read.ref, attestation: { ...read.attestation, ...cause } }, step, logger, why, size);
    };

    const found = await findInTime(
        beyond,
        reads.map(({ ref }) => ref.path),
    );
    if (found.isErr()) {
        const cause = { op: found.error.op, ...logger.errorFields(found.error.cause) };
        for (const read of reads) lose(read, "unread", cause);
        return;
    }
    const there: { readonly read: BeyondRead; readonly file: ReadableFile; readonly analysisId: string }[] = [];
    for (const [index, outcome] of found.value.entries()) {
        const read = presentAt(reads, index, "the read of the outcome");
        switch (outcome.kind) {
            case "file": {
                const { root } = outcome.file.target;
                there.push({ read, file: outcome.file, analysisId: root.kind === "sibling" ? root.analysisId : ownId });
                break;
            }
            case "directory":
                drop(read, "directory");
                break;
            case "not_found":
                drop(read, "absent");
                break;
            case "out_of_scope":
                drop(read, "unread", { refused: true });
                break;
            default: {
                const unhandled: never = outcome;
                throw new Error(`unhandled outcome: ${JSON.stringify(unhandled)}`);
            }
        }
    }

    const items = await readWrittenItemsBefore(
        beyond.pool,
        there.map(({ file, analysisId }) => ({ analysisId, path: file.target.relative })),
        step,
    );
    if (items.isErr()) {
        logger.error("cannot attest stored inputs — the read of the items failed", { throwSite: "written-items", op: items.error.op });
        throw new Error("the items of the stored inputs could not be read", { cause: items.error });
    }
    const itemOf = new Map(items.value.map((item) => [`/${item.analysisId}/${item.path}`, item]));

    const toRead: typeof there = [];
    for (const entry of there) {
        const { read, file } = entry;
        const item = itemOf.get(file.target.canonical);
        const isItem = item !== undefined && item.item === item.path && item.sizeBytes === file.size;
        const isMember = item !== undefined && item.item !== item.path;
        // A read tool of the step gives the hash of the bytes that it read.
        const hash = isOwn(read) && hasValidContentHash(read.ref.hash) ? read.ref.hash : isItem ? item.hash : null;
        if (hash !== null && hasValidContentHash(hash)) attest(read.ref, hash, file.size);
        else if (isOwn(read) || isItem || isMember) toRead.push(entry);
        else lose(read, "undated", {}, file.size);
    }

    const hashes = await hashStoredFiles(
        beyond,
        toRead.map(({ file }) => file),
    );
    for (const [index, outcome] of hashes.entries()) {
        const { read, file } = presentAt(toRead, index, "the read of the hash");
        // Another version came after the checks of the item, thus nothing says that the step read these bytes.
        if (outcome.kind === "ok" && outcome.file.version !== file.version) lose(read, "changed", {}, file.size);
        else if (outcome.kind === "ok") attest(read.ref, outcome.value, file.size);
        else if (outcome.kind === "failed") lose(read, "unread", { op: outcome.error.op, ...logger.errorFields(outcome.error.cause) }, file.size);
        else if (outcome.kind === "changed") lose(read, "changed", {}, file.size);
        else if (!isOwn(read)) lose(read, outcome.kind === "not_found" ? "gone" : "refused", {}, file.size);
        else drop(read, "absent");
    }
}

function attest(ref: InputRef, hash: string, size: number): void {
    ref.hash = hash;
    ref.size = size;
}

/** The most bytes of a stored file that one read holds. A file up to this size is read whole, with others in one call of the host. */
const STORED_WINDOW_BYTES = 8 * 1024 * 1024;

/** The hash of each file, in the order of the files. The port promises one content for a path at a version, thus the cache keeps it. */
async function hashStoredFiles({ readAccess, session }: BeyondReads, files: readonly ReadableFile[]): Promise<BatchOutcome<string>[]> {
    const keyOf = ({ target, version }: ReadableFile): string => JSON.stringify([target.canonical, version]);
    const outcomes = new Map<ReadableFile, BatchOutcome<string>>();
    for (const file of files) {
        const value = inputHashCache.get(keyOf(file));
        if (value !== undefined) outcomes.set(file, { kind: "ok", file, value });
    }
    // `findEach` gives one object for each path, thus two reads of one file share one read of its bytes.
    const unread = [...new Set(files)].filter((file) => !outcomes.has(file));
    const small = unread.filter(({ size }) => size <= STORED_WINDOW_BYTES);
    const large = unread.filter(({ size }) => size > STORED_WINDOW_BYTES);
    // A changed file is found again, and its new version can be longer than the window. Such a file gives no hash of a part.
    const smallHashes = await readAccess.firstBytes(session, small, STORED_WINDOW_BYTES, (bytes, file) =>
        bytes.length === file.size ? computeSha256(bytes) : undefined,
    );
    for (const [index, outcome] of smallHashes.entries()) {
        const file = presentAt(small, index, "the file of the hash");
        if (outcome.kind !== "ok") outcomes.set(file, outcome);
        else outcomes.set(file, outcome.value === undefined ? { kind: "changed" } : { ...outcome, value: outcome.value });
    }
    const largeHashes = await allWithConcurrency(
        large.map((file) => async (): Promise<BatchOutcome<string>> => {
            const read = await readAccess.open(session, file, {}, async ({ file: { size }, bytes }) => {
                const hash = createHash("sha256");
                for (let start = 0; start < size; start += STORED_WINDOW_BYTES) hash.update(await bytes(start, STORED_WINDOW_BYTES));
                return `sha256:${hash.digest("hex")}`;
            });
            return read.match(
                (outcome): BatchOutcome<string> => outcome,
                (error) => ({ kind: "failed", error }),
            );
        }),
        INPUT_HASH_WIDTH,
    );
    for (const [index, outcome] of largeHashes.entries()) outcomes.set(presentAt(large, index, "the file of the hash"), outcome);
    for (const outcome of outcomes.values()) if (outcome.kind === "ok") rememberInputHash(keyOf(outcome.file), outcome.value);
    return files.map((file) => outcomes.get(file) ?? { kind: "not_found" });
}

/** How many input files one reconcile hashes at one time. Each slot streams one file. */
const INPUT_HASH_WIDTH = 4;

/** The most hashes {@link inputHashCache} keeps. One entry is a key and a digest, a few hundred bytes. */
const INPUT_HASH_CACHE_LIMIT = 10_000;

/**
 * The hash of each input file that a reconcile of this process hashed, oldest first. The key of a stored file is its path
 * and its version. The key of a file on the disk holds the host path, the device, the inode, the size, the mtime, and the
 * ctime of the stat: an edit in place changes the mtime or the ctime, and a replacement changes the inode, thus a hit is
 * the same bytes.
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
