/**
 * The hashes of a step, at its registration: the bytes of each result, and the version of each file that the step read.
 *
 * The hash of a result comes from its bytes now, and not from the frame of a command: a program writes after its frame, and
 * a rename changes the bytes behind an equal size. Thus it is the hash of the bytes that the host stores.
 */
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import { err, ok, type Result } from "neverthrow";
import PQueue from "p-queue";

import type { AgentSession } from "../auth/types.js";
import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import type { ProvenanceCollector } from "../provenance/collector.js";
import { projectFileHash, unknownVersionHash, type InputRef } from "../provenance/types.js";
import type { Querier } from "../state/db.js";
import { readDownloadSources, type DownloadedFile } from "../state/downloads.js";
import { readHashesOfStored } from "../state/outputs.js";
import { openBelow } from "../workspace/confined-open.js";
import { isPrivate, runStepDir } from "../workspace/paths.js";
import type { ProjectView } from "../workspace/project-view.js";
import { below, parseReadPath, toIndexRootFilePath, type BatchOutcome, type ReadableFile, type ReadAccess } from "../workspace/read-access.js";
import { passGate, type GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { allWithConcurrency, sleep } from "../lib/async-utils.js";
import { classifyWithinRoot, computeSha256, computeSha256File, computeSha256Handle, hasValidContentHash } from "../lib/fs-helpers.js";
import { recordArtifactReconcileDropped, recordLineageInputDropped } from "../lib/metrics.js";
import { errnoOf } from "../lib/fs-result.js";
import { presentAt } from "../lib/present.js";
import type { ArtifactRegistry, StepResults, VersionOfFile } from "./artifact-registry.js";

type StepRef = { readonly resourceId: string; readonly runId: string; readonly stepId: string };

export type HashedResults = {
    /** The results whose bytes were read, each with its hash. */
    readonly manifest: ArtifactManifestEntry[];
    /** The results that could not be read. The paths are relative to the analysis. */
    readonly notStored: StepResults["notStored"];
};

/** Hash the bytes of each result of a step. A result that is gone, or that cannot be read, costs only itself. */
export async function hashResults({
    stepDir,
    results,
    collector,
    agentId,
    ...input
}: {
    /** The folder of the step on the host. Each path is below it. */
    readonly stepDir: string;
    readonly results: readonly ArtifactManifestEntry[];
    readonly collector: ProvenanceCollector;
    readonly agentId: string;
    readonly logger: Logger;
}): Promise<HashedResults> {
    const logger = input.logger.named("hash-results").with({ agentId });
    const opened = await allWithConcurrency(
        results.map(
            ({ path, target }) =>
                () =>
                    openBelow(stepDir, target ?? path, "file", async ({ handle, stats }) => ({ hash: await computeSha256Handle(handle), size: stats.size })),
        ),
        INPUT_HASH_WIDTH,
    );
    const manifest: ArtifactManifestEntry[] = [];
    const notStored: { readonly path: string; readonly error: string }[] = [];
    for (const [index, outcome] of opened.entries()) {
        const entry = presentAt(results, index, "the result that was read");
        if (outcome.isErr()) {
            logger.warn("a result of the step cannot be read", { path: entry.path, op: outcome.error.op, ...logger.errorFields(outcome.error.cause) });
            notStored.push({ path: `${runStepDir(entry.runId, entry.stepId)}/${entry.path}`, error: "The file cannot be read." });
            continue;
        }
        if (outcome.value.kind !== "ok") {
            if (outcome.value.kind === "out_of_scope") logger.warn("dropping a result that leads out of the folder of the step", { path: entry.path });
            else logger.debug("dropping a result that is gone", { path: entry.path });
            collector.removeRecord(entry.path);
            recordArtifactReconcileDropped({ agentId });
            continue;
        }
        collector.keepUnchangedFileToolWrite(entry.path, outcome.value.value.hash);
        manifest.push({ ...entry, ...outcome.value.value });
    }
    return { manifest, notStored };
}

export type AttestInputsDeps = {
    /** The pool of the items and the downloads. */
    readonly pool: Querier;
    /** Gives the version of each read beyond the disk of the own tree. */
    readonly registry: Pick<ArtifactRegistry, "versionsRead">;
    /** Reads the bytes of a file of an analysis whose hash no item holds. */
    readonly readAccess: ReadAccess;
};

export type AttestInputsArgs = {
    /** The root of the own tree on the host. */
    readonly workspaceRoot: string;
    readonly step: StepRef;
    readonly agentId: string;
    readonly session: AgentSession;
    /** The read view of the step, resolved at its start. It bounds the reads that keep their edge. */
    readonly view: ProjectView;
    /** The start of the step on the clock of the file system of the analysis trees, in epoch milliseconds. */
    readonly startedAtFsMs: number;
    /** Its inputs change in place. */
    readonly collector: ProvenanceCollector;
    readonly logger: Logger;
};

type Beyond = AttestInputsDeps & Omit<AttestInputsArgs, "workspaceRoot"> & { readonly ownId: string };

/**
 * Give each input of a step the hash of the bytes that the step read (artifact-manifest spec). It changes the live refs in
 * place: they are shared with the records that the registration reads. A refusal of the registry gives an `err`, and the
 * caller can run this again.
 *
 * This table is the one description of what happens to each read. Other comments point here.
 * "Drop" removes the edge from the lineage with a log record.
 *
 * | Read | Outcome |
 * | --- | --- |
 * | `own` source | skip |
 * | Own tree: a ref that has a hash and a size | skip |
 * | Own tree: outside the tree, by its path or through a symlink | drop |
 * | Own tree: not a regular file, for example a directory | drop |
 * | Own tree: on the disk | the size of the stat, and the hash of the disk when the ref has none |
 * | Own tree: a fault of the disk other than `ENOENT` | throw, with a log record |
 * | Beyond: outside the read view of the start of the step | drop |
 * | Beyond: a ref that has a hash | that hash |
 * | Beyond: `absent`, and no read tool read it | drop |
 * | Beyond, a file of the project: `version` | that version |
 * | Beyond, a file of an analysis: `version` | the hash of the item with that stored version, else the hash of the bytes at that version |
 * | Beyond: `unknown`, for a file that a download placed and that did not change since | the version of the download |
 * | Beyond: each other | {@link unknownVersionHash} |
 *
 * "Beyond" is a file of the project, a file of another analysis, and a file of the own tree that the disk does not hold,
 * because a host can move the folder of a finished step into a storage at any time. {@link ArtifactRegistry.versionsRead}
 * answers for them.
 *
 * Thus each ref that is left has a hash, except an `own` ref. A ref that comes here with a hash has it from a read tool.
 *
 * A missing path or a path outside the tree is not drift: the capture layers report opens that they see before the open
 * runs, thus also those that failed.
 *
 * The checks and the stats run one ref at a time, in ref order, thus their drops keep that order. The hashes of the own
 * tree run after them, in a queue of {@link INPUT_HASH_WIDTH}, and each one first asks {@link inputHashCache}: a step reads
 * the same inputs as the steps before it.
 */
export async function attestInputs(
    deps: AttestInputsDeps,
    { workspaceRoot, step, agentId, session, view, startedAtFsMs, collector, ...args }: AttestInputsArgs,
): Promise<Result<void, GateRefusal>> {
    const { resourceId, runId, stepId } = step;
    const logger = args.logger.named("attest-inputs").with({ runId, stepId, agentId });
    const beyond: BeyondRead[] = [];
    const resourceRoot = path.resolve(workspaceRoot);
    const toHash: { readonly ref: InputRef; readonly hostPath: string; readonly info: Stats; readonly attestation: Record<string, unknown> }[] = [];
    let statFailure: { readonly cause: unknown; readonly fields: Record<string, unknown> } | undefined;

    for (const ref of collector.getTrackedInputs()) {
        if (ref.source === "own") continue;

        // The thrown message reaches `failStep` as one opaque string and
        // everything downstream of that is scrubbed, so a log record that names
        // the site and the offending ref HERE is the only one that says which read
        // ended the step — or which edge its lineage lost. The read's `source` in
        // particular says whether the step declared this input at all.
        const attestation = { path: ref.path, source: ref.source, refRunId: ref.runId, refStepId: ref.stepId, refAnalysisId: ref.analysisId };

        if (ref.source === "project" || (ref.analysisId !== undefined && ref.analysisId !== resourceId)) {
            beyond.push({ ref, attestation });
            continue;
        }
        if (hasValidContentHash(ref.hash) && ref.size !== undefined) continue;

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
        let within: Awaited<ReturnType<typeof classifyWithinRoot>>;
        try {
            within = await retryStaleHandle(() => classifyWithinRoot(resourceRoot, hostPath));
        } catch (err) {
            if (errnoOf(err) !== "ESTALE") throw err;
            statFailure = {
                cause: new Error(`the input ${ref.path} could not be read again after a stale network file handle`, { cause: err }),
                fields: { ...attestation, hostPath, throwSite: "input-realpath", ...logger.errorFields(err) },
            };
            break;
        }
        if (within === "escaped") {
            logger.warn("dropping out-of-tree input from lineage", { ...attestation, hostPath, boundSite: "realpath" });
            recordLineageInputDropped({ agentId, reason: "symlink-escape" });
            collector.dropInput(ref);
            continue;
        }

        let info;
        try {
            info = await retryStaleHandle(() => stat(hostPath));
        } catch (err) {
            if (errnoOf(err) === "ENOENT") {
                beyond.push({ ref, attestation: { ...attestation, hostPath } });
                continue;
            }
            const cause =
                errnoOf(err) === "ESTALE" ? new Error(`the input ${ref.path} could not be read again after a stale network file handle`, { cause: err }) : err;
            statFailure = { cause, fields: { ...attestation, hostPath, throwSite: "input-stat", ...logger.errorFields(err) } };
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
                    const hash = await retryStaleHandle(() => computeSha256File(hostPath));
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
                beyond.push({ ref, attestation: { ...attestation, hostPath } });
                continue;
            }
            const cause: unknown =
                errnoOf(settled.reason) === "ESTALE"
                    ? new Error(`the input ${ref.path} could not be read again after a stale network file handle`, { cause: settled.reason })
                    : settled.reason;
            logger.error("cannot attest input — hash failed", { ...attestation, hostPath, throwSite: "input-hash", ...logger.errorFields(settled.reason) });
            throw cause;
        }
        ref.hash = settled.value;
        ref.size = info.size;
    }
    if (statFailure !== undefined) {
        logger.error("cannot attest input — stat failed", statFailure.fields);
        throw statFailure.cause;
    }
    return attestBeyondReads(beyond, { ...deps, ownId: resourceId, step, agentId, session, view, startedAtFsMs, collector, logger });
}

