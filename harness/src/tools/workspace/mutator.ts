/**
 * The workspace mutate seam — `{ writeFile }` confined to one agent's writable
 * working directory. The write-side counterpart to `WorkspaceFilesystem`
 * (see the harness-workspace-tools spec).
 *
 * The seam owns the whole gauntlet that `write_file` and `edit_file` share —
 * resolve + confine to the working directory, the symlink-hardened landing,
 * the host `fs` write, and the provenance record — so the confinement
 * invariant is concentrated in one place instead of being a per-tool
 * convention.
 *
 * The write and its provenance record are two calls. `writeFile` lands the
 * bytes and gives back the record of the write; the tool carries the record as
 * its call record, and its fold hands it to `recordWrite`. The loop caches the
 * tool call as one step, thus a replay never lands the bytes again, and the
 * fold still records the write into fresh process state.
 *
 * Two realizations serve the two agent contexts. `createWorkspaceMutator`
 * closes over fixed per-step coordinates and records into the step-scoped
 * lineage collector (the sandbox agents). `createSessionWorkspaceMutator`
 * resolves its coordinates per call from the session's analysis scope — the
 * write prefix is the analysis root, less the staged inputs and the runs — and emits a
 * `write-file` session event through the provenance seam (the conversation
 * agent, which runs under no run and no step).
 *
 * The landing is hardened beyond the lexical resolver: missing parent
 * directories are created only inside the write prefix, no symlink on the way
 * to the prefix or below it can aim the write outside the prefix, the write
 * goes through the open target directory, and a symlinked final component is
 * refused, never followed.
 *
 * The landing is atomic: the bytes go to a temporary file in the target's
 * directory, and a rename puts that file over the target. A reader of the
 * target sees the old file or the new file whole, never a part of one, and a
 * process that dies mid-write leaves the target as it was.
 */

import type { AnsweredBy } from "../../provenance/answered-by.js";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join as joinPath, relative as relativePath, resolve as resolvePath, sep } from "node:path";

import { ok, ResultAsync } from "neverthrow";

import { analysisScopeOf, type AgentSession } from "../../auth/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import { errnoOf, isAbsent, tryFs, tryFsWrite } from "../../lib/fs-result.js";
import type { Logger } from "../../lib/logger.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { ProvenanceCollector } from "../../provenance/collector.js";
import type { ProvFact } from "../../provenance/event-map.js";
import { fileOf, type Sha256 } from "../../provenance/file-name.js";
import type { ProvFactKeeper } from "../../provenance/recorder.js";
import type { TemplateRender } from "../../provenance/types.js";
import { bindSessionEmit, type ProvenanceSeam, type SessionProvenanceEvent } from "../../provenance/seam.js";
import { type CallOfTool, type MUTATE_TOOL_NAMES, turnCallOf } from "../../provenance/turn-call.js";
import { NO_SYMLINK_FLAG, openBelow, pathThrough, type OpenedBelow } from "../../workspace/confined-open.js";
import type { FileLooks, LookAtFiles } from "../../workspace/file-looks.js";
import { syncWrittenFile, type SyncSessionFile } from "../../workspace/session-files.js";
import {
    conversationSessionDir,
    resolveForWrite,
    HARNESS_PRIVATE_DIR,
    RUNS_ROOT,
    STAGED_INPUT_ROOT,
    type ResolveWorkspaceRoot,
} from "../../workspace/paths.js";

/** Outcome of a confined write. Expected outcomes are data variants — never throws on them. */
export type WriteFileResult =
    | { readonly status: "ok"; readonly path: string; readonly bytesWritten: number }
    | { readonly status: "out_of_scope"; readonly path: string }
    | { readonly status: "out_of_prefix"; readonly path: string }
    | { readonly status: "symlink_denied"; readonly path: string }
    | { readonly status: "read_only"; readonly path: string; readonly reason: string };

/**
 * What one landed write leaves for provenance: the hash and the size of the
 * exact bytes on disk, computed at the landing. Plain JSON, because the step
 * cache of the tool call holds it.
 */
