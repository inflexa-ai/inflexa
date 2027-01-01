import { generateKeyPair, randomBytes, sign, type KeyObject } from "node:crypto";
import { basename } from "node:path";
import { promisify } from "node:util";

import { dataReaderAnswer, dataReaderBody, type DataReaderFault } from "@inflexa-ai/harness/workspace/data-reader.js";
import { randomUUIDv7 } from "bun";
import { Hono } from "hono";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { READER_READ_PATH, type ReaderGrant, type ReaderStartingDetails } from "../api/reader.ts";
import { messageOf } from "../lib/cause.ts";
import { LOOPBACK_HOST } from "../lib/env.ts";
import { getLogger } from "../lib/log.ts";
import { present } from "../lib/present.ts";
import { runAfter, withinDeadline } from "../lib/timer.ts";
import { removeReaderContainer, startReaderContainer, type OnReaderStep, type ReaderFault, type RunningReader } from "../modules/infra/reader_container.ts";
import type { AskedFile, AskedFiles, AskOpenFiles } from "../modules/harness/reader_questions.ts";
import type { ServerEnv } from "./http.ts";
import { closeHandle, DEFAULT_FILE_ROUTE_OPTS, serveHandle, versionTagOf, type OpenFile } from "./routes/files.ts";

/** The life of a grant. The contract of the reader refuses a longer one. */
const GRANT_SECONDS = 300;

/** How long a file stays open after its grant. The reader stops each read before the grant ends, thus this covers only its last request. */
const FILE_GRACE_SECONDS = 5;

/** The most files that are open for the grants of the pages. */
const MAX_OPEN_FILES = 64;

/** Chunk size for the internal listener that streams byte ranges to the reader container (up to 8 MiB per range). */
const READER_FILE_ROUTE_OPTS = { ...DEFAULT_FILE_ROUTE_OPTS, chunkBytes: 1024 * 1024 };

/** A page asks again each second. A browser lets the timers of a hidden page run one time each minute, thus a shorter limit would end a download that a hidden page waits for. */
const DOWNLOAD_IDLE_MS = 90_000;

const SERVER_STOPS: ReaderFault = { reason: "start_failed", message: "The server stops." };

/** The container, the clock of a grant, and the wait of the first use. Tests replace each one. */
export type DataReaderOpts = {
    readonly start: (storagePort: number, signal: AbortSignal, onStep: OnReaderStep) => Promise<Result<RunningReader, ReaderFault>>;
    readonly remove: () => Promise<void>;
    /** How long a use waits for a start. A longer start goes on, and the use gets `starting`. */
    readonly startWaitMs: number;
    /** How long a download of the image goes on after the last request of a page. */
    readonly downloadIdleMs: number;
    /** How long the next start waits for the end of such a download. An engine command that ignores its stop must not block the reader for ever. */
    readonly downloadEndMs: number;
    readonly grantSeconds: number;
    readonly fileGraceSeconds: number;
};

/** The production {@link DataReaderOpts}. */
export const DEFAULT_DATA_READER_OPTS: DataReaderOpts = {
    start: startReaderContainer,
    remove: removeReaderContainer,
    startWaitMs: 5_000,
    downloadIdleMs: DOWNLOAD_IDLE_MS,
    downloadEndMs: 10_000,
    grantSeconds: GRANT_SECONDS,
    fileGraceSeconds: FILE_GRACE_SECONDS,
};

/** Why a use of the reader gets no reader now. */
export type ReaderUseError =
    { readonly type: "starting"; readonly step: ReaderStartingDetails } | { readonly type: "unavailable"; readonly fault: ReaderFault };

/** The data reader of one server process: its container, and the files that it can read. */
export type DataReader = {
    /**
     * A grant for some open files, in the order of the contract of the reader. The reader takes the handles: it closes them at
     * the end of the grant, or at once for an error.
     */
    grant(files: AskedFiles): Promise<Result<ReaderGrant, ReaderUseError>>;
    /**
     * The answer to one question of an agent about some open files. The caller keeps their handles, and no read uses one after
     * the promise settles. Thus the many reads of an agent never close a file that a page has open.
     */
    ask: AskOpenFiles;
    /** Send a read to the container. `gone` tells that the container did not answer, and the next use starts a new one. */
    read(request: Request): Promise<Result<Response, ReaderUseError | { readonly type: "gone" }>>;
    /** Remove the container that a killed server left. Each start waits for it. */
    removeLeftover(): void;
    /** End the reader: no later use starts one. */
    stop(): Promise<void>;
};

