/**
 * What the script tools over the data reader of the host share: the share of the reads, the new tries, the parts of one answer, and
 * the version of the file.
 */

import { createHash } from "node:crypto";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../../auth/types.js";
import { tenxFilesOf, zarrFilesOf, ZARR_ROOT_NAMES } from "../../input-scan/datasets.js";
import { allWithConcurrency, sleep } from "../../lib/async-utils.js";
import { createSlotQueue } from "../../lib/host-workers.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { projectFileHash } from "../../provenance/types.js";
import { readPathOf } from "../../provenance/workspace-reads.js";
import type { AskDataReader, DataReaderFault, DataReaderFile, DataReaderRead } from "../../workspace/data-reader.js";
import type { FindOutcome, ReadableFile, ReadAccess } from "../../workspace/read-access.js";
import type { ToolContext, ToolError } from "../define-tool.js";
import { isSlidePhoto, SLIDE_PHOTO } from "../lib/slide-photo.js";
import type { OnRead } from "../lib/call-reads.js";
import type { ScriptRead } from "./scratch.js";
import { cutText } from "../../lib/text.js";

/** The reads of all agents of one process at the same time. A person who opens a file waits for the same reader, thus the agents leave it room. */
export const READS_AT_ONCE = 2;
const readerSlots = createSlotQueue(READS_AT_ONCE);

/** The names that one error gives, and the characters of each one. */
export const ERROR_NAMES = 40;
const ERROR_NAME_CHARS = 80;

export type DataReaderToolOpts = {
    /** How long a call asks a busy reader again. The first use of a reader can start it. */
    readonly busyLimitMs: number;
    readonly retryMs: number;
    /** How long a call takes with all its waits and reads. A person waits for it in the chat. */
    readonly callLimitMs: number;
};
export const DEFAULT_DATA_READER_TOOL_OPTS: DataReaderToolOpts = {
    busyLimitMs: 60_000,
    retryMs: 1_000,
    callLimitMs: 110_000,
};

export type DataReaderToolDeps = {
    readonly readAccess: Pick<ReadAccess, "find" | "findEach" | "list">;
    readonly askDataReader: AskDataReader;
};

/** A question of one call. `onRead` takes each file of an answer. */
export type DataReaderCallDeps = DataReaderToolDeps & { readonly onRead: OnRead<ScriptRead> };

/** A question that this file cannot answer, as the line for the agent. */
export type Refusal = { readonly type: "refused"; readonly message: string };
export type Failure = DataReaderFault | Refusal;

export const refusal = (message: string): Refusal => ({
    type: "refused",
    message,
});

/** What each refusal of the reader means for the question of one tool. */
export type RefusedReads = Readonly<Record<"bad_request" | "too_large" | "unsupported", string>>;

export const NO_FILE = "no file is there; find the path with workspace_search or list_files";

/** The answer does not have the form of the contract, for example with parts that do not fit together. */
export const WRONG_ANSWER: DataReaderFault = {
    type: "unavailable",
    message: "The data reader gave an answer that does not fit the question.",
};

const LATE: DataReaderFault = { type: "busy", message: "The data reader took too long. Ask for less of the file, or let an analysis run answer it." };

/** A name of the file as a quoted text, thus no line break and no sentence of a name reads as a part of the error. */
export function quoted(name: string): string {
    return JSON.stringify(cutText(name, ERROR_NAME_CHARS));
}

/** The first names of a list, with the count of the other ones. */
export function namesText(names: readonly string[]): string {
    if (names.length === 0) return "none";
    const shown = names.slice(0, ERROR_NAMES).map(quoted).join(", ");
    return names.length > ERROR_NAMES ? `${shown}, and ${String(names.length - ERROR_NAMES)} more` : shown;
}

/**
 * A list in an answer of the reader. `z.array` reports each wrong entry, and a broken answer of 5 MB has a million of them. This
 * list stops at the first one.
 */
export function answerList<T>(entry: z.ZodType<T>, most = Number.POSITIVE_INFINITY): z.ZodType<T[]> {
    return z
        .custom<readonly unknown[]>((value) => isUnknownArray(value) && value.length <= most)
        .transform((values, ctx) => {
            const entries: T[] = [];
            for (const value of values) {
                const parsed = entry.safeParse(value);
                if (!parsed.success) {
                    ctx.addIssue("a wrong entry");
                    return z.NEVER;
                }
                entries.push(parsed.data);
            }
            return entries;
        });
}

/** The files of one question, in the order of the contract of the reader. */
export type AskedFiles = readonly [ReadableFile, ...ReadableFile[]];

export type AskFile = <T>(read: DataReaderRead, answer: z.ZodType<T>) => Promise<Result<T, DataReaderFault>>;

