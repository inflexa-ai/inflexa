import { generateKeyPair, randomBytes, sign, type KeyObject } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";

import { randomUUIDv7 } from "bun";
import { Hono } from "hono";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { READER_READ_PATH, type ReaderGrant, type ReaderStartingDetails } from "../api/reader.ts";
import { messageOf } from "../lib/cause.ts";
import { getLogger } from "../lib/log.ts";
import { present } from "../lib/present.ts";
import { runAfter, withinDeadline } from "../lib/timer.ts";
import { removeReaderContainer, startReaderContainer, type OnReaderStep, type ReaderFault, type RunningReader } from "../modules/infra/reader_container.ts";
import type { ServerEnv } from "./http.ts";
import { closeHandle, DEFAULT_FILE_ROUTE_OPTS, serveHandle, versionTagOf, type OpenFile } from "./routes/files.ts";

/** The life of a grant. The contract of the reader refuses a longer one. */
const GRANT_SECONDS = 300;

/** How long a file stays open after its grant. The reader stops each read before the grant ends, thus this covers only its last request. */
const FILE_GRACE_SECONDS = 5;

/** The most files that are open for grants. */
const MAX_OPEN_FILES = 64;

const SERVER_STOPS: ReaderFault = { reason: "start_failed", message: "The server stops." };

/** The container, the clock of a grant, and the wait of the first use. Tests replace each one. */
export type DataReaderOpts = {
    readonly start: (storagePort: number, signal: AbortSignal, onStep: OnReaderStep) => Promise<Result<RunningReader, ReaderFault>>;
    readonly remove: () => Promise<void>;
    /** How long a use waits for a start. A longer start goes on, and the use gets `starting`. */
    readonly startWaitMs: number;
    readonly grantSeconds: number;
    readonly fileGraceSeconds: number;
};

/** The production {@link DataReaderOpts}. */
export const DEFAULT_DATA_READER_OPTS: DataReaderOpts = {
    start: startReaderContainer,
    remove: removeReaderContainer,
    startWaitMs: 5_000,
    grantSeconds: GRANT_SECONDS,
    fileGraceSeconds: FILE_GRACE_SECONDS,
};

/** Why a use of the reader gets no reader now. */
export type ReaderUseError =
    { readonly type: "starting"; readonly step: ReaderStartingDetails } | { readonly type: "unavailable"; readonly fault: ReaderFault };

/** The data reader of one server process: its container, and the files that it can read. */
export type DataReader = {
    /**
     * A grant for the open file `handle`, whose stat is `facts`. The reader takes the handle: it closes it at the end of the
     * grant, or at once for an error. `name` is the file name that the reader sees.
     */
    grant(handle: OpenFile, facts: BigIntStats, name: string): Promise<Result<ReaderGrant, ReaderUseError>>;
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
    /** The granted files by their secret, the oldest first. */
    readonly files: Map<string, GrantedFile>;
    close(): Promise<void>;
};

const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** `name` with `_` for each character that the grant contract refuses in a path. The reader uses the name only for its extension. */
function grantName(name: string): string {
    // `toWellFormed` replaces a lone surrogate, which the contract refuses too.
    return Array.from(basename(name).toWellFormed())
        .map((char) => {
            const code = char.codePointAt(0) ?? 0;
            return char === "\\" || code < 0x20 || (code >= 0x7f && code <= 0x9f) ? "_" : char;
        })
        .join("");
}

