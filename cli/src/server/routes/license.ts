import { Hono } from "hono";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { LicenseKeyRequest, LicenseState } from "../../api/license.ts";
import {
    type AuthError,
    describeAuthError,
    getValidAccessToken,
    pollForToken,
    requestDeviceCode,
    resolveAuth0Config,
    saveAuth,
} from "../../modules/auth/auth.ts";
import { deleteStoredSignIn } from "../../modules/auth/logout.ts";
import { currentUserEmail } from "../../modules/auth/whoami.ts";
import { DEFAULT_BUNDLE_OPTS } from "../../modules/license/bundle.ts";
import type { DeleteSignInError, GateState, LicenseGate, LicenseGateOpts, StartedDeviceFlow, TokenOutcome } from "../../modules/license/gate.ts";
import { DEFAULT_NEXUS_OPTS } from "../../modules/license/nexus.ts";
import { isLicenseKeyText, MAX_LICENSE_KEY_LENGTH } from "../../modules/license/store.ts";
import { getLogger } from "../../lib/log.ts";
import { runEvery } from "../../lib/timer.ts";
import { apiError, holdConnection, internalError, readBody, type ServerEnv } from "../http.ts";

const keySchema: z.ZodType<LicenseKeyRequest> = z.object({
    // The key goes into an HTTP header, which takes no control character, and a key holds no space.
    key: z.string().trim().refine(isLicenseKeyText, `The key must be 1 to ${MAX_LICENSE_KEY_LENGTH} printable ASCII characters, with no space.`),
});