/** A read that the registry answers, with the fields of its log records. */
type BeyondRead = { readonly ref: InputRef; readonly attestation: Record<string, unknown> };

/** Keep a read whose bytes no version names, by its path. */
function recordUnknownVersion({ ref, attestation }: BeyondRead, step: StepRef, logger: Logger, why: string, size?: number): void {
    ref.hash = unknownVersionHash(step);
    ref.size = size;
    logger.warn("recording an input whose version nobody knows", { ...attestation, why });
}

/** The reads that the view of the start of the step holds. */
function readsInView(reads: readonly BeyondRead[], { ownId, view, collector, agentId, logger }: Beyond): BeyondRead[] {
    const indexRoots = new Set(view.project.indexRoots.map((indexRoot) => indexRoot.indexRootId));
    const analyses = new Set([ownId, ...view.siblings.map((sibling) => sibling.analysisId)]);
    // The capture runs beside the code of the step, thus its path is not trusted: only a canonical one names its root.
    const isInView = (path: string): boolean => {
        const parsed = parseReadPath(path);
        const isRootInView = (parsed.kind === "index_root" && indexRoots.has(parsed.indexRootId)) || (parsed.kind === "tree" && analyses.has(parsed.id));
        return isRootInView && below(parsed.rest) === parsed.rest && !isPrivate(parsed.rest);
    };
    return reads.filter(({ ref, attestation }) => {
        if (isInView(ref.path)) return true;
        const site = ref.source === "project" ? "project-out-of-view" : "other-analysis-out-of-view";
        logger.warn("dropping an input outside the read view of the step", { ...attestation, dropSite: site });
        recordLineageInputDropped({ agentId, reason: site });
        collector.dropInput(ref);
        return false;
    });
}