/** Ask about files at one version. A busy reader is asked again until `until`, and no wait goes on after `limit`. */
function askerOf(
    { askDataReader }: DataReaderToolDeps,
    {
        session,
        files,
        signal: cancelled,
        limit,
        until,
        retryMs,
    }: {
        session: AgentSession;
        files: AskedFiles;
        signal: AbortSignal;
        limit: AbortSignal;
        until: number;
        retryMs: number;
    },
): AskFile {
    const readerFile = ({ target, version, size }: ReadableFile): DataReaderFile => ({ root: target.root, path: target.relative, version, size });
    const [first, ...others] = files;
    const signal = AbortSignal.any([cancelled, limit]);
    const isLate = (): boolean => limit.aborted && !cancelled.aborted;
    const askOnce = async (free: () => void, read: DataReaderRead): Promise<Result<unknown, DataReaderFault>> => {
        try {
            return await askDataReader(session, {
                files: [readerFile(first), ...others.map(readerFile)],
                read,
                signal,
            });
        } finally {
            free();
        }
    };
    return async (read, answer) => {
        for (;;) {
            const free = await readerSlots.acquire(signal);
            if (free === undefined && isLate()) return err(LATE);
            if (free === undefined)
                throw new Error("the read of the file was cancelled", {
                    cause: signal.reason,
                });
            const given = await askOnce(free, read);
            if (given.isOk()) {
                const parsed = answer.safeParse(given.value);
                return parsed.success ? ok(parsed.data) : err(WRONG_ANSWER);
            }
            if (isLate()) return err(LATE);
            if (given.error.type !== "busy" || Date.now() + retryMs > until) return err(given.error);
            await sleep(retryMs);
        }
    };
}

/**
 * Each part of one answer. The first part names the count of the parts. A part that fails fails the answer, because the sum of the
 * others is a wrong count with no sign of it.
 */
export async function allParts<P extends { readonly parts: number }>(
    askPart: (part: number) => Promise<Result<P, Failure>>,
): Promise<Result<[P, ...P[]], Failure>> {
    const first = await askPart(0);
    if (first.isErr()) return err(first.error);
    const { parts } = first.value;
    const failures: Failure[] = [];
    const others = await allWithConcurrency(
        Array.from({ length: parts - 1 }, (_, at) => async (): Promise<P[]> => {
            // The answer needs each part, thus the parts that wait do not run after a failed one.
            if (failures.length > 0) return [];
            const part = await askPart(at + 1);
            if (part.isOk() && part.value.parts === parts) return [part.value];
            failures.push(part.isErr() ? part.error : WRONG_ANSWER);
            return [];
        }),
        READS_AT_ONCE,
    );
    // A new version starts the question again, also when the read beside it fails for another reason.
    const failure = failures.find(({ type }) => type === "changed") ?? failures[0];
    return failure === undefined ? ok([first.value, ...others.flat()]) : err(failure);
}

function toolError(path: string, failure: Failure, reads: RefusedReads): ToolError {
    const refused = (text: string): ToolError => ({
        error: `${path}: ${text}`,
        retryable: false,
    });
    switch (failure.type) {
        case "refused":
            return refused(failure.message);
        case "changed":
            return refused("the file changes while it is read; read it again when its writer ended");
        case "out_of_scope":
            return refused("the file is outside this analysis");
        case "not_found":
            return refused("the file is not there any more");
        case "bad_request":
        case "too_large":
        case "unsupported":
            return refused(reads[failure.type]);
        case "busy":
            return { error: `${path}: ${failure.message}`, retryable: true };
        case "unavailable":
            return refused(failure.message);
        default: {
            const unhandled: never = failure;
            throw new Error(`unhandled failure of the data reader: ${JSON.stringify(unhandled)}`);
        }
    }
}

type NamedFile = { readonly path: string; readonly file: ReadableFile };

/** The entries of a folder that one call lists. */
const MAX_FOLDER_ENTRIES = 5_000;
/** The most files of a Zarr store that one reader grant takes (`GRANT_FILES`). */
const MAX_ZARR_GRANT_FILES = 1_000;

/** Each file of a folder, optionally walking nested folders recursively. */
export async function filesIn(
    readAccess: Pick<ReadAccess, "list">,
    session: AgentSession,
    folder: string,
    { recursive = false, maxFiles = MAX_FOLDER_ENTRIES }: { readonly recursive?: boolean; readonly maxFiles?: number } = {},
): Promise<Result<NamedFile[], Failure>> {
    const files: NamedFile[] = [];
    let seen = 0;
    let cursor: string | null = null;
    do {
        const listed: Awaited<ReturnType<ReadAccess["list"]>> = await readAccess.list(session, folder, { recursive, cursor });
        const page = unwrapOrThrow(listed);
        if (page.kind !== "ok") return err(page.kind === "not_found" ? refusal(NO_FILE) : { type: page.kind });
        for (const entry of page.entries) {
            if (entry.type === "file") {
                files.push({ path: entry.name, file: entry.file });
                if (files.length > maxFiles) return err(refusal("the folder has too many files for one dataset; an analysis run reads it"));
            }
        }
        seen += page.entries.length;
        cursor = page.nextCursor;
        if (cursor !== null && seen >= MAX_FOLDER_ENTRIES) return err(refusal("the folder has too many files for one dataset; an analysis run reads it"));
    } while (cursor !== null);
    return ok(files);
}