type GrantedFile = { readonly handle: OpenFile; readonly versionTag: string; readonly name: string; readonly cancelEnd: () => void };

/** The listener that the container reads from. It is not the API: it serves the public key and the granted files, and nothing else. */
type FileListener = {
    readonly port: number;
    readonly key: KeyObject;
    readonly keyId: string;
    /** The granted files of the pages by their secret, the oldest first. */
    readonly files: Map<string, GrantedFile>;
    /** The files of the questions of the agents. Each one ends with its answer, thus they are few, and they take no place of a page. */
    readonly asked: Map<string, GrantedFile>;
    close(): Promise<void>;
};

const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The version of all files together: another one when one of them changes. */
export function versionTagOfFiles(files: AskedFiles): string {
    return files.map(({ facts }) => versionTagOf(facts)).join(",");
}

/** `grantPath` when given, else `basename(name)`, with `_` for each character that the grant contract refuses in a path. */
function grantName(name: string, grantPath?: string): string {
    let raw = grantPath === undefined ? basename(name) : grantPath;
    while (raw.startsWith("/")) raw = raw.slice(1);
    // `toWellFormed` replaces a lone surrogate, which the contract refuses too.
    return Array.from(raw.toWellFormed())
        .map((char) => {
            const code = char.codePointAt(0) ?? 0;
            return char === "\\" || code < 0x20 || (code >= 0x7f && code <= 0x9f) ? "_" : char;
        })
        .join("");
}

/** Why an agent gets no answer now. A start and a container that ended are each worth a new try. */
function faultOf(error: ReaderUseError | { readonly type: "gone" }): DataReaderFault {
    switch (error.type) {
        case "gone":
            return { type: "busy", message: "The data reader ended, and it starts again." };
        case "starting":
            return {
                type: "busy",
                message:
                    error.step.reason === "download"
                        ? "The first use downloads the data reader. Ask again in a minute."
                        : "The data reader starts. Ask again in a moment.",
            };
        case "unavailable":
            return { type: "unavailable", message: error.fault.message };
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled reader error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

async function openFileListener(): Promise<FileListener> {
    const { publicKey, privateKey } = await promisify(generateKeyPair)("rsa", { modulusLength: 2048 });
    const keyId = randomUUIDv7();
    const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyId, use: "sig", alg: "RS256" }] };
    const files = new Map<string, GrantedFile>();
    const asked = new Map<string, GrantedFile>();

    const app = new Hono<ServerEnv>();
    app.get("/keys", (c) => c.json(keys));
    app.get("/files/:secret", async (c) => {
        const secret = c.req.param("secret");
        const file = files.get(secret) ?? asked.get(secret);
        if (file === undefined) return c.body(null, 404);
        const facts = await ResultAsync.fromPromise(file.handle.stat({ bigint: true }), (cause) => cause);
        // The reader reads 412 as a file that changed.
        if (facts.isErr() || versionTagOf(facts.value) !== file.versionTag) return c.body(null, 412);
        // Each range uses the one open file, thus the end of a response must not close it.
        const shared: OpenFile = {
            // The facts that passed the check, thus a change between two stats cannot pass as the granted version.
            stat: () => Promise.resolve(facts.value),
            read: (buffer, offset, length, position) => file.handle.read(buffer, offset, length, position),
            close: () => Promise.resolve(),
        };
        return serveHandle(c, READER_FILE_ROUTE_OPTS, shared, file.name, { download: false, headers: {}, notAFile: () => c.body(null, 404) });
    });
    const server = Bun.serve({ hostname: LOOPBACK_HOST, port: 0, fetch: app.fetch });

    return {
        // Bun types the port as optional for a listener on a Unix socket.
        port: present(server.port, "the port of a TCP listener"),
        key: privateKey,
        keyId,
        files,
        asked,
        close: async () => {
            await server.stop(true);
            await Promise.all([files, asked].flatMap((some) => [...some.keys()].map((secret) => closeFile(some, secret))));
        },
    };
}

