/**
 * The workspace read seam — `{ readFile, readBytes, list, stat }` over the read view of a session. A
 * construction-time dependency (see the harness-durable-runtime spec): the composition root builds one
 * `WorkspaceFilesystem` and passes it to tool factories.
 *
 * Each read goes through `ReadAccess` (`workspace/read-access.ts`), the one component that decides a host read: the own
 * tree, the staged files of each source of the view at `/project/{sourceId}`, and the tree of each other analysis that
 * the person can read at `/{analysisId}`. A read of the own tree falls back to an embedder-supplied presigned URL when
 * the file is not on the disk. The seam writes no provenance — a read tool records its reads in the lineage of a step
 * itself — and does not depend on any sandbox.
 *
 * Relative paths resolve against the caller-supplied `workingDir` (frame-local, per the harness-workspace-tools spec);
 * when omitted they resolve against the own root, which is the conversation-agent behaviour. Sandbox read tools pass
 * the step working directory so a relative path reads back what a relative write wrote.
 *
 * Failure is modelled as values (see `lib/fs-result.ts`): the public methods return `ResultAsync<…, FsError>`. The
 * `not_found` / `out_of_scope` / `truncated` outcomes are NOT failures — they ride the OK channel as `.kind` data
 * variants. `err(FsError)` is reserved for a genuine I/O failure and for a failure of the port of the view.
 */

import type { FileHandle } from "node:fs/promises";
import { createInterface } from "node:readline";