export type WriteRecord = {
    readonly analysisId: string;
    /** The thread of a session write; absent under a run. */
    threadId?: string;
    /** Analysis-root-relative, forward-slashed. */
    readonly path: string;
    readonly hash: Sha256;
    readonly size: number;
    readonly toolName: MutateToolName;
    readonly invocationId: string;
    /** The facts of the render, on the write of a rendered template script. */
    readonly template?: TemplateRender;
    /** What was at the path directly after the landing. A record from before the landing has none, for example the one of an edit intent. */
    readonly looks?: FileLooks;
};

/** A write that lands: the result, and the record of the write for `recordWrite`. */
export type LandedWrite = { readonly status: "ok"; readonly path: string; readonly bytesWritten: number; readonly record: WriteRecord };

/** `writeFile` gives back the result, and on success the record of the write for `recordWrite`. */
export type WriteOutcome = LandedWrite | Exclude<WriteFileResult, { status: "ok" }>;

/**
 * Agent-visible name of the tool driving a confined write. Rides the write args
 * so a successful write is attributed to the invoking tool in provenance
 * (`inflexa:tool` in the signed document) — the seam records the write without
 * inspecting its caller.
 */
export type MutateToolName = (typeof MUTATE_TOOL_NAMES)[number];

export type WorkspaceMutatorDeps = {
    /** Absolute host root of this analysis's workspace tree — used by the resolver. */
    readonly workspaceRoot: string;
    readonly analysisId: string;
    /** Absolute host working directory: relative paths resolve here AND writes are confined here. */
    readonly workingDir: string;
    /**
     * Step-scoped lineage collector. On a successful confined write the seam
     * records a file-tool provenance record here — hash and size computed
     * in-process from the exact bytes written. Omit to skip recording; the
     * write itself proceeds unchanged.
     */
    readonly lineageCollector?: ProvenanceCollector;
    /** Absent on a host with no provenance log. */
    readonly lookAtFiles?: LookAtFiles;
    /** Absent: {@link DEFAULT_LANDING_FILES}. */
    readonly files?: LandingFiles;
};

export type WorkspaceMutator = {
    /**
     * Resolve `path` against the working directory (relative) or analysis root
     * (absolute `/{analysisId}/...`), confine the result to the working
     * directory, and land `content` on the host filesystem. `toolName` names
     * the invoking tool so a successful write is attributed to it in
     * provenance. `ctx` is the context of the tool call: its `invocationId`
     * rides the provenance record so the write's call activity gets a
     * deterministic identity, and the session-scoped realization resolves its
     * coordinates and its provenance attribution from its `session`.
     *
     * A successful write gives back its record for `recordWrite`. On a host with
     * a provenance log, a write of a session keeps its fact before it gives back.
     *
     * `beforeLand` runs when the new bytes wait in the temporary file and the
     * target is still unchanged. It gets the outcome that the write gives back.
     * A rejection lands nothing, and the write rejects with it.
     */
    writeFile(args: {
        readonly path: string;
        readonly content: string;
        readonly toolName: MutateToolName;
        readonly ctx: CallOfTool;
        readonly beforeLand?: (write: LandedWrite) => Promise<void>;
        /** The facts of the render, when the content is a rendered template script. The record of the write carries them. */
        readonly template?: TemplateRender;
    }): Promise<WriteOutcome>;
    /**
     * Record one landed write in provenance. A tool calls it from its call-record
     * fold, thus the record reaches process-local state on each replay too.
     */
    recordWrite(record: WriteRecord, by: AnsweredBy, session: AgentSession): void;
    /**
     * Do what follows a landing for an earlier run of the call, which a crash cut before it: the facts and the notice of the
     * writes that landed with `content`, or `null` when nobody knows if one did. A write of a step does nothing here, because
     * its step does it at its end.
     */
    keepEarlierRun(ctx: CallOfTool, landed: { readonly writes: readonly WriteRecord[]; readonly content: Uint8Array } | null): Promise<void>;
};