async function closeFile(files: Map<string, GrantedFile>, secret: string): Promise<void> {
    const file = files.get(secret);
    if (file === undefined) return;
    files.delete(secret);
    file.cancelEnd();
    await closeHandle(file.handle);
}

/** One start of the container: its step, the end of its download when no page waits for it, and the stop of the watch for that. */
type ReaderStart = { step: ReaderStartingDetails; readonly unwanted: AbortController; endWatch: () => void };

function newStart(): ReaderStart {
    return { step: { reason: "start" }, unwanted: new AbortController(), endWatch: () => undefined };
}

/**
 * Make the data reader of one server process. Nothing starts before the first use. All uses share one start, and a use after a
 * failed start, or after the container ended, starts again. The key and the open files belong to the process, thus a grant stays
 * valid across a new container.
 */
export function createDataReader(opts: DataReaderOpts = DEFAULT_DATA_READER_OPTS): DataReader {
    const stopping = new AbortController();
    /** What must end before a start: the removal of the container of a killed server, or a download that no page waits for. */
    let leftover: Promise<void> = Promise.resolve();
    let listener: Promise<FileListener> | null = null;
    let running: Promise<Result<RunningReader, ReaderFault>> | null = null;
    /** The start in `running`. Each start has its own object, thus a late step of an old one changes nothing. */
    let begun = newStart();

    /** A download that no page waits for ends. Each request for the reader sets the limit again. */
    function watchDownload(start: ReaderStart): void {
        start.endWatch();
        if (start.step.reason !== "download") return;
        start.endWatch = runAfter(
            opts.downloadIdleMs,
            () => {
                getLogger("reader").info("no page waits for the data reader, its download ends");
                // The next request starts a new download, and does not join the one that ends. The new one and the stop of the
                // server wait for that end, because each start uses the one name of the container.
                if (begun === start && running !== null) {
                    leftover = withinDeadline(running, opts.downloadEndMs).then(() => undefined);
                    running = null;
                }
                start.unwanted.abort();
            },
            { unref: true },
        );
    }

    async function launch(own: ReaderStart): Promise<Result<RunningReader, ReaderFault>> {
        await leftover;
        const opening = (listener ??= openFileListener());
        // The next use opens a new listener after a failure.
        opening.catch(() => {
            if (listener === opening) listener = null;
        });
        const { port } = await opening;
        if (stopping.signal.aborted) return err(SERVER_STOPS);
        return opts.start(port, AbortSignal.any([stopping.signal, own.unwanted.signal]), (next) => {
            if (begun !== own || own.unwanted.signal.aborted) return;
            const begins = next.reason !== own.step.reason;
            own.step = next;
            // The size of the download comes late, and it is no request of a page.
            if (begins) watchDownload(own);
        });
    }

    /** The reader that runs, or the shared start of one. */
    async function use(): Promise<Result<RunningReader, ReaderUseError>> {
        if (stopping.signal.aborted) return err({ type: "unavailable", fault: SERVER_STOPS });
        if (running === null) {
            const own = newStart();
            begun = own;
            const launched = launch(own)
                .catch((cause: unknown): Result<RunningReader, ReaderFault> => {
                    getLogger("reader").error({ err: cause }, "the start of the data reader failed");
                    return err({ reason: "start_failed", message: messageOf(cause) });
                })
                .then((started) => {
                    own.endWatch();
                    own.step = { reason: "start" };
                    if (started.isErr() && running === launched) running = null;
                    return started;
                });
            running = launched;
        } else watchDownload(begun);
        const outcome = await withinDeadline(running, opts.startWaitMs);
        if (outcome.kind === "timeout") return err({ type: "starting", step: begun.step });
        return outcome.value.mapErr((fault) => ({ type: "unavailable", fault }));
    }

    /** A grant for some files, and its end before its time. */
    async function granted(
        opened: AskedFiles,
        by: "files" | "asked",
    ): Promise<Result<{ readonly grant: ReaderGrant; readonly end: () => Promise<void> }, ReaderUseError>> {
        const closeAll = async (): Promise<void> => {
            await Promise.all(opened.map(({ handle }) => closeHandle(handle)));
        };
        const reader = await use();
        if (reader.isErr() || listener === null) {
            await closeAll();
            return reader.isErr() ? err(reader.error) : err({ type: "starting", step: begun.step });
        }
        const { [by]: files, key, keyId } = await listener;
        // The stop closes the files of the listener one time, thus no file may come after it.
        if (stopping.signal.aborted) {
            await closeAll();
            return err({ type: "unavailable", fault: SERVER_STOPS });
        }
        const secrets = opened.map(({ handle, facts, name }) => {
            const secret = randomBytes(32).toString("base64url");
            const cancelEnd = runAfter((opts.grantSeconds + opts.fileGraceSeconds) * 1000, () => void closeFile(files, secret), { unref: true });
            files.set(secret, { handle, versionTag: versionTagOf(facts), name, cancelEnd });
            return secret;
        });
        // The files of a question end with it, and one multi-file grant (such as a Zarr store) never evicts its own handles.
        const keepAtLeast = Math.max(MAX_OPEN_FILES, secrets.length);
        if (by === "files") await Promise.all([...files.keys()].slice(0, Math.max(0, files.size - keepAtLeast)).map((oldest) => closeFile(files, oldest)));

        const issued = Math.floor(Date.now() / 1000);
        const ends = issued + opts.grantSeconds;
        const claimed = opened.map(({ facts, name, grantPath }, at) => ({
            path: grantName(name, grantPath),
            url: `${reader.value.storageOrigin}/files/${present(secrets[at], "the secret of a file")}`,
            headers: {},
            size: Number(facts.size),
        }));
        const content = `${base64url({ alg: "RS256", typ: "JWT", kid: keyId })}.${base64url({ aud: "data-reader", iat: issued, exp: ends, files: claimed })}`;
        const grant = `${content}.${sign("RSA-SHA256", Buffer.from(content), key).toString("base64url")}`;
        return ok({
            grant: { readerUrl: READER_READ_PATH, grant, versionTag: versionTagOfFiles(opened), expiresAt: new Date(ends * 1000).toISOString() },
            end: async () => {
                await Promise.all(secrets.map((secret) => closeFile(files, secret)));
            },
        });
    }

    async function send(
        body: ReadableStream | string | null,
        contentType: string,
        signal: AbortSignal,
    ): Promise<Result<Response, ReaderUseError | { readonly type: "gone" }>> {
        const pending = use();
        // `use` sets `running` before its first wait, thus this is the container that the read goes to.
        const used = running;
        const reader = await pending;
        if (reader.isErr()) return err(reader.error);
        const answer = await ResultAsync.fromPromise(
            fetch(`${reader.value.baseUrl}/read`, {
                method: "POST",
                // The answer passes with its `Content-Length`, thus no coding may change its length on the way.
                headers: { "Content-Type": contentType, "Accept-Encoding": "identity" },
                body,
                redirect: "error",
                signal,
            }),
            (cause) => cause,
        );
        if (answer.isOk()) return ok(answer.value);
        if (!signal.aborted) {
            getLogger("reader").warn({ err: answer.error }, "the data reader did not answer, the next use starts it again");
            if (running === used) running = null;
        }
        return err({ type: "gone" });
    }

    return {
        async grant(files) {
            return (await granted(files, "files")).map(({ grant }) => grant);
        },

        async ask([first, ...others], read, signal) {
            const lent = ({ handle, facts, name, grantPath }: AskedFile): AskedFile => ({
                facts,
                name,
                grantPath,
                handle: {
                    stat: (options) => handle.stat(options),
                    read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
                    close: () => Promise.resolve(),
                },
            });
            const made = await granted([lent(first), ...others.map(lent)], "asked");
            if (made.isErr()) return err(faultOf(made.error));
            try {
                const answer = await send(dataReaderBody(made.value.grant.grant, read), "application/json", signal);
                return answer.isErr() ? err(faultOf(answer.error)) : await dataReaderAnswer(answer.value);
            } finally {
                await made.value.end();
            }
        },

        read: (request) => send(request.body, request.headers.get("Content-Type") ?? "", request.signal),

        removeLeftover() {
            leftover = opts.remove();
        },

        async stop() {
            stopping.abort();
            await leftover;
            // No use, thus no container and no listener.
            const opened = listener;
            if (opened === null) return;
            // The start sees the abort. The removal comes after it, thus no container starts behind it.
            await running?.then(() => undefined);
            await opts.remove();
            await opened.then((open) => open.close()).catch(() => undefined);
        },
    };
}