import { ResultAsync, okAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { type FsError, tryFetch } from "../lib/fs-result.js";
import type { Logger } from "../lib/logger.js";
import { splitLines } from "../lib/text.js";
import type { ListedEntry } from "./confined-open.js";
import type { ResolveWorkspaceRoot } from "./paths.js";
import type { ResolveProjectView } from "./project-view.js";
import { createReadAccess, type ReadAccess, type ReadTarget } from "./read-access.js";

// ── Result types ──────────────────────────────────────────────────────────

/** `target` names the root of the read, its canonical path, and the marker of a file of another analysis. */
export type ReadFileResult =
    | { readonly kind: "ok"; readonly content: Buffer; readonly truncated: false; readonly target: ReadTarget }
    | { readonly kind: "truncated"; readonly content: Buffer; readonly totalSize: number; readonly target: ReadTarget }
    | { readonly kind: "not_found" }
    | { readonly kind: "out_of_scope" };

export type ListEntry = ListedEntry;

/** `target` is absent for the listing of `/project`, whose entries are the sources of the view. */
export type ListResult =
    | { readonly kind: "ok"; readonly entries: readonly ListEntry[]; readonly target?: ReadTarget }
    | { readonly kind: "not_found" }
    | { readonly kind: "out_of_scope" };

export type StatResult =
    | { readonly kind: "ok"; readonly type: "file" | "directory"; readonly size: number; readonly target?: ReadTarget }
    | { readonly kind: "not_found" }
    | { readonly kind: "out_of_scope" };

/** A bounded prefix of a file's raw bytes. `bytes` may be shorter than requested. */
export type ReadBytesResult =
    | { readonly kind: "ok"; readonly bytes: Buffer; readonly target: ReadTarget }
    | { readonly kind: "not_found" }
    | { readonly kind: "out_of_scope" };

// ── Seam interface ────────────────────────────────────────────────────────

export type WorkspaceFilesystem = {
    /** The access component of the reads of this seam. Each other host read of a path that an agent names uses it too. */
    readonly readAccess: ReadAccess;
    /**
     * Read a workspace file. `headLines` / `tailLines` (mutually exclusive,
     * enforced by the caller) constrain the read to the first N / last N
     * complete lines respectively. `maxBytes` is always the outer cap — when
     * it binds before the line cap, the result is `truncated`.
     *
     * `not_found` / `out_of_scope` / `truncated` are OK-channel data variants;
     * `err(FsError)` is a genuine I/O failure.
     */
    readFile(args: {
        readonly session: AgentSession;
        readonly path: string;
        readonly maxBytes?: number;
        readonly headLines?: number;
        readonly tailLines?: number;
        /** Absolute host base for relative paths. Defaults to the analysis root. */
        readonly workingDir?: string;
    }): ResultAsync<ReadFileResult, FsError>;
    /**
     * Read the first `length` bytes of a file, raw.
     *
     * Distinct from `readFile` because that surface is line- and text-oriented — it
     * decodes to UTF-8 for its line windows and its byte cap is an outer bound on a
     * whole-file read, not a prefix request. Magic-byte format detection needs an
     * exact, small prefix of the raw bytes and nothing else.
     *
     * Local files only: a prefix of a presigned object would mean fetching the whole
     * object to read its first 512 bytes, which defeats the bound. An absent local
     * file is `not_found`.
     */
    readBytes(args: {
        readonly session: AgentSession;
        readonly path: string;
        readonly length: number;
        readonly workingDir?: string;
    }): ResultAsync<ReadBytesResult, FsError>;
    list(args: { readonly session: AgentSession; readonly path: string; readonly workingDir?: string }): ResultAsync<ListResult, FsError>;
    stat(args: { readonly session: AgentSession; readonly path: string; readonly workingDir?: string }): ResultAsync<StatResult, FsError>;
};

/**
 * Adapter for fetching files that aren't present locally. The managed
 * realization downloads via object-store presigned URLs; the OSS build omits
 * the fallback (files are local) and tests pass a fake.
 */
export type PresignedFallback = {
    fetch(args: { readonly session: AgentSession; readonly relativePath: string }): Promise<Buffer | null>;
};

export type WorkspaceFilesystemDeps = {
    /** Embedder-supplied workspace-root resolution seam (see workspace/paths.ts). */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** The read view of a session (see workspace/project-view.ts): the same port that the runtime gets. */
    readonly resolveProjectView: ResolveProjectView;
    /** Optional fallback for files of the own tree that are not on the disk. */
    readonly presignedFallback?: PresignedFallback;
    readonly logger?: Logger;
};

// ── Constructor ───────────────────────────────────────────────────────────

export function createWorkspaceFilesystem(deps: WorkspaceFilesystemDeps): WorkspaceFilesystem {
    const { presignedFallback } = deps;
    const readAccess = createReadAccess(deps);

    /**
     * The presigned fallback of a path that is not on the disk: the own root only, because the embedder fetches by the
     * path relative to the analysis of the session.
     */
    function fallbackOf(session: AgentSession, target: ReadTarget | undefined): PresignedFallback | undefined {
        return presignedFallback !== undefined && target?.root.kind === "own" && session.scope.kind === "analysis" ? presignedFallback : undefined;
    }

    return {
        readAccess,

        readFile({ session, path, maxBytes, headLines, tailLines, workingDir }) {
            return readAccess
                .open(session, path, { kind: "file", workingDir }, ({ handle, stats }) => readOpened(handle, stats.size, { maxBytes, headLines, tailLines }))
                .andThen((outcome): ResultAsync<ReadFileResult, FsError> => {
                    if (outcome.kind === "ok") return okAsync<ReadFileResult>({ ...outcome.value, target: outcome.target });
                    if (outcome.kind === "out_of_scope") return okAsync<ReadFileResult>(outcome);
                    const target = outcome.target;
                    const fallback = fallbackOf(session, target);
                    if (fallback === undefined || target === undefined) return okAsync<ReadFileResult>({ kind: "not_found" });
                    return tryFetch("workspace.presignedFetch", () => fallback.fetch({ session, relativePath: target.relative }), target.relative).map(
                        (content): ReadFileResult => {
                            if (content === null) return { kind: "not_found" };
                            const window =
                                headLines !== undefined
                                    ? sliceHeadLines(content, headLines, maxBytes)
                                    : tailLines !== undefined
                                      ? sliceTailLines(content, tailLines, maxBytes)
                                      : capBuffer(content, maxBytes);
                            return { ...window, target };
                        },
                    );
                });
        },

        readBytes({ session, path, length, workingDir }) {
            return readAccess
                .open(session, path, { kind: "file", workingDir }, async ({ handle, stats }) => {
                    const want = Math.max(0, Math.min(length, stats.size));
                    const buf = Buffer.alloc(want);
                    const { bytesRead } = want > 0 ? await handle.read(buf, 0, want, 0) : { bytesRead: 0 };
                    return buf.subarray(0, bytesRead);
                })
                .map((outcome): ReadBytesResult => {
                    if (outcome.kind === "ok") return { kind: "ok", bytes: outcome.value, target: outcome.target };
                    return outcome.kind === "out_of_scope" ? outcome : { kind: "not_found" };
                });
        },

        list({ session, path, workingDir }) {
            return readAccess.list(session, path, { workingDir }).map((listed): ListResult => listed);
        },

        stat({ session, path, workingDir }) {
            return readAccess.stat(session, path, { workingDir }).map((stated): StatResult => stated);
        },
    };
}

// ── Helpers ───────────────────────────────────────────────────────────────

type FileContent =
    | { readonly kind: "ok"; readonly content: Buffer; readonly truncated: false }
    | { readonly kind: "truncated"; readonly content: Buffer; readonly totalSize: number };

/**
 * Read an open file: a window of its first or its last lines, or its bytes, each bounded by `maxBytes`. The handle is
 * the descriptor of the confinement rule, thus each byte comes from the decided file.
 */
async function readOpened(
    handle: FileHandle,
    totalSize: number,
    window: { readonly maxBytes?: number; readonly headLines?: number; readonly tailLines?: number },
): Promise<FileContent> {
    const { maxBytes, headLines, tailLines } = window;
    if (headLines !== undefined) return readHeadLines(handle, totalSize, headLines, maxBytes);
    if (tailLines !== undefined) return readTailLines(handle, totalSize, tailLines, maxBytes);
    if (maxBytes !== undefined && totalSize > maxBytes) {
        const buf = Buffer.alloc(maxBytes);
        await handle.read(buf, 0, maxBytes, 0);
        return { kind: "truncated", content: buf, totalSize };
    }
    return { kind: "ok", content: await handle.readFile(), truncated: false };
}

function capBuffer(content: Buffer, maxBytes: number | undefined): FileContent {
    if (maxBytes !== undefined && content.length > maxBytes) {
        return {
            kind: "truncated",
            content: content.subarray(0, maxBytes),
            totalSize: content.length,
        };
    }
    return { kind: "ok", content, truncated: false };
}

/**
 * Stream the first `headLines` lines, byte-bounded by `maxBytes`. Stops at whichever cap binds first; the stream is
 * destroyed eagerly so a read never goes past the cap into RAM.
 */
async function readHeadLines(handle: FileHandle, totalSize: number, headLines: number, maxBytes: number | undefined): Promise<FileContent> {
    // `autoClose: false` keeps the handle with the confinement rule, which closes it when the read settles.
    const stream = handle.createReadStream({ highWaterMark: 16 * 1024, autoClose: false, start: 0 });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    const collected: string[] = [];
    let bytes = 0;
    let truncated = false;
    try {
        for await (const line of rl) {
            const lineBytes = Buffer.byteLength(line, "utf8") + 1;
            if (maxBytes !== undefined && bytes + lineBytes > maxBytes) {
                truncated = true;
                break;
            }
            collected.push(line);
            bytes += lineBytes;
            if (collected.length >= headLines) break;
        }
    } finally {
        rl.close();
        stream.destroy();
    }
    const content = Buffer.from(collected.join("\n"));
    // Whether the loop exhausted the file or hit the line cap, the agent asked for exactly this window, so this is
    // `ok` not `truncated`. The tool layer reports `mode: "head"` so the agent knows it's a window.
    return truncated ? { kind: "truncated", content, totalSize } : { kind: "ok", content, truncated: false };
}

/**
 * Read the last `tailLines` lines through a window from the end. The window size is bounded by `maxBytes`, so a read
 * never pages in the whole file. If the window doesn't start at offset 0, its first line is partial and is dropped.
 */
async function readTailLines(handle: FileHandle, totalSize: number, tailLines: number, maxBytes: number | undefined): Promise<FileContent> {
    const windowSize = Math.min(totalSize, maxBytes ?? totalSize);
    const offset = totalSize - windowSize;
    const buf = Buffer.alloc(windowSize);
    if (windowSize > 0) await handle.read(buf, 0, windowSize, offset);
    const allLines = splitLines(buf.toString("utf8"));
    const candidateLines = offset > 0 ? allLines.slice(1) : allLines;
    const sliced = candidateLines.length > tailLines ? candidateLines.slice(-tailLines) : candidateLines;
    const content = Buffer.from(sliced.join("\n"));
    const gotEnoughLines = sliced.length >= tailLines || offset === 0;
    return gotEnoughLines ? { kind: "ok", content, truncated: false } : { kind: "truncated", content, totalSize };
}

function sliceHeadLines(content: Buffer, headLines: number, maxBytes: number | undefined): FileContent {
    const capped = maxBytes !== undefined && content.length > maxBytes ? content.subarray(0, maxBytes) : content;
    const lines = splitLines(capped.toString("utf8"));
    const slice = lines.slice(0, headLines);
    const out = Buffer.from(slice.join("\n"));
    if (maxBytes !== undefined && content.length > maxBytes && slice.length < headLines) {
        return { kind: "truncated", content: out, totalSize: content.length };
    }
    return { kind: "ok", content: out, truncated: false };
}

function sliceTailLines(content: Buffer, tailLines: number, maxBytes: number | undefined): FileContent {
    if (maxBytes === undefined || content.length <= maxBytes) {
        const lines = splitLines(content.toString("utf8"));
        const slice = lines.length > tailLines ? lines.slice(-tailLines) : lines;
        return { kind: "ok", content: Buffer.from(slice.join("\n")), truncated: false };
    }
    const window = content.subarray(content.length - maxBytes);
    const lines = splitLines(window.toString("utf8")).slice(1);
    const slice = lines.length > tailLines ? lines.slice(-tailLines) : lines;
    const out = Buffer.from(slice.join("\n"));
    if (slice.length < tailLines) {
        return { kind: "truncated", content: out, totalSize: content.length };
    }
    return { kind: "ok", content: out, truncated: false };
}
