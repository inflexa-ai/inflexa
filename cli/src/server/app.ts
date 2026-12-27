import { timingSafeEqual } from "node:crypto";

import type { McpServerFailure } from "@inflexa-ai/harness";
import { Hono, type MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";

import { db } from "../db/primary.ts";
import { getLogger } from "../lib/log.ts";
import { SERVER_PROOF_PATH, serverProof } from "../lib/server_proof.ts";
import { isAsciiDigits } from "../lib/text.ts";
import { createCustomizationService, defaultCustomizationOpts } from "../modules/customization/service.ts";
import { createLicenseGate, type LicenseGateOpts } from "../modules/license/gate.ts";
import { createUpdateService, DEFAULT_UPDATE_OPTS, type UpdateOpts } from "../modules/update/service.ts";
import { describeCause } from "../lib/cause.ts";
import type { ServerBoot } from "./boot.ts";
import type { DataReader } from "./data_reader.ts";
import { SIGN_IN_AGAIN_MESSAGE, SIGN_IN_PATH, sessionCookieName, type BrowserSessionStore } from "./browser_session.ts";
import { apiError, listenerPort, type ServerEnv } from "./http.ts";
import type { ServerLifecycle } from "./lifecycle.ts";
import type { SetupService } from "./setup.ts";
import { analysisGuard } from "./analysis_guard.ts";
import { aboutMeRoutes } from "./routes/about_me.ts";
import { analysisCollectionRoutes, analysisRoutes, DEFAULT_ANALYSIS_LIST_OPTS, DEFAULT_ANALYSIS_ROUTE_OPTS } from "./routes/analyses.ts";
import { anchorRoutes, DEFAULT_ANCHOR_ROUTE_OPTS } from "./routes/anchors.ts";
import { artifactRoutes } from "./routes/artifacts.ts";
import { attentionRoutes, DEFAULT_ATTENTION_ROUTE_OPTS } from "./routes/attention.ts";
import { browserSessionRoutes } from "./routes/browser_session.ts";
import { conversationRoutes, DEFAULT_CONVERSATION_ROUTE_OPTS } from "./routes/conversation.ts";
import { customizationRoutes } from "./routes/customization.ts";
import { evidenceRoutes } from "./routes/evidence.ts";
import { evidencePinRoutes } from "./routes/evidence_pins.ts";
import { fileRegionRoutes } from "./routes/file_regions.ts";
import { fileSearchRoutes } from "./routes/file_search.ts";
import { fsRoutes } from "./routes/fs.ts";
import { FAVICON_PNG, guiRoutes } from "./routes/gui.ts";
import { DEFAULT_LICENSE_GATE_OPTS, licenseRoutes } from "./routes/license.ts";
import { machineRoutes } from "./routes/machine.ts";
import { pausedWorkCollectionRoutes, pausedWorkRoutes, workRoutes } from "./routes/paused_work.ts";
import { projectRouteOpts, projectRoutes } from "./routes/projects.ts";
import { DEFAULT_SOURCE_ROUTE_OPTS, sourceRoutes } from "./routes/sources.ts";
import { provenanceRoutes } from "./routes/provenance.ts";
import { readerRoutes } from "./routes/reader.ts";
import { reportRoutes } from "./routes/reports.ts";
import { DEFAULT_RUN_ROUTES_OPTS, runRoutes } from "./routes/runs.ts";
import { serverRoutes } from "./routes/server.ts";
import { setupRoutes } from "./routes/setup.ts";
import { setupConnectionRoutes } from "./routes/setup_connection.ts";
import { updateRoutes } from "./routes/updates.ts";
import { farmLinkRoutes, storeRoutes } from "./routes/store.ts";
import { structureRoutes } from "./routes/structures.ts";
import { usageRoutes } from "./routes/usage.ts";
import { workbenchRoutes } from "./routes/workbench.ts";

/** What the HTTP app of the server is built from. */
export type AppDeps = {
    /** The bearer token that each request under `/api/` must send. */
    readonly token: string;
    readonly boot: ServerBoot;
    readonly lifecycle: ServerLifecycle;
    /** The setup model of the server: the same service that the boot reads its setup gate from. */
    readonly setup: SetupService;
    /** The browser sessions of the server. A restart hands their digests to the successor. */
    readonly sessions: BrowserSessionStore;
    readonly reader: DataReader;
};

/** The license gate of the GUI and the updates in {@link buildApp}. A test replaces them. */
export type AppOpts = {
    readonly license: LicenseGateOpts;
    readonly updates: UpdateOpts;
};

const proofNonce = z.hex().length(64);

/** The production {@link AppOpts}. */
export const DEFAULT_APP_OPTS: AppOpts = { license: DEFAULT_LICENSE_GATE_OPTS, updates: DEFAULT_UPDATE_OPTS };

/**
 * The 500 with the reason for each request of a data route while the database is at a version of a newer CLI. Many
 * readers turn a failed read into an empty answer, thus the routes cannot show it. Each other failure of the
 * database passes, because a route can work with a damaged database.
 */
function newerDatabaseGate(): MiddlewareHandler<ServerEnv> {
    return async (c, next) => {
        const opened = db();
        if (opened.isErr() && opened.error.type === "schema_too_new") return apiError(c, "internal_error", opened.error.message);
        await next();
        return undefined;
    };
}

/**
 * The HTTP app of the local server: the Host and Origin check on each path, the credential check on each `/api/`
 * path, the routes of each domain, and the error bodies for an unknown path and for a handler that throws. It
 * binds no port, thus a test drives it with `app.request()`.
 */
export function buildApp(deps: AppDeps, opts: AppOpts = DEFAULT_APP_OPTS): Hono<ServerEnv> {
    const app = new Hono<ServerEnv>();
    app.use("*", hostOriginGuard());
    const sessions = deps.sessions;
    const license = createLicenseGate({ hasSessions: () => sessions.count() > 0, endSessions: () => sessions.clear() }, opts.license);
    // Before the credential check: a client sends its credential only to a listener that proved itself here.
    app.get(SERVER_PROOF_PATH, (c) => {
        const nonce = proofNonce.safeParse(c.req.query("nonce"));
        if (!nonce.success) return apiError(c, "validation_error", "`nonce` must be 64 hex characters.");
        return c.text(serverProof(deps.token, listenerPort(c) ?? 0, nonce.data), 200, { "Cache-Control": "no-store" });
    });
    app.use("/api/*", credentialAuth(deps.token, sessions));
    app.route(SIGN_IN_PATH, browserSessionRoutes(sessions));
    app.route("/api/v1/license", licenseRoutes(license));
    const updates = createUpdateService(
        {
            bundle: license,
            hasSessions: () => sessions.count() > 0,
            restart: () =>
                deps.lifecycle
                    .requestRestart("drain")
                    .map(() => undefined)
                    .mapErr((e) => describeCause(e.cause)),
        },
        opts.updates,
    );
    app.route("/api/v1/updates", updateRoutes(updates));
    app.route("/api/v1/server", serverRoutes(deps.boot, deps.setup, deps.lifecycle));
    app.route("/api/v1/setup", setupRoutes(deps.boot, deps.setup, license));
    app.route("/api/v1/setup/connection", setupConnectionRoutes(deps.boot, deps.setup, deps.lifecycle));
    // The routes above this line work beside a database that a newer CLI wrote: they stop, update, or set up the server.
    // Each route group that reads the database mounts AFTER it.
    app.use("/api/v1/*", newerDatabaseGate());
    app.route("/api/v1/fs", fsRoutes(deps.boot));
    app.route("/api/v1/reader", readerRoutes(deps.reader));
    app.route("/api/v1/projects", projectRoutes(projectRouteOpts(deps.boot)));
    app.route("/api/v1/projects/:projectId/sources", sourceRoutes(deps.boot, DEFAULT_SOURCE_ROUTE_OPTS));
    app.route("/api/v1/projects/:projectId/files", fileSearchRoutes(deps.boot));
    app.route("/api/v1/projects/:projectId/evidence-pins", evidencePinRoutes());
    app.route("/api/v1/projects/:projectId/files/regions", fileRegionRoutes(deps.boot));
    app.route("/api/v1", machineRoutes(deps.boot, deps.setup, deps.lifecycle));
    app.route("/api/v1", storeRoutes());
    app.route("/api/v1/structures", structureRoutes());
    // The MCP connections live in the runtime, thus a server that is still booting reports no start failure.
    const mcpFailures = (): ReadonlyMap<string, McpServerFailure> => deps.boot.runtime()?.mcpServerFailures() ?? new Map();
    app.route("/api/v1", customizationRoutes(createCustomizationService(defaultCustomizationOpts(mcpFailures))));
    app.route("/api/v1/anchors", anchorRoutes(deps.boot, DEFAULT_ANCHOR_ROUTE_OPTS));
    app.route("/api/v1/analyses", analysisCollectionRoutes(deps.boot, DEFAULT_ANALYSIS_LIST_OPTS));
    app.route("/api/v1/about-me", aboutMeRoutes(deps.boot));
    app.route("/api/v1/attention", attentionRoutes(deps.boot, DEFAULT_ATTENTION_ROUTE_OPTS));
    app.route("/api/v1/paused-work", pausedWorkCollectionRoutes(deps.boot));
    // The guard of each `{A}` route: 404 for an unknown analysis, then its instance lock. Each route under
    // `/api/v1/analyses/:analysisId` mounts AFTER this line, or it answers before the guard runs.
    app.use("/api/v1/analyses/:analysisId/*", analysisGuard());
    app.route("/api/v1/analyses/:analysisId", analysisRoutes(deps.boot, DEFAULT_ANALYSIS_ROUTE_OPTS));
    app.route("/api/v1/analyses", conversationRoutes(deps.boot, DEFAULT_CONVERSATION_ROUTE_OPTS));
    app.route("/api/v1/analyses/:analysisId/usage", usageRoutes());
    app.route("/api/v1/analyses/:analysisId/provenance", provenanceRoutes());
    app.route("/api/v1/analyses/:analysisId/artifacts", artifactRoutes(deps.boot));
    app.route("/api/v1/analyses/:analysisId/report-sessions", reportRoutes(deps.boot));
    app.route("/api/v1/analyses/:analysisId/paused-work", pausedWorkRoutes(deps.boot));
    app.route("/api/v1/analyses/:analysisId/work", workRoutes(deps.boot));
    app.route("/api/v1/analyses/:analysisId", evidenceRoutes(deps.boot));
    app.route("/api/v1/analyses/:analysisId", workbenchRoutes(deps.boot));
    app.route("/api/v1/analyses/:analysisId", runRoutes(deps.boot, DEFAULT_RUN_ROUTES_OPTS));
    app.route("/api/v1/analyses/:analysisId", farmLinkRoutes());
    app.get("/gui", (c) => c.redirect("/gui/", 301));
    app.route("/gui/", guiRoutes(license));
    app.get("/favicon.ico", (c) =>
        c.body(FAVICON_PNG, 200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" }),
    );
    app.notFound((c) => apiError(c, "not_found", `No route for ${c.req.method} ${c.req.path}.`));
    // A handler gives its failures as error bodies. This is the net for a throw past that, for example from
    // a harness call, and it keeps the internal cause out of the response.
    app.onError((cause, c) => {
        getLogger("server").error({ err: cause, method: c.req.method, path: c.req.path }, "a route failed");
        return apiError(c, "internal_error", "The server failed to handle the request.");
    });
    return app;
}

/** The loopback names that a request to this server can carry in `Host` and `Origin`, each with any port. */
const LOOPBACK_HOST_NAMES = ["127.0.0.1", "localhost", "[::1]"];

/** Whether `host` (a `Host` header, or the host part of an origin) is a loopback name with an optional port. */
function isLoopbackHost(host: string): boolean {
    return LOOPBACK_HOST_NAMES.some((name) => host === name || (host.startsWith(`${name}:`) && isAsciiDigits(host.slice(name.length + 1))));
}

/**
 * 403 `forbidden` unless the request names a loopback address. The `Host` header must be `127.0.0.1`,
 * `localhost`, or `[::1]`, and an `Origin` header must be `http://` with one of the three, or absent. This stops
 * a DNS rebind: a page whose host name now points at 127.0.0.1 still sends its own host name, and its own origin
 * on a POST. A page cannot change the two headers.
 *
 * The port can be any port. The rebind protection depends on the host name only, and an SSH port-forward
 * (`ssh -L 9000:127.0.0.1:<port>`) gives the browser a different local port. A page of a different local server
 * passes this check, but it has no bearer token, and `credentialAuth` refuses its cookie on a cross-port fetch.
 *
 * A request with no Bun server is an in-process `app.request()` of a test. No socket carried it, thus no browser
 * sent it, and it passes.
 */
function hostOriginGuard(): MiddlewareHandler<ServerEnv> {
    const names = LOOPBACK_HOST_NAMES.join(", ");
    return async (c, next) => {
        if (listenerPort(c) !== undefined) {
            const host = c.req.header("Host")?.toLowerCase();
            if (host === undefined || !isLoopbackHost(host)) {
                return apiError(c, "forbidden", `The Host header must be ${names}, with any port. The server answers only a request to a loopback address.`);
            }
            const origin = c.req.header("Origin")?.toLowerCase();
            if (origin !== undefined && !(origin.startsWith("http://") && isLoopbackHost(origin.slice("http://".length)))) {
                return apiError(
                    c,
                    "forbidden",
                    `The Origin header must be http:// with ${names}, or absent. The server answers no page of a different origin.`,
                );
            }
        }
        await next();
    };
}

/** The values of `Sec-Fetch-Dest` that the session cookie serves for a GET beside `empty`: the page shows or opens the answer, and never runs it as its own code. */
const COOKIE_GET_DESTINATIONS: ReadonlySet<string> = new Set(["document", "iframe", "image", "audio", "video"]);

/**
 * 401 `unauthorized` unless the request proves a credential, and it sets `credential` for the handler:
 *
 *   1. `GET /api/v1/session` passes, because its handler checks the nonce. The match is exact on the method and on
 *      the path, which holds no query.
 *   2. A valid `Authorization: Bearer <token>` passes as `bearer`.
 *   3. A session cookie of this server passes as `cookie`. The cookie counts only when `Sec-Fetch-Site` is
 *      `same-origin` or `none`: `SameSite=Strict` treats `127.0.0.1:<other port>` as the same site, and a page of
 *      another local server can send the cookie in an `<img>` request that carries no `Origin` header. The Host
 *      check accepts each loopback port, thus a request with no `Sec-Fetch-Site` (an old browser) cannot prove
 *      its page, and its cookie does not count either. The cookie counts also only for a
 *      `Sec-Fetch-Dest` of `empty`, or for a GET of {@link COOKIE_GET_DESTINATIONS}: the API gives data, and a file of
 *      the machine must never run in the page.
 *
 * A cookie that names no session gets the message that tells the person to sign in again.
 */
function credentialAuth(token: string, sessions: BrowserSessionStore): MiddlewareHandler<ServerEnv> {
    const expected = Buffer.from(token);
    return async (c, next) => {
        if (c.req.method === "GET" && c.req.path === SIGN_IN_PATH) {
            await next();
            return;
        }
        const header = c.req.header("Authorization") ?? "";
        const presented = Buffer.from(header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "");
        // `timingSafeEqual` throws when the lengths differ, thus the length test comes first. The length of
        // the token is public: each token is 64 hex characters.
        if (presented.length === expected.length && timingSafeEqual(presented, expected)) {
            c.set("credential", "bearer");
            await next();
            return;
        }
        const site = c.req.header("Sec-Fetch-Site");
        let unknownSession = false;
        const destination = c.req.header("Sec-Fetch-Dest") ?? "";
        // A form sends its POST as `document` or `iframe`, and `fetch` sends `empty`.
        const servesDestination = destination === "empty" || (c.req.method === "GET" && COOKIE_GET_DESTINATIONS.has(destination));
        if ((site === "same-origin" || site === "none") && servesDestination) {
            const secret = getCookie(c, sessionCookieName(listenerPort(c)));
            if (secret !== undefined) {
                if (sessions.hasSession(secret)) {
                    c.set("credential", "cookie");
                    await next();
                    return;
                }
                unknownSession = true;
            }
        }
        return apiError(
            c,
            "unauthorized",
            unknownSession ? SIGN_IN_AGAIN_MESSAGE : "Send the token of the server discovery file as `Authorization: Bearer <token>`.",
        );
    };
}
