import { randomUUIDv7 } from "bun";
import type { BigIntStats, Stats } from "node:fs";
import { chmod, lstat, mkdir, readdir, readlink, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { quarantineReason } from "@inflexa-ai/harness/input-scan/quarantine.js";
import type { DbError as HarnessDbError } from "@inflexa-ai/harness/lib/db-result.js";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import {
    clearSourceFileHashes,
    deleteSourceFiles,
    readSourceFilePage,
    SOURCE_FILE_PAGE_PATHS,
    writeSourceFiles,
    type SourceFileRecord,
    type StagedFile,
} from "@inflexa-ai/harness/state/source-files.js";
import { readSourceProfiles, type SourceProfileLifecycleStatus } from "@inflexa-ai/harness/state/source-profiles.js";
import { CONFINEMENT_RULE, openBelow } from "@inflexa-ai/harness/workspace/confined-open.js";
import { err, ok, type Result, type ResultAsync } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";

import { SIZE_ALERT_BYTES, type PassCause, type PassCounts, type PassReason, type PassReport, type UnreachableReason } from "../../api/sources.ts";
import type { DbError } from "../../db/errors.ts";
import { markProfilePending, writeSourceRefused, writeSourceState } from "../../db/primary_mutation.ts";
import { getSource, getSourceState, type SourceRef } from "../../db/primary_query.ts";
import { errnoCode } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import type { SourceChannel, SourceRule } from "../../types/source.ts";
import { DEFAULT_CLONE_OPTS, stageFromDescriptor, type CloneOpts } from "./clone.ts";
import { breaksPathRule, checkSourcePath, readProtectedFolders, type ProtectedFolders } from "./rules.ts";
import { IGNORED_WALK_DIRS } from "./staging.ts";

/** The records of the staged files of the sources in the Postgres of the channel (contract H6 of the harness). */
export type SourceRecords = {
    /** The next page of the records of a source, after `after`, in the byte order of the paths. */
    readonly page: (sourceId: string, after: string | null) => ResultAsync<SourceFileRecord[], HarnessDbError>;
    readonly clearHashes: (sourceId: string, paths: readonly string[]) => ResultAsync<void, HarnessDbError>;
    readonly remove: (sourceId: string, paths: readonly string[]) => ResultAsync<void, HarnessDbError>;
    readonly write: (sourceId: string, files: readonly StagedFile[]) => ResultAsync<void, HarnessDbError>;
    /** The state of the profile of a source, or `null` when the harness holds no profile of it. */
    readonly profileStatus: (sourceId: string) => ResultAsync<SourceProfileLifecycleStatus | null, HarnessDbError>;
};

/** The {@link SourceRecords} of the accessors of the harness over the pool of the runtime. */
export function sourceRecordsOf(pool: Querier): SourceRecords {
    return {
        page: (sourceId, after) => readSourceFilePage(pool, sourceId, after),
        clearHashes: (sourceId, paths) => clearSourceFileHashes(pool, sourceId, paths),
        remove: (sourceId, paths) => deleteSourceFiles(pool, sourceId, paths),
        write: (sourceId, files) => writeSourceFiles(pool, sourceId, files),
        profileStatus: (sourceId) => readSourceProfiles(pool, [sourceId]).map((rows) => rows[0]?.status ?? null),
    };
}

/** What a pass reads and writes beyond SQLite. Tests replace each one. */
export type PassOpts = {
    readonly channel: SourceChannel;
    /** The sources dir of the channel. The root of a source is `{sourcesDir}/{sourceId}`. */
    readonly sourcesDir: string;
    readonly records: SourceRecords;
    readonly clone: CloneOpts;
    readonly protectedFolders: () => Promise<ProtectedFolders>;
};

/** The production {@link PassOpts} of a channel, over the pool of the runtime. */
export function passOptsOf(pool: Querier, place: { channel: SourceChannel; sourcesDir: string }): PassOpts {
    return { ...place, records: sourceRecordsOf(pool), clone: DEFAULT_CLONE_OPTS, protectedFolders: () => readProtectedFolders() };
}

/** The progress of a pass, which the source view shows while the pass runs. */
export type PassProgress = { done: number; total: number | null };

/**
 * What a pass did:
 *
 * - `gone` — the source row is gone. The pass wrote nothing.
 * - `refused` — a source rule refused the source. The pass staged nothing, and cleared the pending profile.
 * - `passed` — the pass wrote the state and the report of the channel. `pending`: the profile of the source waits.
 */
export type PassOutcome = { kind: "gone" } | { kind: "refused"; rule: SourceRule } | { kind: "passed"; report: PassReport; pending: boolean };

/** A failure of a store or of the sources dir. The pass stopped, and a later pass continues from the records. */
export type PassError = { type: "store_failed"; cause: DbError | HarnessDbError } | { type: "io_failed"; op: string; cause: unknown };

/** How many files a pass stages at one time. */
const COPY_WIDTH = 4;

/** How many entries of one folder a walk opens at one time. */
const LIST_WIDTH = 16;

/** How many times a pass stages a file again that changed during its copy, at the end of the pass. */
const RETRIES = 2;

/** The paths of each reason that a report keeps. */
const REPORT_PATHS = 100;

const SLASH = Buffer.from("/");

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * The version tag of a source file: its size, its modification time, and its change time, in nanoseconds. It holds
 * no device and no inode number, because both change when a disk is connected again.
 */
function versionTag(facts: BigIntStats): string {
    return `${facts.size}:${facts.mtimeNs}:${facts.ctimeNs}`;
}

/** True when two `fstat`s or `lstat`s name one file with the same bytes. */
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** The order of `COLLATE "C"`: the bytes of the UTF-8 encoding. */
function compareBytes(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** The identities of the folders that a walk never enters: the home folder, the folders of the CLI, and each folder above one. */
function isProtected(facts: Stats, folders: ProtectedFolders): boolean {
    const identity = `${facts.dev}:${facts.ino}`;
    return folders.homeAndAbove.has(identity) || folders.cliFoldersAndAbove.has(identity);
}

/** The counts and the paths of a pass, with at most {@link REPORT_PATHS} paths of each reason. */
class ReportBuilder {
    readonly counts: PassCounts = { files: 0, staged: 0, unchanged: 0, removed: 0, kept: 0 };
    readonly paths: Partial<Record<PassReason, string[]>> = {};

    add(reason: PassReason, path: string): void {
        this.counts[reason] = (this.counts[reason] ?? 0) + 1;
        const paths = (this.paths[reason] ??= []);
        if (paths.length < REPORT_PATHS) paths.push(path);
    }
}

/** What the walk gives the merge, in the byte order of the paths. */
type WalkEvent =
    | { readonly kind: "file"; readonly rel: string; readonly tag: string; readonly size: number }
    /** An entry that the walk could not read: its record, and each record under it, stay. */
    | { readonly kind: "keep"; readonly rel: string };

/** One entry of a folder, sorted by `key`: the bytes of its name, and `/` after the name of a folder. */
type Child = { readonly key: Buffer } & ({ readonly kind: "folder"; readonly rel: string } | WalkEvent);

type WalkContext = {
    /** The real path of the folder whose tree the walk confines each open to. */
    readonly root: string;
    readonly folders: ProtectedFolders;
    readonly report: ReportBuilder;
    readonly opens: PQueue;
};

/** A listing of a folder: the names as bytes, and the path that the listing read. */
type Listing =
    { readonly kind: "listed"; readonly names: readonly Buffer[]; readonly at: string } | { readonly kind: "unreadable" } | { readonly kind: "skipped" };

/**
 * List the folder `rel` below the root by the confinement rule. Linux lists the open descriptor through its link in
 * `/proc/self/fd`. macOS cannot list a descriptor, thus it lists the real path of the descriptor: a swap of the
 * folder after the open can give the names of another folder, never a file of it, because each child opens by the
 * confinement rule again.
 */
async function listFolder(ctx: WalkContext, rel: string): Promise<Listing> {
    const listed = await openBelow(ctx.root, rel, "directory", async ({ handle, realPath, stats }) => {
        if (isProtected(stats, ctx.folders)) return null;
        const at = CONFINEMENT_RULE === "linux" ? `/proc/self/fd/${handle.fd}` : realPath;
        // Bun gives no type of an entry with `encoding: "buffer"`: the confined open of each child gives it.
        return { names: await readdir(at, { encoding: "buffer" }), at: realPath };
    });
    if (listed.isErr()) return { kind: "unreadable" };
    switch (listed.value.kind) {
        case "ok":
            if (listed.value.value === null) {
                ctx.report.add("protected", rel);
                return { kind: "skipped" };
            }
            return { kind: "listed", ...listed.value.value };
        case "out_of_scope":
            ctx.report.add("link", rel);
            return { kind: "skipped" };
        case "not_found":
            return { kind: "skipped" };
        default: {
            const exhaustive: never = listed.value;
            throw new Error(`unhandled confined outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** An entry that the walk leaves out, with the reason and the path that the report gives. */
type Skip = { readonly kind: "skip"; readonly key: Buffer; readonly reason: PassReason; readonly path: string };

/** Classify one name of a listing by a confined open. `null`: an entry that went during the walk. */
async function childOf(ctx: WalkContext, rel: string, name: Buffer, listedAt: string): Promise<Child | Skip | null> {
    const text = (() => {
        try {
            return STRICT_UTF8.decode(name);
        } catch {
            return null;
        }
    })();
    const below = (segment: string): string => (rel === "" ? segment : `${rel}/${segment}`);
    const skip = (reason: PassReason, path: string): Skip => ({ kind: "skip", key: name, reason, path });
    if (text === null) return skip("name", below(name.toString("utf8")));
    const childRel = below(text);
    if (text.startsWith(".")) return skip("dot", childRel);
    if (breaksPathRule(childRel)) return skip("path_rule", childRel);
    const opened = await openBelow(ctx.root, childRel, "any", async ({ handle }) => {
        const facts = await handle.stat({ bigint: true });
        return facts.isDirectory() ? null : { tag: versionTag(facts), size: Number(facts.size) };
    });
    if (opened.isErr()) return { key: name, kind: "keep", rel: childRel };
    switch (opened.value.kind) {
        case "ok": {
            const file = opened.value.value;
            if (file === null) {
                if (IGNORED_WALK_DIRS.has(text)) return skip("noise", childRel);
                return { key: Buffer.concat([name, SLASH]), kind: "folder", rel: childRel };
            }
            if (quarantineReason(childRel) !== undefined) return skip("quarantined", childRel);
            return { key: name, kind: "file", rel: childRel, ...file };
        }
        case "out_of_scope": {
            const target = await readlink(join(listedAt, text)).catch(() => null);
            return skip("link", target === null ? childRel : `${childRel} -> ${target}`);
        }
        case "not_found": {
            // A named pipe, a socket, or a device fails the type check of the open. An entry that went is gone.
            const facts = await lstat(join(listedAt, text)).catch(() => null);
            return facts !== null && !facts.isFile() && !facts.isDirectory() && !facts.isSymbolicLink() ? skip("special", childRel) : null;
        }
        default: {
            const exhaustive: never = opened.value;
            throw new Error(`unhandled confined outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The children of a listing in the byte order of their keys, which gives the paths in the order of `COLLATE "C"`.
 * The opens run at one time, and the report takes the skips and the unreadable entries in that order, thus a report
 * of one tree is the same at each pass.
 */
async function childrenOf(ctx: WalkContext, rel: string, listing: Extract<Listing, { kind: "listed" }>): Promise<Child[]> {
    const classified = await Promise.all(listing.names.map((name) => ctx.opens.add(() => childOf(ctx, rel, name, listing.at))));
    const sorted = classified.flatMap((child) => (child === null ? [] : [child])).sort((a, b) => Buffer.compare(a.key, b.key));
    const children: Child[] = [];
    for (const child of sorted) {
        if (child.kind === "skip") ctx.report.add(child.reason, child.path);
        else {
            if (child.kind === "keep") ctx.report.add("unreadable", child.rel);
            children.push(child);
        }
    }
    return children;
}

/**
 * The depth-first walk of the children of one folder. The file `data.csv` comes before the files of the folder
 * `data`, because the key of the folder is `data/` and `.` (0x2E) is below `/` (0x2F). The walk holds one sorted
 * listing for each level of the tree.
 */
async function* walkChildren(ctx: WalkContext, children: readonly Child[]): AsyncGenerator<WalkEvent> {
    for (const child of children) {
        if (child.kind !== "folder") {
            yield child;
            continue;
        }
        const listing = await listFolder(ctx, child.rel);
        if (listing.kind === "unreadable") {
            ctx.report.add("unreadable", child.rel);
            yield { kind: "keep", rel: child.rel };
        } else if (listing.kind === "listed") {
            yield* walkChildren(ctx, await childrenOf(ctx, child.rel, listing));
        }
    }
}

/** The records of one source, read in pages of the key as the merge asks for them. */
class RecordCursor {
    private page: SourceFileRecord[] = [];
    private index = 0;
    private after: string | null = null;
    private last = false;

    constructor(
        private readonly records: SourceRecords,
        private readonly sourceId: string,
    ) {}

    /** The next record, or `null` after the last one. */
    async peek(): Promise<Result<SourceFileRecord | null, HarnessDbError>> {
        const current = this.page[this.index];
        if (current !== undefined) return ok(current);
        if (this.last) return ok(null);
        const next = await this.records.page(this.sourceId, this.after);
        if (next.isErr()) return err(next.error);
        this.page = next.value;
        this.index = 0;
        this.last = next.value.length < SOURCE_FILE_PAGE_PATHS;
        this.after = next.value.at(-1)?.path ?? this.after;
        return ok(this.page[0] ?? null);
    }

    advance(): void {
        this.index += 1;
    }
}

/**
 * The paths of the entries that the walk could not read. A record at such a path, or under it, stays with its
 * staged copy. The walk gives the paths in order, thus a path drops out once a record is past each path under it.
 */
class KeptPaths {
    private readonly paths = new Set<string>();

    add(path: string): void {
        this.paths.add(path);
    }

    covers(recordPath: string): boolean {
        let covered = false;
        for (const path of this.paths) {
            if (recordPath === path || recordPath.startsWith(`${path}/`)) covered = true;
            else if (compareBytes(recordPath, `${path}/`) > 0) this.paths.delete(path);
        }
        return covered;
    }
}

/** A change of a staged file: the stage of a file that changed or appeared, or the removal of a file that went. */
type Batch = { stage: { rel: string; hadHash: boolean }[]; remove: { path: string; hadHash: boolean }[] };

/** What the stage of one file did. */
type StageResult =
    | { kind: "staged"; file: StagedFile }
    /** The file changed during its copy. */
    | { kind: "unstable" }
    /** A staged file or folder of another kind holds the place of the file. A later stage of the pass can free it. */
    | { kind: "blocked" }
    | { kind: "gone" }
    | { kind: "unreadable" }
    | { kind: "link" }
    | { kind: "copy_failed"; cause: unknown };

/** The state of one pass. */
type PassRun = {
    readonly sourceId: string;
    readonly opts: PassOpts;
    readonly report: ReportBuilder;
    readonly filesDir: string;
    readonly stagingDir: string;
    /** The real path of the folder that each open of a file is confined to. */
    readonly openRoot: string;
    /** The path below {@link openRoot} that the file with the record path `rel` opens at. */
    readonly openRel: (rel: string) => string;
    /** The pending mark of the channel is set. */
    marked: boolean;
    /** The bytes of the records with a hash that the pass keeps or writes. */
    stagedBytes: number;
};

/** Set the pending mark before the first change of a record or a staged file. `false`: the source row is gone. */
function ensureMarked(run: PassRun): Result<boolean, PassError> {
    if (run.marked) return ok(true);
    const marked = markProfilePending(run.sourceId, run.opts.channel);
    if (marked.isErr()) return err({ type: "store_failed", cause: marked.error });
    run.marked = marked.value > 0;
    return ok(run.marked);
}

/** Make each folder from the first absent folder down to `folder`, with the mode `0755`, which a umask can narrow. */
async function makeFolders(folder: string): Promise<void> {
    const first = await mkdir(folder, { recursive: true });
    if (first === undefined) return;
    for (let current = folder; current.length >= first.length; current = dirname(current)) await chmod(current, 0o755);
}

/** Remove a staged file, then each folder above it up to `files/` that it left empty. */
async function removeStaged(filesDir: string, rel: string): Promise<void> {
    const path = join(filesDir, rel);
    await rm(path, { recursive: true, force: true });
    for (let folder = dirname(path); folder.startsWith(`${filesDir}/`); folder = dirname(folder)) {
        try {
            await rmdir(folder);
        } catch {
            return;
        }
    }
}

/**
 * Stage one file: open it by the confinement rule, clone or copy its descriptor into `.staging/`, read the `fstat` of
 * the descriptor and the `lstat` of its path again, and rename the bytes to `files/{rel}` with the mode `0444` when
 * the file did not change during the copy.
 */
async function stageOne(run: PassRun, rel: string): Promise<StageResult> {
    const opened = await openBelow(run.openRoot, run.openRel(rel), "file", async ({ handle, realPath }): Promise<StageResult> => {
        const before = await handle.stat({ bigint: true });
        const name = randomUUIDv7();
        const temp = join(run.stagingDir, name);
        const bytes = await stageFromDescriptor(handle, Number(before.size), run.stagingDir, name, run.opts.clone);
        if (bytes.isErr()) {
            await rm(temp, { force: true });
            return { kind: "copy_failed", cause: bytes.error.cause };
        }
        const after = await handle.stat({ bigint: true });
        const atPath = await lstat(realPath, { bigint: true }).catch(() => null);
        if (!sameFile(before, after) || atPath === null || !sameFile(before, atPath) || bytes.value.size !== Number(before.size)) {
            await rm(temp, { force: true });
            return { kind: "unstable" };
        }
        const target = join(run.filesDir, rel);
        try {
            await chmod(temp, 0o444);
            await makeFolders(dirname(target));
            await rename(temp, target);
        } catch (cause) {
            await rm(temp, { force: true });
            const code = errnoCode(cause);
            if (code === "EISDIR" || code === "ENOTDIR" || code === "ENOTEMPTY" || code === "EEXIST") return { kind: "blocked" };
            return { kind: "copy_failed", cause };
        }
        return { kind: "staged", file: { path: rel, versionTag: versionTag(before), sizeBytes: Number(before.size), sha256: bytes.value.sha256 } };
    });
    if (opened.isErr()) return { kind: "unreadable" };
    switch (opened.value.kind) {
        case "ok":
            return opened.value.value;
        case "out_of_scope":
            return { kind: "link" };
        case "not_found":
            return { kind: "gone" };
        default: {
            const exhaustive: never = opened.value;
            throw new Error(`unhandled confined outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Apply a batch of changes: the pending mark, the clear of the hashes of the changed records in one statement for
 * each page, the removal of the staged files that went and of their records, the stages at most
 * {@link COPY_WIDTH} at one time, and the write of the new records in one statement for each page. Gives the paths to
 * stage again at the end of the pass. `null`: the source row is gone.
 */
async function applyBatch(run: PassRun, batch: Batch, last: boolean): Promise<Result<string[] | null, PassError>> {
    if (batch.stage.length === 0 && batch.remove.length === 0) return ok([]);
    const marked = ensureMarked(run);
    if (marked.isErr()) return err(marked.error);
    if (!marked.value) return ok(null);
    const { records } = run.opts;
    const storeFailed = (cause: HarnessDbError): Result<never, PassError> => err({ type: "store_failed", cause });

    const clear = [
        ...batch.stage.filter((entry) => entry.hadHash).map((entry) => entry.rel),
        ...batch.remove.filter((entry) => entry.hadHash).map((entry) => entry.path),
    ];
    if (clear.length > 0) {
        const cleared = await records.clearHashes(run.sourceId, clear);
        if (cleared.isErr()) return storeFailed(cleared.error);
    }
    if (batch.remove.length > 0) {
        for (const entry of batch.remove) await removeStaged(run.filesDir, entry.path);
        const removed = await records.remove(
            run.sourceId,
            batch.remove.map((entry) => entry.path),
        );
        if (removed.isErr()) return storeFailed(removed.error);
        run.report.counts.removed += batch.remove.length;
    }

    const copies = new PQueue({ concurrency: COPY_WIDTH });
    const results = await Promise.all(batch.stage.map((entry) => copies.add(async () => ({ rel: entry.rel, result: await stageOne(run, entry.rel) }))));
    const staged: StagedFile[] = [];
    const again: string[] = [];
    const went: string[] = [];
    for (const { rel, result } of results) {
        switch (result.kind) {
            case "staged":
                staged.push(result.file);
                break;
            case "unstable":
                if (last) run.report.add("unstable", rel);
                else again.push(rel);
                break;
            case "blocked":
                if (!last) {
                    again.push(rel);
                    break;
                }
                getLogger("sources").warn({ sourceId: run.sourceId, path: rel }, "a staged file or folder of another kind holds the place of a source file");
                run.report.add("copy_failed", rel);
                break;
            case "gone":
                went.push(rel);
                break;
            case "link":
                run.report.add("link", rel);
                went.push(rel);
                break;
            case "unreadable":
                // The record keeps no hash: the bytes under it can be of an earlier version than the source.
                run.report.add("unreadable", rel);
                break;
            case "copy_failed":
                getLogger("sources").warn({ err: result.cause, sourceId: run.sourceId, path: rel }, "the copy of a source file failed");
                run.report.add("copy_failed", rel);
                break;
            default: {
                const exhaustive: never = result;
                throw new Error(`unhandled stage result: ${JSON.stringify(exhaustive)}`);
            }
        }
    }
    if (staged.length > 0) {
        const written = await records.write(run.sourceId, staged);
        if (written.isErr()) return storeFailed(written.error);
        run.report.counts.staged += staged.length;
        run.stagedBytes += staged.reduce((sum, file) => sum + file.sizeBytes, 0);
    }
    if (went.length > 0) {
        for (const rel of went) await removeStaged(run.filesDir, rel);
        const removed = await records.remove(run.sourceId, went);
        if (removed.isErr()) return storeFailed(removed.error);
    }
    return ok(again);
}

/** Make the root of the source, `files/` when it is absent, and an empty `.staging/`. */
async function prepareRoot(sourcesDir: string, root: string): Promise<Result<{ filesDir: string; stagingDir: string }, PassError>> {
    const filesDir = join(root, "files");
    const stagingDir = join(root, ".staging");
    try {
        // `mkdir` gives its mode only to a folder that it makes, thus each mode is set again: an earlier folder or a
        // umask can be wider or narrower.
        await mkdir(sourcesDir, { recursive: true, mode: 0o700 });
        await chmod(sourcesDir, 0o700);
        await mkdir(root, { recursive: true, mode: 0o700 });
        await chmod(root, 0o700);
        await mkdir(filesDir, { recursive: true });
        await chmod(filesDir, 0o755);
        // A partial copy of an earlier stop does not stay.
        await rm(stagingDir, { recursive: true, force: true });
        await mkdir(stagingDir, { mode: 0o700 });
        return ok({ filesDir, stagingDir });
    } catch (cause) {
        return err({ type: "io_failed", op: "prepareRoot", cause });
    }
}

/** Where a pass finds a source, or why it cannot stage it. */
type Reach =
    | { kind: "refused"; rule: SourceRule }
    | { kind: "unreachable"; reason: UnreachableReason }
    | { kind: "folder"; root: string }
    /** A file source: the real path of its folder, and the name of the file in it. */
    | { kind: "file"; parent: string; name: string }
    /** A file source whose file went from a folder that holds other entries. */
    | { kind: "file_gone" };

function unreachableOf(cause: unknown): Reach {
    return { kind: "unreachable", reason: errnoCode(cause) === "ENOENT" ? "absent" : "unreadable" };
}

/**
 * Find the source: a path that is absent or cannot be read is not reachable, and keeps its staged files. A file
 * source whose folder holds other entries lost its file. Each other source passes the source rules first.
 */
async function reachOf(source: SourceRef, folders: ProtectedFolders): Promise<Reach> {
    let facts: Stats;
    try {
        facts = await stat(source.path);
    } catch (cause) {
        if (source.isDir) return unreachableOf(cause);
        const siblings = await readdir(dirname(source.path)).catch(() => null);
        if (siblings === null) return { kind: "unreachable", reason: "absent" };
        if (siblings.length === 0) return { kind: "unreachable", reason: "empty" };
        return errnoCode(cause) === "ENOENT" ? { kind: "file_gone" } : unreachableOf(cause);
    }
    if (facts.isDirectory() !== source.isDir) return { kind: "unreachable", reason: "kind_changed" };
    const checked = await checkSourcePath({ given: source.path, agentBase: null }, folders);
    if (checked.isErr()) return checked.error === "unresolved" ? { kind: "unreachable", reason: "unreadable" } : { kind: "refused", rule: checked.error };
    const realPath = checked.value.realPath;
    if (checked.value.isFolder !== source.isDir) return { kind: "unreachable", reason: "kind_changed" };
    return source.isDir ? { kind: "folder", root: realPath } : { kind: "file", parent: dirname(realPath), name: basename(realPath) };
}

/** The part of a report that the next pass reads: the file count, its total. */
const fileCountSchema = z.object({ counts: z.object({ files: z.number() }) });

/** The file count of the last pass, from its report, or `null` before the first pass. */
function lastFileCount(reportJson: string | null): number | null {
    return reportJson === null ? null : (JSON.parseWith(reportJson, fileCountSchema)?.counts.files ?? null);
}

/**
 * Run one pass of a source in the channel (project-sources, design decision 5): find the source, apply the source
 * rules, mark the profile pending when the pass must profile it, walk the source in the byte order of its paths and
 * merge the walk with the records, stage each file that changed or appeared, remove each staged file whose file went,
 * stage again each file that changed during its copy, and write the state and the report of the channel. A source
 * that is not reachable keeps its staged files. Only the queue of the source calls it, thus one pass of a source runs
 * at one time.
 */
export async function runPass(
    sourceId: string,
    cause: PassCause,
    opts: PassOpts,
    progress: PassProgress = { done: 0, total: null },
): Promise<Result<PassOutcome, PassError>> {
    const storeFailed = (e: DbError | HarnessDbError): Result<never, PassError> => err({ type: "store_failed", cause: e });
    const source = getSource(sourceId);
    if (source.isErr()) return storeFailed(source.error);
    if (source.value === null) return ok({ kind: "gone" });
    const prior = getSourceState(sourceId, opts.channel);
    if (prior.isErr()) return storeFailed(prior.error);
    progress.total = lastFileCount(prior.value?.reportJson ?? null);

    const folders = await opts.protectedFolders();
    const reach = await reachOf(source.value, folders);
    if (reach.kind === "refused") {
        const written = writeSourceRefused(sourceId, opts.channel, reach.rule);
        if (written.isErr()) return storeFailed(written.error);
        return ok(written.value === 0 ? { kind: "gone" } : { kind: "refused", rule: reach.rule });
    }

    const prepared = await prepareRoot(opts.sourcesDir, join(opts.sourcesDir, sourceId));
    if (prepared.isErr()) return err(prepared.error);
    const report = new ReportBuilder();
    const run: PassRun = {
        sourceId,
        opts,
        report,
        ...prepared.value,
        openRoot: reach.kind === "folder" ? reach.root : reach.kind === "file" ? reach.parent : "",
        openRel: (rel) => (reach.kind === "file" ? reach.name : rel),
        marked: false,
        stagedBytes: 0,
    };

    // The first pass of the channel, a profile that the harness does not hold, and a failed profile after an act of
    // the person each mark the profile at the start, also with no change of a file.
    const firstPass = prior.value === null || prior.value.state.refusedRule !== null;
    const profile = await opts.records.profileStatus(sourceId);
    if (profile.isErr()) return storeFailed(profile.error);
    if (firstPass || profile.value === null || (profile.value === "failed" && cause !== "chat_open")) {
        const marked = ensureMarked(run);
        if (marked.isErr()) return err(marked.error);
        if (!marked.value) return ok({ kind: "gone" });
    }
    const pendingBefore = prior.value?.state.profilePending ?? false;
    const finish = (unreachable: UnreachableReason | null, stagedBytes: number): Result<PassOutcome, PassError> => {
        const passReport: PassReport = { cause, endedAt: new Date().toISOString(), unreachable, counts: report.counts, paths: report.paths };
        const written = writeSourceState(sourceId, opts.channel, { stagedBytes, reportJson: JSON.stringify(passReport) });
        if (written.isErr()) return storeFailed(written.error);
        if (written.value === 0) return ok({ kind: "gone" });
        if (stagedBytes > SIZE_ALERT_BYTES) getLogger("sources").warn({ sourceId, stagedBytes }, "the staged bytes of a source pass 500 GB");
        return ok({ kind: "passed", report: passReport, pending: run.marked || pendingBefore });
    };
    if (reach.kind === "unreachable") return finish(reach.reason, prior.value?.state.stagedBytes ?? 0);

    const cursor = new RecordCursor(opts.records, sourceId);
    const ctx: WalkContext = { root: run.openRoot, folders, report, opens: new PQueue({ concurrency: LIST_WIDTH }) };
    let walk: AsyncIterable<WalkEvent> | readonly WalkEvent[] = [];
    if (reach.kind === "folder") {
        const listing = await listFolder(ctx, "");
        if (listing.kind !== "listed") return finish("unreadable", prior.value?.state.stagedBytes ?? 0);
        if (listing.names.length === 0) {
            const first = await cursor.peek();
            if (first.isErr()) return storeFailed(first.error);
            // An unmounted disk and an autofs or NFS mount point look like an empty folder.
            if (first.value !== null) return finish("empty", prior.value?.state.stagedBytes ?? 0);
        }
        walk = walkChildren(ctx, await childrenOf(ctx, "", listing));
    } else if (reach.kind === "file") {
        const rel = basename(source.value.path);
        const children = await childrenOf({ ...ctx, root: reach.parent }, "", { kind: "listed", names: [Buffer.from(reach.name)], at: reach.parent });
        // The record of a file source has the base name of its stored path, whatever the name of its real path.
        walk = children.flatMap((child) => (child.kind === "folder" ? [] : [{ ...child, rel }]));
    }

    const merged = await mergeWalk(run, cursor, walk, progress);
    if (merged.isErr()) return err(merged.error);
    if (merged.value === null) return ok({ kind: "gone" });
    return finish(null, run.stagedBytes);
}

/**
 * Merge the walk with the records, both in the byte order of the paths, and apply the changes in batches of at
 * most one page. A record before the next path of the walk names a file that went, unless the walk could not read
 * it. Then stage again, at most {@link RETRIES} times, each file that changed during its copy. `null`: the source
 * row is gone.
 */
async function mergeWalk(
    run: PassRun,
    cursor: RecordCursor,
    walk: AsyncIterable<WalkEvent> | readonly WalkEvent[],
    progress: PassProgress,
): Promise<Result<true | null, PassError>> {
    const kept = new KeptPaths();
    let batch: Batch = { stage: [], remove: [] };
    let again: string[] = [];
    const storeFailed = (cause: HarnessDbError): Result<never, PassError> => err({ type: "store_failed", cause });

    const keepRecord = (record: SourceFileRecord): void => {
        run.report.counts.kept += 1;
        if (record.sha256 !== null) run.stagedBytes += record.sizeBytes;
    };
    const flushIfFull = async (): Promise<Result<true | null, PassError>> => {
        if (batch.stage.length + batch.remove.length < SOURCE_FILE_PAGE_PATHS) return ok(true);
        const applied = await applyBatch(run, batch, false);
        batch = { stage: [], remove: [] };
        if (applied.isErr()) return err(applied.error);
        if (applied.value === null) return ok(null);
        again.push(...applied.value);
        return ok(true);
    };
    /** Each record before `path` (each record when `path` is `null`) is kept or removed. */
    const settleBefore = async (path: string | null): Promise<Result<true | null, PassError>> => {
        for (;;) {
            const record = await cursor.peek();
            if (record.isErr()) return storeFailed(record.error);
            if (record.value === null || (path !== null && compareBytes(record.value.path, path) >= 0)) return ok(true);
            cursor.advance();
            if (kept.covers(record.value.path)) keepRecord(record.value);
            else batch.remove.push({ path: record.value.path, hadHash: record.value.sha256 !== null });
            const flushed = await flushIfFull();
            if (flushed.isErr() || flushed.value === null) return flushed;
        }
    };

    for await (const event of walk) {
        const settled = await settleBefore(event.rel);
        if (settled.isErr() || settled.value === null) return settled;
        const next = await cursor.peek();
        if (next.isErr()) return storeFailed(next.error);
        const record = next.value?.path === event.rel ? next.value : null;
        if (record !== null) cursor.advance();
        if (event.kind === "keep") {
            kept.add(event.rel);
            if (record !== null) keepRecord(record);
            continue;
        }
        run.report.counts.files += 1;
        progress.done += 1;
        if (record !== null && record.versionTag === event.tag && record.sha256 !== null && (await isStaged(run.filesDir, event.rel))) {
            run.report.counts.unchanged += 1;
            run.stagedBytes += record.sizeBytes;
            continue;
        }
        batch.stage.push({ rel: event.rel, hadHash: record?.sha256 != null });
        const flushed = await flushIfFull();
        if (flushed.isErr() || flushed.value === null) return flushed;
    }
    const settled = await settleBefore(null);
    if (settled.isErr() || settled.value === null) return settled;
    const applied = await applyBatch(run, batch, false);
    if (applied.isErr() || applied.value === null) return applied.map(() => null);
    again.push(...applied.value);

    // The hashes of these files are clear, thus each try stages with no clear.
    for (let attempt = 1; attempt <= RETRIES && again.length > 0; attempt += 1) {
        const retried = await applyBatch(run, { stage: again.map((rel) => ({ rel, hadHash: false })), remove: [] }, attempt === RETRIES);
        if (retried.isErr() || retried.value === null) return retried.map(() => null);
        again = retried.value;
    }
    return ok(true);
}

/** True when the staged file of `rel` is a regular file under `files/`. A person can delete it under the root. */
async function isStaged(filesDir: string, rel: string): Promise<boolean> {
    return lstat(join(filesDir, rel)).then(
        (facts) => facts.isFile(),
        () => false,
    );
}