/** The access token of the stored sign-in, as the gate reads it. */
async function accessToken(): Promise<TokenOutcome> {
    const token = await getValidAccessToken();
    if (token.isOk()) return { kind: "token", token: token.value };
    switch (token.error.type) {
        case "not_authenticated":
            return { kind: "none", notice: null };
        case "refresh_rejected":
            return { kind: "none", notice: "Your sign-in expired. Sign in again." };
        // A refresh that did not reach Auth0 is offline, and the offline limit applies.
        case "refresh_failed":
            // The detail goes to the activation page, and `describeAuthError` adds a terminal command to it.
            return { kind: "no_answer", detail: `the renewal of the sign-in failed: ${token.error.detail}` };
        case "missing_config":
        case "invalid_audience":
        case "device_code_request_failed":
        case "token_poll_failed":
        case "authorization_expired":
        case "authorization_denied":
        case "revoke_failed":
        case "token_read_failed":
        case "token_write_failed":
            return { kind: "failed", message: describeAuthError(token.error) };
        default: {
            const exhaustive: never = token.error;
            throw new Error(`unhandled auth error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The notice of a device flow that ended with no sign-in. On the activation page, the remedy is its own Sign in button. */
function signInNotice(error: AuthError): string {
    switch (error.type) {
        case "authorization_expired":
            return "The sign-in code expired before it was confirmed. Select Sign in again.";
        case "authorization_denied":
            return "The sign-in was denied in the browser. Select Sign in again.";
        default:
            return describeAuthError(error);
    }
}

/** The file part of a sign-out: the delete of `inflexa auth logout`. A revocation that did not happen is a log line. */
async function deleteSignIn(): Promise<Result<void, DeleteSignInError>> {
    return (await deleteStoredSignIn())
        .map((outcome) => {
            for (const warning of outcome.warnings) getLogger("license").warn(warning);
        })
        .mapErr((error): DeleteSignInError => ({ message: error.failures.join(" "), signInGone: error.outcome.signIn !== "kept" }));
}

/** The device flow of `inflexa auth login`, which stores the sign-in in the same file. */
async function startDeviceFlow(): Promise<Result<StartedDeviceFlow, string>> {
    const config = resolveAuth0Config();
    if (config.isErr()) return err(describeAuthError(config.error));
    const device = await requestDeviceCode(config.value);
    if (device.isErr()) return err(describeAuthError(device.error));
    return ok({
        userCode: device.value.userCode,
        verificationUri: device.value.verificationUriComplete,
        expiresInSeconds: device.value.expiresIn,
        finish: async (keep) =>
            (await pollForToken(config.value, device.value)).andThen((auth) => (keep() ? saveAuth(auth) : ok(undefined))).mapErr(signInNotice),
    });
}

/** The production {@link LicenseGateOpts}: the composition of the license module with the Auth0 sign-in. */
export const DEFAULT_LICENSE_GATE_OPTS: LicenseGateOpts = {
    now: Date.now,
    nexus: DEFAULT_NEXUS_OPTS,
    bundle: DEFAULT_BUNDLE_OPTS,
    signIn: { accessToken, startDeviceFlow, deleteSignIn, email: currentUserEmail },
    every: (ms, fn) => runEvery(ms, () => void fn(), { unref: true }),
};

/** The state of the gate on the wire. `idle` shows as `checking`, because the route that reads it starts an activation. */
export function licenseState(state: GateState): LicenseState {
    switch (state.state) {
        case "idle":
            return { state: "checking" };
        case "ready":
            return { state: "ready", version: state.version, source: state.source };
        default:
            return state;
    }
}

/**
 * The routes under `/api/v1/license`: the state of Inflexa Pro, the sign-in, the sign-out, and the license key. The activation
 * page calls them.
 */
export function licenseRoutes(gate: LicenseGate): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();

    routes.get("/", (c) => {
        if (gate.state().state === "idle") void gate.activate();
        return c.json<LicenseState>(licenseState(gate.state()));
    });

    // The activation page sends this at each load: a person who got a seat, or who signed in with `inflexa auth login`,
    // loads the page again. Only a credentialed request can make the server ask the Inflexa API again.
    routes.post("/check", (c) => {
        const current = gate.state().state;
        if (current === "idle" || current === "signed_out" || current === "unlicensed" || current === "failed") void gate.activate();
        return c.json<LicenseState>(licenseState(gate.state()), 202);
    });

    // The start of a device flow can wait 15 s for Auth0. A sign-out that runs before it can wait 20 s for the refresh lock, then 15 s for Auth0.
    routes.post("/sign-in", async (c) => {
        holdConnection(c);
        await gate.signIn();
        return c.json<LicenseState>(licenseState(gate.state()), 202);
    });

    // The browser of the request ends with the other sessions: its next request gets 401, and it signs in again
    // with a new link.
    routes.post("/sign-out", async (c) => {
        // The sign-out can wait 20 s for the refresh lock, then 15 s for the revoke at Auth0.
        holdConnection(c);
        const out = await gate.signOut();
        if (out.isErr()) return internalError(c, out.error, "sign out");
        return c.json<LicenseState>(licenseState(gate.state()));
    });

    // Only the activation page of an account with no seat sends it. The browser session stays, because no GUI is served
    // until a new credential gets a licensed answer. An activation that served the GUI during the delete ends it.
    routes.post("/switch-account", async (c) => {
        // The revoke of the refresh token and the start of the device flow can each wait 15 s for Auth0.
        holdConnection(c);
        const switched = await gate.switchAccount();
        if (switched.isErr()) {
            switch (switched.error.type) {
                case "not_unlicensed":
                    return apiError(c, "conflict", "The account changes only when it has no license seat.");
                case "delete_failed":
                    return internalError(c, switched.error.message, "switch the account");
                default: {
                    const exhaustive: never = switched.error;
                    throw new Error(`unhandled switch-account error: ${JSON.stringify(exhaustive)}`);
                }
            }
        }
        return c.json<LicenseState>(licenseState(gate.state()), 202);
    });

    routes.post("/key", async (c) => {
        const body = await readBody(c, keySchema);
        if (body.isErr()) return body.error;
        const kept = gate.enterKey(body.value.key);
        if (kept.isErr()) return internalError(c, kept.error.cause, "keep the license key");
        return c.json<LicenseState>(licenseState(gate.state()), 202);
    });

    return routes;
}
