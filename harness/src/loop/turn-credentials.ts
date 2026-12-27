/**
 * The live credential of each chat thread of this process.
 *
 * A chat turn stores no credential in its workflow. The open of a turn puts the
 * credential of the request here, under the thread of the turn. The credential
 * stays after the turn, because a wake turn and a background call of the thread
 * use it after their turn ended. A turn that a recovery runs in a new process
 * finds no entry, thus the function of the host gives its credential, or
 * nothing. A sub-agent of a turn asks for the credential of its thread.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { LanguageModelMiddleware } from "ai";
import { z } from "zod";

import type { AuthContext, Identity } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { errorNameOf } from "../lib/thrown.js";

/** What a credential is for: a thread, and the turn of the thread that asks, when one asks. */
export type CredentialKey = { readonly threadId: string; readonly turnId?: string };

/** The credential of a thread, and the person and the organization that it belongs to. */
export type ThreadCredential = { readonly auth: AuthContext; readonly identity: Identity };

/**
 * The function of the host that gives the credential of a thread that this process holds none for. An async function
 * serves the reads that await it: the claim of a wake turn and the start of a turn. Each other read takes the
 * credential that such a read put into the cache of the process. A host that throws `HostOutage` makes the work wait, and
 * the harness asks again. Each other throw counts as no credential.
 */
export type CredentialFor = (key: CredentialKey) => ThreadCredential | undefined | Promise<ThreadCredential | undefined>;

/**
 * The threads whose credential this process keeps. A thread past the bound loses its entry, the least recent first,
 * and the function of the host then gives its credential.
 */
const KEPT_THREAD_CREDENTIALS = 1_000;

const credentials = new Map<string, ThreadCredential>();
let hostCredential: CredentialFor | undefined;
let logger: Logger = createNoopLogger();
const rootTurn = new AsyncLocalStorage<string>();

export const turnCredentials = {
    /** Keep the credential of a request for its thread. A later put of the thread replaces it. */
    put(threadId: string, { auth, identity }: ThreadCredential): void {
        credentials.delete(threadId);
        credentials.set(threadId, { auth, identity });
        if (credentials.size > KEPT_THREAD_CREDENTIALS) {
            const oldest = credentials.keys().next();
            if (oldest.done !== true) credentials.delete(oldest.value);
        }
    },
    drop(threadId: string): void {
        credentials.delete(threadId);
    },
    /** The person and the organization of the credential that this process holds for the thread. */
    identityOf(threadId: string): Identity | undefined {
        return credentials.get(threadId)?.identity;
    },
    /**
     * The credential of a thread: the live one of this process, else the one that a sync function of the host gives.
     * An async function of the host gives nothing here. Each result of the host fills the cache for a later read.
     */
    of(key: CredentialKey): AuthContext | undefined {
        const live = credentials.get(key.threadId);
        if (live !== undefined) return live.auth;
        const given = hostCredential?.(key);
        if (!(given instanceof Promise)) {
            if (given !== undefined) turnCredentials.put(key.threadId, given);
            return given?.auth;
        }
        void given.then(
            (credential) => {
                if (credential !== undefined && !credentials.has(key.threadId)) turnCredentials.put(key.threadId, credential);
            },
            (error: unknown) => logger.warn("the credential of a thread could not be read", { threadId: key.threadId, ...logger.errorFields(error) }),
        );
        return undefined;
    },
    /**
     * The credential of a thread, with the wait for an async function of the host. A credential that it gives goes into
     * the cache. `hostFirst` asks the host before the cache, for a turn that no person opened: the cache holds the
     * credential of the last open of a person, and that credential can be expired. No credential of the host is then the
     * answer. The cache keeps its entry, because the turn of a person can run in the thread and need it.
     */
    async resolve(key: CredentialKey, options: { readonly hostFirst?: boolean } = {}): Promise<AuthContext | undefined> {
        return await turnCredentials.reader(key, options)();
    },
    /**
     * The read of {@link turnCredentials.resolve}, for a caller that calls it again after an outage of the host. A person
     * can put a credential at any time after the start of the reader, and that credential is newer than each answer of
     * the host.
     */
    reader(key: CredentialKey, options: { readonly hostFirst?: boolean } = {}): () => Promise<AuthContext | undefined> {
        const atStart = credentials.get(key.threadId);
        return async () => {
            const live = credentials.get(key.threadId);
            if (live !== undefined && (options.hostFirst !== true || live !== atStart)) return live.auth;
            const readHost = hostCredential;
            const given = await readHost?.(key);
            const now = credentials.get(key.threadId);
            if (now !== undefined && now !== atStart) return now.auth;
            if (given === undefined) return readHost === undefined ? now?.auth : undefined;
            turnCredentials.put(key.threadId, given);
            return given.auth;
        };
    },
    /** The function of the host for a thread that this process holds no credential for, and the log of its failures. */
    setHostCredential(credentialFor: CredentialFor | undefined, log?: Logger): void {
        hostCredential = credentialFor;
        logger = (log ?? createNoopLogger()).named("harness.credentials");
    },
};

