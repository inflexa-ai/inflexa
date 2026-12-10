import { Hono, type Context } from "hono";
import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { ModelList } from "../../api/machine.ts";
import type {
    ConnectionCallbackBody,
    ConnectionModelsBody,
    ConnectionSignInBody,
    ConnectionSignInFrame,
    ConnectionWritten,
    DirectConnectionBody,
} from "../../api/setup.ts";
import { ensureReady, type ContainerRuntime } from "../../lib/container.ts";
import { selectedRuntime, wireProtocolSchema } from "../../lib/config.ts";
import type { FsError } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { checkEndpointHost, type HostRefusal } from "../../lib/model_endpoint.ts";
import { onShutdown } from "../../lib/shutdown.ts";
import { isHeaderToken, isWhitespace } from "../../lib/text.ts";
import { endpointRoot } from "../../modules/harness/config.ts";
import { deliverCallback, pastedCallbackUrl } from "../../lib/oauth_callback.ts";
import {
    listDirectConnectionModels,
    providerCallbackUrl,
    signInProvider,
    writeProbedDirectConnection,
    type DirectWriteError,
} from "../../modules/infra/setup.ts";
import { isVendorSlug } from "../../modules/infra/setup_answers.ts";
import { OAUTH_ACCOUNT_KINDS, type OAuthAccountKind } from "../../modules/infra/oauth_accounts.ts";
import type { ServerBoot } from "../boot.ts";
import type { ServerLifecycle } from "../lifecycle.ts";
import { SETUP_RUN_CONFLICT, type SetupService } from "../setup.ts";
import { apiError, holdConnection, internalError, readBody, sseResponse, type ServerEnv } from "../http.ts";

/** The work of the connection routes. Tests replace each one, because no cli test runs a container or an endpoint. */
export type SetupConnectionRouteOpts = {
    /** The selected container engine, when it answers, or why it does not. The read writes no config. */
    readonly engine: () => Promise<Result<ContainerRuntime, string>>;
    readonly signIn: typeof signInProvider;
    readonly write: typeof writeProbedDirectConnection;
    readonly listModels: typeof listDirectConnectionModels;
    /** Why the host of a base URL of the client is refused, or ok. Real: {@link checkEndpointHost}. */
    readonly checkHost: (baseURL: string) => Promise<Result<void, HostRefusal>>;
    readonly deliver: typeof deliverCallback;
    /** Run `hook` at the stop of the server. Real: `onShutdown`. */
    readonly onShutdown: (hook: () => Promise<void>) => void;
};

/** The production {@link SetupConnectionRouteOpts}. */
export const DEFAULT_SETUP_CONNECTION_ROUTE_OPTS: SetupConnectionRouteOpts = {
    engine: selectedEngine,
    signIn: signInProvider,
    write: writeProbedDirectConnection,
    listModels: listDirectConnectionModels,
    checkHost: (baseURL) => checkEndpointHost(baseURL),
    deliver: (url) => deliverCallback(url),
    onShutdown,
};

const schemeSchema = z.enum(["x-api-key", "bearer"]);

/** The longest text of a field of a body. A key, a command, or a URL needs far less, and a larger body only costs memory and store space. */
const MAX_FIELD_LENGTH = 8192;

const directConnectionBody = z.object({
    provider: z.string().max(MAX_FIELD_LENGTH).refine(isVendorSlug, "A vendor slug: lowercase letters, digits, `.`, `_`, and `-`"),
    baseURL: z
        .string()
        .max(MAX_FIELD_LENGTH)
        // A user name or a password in the URL is a credential, and the URL goes into config.json.
        .refine((value) => {
            // White space (also a Unicode space) or a control character is an error of the paste, and the URL parser would
            // drop or encode it silently.
            for (const char of value) if (char <= " " || (char >= "\x7f" && char <= "\x9f") || isWhitespace(char)) return false;
            if (!URL.canParse(value)) return false;
            const url = new URL(value);
            // A query or a fragment breaks each probe URL that the server appends to the root. The text is read, not
            // the parsed URL, because a bare `?` or `#` gives an empty `search` or `hash`.
            return ["http:", "https:"].includes(url.protocol) && url.username === "" && url.password === "" && !value.includes("?") && !value.includes("#");
        }, "An http or https URL with no white space, no user name, no password, no query, and no fragment")
        // The `URL` form is ASCII (a host in punycode, a path in percent-encoding): the stored key holds the base URL,
        // and the Keychain gives back a value that is not ASCII in a different form.
        .transform(endpointRoot),
    protocol: wireProtocolSchema.optional(),
    model: z.string().min(1).max(MAX_FIELD_LENGTH).optional(),
    credential: z.discriminatedUnion("kind", [
        z.object({
            kind: z.literal("key"),
            // The message names no text of the key: a zod message never quotes the value.
            key: z.string().max(MAX_FIELD_LENGTH).refine(isHeaderToken, "A key of visible ASCII characters, with no space and no line break"),
            scheme: schemeSchema.optional(),
        }),
        z.object({
            kind: z.literal("command"),
            command: z.string().min(1).max(MAX_FIELD_LENGTH),
            scheme: schemeSchema,
            format: z.enum(["raw", "exec-credential"]).optional(),
            ttlMs: z.number().int().positive().optional(),
        }),
    ]),
}) satisfies z.ZodType<DirectConnectionBody>;