async function openFileListener(): Promise<FileListener> {
    const { publicKey, privateKey } = await promisify(generateKeyPair)("rsa", { modulusLength: 2048 });
    const keyId = randomUUIDv7();
    const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyId, use: "sig", alg: "RS256" }] };
    const files = new Map<string, GrantedFile>();

    const app = new Hono<ServerEnv>();
    app.get("/keys", (c) => c.json(keys));
    app.get("/files/:secret", async (c) => {
        const file = files.get(c.req.param("secret"));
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
        return serveHandle(c, DEFAULT_FILE_ROUTE_OPTS, shared, file.name, { download: false, headers: {}, notAFile: () => c.body(null, 404) });
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });

    return {
        // Bun types the port as optional for a listener on a Unix socket.
        port: present(server.port, "the port of a TCP listener"),
        key: privateKey,
        keyId,
        files,
        close: async () => {
            await server.stop(true);
            await Promise.all([...files.keys()].map((secret) => closeFile(files, secret)));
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

/**
 * Make the data reader of one server process. Nothing starts before the first use. All uses share one start, and a use after a
 * failed start, or after the container ended, starts again. The key and the open files belong to the process, thus a grant stays
 * valid across a new container.
 */
export function createDataReader(opts: DataReaderOpts = DEFAULT_DATA_READER_OPTS): DataReader {
    const stopping = new AbortController();
    let leftover: Promise<void> = Promise.resolve();
    let listener: Promise<FileListener> | null = null;
    let running: Promise<Result<RunningReader, ReaderFault>> | null = null;
    /** The start in `running`. Each start has its own object, thus a late step of an old one changes nothing. */
    let begun: { step: ReaderStartingDetails } = { step: { reason: "start" } };

    async function launch(own: { step: ReaderStartingDetails }): Promise<Result<RunningReader, ReaderFault>> {
        await leftover;
        const opening = (listener ??= openFileListener());
        // The next use opens a new listener after a failure.
        opening.catch(() => {
            if (listener === opening) listener = null;
        });
        const { port } = await opening;
        if (stopping.signal.aborted) return err(SERVER_STOPS);
        return opts.start(port, stopping.signal, (next) => {
            own.step = next;
        });
    }

    /** The reader that runs, or the shared start of one. */
    async function use(): Promise<Result<RunningReader, ReaderUseError>> {
        if (stopping.signal.aborted) return err({ type: "unavailable", fault: SERVER_STOPS });
        if (running === null) {
            begun = { step: { reason: "start" } };
            const launched = launch(begun)
                .catch((cause: unknown): Result<RunningReader, ReaderFault> => {
                    getLogger("reader").error({ err: cause }, "the start of the data reader failed");
                    return err({ reason: "start_failed", message: messageOf(cause) });
                })
                .then((started) => {
                    if (started.isErr() && running === launched) running = null;
                    return started;
                });
            running = launched;
        }
        const outcome = await withinDeadline(running, opts.startWaitMs);
        if (outcome.kind === "timeout") return err({ type: "starting", step: begun.step });
        return outcome.value.mapErr((fault) => ({ type: "unavailable", fault }));
    }

    return {
        async grant(handle, facts, name) {
            const reader = await use();
            if (reader.isErr() || listener === null) {
                await closeHandle(handle);
                return reader.isErr() ? err(reader.error) : err({ type: "starting", step: begun.step });
            }
            const { files, key, keyId } = await listener;
            // The stop closes the files of the listener one time, thus no file may come after it.
            if (stopping.signal.aborted) {
                await closeHandle(handle);
                return err({ type: "unavailable", fault: SERVER_STOPS });
            }
            const secret = randomBytes(32).toString("base64url");
            const versionTag = versionTagOf(facts);
            const cancelEnd = runAfter((opts.grantSeconds + opts.fileGraceSeconds) * 1000, () => void closeFile(files, secret), { unref: true });
            files.set(secret, { handle, versionTag, name, cancelEnd });
            const [oldest] = files.keys();
            if (files.size > MAX_OPEN_FILES && oldest !== undefined) await closeFile(files, oldest);

            const issued = Math.floor(Date.now() / 1000);
            const ends = issued + opts.grantSeconds;
            const file = { path: grantName(name), url: `${reader.value.storageOrigin}/files/${secret}`, headers: {}, size: Number(facts.size) };
            const content = `${base64url({ alg: "RS256", typ: "JWT", kid: keyId })}.${base64url({ aud: "data-reader", iat: issued, exp: ends, files: [file] })}`;
            const grant = `${content}.${sign("RSA-SHA256", Buffer.from(content), key).toString("base64url")}`;
            return ok({ readerUrl: READER_READ_PATH, grant, versionTag, expiresAt: new Date(ends * 1000).toISOString() });
        },

        async read(request) {
            const pending = use();
            // `use` sets `running` before its first wait, thus this is the container that the read goes to.
            const used = running;
            const reader = await pending;
            if (reader.isErr()) return err(reader.error);
            const answer = await ResultAsync.fromPromise(
                fetch(`${reader.value.baseUrl}/read`, {
                    method: "POST",
                    // The answer passes with its `Content-Length`, thus no coding may change its length on the way.
                    headers: { "Content-Type": request.headers.get("Content-Type") ?? "", "Accept-Encoding": "identity" },
                    body: request.body,
                    redirect: "error",
                    signal: request.signal,
                }),
                (cause) => cause,
            );
            if (answer.isOk()) return ok(answer.value);
            if (!request.signal.aborted) {
                getLogger("reader").warn({ err: answer.error }, "the data reader did not answer, the next use starts it again");
                if (running === used) running = null;
            }
            return err({ type: "gone" });
        },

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