/** The file calls of a landing. A test wraps them to change the disk between two calls. */
export type LandingFiles = {
    readonly lstat: (path: string) => Promise<Stats>;
    readonly makeDirectories: (path: string) => Promise<unknown>;
    readonly open: (path: string, flags: number) => Promise<FileHandle>;
    readonly realpath: (path: string) => Promise<string>;
    readonly remove: (path: string) => Promise<void>;
    readonly rename: (from: string, to: string) => Promise<void>;
};

export const DEFAULT_LANDING_FILES: LandingFiles = {
    lstat: (path) => lstat(path),
    makeDirectories: (path) => mkdir(path, { recursive: true }),
    open: (path, flags) => open(path, flags),
    realpath: (path) => realpath(path),
    remove: unlink,
    rename,
};

/** Outcome of the hardened landing — the disk-touching half of a confined write. */
type LandingStatus = "ok" | "out_of_prefix" | "symlink_denied";

/** The refusal of a write that lands in a directory that takes no write. */
type ReadOnlyRefusal = { readonly status: "read_only"; readonly reason: string };

/** The roots of the analysis tree that take no write of a session, with the refusal that names `sessionDir`. */
function readOnlyRootsOf(sessionDir: string): { readonly root: string; readonly refusal: ReadOnlyRefusal }[] {
    const instead = `Write the file to ${sessionDir}/.`;
    return [
        {
            root: STAGED_INPUT_ROOT,
            refusal: { status: "read_only", reason: `${STAGED_INPUT_ROOT}/ holds the staged inputs of the analysis, and they are immutable. ${instead}` },
        },
        { root: RUNS_ROOT, refusal: { status: "read_only", reason: `${RUNS_ROOT}/ holds the files of the runs, and only a step writes there. ${instead}` } },
    ];
}

/** A directory that takes no write, and the refusal of a write under it. */
type ReadOnlyDir = { readonly dir: string; readonly refusal: ReadOnlyRefusal | typeof PRIVATE_DIR_REFUSAL };

/** The refusal of a write that lands in the records of the harness: no agent and no script writes there. */
const PRIVATE_DIR_REFUSAL = { status: "out_of_scope" } as const;

/** True when `path` is `dir` or a path under it. */
function isWithin(dir: string, path: string): boolean {
    return path === dir || path.startsWith(dir + sep);
}

/**
 * {@link isWithin} with no case. A case-insensitive volume, the default on macOS, gives one directory for two
 * spellings, thus a read-only directory compares with no case. On a case-sensitive volume the fold refuses some
 * more paths, and no tool needs to write them.
 */
function isWithinAnyCase(dir: string, path: string): boolean {
    return isWithin(dir.toLowerCase(), path.toLowerCase());
}

/** The real path of `path`, or `null` when nothing is there or a symlink leads to itself. */
async function realPathOrNull(files: LandingFiles, op: string, path: string): Promise<string | null> {
    const real = await tryFs<string | null>(op, () => files.realpath(path), { path, onAbsent: () => null });
    if (real.isErr() && errnoOf(real.error.cause) === "ELOOP") return null;
    return unwrapOrThrow(real);
}

type Landing = {
    readonly root: string;
    readonly prefix: string;
    readonly absolute: string;
    readonly bytes: Buffer;
    readonly stagingKey: string;
    readonly beforeRename: (() => Promise<void>) | undefined;
    readonly readOnlyDirs: readonly ReadOnlyDir[];
    readonly files: LandingFiles;
};