const connectionModelsBody = directConnectionBody.omit({ model: true }) satisfies z.ZodType<ConnectionModelsBody>;

const signInBody = z.object({ provider: z.enum(OAUTH_ACCOUNT_KINDS) }) satisfies z.ZodType<ConnectionSignInBody>;

const callbackBody = z.object({ url: z.string().max(MAX_FIELD_LENGTH) }) satisfies z.ZodType<ConnectionCallbackBody>;

/** The engine of the config, with no detection: the engine step of the setup selects it. */
async function selectedEngine(): Promise<Result<ContainerRuntime, string>> {
    const rt = selectedRuntime();
    if (rt === null) return err("No container engine is selected. Select an engine first.");
    const ready = await ensureReady(rt);
    return ready.isErr() ? err(ready.error.message) : ok(rt);
}

/** The answer to a base URL whose host the policy refuses: the reason, also on the field, as the body check gives it. */
function refusedHost(c: Context, reason: string): Response {
    return apiError(c, "validation_error", reason, { formErrors: [], fieldErrors: { baseURL: [reason] } });
}

/** The lock of a sign-in. `callbackOpen` is true while the login container waits for its callback. */
type SignInLock = { readonly kind: "sign_in"; readonly provider: OAuthAccountKind; callbackOpen: boolean };

/**
 * The connection routes of the setup, under `/api/v1/setup/connection`: the write of a direct connection, the models of
 * a direct connection before its write, the provider sign-in, and the delivery of a pasted callback. A change is refused
 * while a boot runs, because the boot reads the connection, and while the server stops. One change runs at a time:
 * the callback port of a provider is fixed, and a write during a sign-in would lose to the record of the sign-in. A
 * change that succeeds starts a boot attempt, or restarts a `ready` server.
 */