/**
 * Name each read by the version that the registry gives. {@link attestInputs} owns the outcome of each read. A hash that a
 * read tool gave stays: the tool read the version of its time, which can be newer than the one that the sandbox saw.
 */
async function attestBeyondReads(reads: readonly BeyondRead[], beyond: Beyond): Promise<Result<void, GateRefusal>> {
    const { registry, session, step, startedAtFsMs, collector, agentId, logger } = beyond;
    const inView = readsInView(reads, beyond);
    if (inView.length === 0) return ok(undefined);
    const paths = inView.map(({ ref }) => ref.path);
    const asked = await passGate("ArtifactRegistry.versionsRead", registry.versionsRead({ ...step, startedAtFsMs }, paths, session));
    if (asked.isErr()) return err(asked.error);
    const answers = asked.value;
    if (answers.length !== paths.length) throw new Error(`the registry gave ${answers.length} versions for ${paths.length} paths`);

    const downloads = await downloadsOf(inView, beyond);
    const ofAnalyses: AnalysisRead[] = [];
    let absent = 0;
    for (const [index, read] of inView.entries()) {
        const { ref } = read;
        const answer = presentAt(answers, index, "the version of the read");
        const download = downloads.get(ref.path);
        const isNamed = ref.hash !== "";
        if (answer.kind === "absent" && !isNamed && !collector.isToolRead(ref)) {
            // The capture also reports an open that failed, and the listing of a folder.
            // A project file can be absent for many paths of one command. A missing file of an analysis can be a lost result.
            if (ref.source === "project") {
                absent += 1;
                logger.debug("dropping a project input that is no file", { ...read.attestation, dropSite: "project-absent" });
            } else {
                logger.warn("dropping an input that is not present from lineage", { ...read.attestation, dropSite: "input-enoent" });
            }
            recordLineageInputDropped({ agentId, reason: "missing" });
            collector.dropInput(ref);
            continue;
        }
        const now = answer.kind === "unknown" ? answer.now : undefined;
        // A download never replaces a file, thus the step read no other bytes at its path.
        const downloaded = download !== undefined && download.version === now?.version ? now : undefined;
        const version = answer.kind === "version" ? answer : downloaded;
        if (isNamed) {
            if (version !== undefined && ref.hash === projectFileHash(version.version)) ref.size = version.size;
        } else if (version === undefined) recordUnknownVersion(read, step, logger, answer.kind, now?.size);
        else if (ref.source === "project") attest(ref, projectFileHash(version.version), version.size);
        else ofAnalyses.push({ ...read, version: version.version, size: version.size });
        if (download !== undefined && ref.hash === projectFileHash(download.version)) ref.download = download.source;
    }
    if (absent > 0) logger.warn("dropped the project inputs that are no files", { absent });
    await attestAnalysisReads(ofAnalyses, beyond);
    return ok(undefined);
}