/**
 * Land `bytes` at `absolute`, hardened against a symlink re-aiming the write.
 * `absolute` is already lexically confined under `prefix` by the resolver, and
 * `prefix` is `root` or a directory under it. This function guards the
 * physical path:
 *
 *   1. Realpath the root of the workspace. No directory between the root and
 *      the prefix is a symlink, thus the real prefix is the same relative path
 *      under the real root.
 *   2. Realpath the deepest existing ancestor of the target, and refuse a
 *      target directory outside the real prefix. A symlink inside the prefix,
 *      or in place of the prefix itself, cannot point the write elsewhere. A
 *      dangling symlink and a symlink loop have no landing and are refused too.
 *   3. Create the missing parents under that canonical ancestor.
 *   4. Open the target directory ({@link openBelow}) and prove, from the real
 *      root, that the open directory is inside the real prefix. Each later call goes through it
 *      ({@link pathThrough}), thus a directory that a script swaps after the
 *      proof receives no byte. macOS has no such path: there the open of the
 *      temporary file refuses a symlink at each place, and a later swap finds
 *      no temporary file. The mkdir of step 3 takes a path that can change: a
 *      swap there can leave an empty directory in another place.
 *   5. Refuse a symlinked final component (lstat), then stage the bytes in a
 *      new temporary file beside it and rename that file over it. The rename
 *      replaces a symlink raced in after the check, and never follows it.
 *
 * Each `readOnlyDirs` entry is a directory that takes no write. The landing
 * refuses a canonical target under one with the refusal of that entry, before
 * step 3 and again for the open directory of step 4.
 *
 * Refusals are data; a genuine I/O failure throws (the loop's dispatch catch
 * maps it to an error tool result). A throw removes the temporary file.
 */
async function landBytes({ root, prefix, absolute, readOnlyDirs, ...landing }: Landing): Promise<LandingStatus | ReadOnlyDir["refusal"]> {
    const { files } = landing;
    unwrapOrThrow(await tryFsWrite("mutator.mkdirRoot", () => files.makeDirectories(root), { path: root }));
    const realRoot = unwrapOrThrow(await tryFs("mutator.realpathRoot", () => files.realpath(root), { path: root }));
    const realPrefix = joinPath(realRoot, relativePath(root, prefix));
    const realReadOnly: ReadOnlyDir[] = [];
    for (const { dir, refusal } of readOnlyDirs) {
        realReadOnly.push({ dir: (await realPathOrNull(files, "mutator.realpathReadOnly", dir)) ?? joinPath(realRoot, relativePath(root, dir)), refusal });
    }
    const readOnlyRefusal = (path: string): ReadOnlyDir["refusal"] | undefined => realReadOnly.find(({ dir }) => isWithinAnyCase(dir, path))?.refusal;

    // Deepest existing ancestor of the target. The walk stops at the root,
    // which exists — the resolver already confined the lexical path under it.
    let deepest = dirname(absolute);
    let deepestIsFile = false;
    while (deepest !== root) {
        const found = await tryFs<Stats | null>("mutator.lstatAncestor", () => files.lstat(deepest), { path: deepest, onAbsent: () => null });
        if (found.isErr() && errnoOf(found.error.cause) === "ELOOP") return "symlink_denied";
        const stat = unwrapOrThrow(found);
        deepestIsFile = stat?.isFile() === true;
        if (stat !== null) break;
        deepest = dirname(deepest);
    }

    const realDeepest = await realPathOrNull(files, "mutator.realpathAncestor", deepest);
    if (realDeepest === null) return "symlink_denied";
    const targetDir = joinPath(realDeepest, relativePath(deepest, dirname(absolute)));
    if (!isWithin(realPrefix, targetDir)) return "out_of_prefix";
    const name = basename(absolute);
    const targetRefusal = readOnlyRefusal(joinPath(targetDir, name));
    if (targetRefusal !== undefined) return targetRefusal;
    // A plain file in the place of a directory needs the mkdir too: its error names the failure.
    if (targetDir !== realDeepest || deepestIsFile) {
        const made = await tryFsWrite("mutator.mkdirParents", () => files.makeDirectories(targetDir), { path: targetDir });
        // With no plain file there, a script put a symlink in the free place after the look at it.
        if (made.isErr() && !deepestIsFile && (isSwap(made.error.cause) || errnoOf(made.error.cause) === "EEXIST")) return "symlink_denied";
        unwrapOrThrow(made);
    }

    const landed = unwrapOrThrow(
        await openBelow(realRoot, relativePath(realRoot, targetDir).split(sep).join("/"), "directory", async (opened) => {
            if (!isWithin(realPrefix, opened.realPath)) return ok("out_of_prefix" as const);
            const refusal = readOnlyRefusal(joinPath(opened.realPath, name));
            // The caller gets each rejection as it is, also the one of `beforeRename`, and `openBelow` would wrap it.
            return refusal !== undefined ? ok(refusal) : ResultAsync.fromPromise(landIn(opened, name, landing), (cause) => cause);
        }),
    );
    if (landed.kind === "out_of_scope") return "out_of_prefix";
    // The directory went after the mkdir: a swap, thus no landing.
    if (landed.kind === "not_found") return "symlink_denied";
    if (landed.value.isErr()) {
        if (landed.value.error instanceof SwappedDirectoryError) return "symlink_denied";
        throw landed.value.error;
    }
    return landed.value.value;
}