/**
 * The `auth` of a session whose credential can come later: each read goes to `current`, and no credential reads as an
 * empty object. A copy of the session keeps this object, thus each copy sees the credential that a resume puts.
 */
export function liveAuth(current: () => AuthContext | undefined): AuthContext {
    const credential = (): object => current() ?? {};
    return new Proxy(
        {},
        {
            get: (_shell, key): unknown => Reflect.get(credential(), key),
            has: (_shell, key) => Reflect.has(credential(), key),
            ownKeys: () => Reflect.ownKeys(credential()),
            getOwnPropertyDescriptor: (_shell, key) => {
                const descriptor = Reflect.getOwnPropertyDescriptor(credential(), key);
                // A proxy can report a key that its shell does not hold only as configurable.
                return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
            },
        },
    );
}

/**
 * The `identity` of a session whose principal can be replaced on resume: each property read goes to `current`,
 * so copies of the session (`{ ...session, provenance }`) see the live user and org after `work.resume`.
 */
export function liveIdentity(current: () => Identity): Identity {
    return new Proxy(
        { user: "", org: "" },
        {
            get: (_shell, key): unknown => Reflect.get(current(), key),
            has: (_shell, key) => Reflect.has(current(), key),
            ownKeys: () => Reflect.ownKeys(current()),
            getOwnPropertyDescriptor: (_shell, key) => {
                const descriptor = Reflect.getOwnPropertyDescriptor(current(), key);
                // A proxy can report a key that its shell does not hold only as configurable.
                return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
            },
        },
    );
}

/** Run the body of a turn, or of one of its sub-agents, with the id of its root turn in its context. */
export function withRootTurn<T>(turnId: string, body: () => Promise<T>): Promise<T> {
    return rootTurn.run(turnId, body);
}

/** The id of the root chat turn of the body that runs, or `undefined` outside a chat turn. */
export function currentRootTurn(): string | undefined {
    return rootTurn.getStore();
}

/** The error of a model call of a turn whose host gives no credential. The turn pauses on it with the cause `credential`. */
export class TurnCredentialMissingError extends Error {
    constructor() {
        super("The turn has no credential of its user.");
        this.name = "TurnCredentialMissingError";
    }
}

/**
 * A middleware that fails each model call while `credentialOf` gives no credential. It runs inside the step of the
 * call, thus a replay of a recorded call does not read the credential again.
 */
export function credentialGuard(credentialOf: () => AuthContext | undefined): LanguageModelMiddleware {
    const missing = (): boolean => credentialOf() === undefined;
    return {
        specificationVersion: "v4",
        wrapStream: ({ doStream }) => (missing() ? Promise.reject(new TurnCredentialMissingError()) : doStream()),
        wrapGenerate: ({ doGenerate }) => (missing() ? Promise.reject(new TurnCredentialMissingError()) : doGenerate()),
    };
}

/** A link of the chain whose cause is an error. The error of a missing credential is an `Error`, thus the walk follows errors only. */
const CauseLinkSchema = z.looseObject({ cause: z.instanceof(Error) });

/** The depth of a cause chain that the walk reads, as a bound for a chain with a cycle. */
const CAUSE_CHAIN_DEPTH = 8;

/** Whether an error, or an error on its cause chain, is a missing credential of a turn. A replay of a step gives the name again. */
export function isTurnCredentialMissing(err: unknown): boolean {
    let link: unknown = err;
    for (let depth = 0; depth < CAUSE_CHAIN_DEPTH && link !== undefined; depth++) {
        if (errorNameOf(link) === "TurnCredentialMissingError") return true;
        const next = CauseLinkSchema.safeParse(link);
        link = next.success ? next.data.cause : undefined;
    }
    return false;
}