export function setupConnectionRoutes<R>(
    boot: ServerBoot<R>,
    setup: Pick<SetupService, "connection" | "setupRun">,
    lifecycle: Pick<ServerLifecycle, "requestRestart" | "stopping" | "restarting">,
    opts: SetupConnectionRouteOpts = DEFAULT_SETUP_CONNECTION_ROUTE_OPTS,
): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    // The change that runs now. Only a sign-in has a callback, thus only it names a provider. The login container
    // publishes the callback port only from the authorization URL until the login settles. Before and after that, a
    // different local process can hold the port, and a pasted callback carries the code, thus `callbackOpen` gates it.
    let running: { readonly kind: "write" } | SignInLock | null = null;
    // True when the config holds a change of the `models` block that the `ready` runtime does not use: a restart that did
    // not start, or a sign-in that failed after its record. A runtime stays `ready` in its process, thus the flag lasts
    // until a restart starts.
    let unapplied = false;
    // Stops the sign-in that runs now, and settles at its end.
    let stopLogin: (() => Promise<void>) | null = null;
    // A stop ends the requests of a listing that runs. A helper command of the listing stops at its own limit.
    const listingStop = new AbortController();
    opts.onShutdown(async () => {
        listingStop.abort();
        await stopLogin?.();
    });

    // A boot reads the connection, thus a change waits for the end of the boot, and for the end of an `inflexa setup` run
    // that writes it. A stop starts no successor, thus a change
    // then would not reach a runtime. A boot or a stop can start while a change runs, thus the change reads this again
    // before its first write.
    const stateRefusal = (): string | null => {
        if (setup.setupRun() !== null) return SETUP_RUN_CONFLICT;
        if (boot.state().phase === "starting") return "The model connection cannot change while the server boots. Try again when the boot ends.";
        if (lifecycle.stopping() !== null) return "The model connection cannot change while the server stops. Try again after its next start.";
        return null;
    };
    const refusal = (): string | null => {
        const refused = stateRefusal();
        if (refused !== null) return refused;
        if (running !== null) return "A different change of the model connection runs now. Wait for it to end.";
        return null;
    };

    /**
     * Apply a change that succeeded. Before `ready`, a boot attempt reads it. A `ready` runtime keeps the connection
     * of its boot, thus a change of the saved `models` block restarts the server, the same as a settings change: the
     * stop drains the turns, and the successor boots on the new connection. A new stored key for the same connection
     * leaves the block the same, and it reaches the runtime at the next request that the endpoint refuses. A stop that
     * started after the write starts no successor, and the next start of the server reads the change, but a restart
     * that started after it boots a successor on the change. Gives whether a restart runs.
     */
    const apply = (changed: boolean): Result<boolean, FsError> => {
        if (boot.state().phase !== "ready") {
            void boot.start();
            return ok(false);
        }
        if (lifecycle.stopping() !== null) return ok(lifecycle.restarting());
        if (!unapplied && !changed) return ok(false);
        const restarted = lifecycle.requestRestart("drain");
        unapplied = restarted.isErr();
        return restarted.map(() => true);
    };

    routes.put("/", async (c) => {
        // The probes reach an endpoint and can run a helper command, thus the response can come after 10 s.
        holdConnection(c);
        const body = await readBody(c, directConnectionBody);
        if (body.isErr()) return body.error;
        const refused = refusal();
        if (refused !== null) return apiError(c, "conflict", refused);
        running = { kind: "write" };
        // The lock covers the lookup of the host, which comes before the helper command and the first request. The
        // signal of the request aborts the requests of the probes when the client goes away. A helper command does not
        // read it, thus the lock can stay until the limit of the command.
        let written: Result<boolean, DirectWriteError>;
        try {
            const host = await opts.checkHost(body.value.baseURL);
            if (host.isErr()) return refusedHost(c, host.error.reason);
            // A boot or a stop can start during the lookup, and the helper command of the write runs before its refusal.
            const late = stateRefusal();
            if (late !== null) return apiError(c, "conflict", late);
            written = await opts.write(body.value, { signal: c.req.raw.signal, refusal: stateRefusal });
        } finally {
            running = null;
        }
        if (written.isErr()) {
            const e = written.error;
            switch (e.type) {
                case "rejected":
                    return apiError(c, "validation_error", e.message);
                case "model_required":
                    return apiError(c, "validation_error", e.message, { formErrors: [], fieldErrors: { model: [e.message] } });
                case "refused":
                    return apiError(c, "conflict", e.message);
                case "write_failed":
                    return internalError(c, e, "write the model connection");
                default: {
                    const exhaustive: never = e;
                    throw new Error(`unhandled direct write error: ${JSON.stringify(exhaustive)}`);
                }
            }
        }
        const applied = apply(written.value);
        if (applied.isErr()) return internalError(c, applied.error.cause, "start the successor of the server after a connection change");
        return c.json<ConnectionWritten>({ connection: await setup.connection(), restarting: applied.value });
    });

    // The listing writes nothing, thus it takes no connection lock, and a boot does not refuse it. It runs a helper
    // command of the client and reaches a host of the client, thus one listing runs at a time, and a stop refuses it: a
    // command that starts in a stop outlives the server. The command and the requests can take more than 10 s.
    let listing = false;
    routes.post("/models", async (c) => {
        holdConnection(c);
        const body = await readBody(c, connectionModelsBody);
        if (body.isErr()) return body.error;
        const stopping = "The server stops. List the models after its next start.";
        if (lifecycle.stopping() !== null) return apiError(c, "conflict", stopping);
        if (listing) return apiError(c, "conflict", "A different listing of the models runs now. Wait for it to end.");
        listing = true;
        try {
            const host = await opts.checkHost(body.value.baseURL);
            if (host.isErr()) return refusedHost(c, host.error.reason);
            // A stop can start during the lookup, and a command that starts in a stop outlives the server.
            if (lifecycle.stopping() !== null) return apiError(c, "conflict", stopping);
            const listed = await opts.listModels(body.value, AbortSignal.any([c.req.raw.signal, listingStop.signal]));
            return listed.match(
                (models) => c.json<ModelList>(models),
                (refused) => apiError(c, "validation_error", refused),
            );
        } finally {
            listing = false;
        }
    });

    // The response waits for the person at the browser. It streams, because the client must show the authorization
    // page before the sign-in ends.
    routes.post("/sign-in", async (c) => {
        holdConnection(c);
        const body = await readBody(c, signInBody);
        if (body.isErr()) return body.error;
        const refused = refusal();
        if (refused !== null) return apiError(c, "conflict", refused);
        const { provider } = body.value;
        // The lock is set before the engine read, thus a second request in the same moment gets 409.
        const signIn: SignInLock = { kind: "sign_in", provider, callbackOpen: false };
        running = signIn;
        // A stop of the server also stops the login: its container holds the fixed callback port, which a sign-in on
        // the successor needs. The stop can come during the engine read, thus the handle exists from here on, and a
        // login that starts after the abort ends before its container starts.
        const stopped = new AbortController();
        const login = { ended: Promise.resolve() };
        stopLogin = async () => {
            stopped.abort();
            await login.ended;
        };
        const release = (): void => {
            running = null;
            stopLogin = null;
        };
        // A throw of the engine read must free the lock too: only the `finally` of the sign-in frees it after this.
        const read = await ResultAsync.fromPromise(opts.engine(), (cause) => cause);
        if (read.isErr()) {
            release();
            return internalError(c, read.error, "read the container engine");
        }
        const engine = read.value;
        if (engine.isErr()) {
            release();
            return apiError(c, "unavailable", engine.error);
        }
        // The engine read can take seconds, and a boot or a stop can start in that time.
        const late = stateRefusal();
        if (late !== null) {
            release();
            return apiError(c, "conflict", late);
        }
        const rt = engine.value;
        return sseResponse(async (writer) => {
            const signingIn = opts
                .signIn(rt, provider, {
                    onAuthorize: (url, callback) => {
                        signIn.callbackOpen = true;
                        writer.send({ type: "authorize", url, callbackUrl: callback.href } satisfies ConnectionSignInFrame);
                    },
                    onLoginEnded: () => {
                        signIn.callbackOpen = false;
                    },
                    signal: AbortSignal.any([writer.signal, stopped.signal]),
                    refusal: stateRefusal,
                })
                .finally(release);
            // Only the end counts for the stop: the stream reports the outcome.
            login.ended = signingIn.then(
                (outcome) =>
                    outcome.match(
                        () => undefined,
                        () => undefined,
                    ),
                () => undefined,
            );
            const signedIn = await signingIn;
            if (signedIn.isErr()) {
                // A step after the record can fail, for example the restart of the proxy.
                if (boot.state().phase === "ready" && signedIn.error.changed) unapplied = true;
                writer.send({ type: "failed", error: { error: "unavailable", message: signedIn.error.message } } satisfies ConnectionSignInFrame);
                return;
            }
            apply(signedIn.value).match(
                (restarting) => writer.send({ type: "signed_in", restarting } satisfies ConnectionSignInFrame),
                (e) => {
                    getLogger("server").error({ err: e.cause }, "could not start the successor of the server after a sign-in");
                    const message = "The sign-in is saved, but the server could not restart to apply it.";
                    writer.send({ type: "failed", error: { error: "internal_error", message } } satisfies ConnectionSignInFrame);
                },
            );
        });
    });

    routes.post("/sign-in/callback", async (c) => {
        const body = await readBody(c, callbackBody);
        if (body.isErr()) return body.error;
        if (running?.kind !== "sign_in" || !running.callbackOpen) return apiError(c, "conflict", "No sign-in waits for a callback.");
        const url = pastedCallbackUrl(body.value.url, providerCallbackUrl(running.provider));
        if (url.isErr()) return apiError(c, "validation_error", `Not sent: ${url.error}`);
        const delivered = await opts.deliver(url.value);
        // The URL was good, thus a failed delivery is a state of the login, for example a login that ended.
        if (delivered.isErr()) return apiError(c, "conflict", `Not sent: ${delivered.error}`);
        return c.body(null, 204);
    });

    return routes;
}