/** A script swapped the directory during the landing: a call found nothing there, or a symlink in its place. */
class SwappedDirectoryError extends Error {}

/** Whether a file call failed because its path leads nowhere, or through a symlink. */
function isSwap(cause: unknown): boolean {
    return isAbsent(cause) || errnoOf(cause) === "ELOOP";
}

/** One file call of the landing in the open directory. A swap throws {@link SwappedDirectoryError}, and each other failure throws as it is. */
async function landingCall<T>(op: string, path: string, call: () => Promise<T>): Promise<T> {
    const done = await tryFsWrite(op, call, { path });
    if (done.isErr() && isSwap(done.error.cause)) throw new SwappedDirectoryError(op);
    return unwrapOrThrow(done);
}

/** Stage `bytes` beside the entry `name` of the open directory, and rename them over it. */
async function landIn(
    opened: OpenedBelow,
    name: string,
    { bytes, stagingKey, beforeRename, files }: Pick<Landing, "bytes" | "stagingKey" | "beforeRename" | "files">,
): Promise<LandingStatus> {
    const directory = pathThrough(opened);
    const finalPath = joinPath(directory, name);
    const finalStat = await landingCall("mutator.lstatFinal", finalPath, () =>
        files.lstat(finalPath).catch((cause: unknown) => {
            if (isAbsent(cause)) return null;
            throw cause;
        }),
    );
    if (finalStat !== null && finalStat.isSymbolicLink()) return "symlink_denied";

    const stagingPath = joinPath(directory, stagingNameFor(stagingKey, joinPath(opened.realPath, name)));
    const staging = await openStaging(files, stagingPath);
    let landed = false;
    try {
        await stageBytes(staging, stagingPath, bytes, finalStat?.isFile() === true ? finalStat.mode : undefined);
        if (beforeRename !== undefined) await beforeRename();
        await landingCall("mutator.rename", finalPath, () => files.rename(stagingPath, finalPath));
        landed = true;
    } finally {
        if (!landed) await tryFsWrite("mutator.removeStaging", () => files.remove(stagingPath), { path: stagingPath }).unwrapOr(undefined);
    }
    return "ok";
}

/**
 * The name of the temporary file of one write. A rerun of the same call writes
 * the same name, thus it replaces a file that a dead process left behind.
 */
function stagingNameFor(stagingKey: string, finalPath: string): string {
    return `.${createHash("sha256").update(`${stagingKey}\0${finalPath}`).digest("hex").slice(0, 32)}.tmp`;
}

/**
 * Make the temporary file and open it. The open never takes a file that is there already: a script can put a hard link or
 * a pipe at that name. Such an entry goes, and so does the file of a dead process.
 */
async function openStaging(files: LandingFiles, stagingPath: string): Promise<FileHandle> {
    const make = (): Promise<FileHandle> => files.open(stagingPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_SYMLINK_FLAG);
    return landingCall("mutator.openStaging", stagingPath, async () => {
        try {
            return await make();
        } catch (cause) {
            if (errnoOf(cause) !== "EEXIST") throw cause;
            await files.remove(stagingPath);
            return make();
        }
    });
}