/** The row of the download ledger of each read of a project file, by the path of the read. */
async function downloadsOf(reads: readonly BeyondRead[], { pool, logger }: Beyond): Promise<ReadonlyMap<string, DownloadedFile>> {
    const files = reads.flatMap(({ ref }) => {
        if (ref.source !== "project") return [];
        const [, , indexRootId = "", ...rest] = ref.path.split("/");
        return [{ indexRootId, path: rest.join("/") }];
    });
    const rows = await readDownloadSources(pool, files);
    if (rows.isErr()) {
        logger.error("cannot attest project inputs — the read of the downloads failed", { throwSite: "downloads", op: rows.error.op });
        throw new Error("the downloads of the project inputs could not be read", { cause: rows.error });
    }
    return new Map(rows.value.map((row) => [toIndexRootFilePath(row.indexRootId, row.path), row]));
}

/** A read of a file of an analysis at one version. The lineage names such a file by the hash of its bytes. */
type AnalysisRead = BeyondRead & VersionOfFile;

async function attestAnalysisReads(reads: readonly AnalysisRead[], { pool, readAccess, session, step, logger }: Beyond): Promise<void> {
    if (reads.length === 0) return;
    const files = reads.map(({ ref, version }) => {
        const [, analysisId = "", ...rest] = ref.path.split("/");
        return { analysisId, path: rest.join("/"), version };
    });
    const stored = await readHashesOfStored(pool, files);
    if (stored.isErr()) {
        logger.error("cannot attest stored inputs — the read of the items failed", { throwSite: "stored-items", op: stored.error.op });
        throw new Error("the items of the stored inputs could not be read", { cause: stored.error });
    }
    const hashOf = new Map(stored.value.map(({ analysisId, path, hash }) => [`/${analysisId}/${path}`, hash]));
    const unhashed: AnalysisRead[] = [];
    for (const read of reads) {
        const hash = hashOf.get(read.ref.path);
        if (hash === undefined) unhashed.push(read);
        else attest(read.ref, hash, read.size);
    }

    const found = await readAccess.findEach(
        session,
        unhashed.map(({ ref }) => ref.path),
    );
    if (found.isErr()) {
        for (const read of unhashed)
            recordUnknownVersion({ ...read, attestation: { ...read.attestation, op: found.error.op } }, step, logger, "unread", read.size);
        return;
    }
    const toRead: { readonly read: AnalysisRead; readonly file: ReadableFile }[] = [];
    for (const [index, read] of unhashed.entries()) {
        const outcome = presentAt(found.value, index, "the file of the read");
        if (outcome.kind === "file" && outcome.file.version === read.version) toRead.push({ read, file: outcome.file });
        else recordUnknownVersion(read, step, logger, "changed", read.size);
    }
    const hashes = await hashFiles(
        { readAccess, session },
        toRead.map(({ file }) => file),
    );
    for (const [index, outcome] of hashes.entries()) {
        const { read } = presentAt(toRead, index, "the read of the hash");
        if (outcome.kind === "ok" && outcome.file.version === read.version) attest(read.ref, outcome.value, read.size);
        else recordUnknownVersion(read, step, logger, outcome.kind === "ok" ? "changed" : outcome.kind, read.size);
    }
}

const ESTALE_RETRY_DELAYS_MS = [20, 60] as const;

async function retryStaleHandle<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await read();
        } catch (cause) {
            const delay = ESTALE_RETRY_DELAYS_MS[attempt];
            if (errnoOf(cause) !== "ESTALE" || delay === undefined) throw cause;
            await sleep(delay);
        }
    }
}

function attest(ref: InputRef, hash: string, size: number): void {
    ref.hash = hash;
    ref.size = size;
}

/** The most bytes of a stored file that one read holds. A file up to this size is read whole, with others in one call of the host. */
const STORED_WINDOW_BYTES = 8 * 1024 * 1024;

/** The hash of each file, in the order of the files. The port promises one content for a path at a version, thus the cache keeps it. */
async function hashFiles({ readAccess, session }: Pick<Beyond, "readAccess" | "session">, files: readonly ReadableFile[]): Promise<BatchOutcome<string>[]> {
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
