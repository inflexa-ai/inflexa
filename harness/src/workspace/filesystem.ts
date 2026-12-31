/**
 * The workspace read seam: `{ readFile, list, stat }` over the read view of a session. A construction-time
 * dependency (see the harness-durable-runtime spec): the composition root builds one `WorkspaceFilesystem` and passes it
 * to tool factories.
 *
 * Each read goes through `ReadAccess` (`workspace/read-access.ts`), the one component that decides a host read, and then
 * through the port of the host (`workspace/host-files.ts`). The seam writes no provenance, because a read tool records
 * its reads in the lineage of a step itself, and it does not depend on any sandbox.
 *
 * A relative path resolves against `workingDir`, a canonical path, thus a relative read of a step gives back what a
 * relative write of the step wrote. Absent: the own root.
 *
 * A failure is a value (see `lib/fs-result.ts`). `not_found`, `out_of_scope`, `changed`, and `truncated` are data on the
 * ok channel. An `err` is a failure of the host or of the port of the view.
 */

import { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { computeSha256 } from "../lib/fs-helpers.js";
import type { FsError } from "../lib/fs-result.js";
import { splitLines } from "../lib/text.js";
import type { ReadPart } from "../provenance/workspace-reads.js";
import {
    createReadAccess,
    type ListOptions,
    type ListOutcome,
    type OpenFile,
    type ReadAccess,
    type ReadAccessDeps,
    type ReadableFile,
    type ReadOptions,
    type ReadTarget,
} from "./read-access.js";

// ── Result types ──────────────────────────────────────────────────────────

type NoBytes =
    | { readonly kind: "not_found" }
    | { readonly kind: "out_of_scope" }
    /** The file changes now: it changed again after a new listing. */
    | { readonly kind: "changed" };

/**
 * `target` names the root of the read, its canonical path, and the marker of a file of another analysis. `version` is the version of the read bytes.
 * `size` is the size of the whole file, also when `content` is a window of its lines. `part` says which bytes of the disk `content` comes
 * from: the text of a window has other line ends.
 */
export type ReadFileResult =
    | {
          readonly kind: "ok";
          readonly content: Buffer;
          readonly truncated: false;
          readonly target: ReadTarget;
          readonly version: string;
          readonly size: number;
          readonly part: ReadPart;
      }
    | {
          readonly kind: "truncated";
          readonly content: Buffer;
          readonly size: number;
          readonly target: ReadTarget;
          readonly version: string;
          readonly part: ReadPart;
      }
    | NoBytes;

/** `target` is absent for `/project`. */
export type StatResult =
    | { readonly kind: "ok"; readonly type: "file"; readonly size: number; readonly version: string; readonly target: ReadTarget }
    | { readonly kind: "ok"; readonly type: "directory"; readonly size: 0; readonly target?: ReadTarget }
    | { readonly kind: "not_found" }
    | { readonly kind: "out_of_scope" };

// ── Seam interface ────────────────────────────────────────────────────────

export type WorkspaceFilesystem = {
    /** The access component of the reads of this seam. Each other host read of a path that an agent names uses it too. */
    readonly readAccess: ReadAccess;
    /**
     * Read a file. `headLines` and `tailLines` (at most one of them, which the caller makes sure of) give the first or
     * the last complete lines. `maxBytes` is always the outer cap: when it binds before the line cap, the result is
     * `truncated`.
     */
    readFile(
        args: ReadOptions & {
            readonly session: AgentSession;
            readonly path: string | ReadableFile;
            readonly maxBytes?: number;
            readonly headLines?: number;
            readonly tailLines?: number;
        },
    ): ResultAsync<ReadFileResult, FsError>;
    list(args: ListOptions & { readonly session: AgentSession; readonly path: string }): ResultAsync<ListOutcome, FsError>;
    stat(args: ReadOptions & { readonly session: AgentSession; readonly path: string }): ResultAsync<StatResult, FsError>;
};

// ── Constructor ───────────────────────────────────────────────────────────

export function createWorkspaceFilesystem(deps: ReadAccessDeps): WorkspaceFilesystem {
    const readAccess = createReadAccess(deps);
    return {
        readAccess,

        readFile: ({ session, path, maxBytes, headLines, tailLines, workingDir }) =>
            readAccess
                .open(session, path, { workingDir }, (file) => contentOf(file, { maxBytes, headLines, tailLines }))
                .map((outcome): ReadFileResult =>
                    outcome.kind === "ok" ? { ...outcome.value, target: outcome.file.target, version: outcome.file.version } : outcome,
                ),

        list: ({ session, path, ...options }) => readAccess.list(session, path, options),

        stat: ({ session, path, workingDir }) =>
            readAccess.find(session, path, { workingDir }).map((found): StatResult => {
                switch (found.kind) {
                    case "file":
                        return { kind: "ok", type: "file", size: found.file.size, version: found.file.version, target: found.file.target };
                    case "directory":
                        return { kind: "ok", type: "directory", size: 0, target: found.target };
                    default:
                        return found;
                }
            }),
    };
}

// ── Helpers ───────────────────────────────────────────────────────────────

type FileContent =
    | { readonly kind: "ok"; readonly content: Buffer; readonly truncated: false; readonly size: number; readonly part: ReadPart }
    | { readonly kind: "truncated"; readonly content: Buffer; readonly size: number; readonly part: ReadPart };

type LineWindow = { readonly maxBytes?: number; readonly headLines?: number; readonly tailLines?: number };

/** The bytes of the first range of a window of lines. Each next range is two times as long. */
const LINE_RANGE_BYTES = 64 * 1024;

const NEWLINE = 0x0a;

async function contentOf(open: OpenFile, { maxBytes, headLines, tailLines }: LineWindow): Promise<FileContent> {
    const { size } = open.file;
    if (headLines !== undefined) return headOf(open, headLines, Math.min(size, maxBytes ?? size));
    if (tailLines !== undefined) return tailOf(open, tailLines, Math.min(size, maxBytes ?? size));
    if (maxBytes !== undefined && size > maxBytes) {
        const content = await open.bytes(0, maxBytes);
        return { kind: "truncated", content, size, part: readPartOf(content, 0, size) };
    }
    const content = await open.bytes(0, size);
    return { kind: "ok", content, truncated: false, size, part: readPartOf(content, 0, size) };
}

/** What a read of `bytes` from the offset `from` of a file of `size` bytes got. A read of no byte of a file has no range. */
export function readPartOf(bytes: Buffer, from: number, size: number): ReadPart {
    if (bytes.length === size) return { digest: computeSha256(bytes) };
    return bytes.length === 0 ? {} : { ranges: { unit: "bytes", spans: [[from, from + bytes.length - 1]] }, digest: computeSha256(bytes) };
}

/** The offset after the line end number `count`, or the length when the bytes hold fewer. */
function endOfLine(bytes: Buffer, count: number): number {
    let end = 0;
    for (let line = 0; line < count; line++) {
        const at = bytes.indexOf(NEWLINE, end);
        if (at < 0) return bytes.length;
        end = at + 1;
    }
    return end;
}

function countNewlines(bytes: Uint8Array): number {
    let count = 0;
    for (let at = bytes.indexOf(NEWLINE); at >= 0; at = bytes.indexOf(NEWLINE, at + 1)) count++;
    return count;
}

/** The first complete lines, up to `cap` bytes. A file with fewer lines gives its last line with no line end too. */
async function headOf(open: OpenFile, headLines: number, cap: number): Promise<FileContent> {
    const { size } = open.file;
    const parts: Buffer[] = [];
    let read = 0;
    let ends = 0;
    for (let step = LINE_RANGE_BYTES; read < cap && ends < headLines; step *= 2) {
        const part = await open.bytes(read, Math.min(step, cap - read));
        parts.push(part);
        read += part.length;
        ends += countNewlines(part);
    }
    const bytes = Buffer.concat(parts);
    const lines = splitLines(bytes.toString("utf8"));
    const whole = ends < headLines && read === size;
    // The text after the last line end is a line only at the end of the file.
    const complete = whole && lines.at(-1) !== "" ? lines : lines.slice(0, -1);
    const content = Buffer.from(complete.slice(0, headLines).join("\n"));
    const part = readPartOf(whole ? bytes : bytes.subarray(0, endOfLine(bytes, Math.min(headLines, ends))), 0, size);
    return ends >= headLines || whole ? { kind: "ok", content, truncated: false, size, part } : { kind: "truncated", content, size, part };
}

/** The last lines, from at most `cap` bytes at the end. */
async function tailOf(open: OpenFile, tailLines: number, cap: number): Promise<FileContent> {
    const { size } = open.file;
    let bytes = Buffer.alloc(0);
    // A line end at the end of the file closes the last line. One line end more than the lines is necessary, because the
    // text before the first one is a part of a line.
    const ends = (): number => countNewlines(bytes) - (bytes.at(-1) === NEWLINE ? 1 : 0);
    for (let step = LINE_RANGE_BYTES; bytes.length < cap && ends() <= tailLines; step *= 2) {
        const length = Math.min(step, cap - bytes.length);
        bytes = Buffer.concat([await open.bytes(size - bytes.length - length, length), bytes]);
    }
    const text = splitLines(bytes.toString("utf8"));
    const lines = text.at(-1) === "" ? text.slice(0, -1) : text;
    const complete = bytes.length < size ? lines.slice(1) : lines;
    const sliced = complete.length > tailLines ? complete.slice(-tailLines) : complete;
    const content = Buffer.from(sliced.join("\n"));
    const start = endOfLine(bytes, text.length - (text.at(-1) === "" ? 1 : 0) - sliced.length);
    const part = readPartOf(bytes.subarray(start), size - bytes.length + start, size);
    return sliced.length >= tailLines || bytes.length === size
        ? { kind: "ok", content, truncated: false, size, part }
        : { kind: "truncated", content, size, part };
}