/**
 * Write `bytes` to the open temporary file, and close it. The file takes the
 * permission bits of the file that it replaces, thus an edit keeps, for
 * example, the execute bit of a script.
 */
async function stageBytes(handle: FileHandle, stagingPath: string, bytes: Buffer, replacedMode: number | undefined): Promise<void> {
    try {
        unwrapOrThrow(await tryFsWrite("mutator.writeBytes", () => handle.writeFile(bytes), { path: stagingPath }));
        if (replacedMode !== undefined) {
            unwrapOrThrow(await tryFsWrite("mutator.chmodStaging", () => handle.chmod(replacedMode & 0o7777), { path: stagingPath }));
        }
    } finally {
        unwrapOrThrow(await tryFsWrite("mutator.close", () => handle.close(), { path: stagingPath }));
    }
}

/** One landed confined write: the paths in both frames, and the exact bytes on disk. */
export type ConfinedWriteOk = {
    readonly status: "ok";
    /** Analysis-root-relative, forward-slashed — the provenance-facing form. */
    readonly relative: string;
    /** The `/{analysisId}/…` frame-independent form — the agent-facing result path. */
    readonly agentPath: string;
    readonly bytes: Buffer;
};

/** A refused confined write: the status, and the reason when the status alone does not give it. */
type ConfinedWriteRefusal = { readonly status: Exclude<LandingStatus, "ok"> | "out_of_scope" } | ReadOnlyRefusal;

/** True when the root-relative `relative` is `dir` or a path under it, with no case, as {@link isWithinAnyCase}. */
function isUnderRelative(relative: string, dir: string): boolean {
    const folded = relative.toLowerCase();
    const foldedDir = dir.toLowerCase();
    return folded === foldedDir || folded.startsWith(`${foldedDir}/`);
}

/**
 * The shared write gauntlet both realizations run: resolve + confine
 * (`resolveForWrite`), then the hardened landing. A refusal comes back as data;
 * an ok carries what the caller's provenance record needs — the
 * analysis-relative path and the exact bytes that landed. `beforeLand` gets
 * the same ok while the bytes wait in the temporary file. A write of a session
 * under the staged inputs or the runs is refused before any I/O, and the landing
 * refuses a symlink that aims into them.
 */
export async function confinedWrite(args: {
    readonly workspaceRoot: string;
    readonly analysisId: string;
    readonly workingDir: string;
    readonly path: string;
    /** Text lands as UTF-8. */
    readonly content: string | Uint8Array;
    readonly invocationId: string;
    readonly beforeLand: ((staged: ConfinedWriteOk) => Promise<void>) | undefined;
    /** The directory of the session that writes, workspace-root-relative. `null`: a step writes, and its working directory excludes each read-only root. */
    readonly sessionDir: string | null;
    /** Absent: {@link DEFAULT_LANDING_FILES}. */
    readonly files?: LandingFiles;
}): Promise<ConfinedWriteRefusal | ConfinedWriteOk> {
    const scoped = resolveForWrite({
        workspaceRoot: args.workspaceRoot,
        analysisId: args.analysisId,
        workingDir: args.workingDir,
        path: args.path,
    });
    if (scoped.kind === "out_of_scope") return { status: "out_of_scope" };
    if (scoped.kind === "out_of_prefix") return { status: "out_of_prefix" };

    // Analysis-root-relative, forward-slashed: the agent-facing result
    // path prepends the `/{analysisId}` frame; a provenance record uses
    // the bare tail (the collector normalizes it step-relative itself).
    const relative = scoped.relative.split("\\").join("/");
    const readOnlyRoots = args.sessionDir === null ? [] : readOnlyRootsOf(args.sessionDir);
    const refused = readOnlyRoots.find(({ root }) => isUnderRelative(relative, root));
    if (refused !== undefined) return refused.refusal;
    const agentPath = `/${args.analysisId}/${relative}`;
    const bytes = typeof args.content === "string" ? Buffer.from(args.content, "utf8") : Buffer.from(args.content);
    const prefix = resolvePath(args.workingDir);

    const confined: ConfinedWriteOk = { status: "ok", relative, agentPath, bytes };
    const { beforeLand } = args;
    const readOnlyDirs: ReadOnlyDir[] = [
        { dir: resolvePath(args.workspaceRoot, HARNESS_PRIVATE_DIR), refusal: PRIVATE_DIR_REFUSAL },
        ...readOnlyRoots.map(({ root, refusal }) => ({ dir: resolvePath(args.workspaceRoot, root), refusal })),
    ];
    const landed = await landBytes({
        root: resolvePath(args.workspaceRoot),
        prefix,
        absolute: scoped.absolute,
        bytes,
        stagingKey: args.invocationId,
        beforeRename: beforeLand === undefined ? undefined : () => beforeLand(confined),
        readOnlyDirs,
        files: args.files ?? DEFAULT_LANDING_FILES,
    });
    if (typeof landed !== "string") return landed;
    if (landed !== "ok") return { status: landed };
    return confined;
}

