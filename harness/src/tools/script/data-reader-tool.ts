/**
 * What the script tools over the data reader of the host share: the share of the reads, the new tries, the parts of one answer, and
 * the version of the file.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../../auth/types.js";
import { allWithConcurrency, sleep } from "../../lib/async-utils.js";
import { createSlotQueue } from "../../lib/host-workers.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { projectFileHash } from "../../provenance/types.js";
import type { AskDataReader, DataReaderFault, DataReaderRead } from "../../workspace/data-reader.js";
import type { ReadableFile, ReadAccess } from "../../workspace/read-access.js";
import { withToolCallRecord, type ToolContext, type ToolError, type WithToolCallRecord } from "../define-tool.js";
import type { ScriptFileEffect } from "./file-tools.js";

/** The reads of all agents of one process at the same time. A person who opens a file waits for the same reader, thus the agents leave it room. */
export const READS_AT_ONCE = 2;
const readerSlots = createSlotQueue(READS_AT_ONCE);

/** The names that one error gives, and the characters of each one. */
export const ERROR_NAMES = 40;
const ERROR_NAME_CHARS = 80;

/** How long a call asks a busy reader again. The first use of a reader can start it. */
export type DataReaderToolOpts = {
    readonly busyLimitMs: number;
    readonly retryMs: number;
};
export const DEFAULT_DATA_READER_TOOL_OPTS: DataReaderToolOpts = {
    busyLimitMs: 60_000,
    retryMs: 1_000,
};

export type DataReaderToolDeps = {
    readonly readAccess: Pick<ReadAccess, "find">;
    readonly askDataReader: AskDataReader;
};

/** A question that this file cannot answer, as the line for the agent. */
export type Refusal = { readonly type: "refused"; readonly message: string };
export type Failure = DataReaderFault | Refusal;

export const refusal = (message: string): Refusal => ({
    type: "refused",
    message,
});

/** What each refusal of the reader means for the question of one tool. */
export type RefusedReads = Readonly<Record<"bad_request" | "too_large" | "unsupported", string>>;

/** The answer does not have the form of the contract, for example with parts that do not fit together. */
export const WRONG_ANSWER: DataReaderFault = {
    type: "unavailable",
    message: "The data reader gave an answer that does not fit the question.",
};

/** A name of the file as a quoted text, thus no line break and no sentence of a name reads as a part of the error. */
export function quoted(name: string): string {
    return JSON.stringify(name.length > ERROR_NAME_CHARS ? `${name.slice(0, ERROR_NAME_CHARS)}…` : name);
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

export type AskFile = <T>(read: DataReaderRead, answer: z.ZodType<T>) => Promise<Result<T, DataReaderFault>>;

/** Ask about one file at one version. A busy reader is asked again until `until`. */
function askerOf(
    { askDataReader }: DataReaderToolDeps,
    {
        session,
        file,
        signal,
        until,
        retryMs,
    }: {
        session: AgentSession;
        file: ReadableFile;
        signal: AbortSignal;
        until: number;
        retryMs: number;
    },
): AskFile {
    const { target, version, size } = file;
    const askOnce = async (free: () => void, read: DataReaderRead): Promise<Result<unknown, DataReaderFault>> => {
        try {
            return await askDataReader(session, {
                root: target.root,
                file: { path: target.relative, version, size },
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
            if (free === undefined)
                throw new Error("the read of the file was cancelled", {
                    cause: signal.reason,
                });
            const given = await askOnce(free, read);
            if (given.isOk()) {
                const parsed = answer.safeParse(given.value);
                return parsed.success ? ok(parsed.data) : err(WRONG_ANSWER);
            }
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

/** The answer of `answerOf` about the file at `path`, with its path, its version, and the read in the call record. */
export async function answerAboutFile<A extends object>(
    deps: DataReaderToolDeps,
    opts: DataReaderToolOpts,
    { session, signal }: Pick<ToolContext, "session" | "signal">,
    {
        path,
        refused,
        answerOf,
    }: {
        readonly path: string;
        readonly refused: RefusedReads;
        readonly answerOf: (ask: AskFile) => Promise<Result<A, Failure>>;
    },
): Promise<Result<WithToolCallRecord<{ path: string; version: string } & A, ScriptFileEffect>, ToolError>> {
    const until = Date.now() + opts.busyLimitMs;
    let failure: Failure = { type: "changed" };
    // A new version of the file starts the question again one time, because the parts of two versions do not add up.
    for (let tries = 0; tries < 2 && failure.type === "changed"; tries += 1) {
        const found = unwrapOrThrow(await deps.readAccess.find(session, path));
        if (found.kind === "not_found") return err(toolError(path, refusal("no file is there; find the path with workspace_search or list_files"), refused));
        if (found.kind === "out_of_scope") return err(toolError(path, { type: "out_of_scope" }, refused));
        if (found.kind === "directory")
            return err(toolError(path, refusal("this is a folder, and the data reader opens one file; an analysis run reads a Zarr store"), refused));
        const { file } = found;
        const answer = await answerOf(
            askerOf(deps, {
                session,
                file,
                signal,
                until,
                retryMs: opts.retryMs,
            }),
        );
        if (answer.isErr()) {
            failure = answer.error;
            continue;
        }
        const { root, relative, canonical } = file.target;
        const read = root.kind === "own" ? relative : canonical;
        // The bytes never reach the host, thus no checksum exists, and the version names them.
        const effect: ScriptFileEffect = {
            reads: [
                {
                    path: read,
                    hash: projectFileHash(file.version),
                    size: file.size,
                },
            ],
        };
        return ok(withToolCallRecord({ path: read, version: file.version, ...answer.value }, effect));
    }
    return err(toolError(path, failure, refused));
}