function oneFile(found: FindOutcome): Result<AskedFiles, Failure> {
    switch (found.kind) {
        case "file":
            return ok([found.file]);
        case "not_found":
            return err(refusal(NO_FILE));
        case "out_of_scope":
            return err({ type: "out_of_scope" });
        case "directory":
            return err(refusal("this is a folder, and the data reader opens one file, a 10x matrix folder, or a Zarr store"));
        default: {
            const unhandled: never = found;
            throw new Error(`unhandled outcome: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** Find the one file that is at `path`. */
export async function findOneFile({ readAccess }: DataReaderToolDeps, session: AgentSession, path: string): Promise<Result<AskedFiles, Failure>> {
    return oneFile(unwrapOrThrow(await readAccess.find(session, path)));
}

/** Find the file of rows that is at `path`, the three files of a 10x matrix folder, or the members of a Zarr store folder. */
export async function findRows({ readAccess }: DataReaderToolDeps, session: AgentSession, path: string): Promise<Result<AskedFiles, Failure>> {
    const found = unwrapOrThrow(await readAccess.find(session, path));
    if (found.kind !== "directory" || found.target === undefined) return oneFile(found);
    const folder = found.target.canonical;
    const top = await filesIn(readAccess, session, folder);
    if (top.isErr()) return err(top.error);
    const matrix = tenxFilesOf(top.value);
    if (matrix !== undefined) {
        const [numbers, cells, features] = matrix;
        return ok([numbers.file, cells.file, features.file]);
    }
    if (!top.value.some(({ path: name }) => ZARR_ROOT_NAMES.includes(name))) return oneFile(found);
    return (await filesIn(readAccess, session, folder, { recursive: true, maxFiles: MAX_ZARR_GRANT_FILES })).andThen((all): Result<AskedFiles, Failure> => {
        const ordered = zarrFilesOf(all);
        if (ordered === undefined) return oneFile(found);
        const [root, ...rest] = ordered;
        return ok([root.file, ...rest.map(({ file }) => file)]);
    });
}

/** Find the one image that is at `path`, and refuse the photo of the label of a slide. */
export async function findImage(deps: DataReaderToolDeps, session: AgentSession, path: string): Promise<Result<AskedFiles, Failure>> {
    const found = await findOneFile(deps, session, path);
    if (found.isErr()) return err(found.error);
    return (await isSlidePhoto(deps.readAccess, session, found.value[0].target.canonical)) ? err(refusal(SLIDE_PHOTO)) : ok(found.value);
}

/** The path and the version of one file, or of the dataset of some files: its folder, and a version that changes with each file. */
export function datasetOf(files: AskedFiles): { readonly path: string; readonly version: string } {
    const [first, ...others] = files;
    if (others.length === 0) return { path: readPathOf(first.target), version: first.version };
    const versions = files.map((file) => `${file.target.canonical}\n${file.version}\n`).join("");
    return {
        path: readPathOf(first.target).slice(0, readPathOf(first.target).lastIndexOf("/")),
        version: `sha256:${createHash("sha256").update(versions).digest("hex")}`,
    };
}

/**
 * The answer of `answerOf` about the files that `findFiles` gives, with the path and the version of the first one. A failure gives its
 * reads too, because its reason can name a part of a file. `path` is what the caller asked for.
 */
export async function answerAboutFiles<A extends object>(
    deps: DataReaderCallDeps,
    opts: DataReaderToolOpts,
    { session, signal }: Pick<ToolContext, "session" | "signal">,
    {
        path,
        refused,
        findFiles = () => findOneFile(deps, session, path),
        answerOf,
    }: {
        readonly path: string;
        readonly refused: RefusedReads;
        readonly findFiles?: () => Promise<Result<AskedFiles, Failure>>;
        readonly answerOf: (ask: AskFile, files: AskedFiles) => Promise<Result<A, Failure>>;
    },
): Promise<Result<{ path: string; version: string } & A, ToolError>> {
    const until = Date.now() + opts.busyLimitMs;
    const limit = AbortSignal.timeout(opts.callLimitMs);
    let failure: Failure = { type: "changed" };
    let reads: readonly ScriptRead[] = [];
    // A new version of a file starts the question again one time, because the parts of two versions do not add up.
    for (let tries = 0; tries < 2 && failure.type === "changed"; tries += 1) {
        const found = await findFiles();
        if (found.isErr()) return err(toolError(path, found.error, refused));
        const files = found.value;
        const askFiles = askerOf(deps, { session, files, signal, limit, until, retryMs: opts.retryMs });
        const seen = { isRead: false };
        const answer = await answerOf(
            async (read, form) =>
                (await askFiles(read, form)).map((given) => {
                    seen.isRead = true;
                    return given;
                }),
            files,
        );
        // The bytes never reach the host, thus no checksum exists, and the version names them.
        reads = seen.isRead
            ? files.map(({ version, size, ...file }) => ({ path: readPathOf(file.target), hash: projectFileHash(version), size, read: { version, size } }))
            : [];
        if (answer.isErr()) {
            failure = answer.error;
            continue;
        }
        for (const read of reads) deps.onRead(read);
        return ok({ path: readPathOf(files[0].target), version: files[0].version, ...answer.value });
    }
    for (const read of reads) deps.onRead(read);
    return err(toolError(path, failure, refused));
}