export function createWorkspaceMutator(deps: WorkspaceMutatorDeps): WorkspaceMutator {
    return {
        async writeFile({ path, content, toolName, ctx: { invocationId }, beforeLand, template }) {
            const landedWrite = (landed: ConfinedWriteOk): LandedWrite => {
                // `invocationId` is replay-stable: the model turn that minted the tool
                // call is a durably cached step, so a re-execution replays the same id.
                // That is what lets the bridge key a DETERMINISTIC call-activity
                // identifier on it — a wall-clock stamp here would be re-minted per
                // replay and must never reach an identifier or a formal PROV position.
                const record: WriteRecord = {
                    analysisId: deps.analysisId,
                    path: landed.relative,
                    hash: computeSha256(landed.bytes),
                    size: landed.bytes.length,
                    toolName,
                    invocationId,
                    template,
                };
                return { status: "ok", path: landed.agentPath, bytesWritten: landed.bytes.length, record };
            };
            const landed = await confinedWrite({
                workspaceRoot: deps.workspaceRoot,
                analysisId: deps.analysisId,
                workingDir: deps.workingDir,
                path,
                content,
                invocationId,
                beforeLand: beforeLand === undefined ? undefined : (staged) => beforeLand(landedWrite(staged)),
                sessionDir: null,
                files: deps.files,
            });
            if (landed.status !== "ok") return { ...landed, path };
            const write = landedWrite(landed);
            const looks = await deps.lookAtFiles?.([write.record.path]);
            return looks === undefined ? write : { ...write, record: { ...write.record, looks } };
        },
        recordWrite(record, by) {
            deps.lineageCollector?.recordFileToolWrite(
                {
                    path: record.path,
                    hash: record.hash,
                    size: record.size,
                    toolName: record.toolName,
                    invocationId: record.invocationId,
                    template: record.template,
                },
                by,
                record.looks,
            );
        },
        keepEarlierRun: () => Promise.resolve(),
    };
}

/** Construction deps of the session-scoped realization — see {@link createSessionWorkspaceMutator}. */
export type SessionWorkspaceMutatorDeps = {
    /** Workspace-root resolution seam — the write coordinates resolve per call from the session's analysis scope. */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /**
     * The provenance seam. On a successful confined write the seam's session
     * emit receives one `write-file` event — hash and size computed in-process
     * from the exact bytes written, attributed to the session's analysis and
     * thread. An unbound session emit records nothing; the write itself
     * proceeds unchanged.
     */
    readonly provenance?: ProvenanceSeam;
    /** Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "record">;
    /** The notice of each file that lands, owned by the thread of the session. See `withSessionItems`. */
    readonly syncSessionFile?: SyncSessionFile;
    readonly logger?: Logger;
};

/**
 * The session-scoped `WorkspaceMutator` realization — the conversation agent's
 * write path. Where `createWorkspaceMutator` closes over fixed per-step
 * coordinates, this one serves every analysis from one construction: each call
 * resolves the workspace root from the session's analysis scope, and the write
 * prefix IS that root — the agent modifies its own analysis tree freely, while
 * `..` traversal, a foreign analysis, and the symlink escapes stay refused by
 * the same gauntlet. It cannot write the staged inputs or the files of a run:
 * a write there comes back `read_only`, and the reason names the directory of
 * the chat.
 *
 * A write here runs under no run and no step, so its provenance is a session
 * observation, not a collector record: each successful write emits one
 * `write-file` session event (see `provenance/seam.ts`).
 */
export function createSessionWorkspaceMutator(deps: SessionWorkspaceMutatorDeps): WorkspaceMutator {
    const logger = (deps.logger ?? createNoopLogger()).named("workspace-mutator");
    const observe = bindSessionEmit(deps.provenance, logger);
    const { provRecorder } = deps;
    const keep = async (facts: () => readonly ProvFact[]): Promise<void> => {
        if (provRecorder !== undefined) unwrapOrThrow(await provRecorder.record(facts()));
    };
    const threadOf = (session: AgentSession): string => {
        const { threadId } = analysisScopeOf(session.scope);
        // A host stores a file outside a run for its thread, thus a write with no thread must not land.
        if (threadId === undefined) throw new Error("a session write needs the thread of its session");
        return threadId;
    };
    const followLanding = async (ctx: CallOfTool, { analysisId, path, hash, size, toolName }: WriteRecord, content: Uint8Array): Promise<void> => {
        const file = fileOf({ analysisId, path }, { kind: "written", hash, size, isLast: true });
        await keep(() => [{ type: "turn_file_written", ...turnCallOf(ctx), tool: toolName, file }]);
        const owner = { kind: "thread", threadId: threadOf(ctx.session) } as const;
        await syncWrittenFile(deps.syncSessionFile, logger, { session: ctx.session, owner, path, hash, size, content });
    };
    return {
        async writeFile({ path, content, toolName, ctx, beforeLand }) {
            const { invocationId, session } = ctx;
            const scope = analysisScopeOf(session.scope);
            const threadId = threadOf(session);
            // A call that can have no fact throws here, before its file lands.
            if (provRecorder !== undefined) turnCallOf(ctx);
            const landedWrite = (landed: ConfinedWriteOk): LandedWrite => {
                const record: WriteRecord = {
                    analysisId: scope.analysisId,
                    path: landed.relative,
                    hash: computeSha256(landed.bytes),
                    size: landed.bytes.length,
                    toolName,
                    invocationId,
                    threadId,
                };
                return { status: "ok", path: landed.agentPath, bytesWritten: landed.bytes.length, record };
            };

            // Rejects on an unknown analysis — the loop's dispatch catch maps
            // it to an error tool result, like any unexpected host failure.
            const workspaceRoot = await deps.resolveWorkspaceRoot(scope.analysisId);
            const landed = await confinedWrite({
                workspaceRoot,
                analysisId: scope.analysisId,
                workingDir: workspaceRoot,
                path,
                content,
                invocationId,
                beforeLand: beforeLand === undefined ? undefined : (staged) => beforeLand(landedWrite(staged)),
                sessionDir: conversationSessionDir(threadId),
            });
            if (landed.status !== "ok") return { ...landed, path };
            const write = landedWrite(landed);
            await followLanding(ctx, write.record, landed.bytes);
            return write;
        },
        recordWrite(record, by, session) {
            const event: Extract<SessionProvenanceEvent, { type: "write-file" }> = {
                type: "write-file",
                analysisId: record.analysisId,
                by,
                path: record.path,
                hash: record.hash,
                size: record.size,
                tool: record.toolName,
                invocationId: record.invocationId,
            };
            if (record.threadId !== undefined) event.threadId = record.threadId;
            observe(event, session);
        },
        async keepEarlierRun(ctx, landed) {
            if (landed === null) return keep(() => [{ type: "call_interrupted", ...turnCallOf(ctx) }]);
            for (const write of landed.writes) await followLanding(ctx, write, landed.content);
        },
    };
}
