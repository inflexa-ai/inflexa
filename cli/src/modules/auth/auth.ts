import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUIDv7 } from "bun";
import { err, ok, okAsync, Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import { formatIecBytes, readPrefix } from "../../lib/bytes.ts";
import { bakedEnv, env, visibleText } from "../../lib/env.ts";
import { isProcessAlive, ownProcessIdentity, readLockFile, reclaimDeadLock } from "../../lib/lock.ts";
import { errnoCode } from "../../lib/fs.ts";
import { describeCause } from "../../lib/cause.ts";

/**
 * offline_access is required: inflexa's sliding session (log in once, renew on
 * use) depends on rotating refresh tokens. This deliberately diverges from a
 * sibling admin CLI that forbids the scope because it is a high-privilege tool.
 * `read:license` lets the token of the CLI call the license routes of Nexus.
 */
const AUTH_SCOPE = "openid profile email offline_access read:license";

/**
 * Remaining validity below which the access token is refreshed: covers clock
 * skew and the latency between this check and the server seeing the request.
 */
const EXPIRY_BUFFER_MS = 60_000;

/**
 * A login the user may already be approving in the browser shouldn't die on one
 * network blip. Tolerate this many *consecutive* failed polls (a failed request,
 * an answer past the size bound, or an unparsable body) before giving up; any
 * valid response resets the count, and the device-code deadline still bounds
 * the overall wait.
 */
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

/**
 * Concurrent-refresh guard. Rotating refresh tokens make a concurrent refresh
 * dangerous: two processes presenting the same refresh token trip Auth0's
 * reuse-detection, which revokes the entire grant family and silently logs the
 * user out. A cross-process advisory lock serializes renewals. The lock file
 * records the holder process; a contender reclaims it only when that process is
 * gone (`isProcessAlive` of lib/lock.ts), never for its age, because a holder
 * that sleeps with the machine is alive and its save comes when it wakes. A file
 * that is not a lock record (a crash in the write of the lock, or the plain
 * text of an older inflexa) is reclaimed when it is older than this.
 */
const LOCK_STALE_MS = 30_000;
/**
 * How long a waiting process spins for the lock before erroring — above the max
 * healthy hold time (the 15s request timeout) so it never abandons a live refresh.
 */
const LOCK_WAIT_MS = 20_000;
const LOCK_POLL_MS = 150;

/** The most bytes of an Auth0 answer that the session layer reads: more than ten times a token answer (two JWTs and a refresh token). */
const AUTH0_ANSWER_MAX_BYTES = 64 * 1024;

export type Auth0Config = {
    domain: string;
    clientId: string;
    audience: string;
};

/**
 * Persisted shape of auth.json. expiresAt is an ISO-8601 instant computed from
 * the token response's relative expires_in at save time.
 */
const storedAuthSchema = z.object({
    accessToken: z.string(),
    refreshToken: z.string(),
    idToken: z.string(),
    expiresAt: z.string(),
});
export type StoredAuth = z.infer<typeof storedAuthSchema>;

export type DeviceCodeResponse = {
    deviceCode: string;
    userCode: string;
    verificationUriComplete: string;
    expiresIn: number;
    interval: number;
};

/**
 * Why a configured `INFLEXA_AUTH0_AUDIENCE` cannot identify the product API.
 * `not_a_uri`: the value has no scheme, so it is not a resource-server
 * identifier at all — a pasted credential blob lands here. `management_api`: the
 * value is the Auth0 Management API, which never issues refresh tokens and so
 * cannot back inflexa's sliding session.
 */
export type AudienceInvalidReason = "not_a_uri" | "management_api";

export type AuthError =
    | { type: "missing_config"; missingVars: string[] }
    | { type: "invalid_audience"; variable: "INFLEXA_AUTH0_AUDIENCE"; reason: AudienceInvalidReason; valuePrefix: string }
    | { type: "not_authenticated" }
    | { type: "device_code_request_failed"; detail: string }
    | { type: "token_poll_failed"; detail: string }
    | { type: "authorization_expired" }
    | { type: "authorization_denied" }
    | { type: "refresh_failed"; detail: string }
    /** Auth0 refused the refresh with a 400, 401, or 403, for example `invalid_grant`: the stored grant cannot renew. */
    | { type: "refresh_rejected"; detail: string }
    | { type: "revoke_failed"; detail: string }
    | { type: "token_read_failed"; cause: unknown }
    | { type: "token_write_failed"; cause: unknown };

/**
 * Auth0 wire shapes — snake_case comes from the OAuth 2.0 protocol. External
 * input, so each response is schema-validated before any field is trusted.
 */
const deviceCodeWireSchema = z.object({
    device_code: z.string(),
    user_code: z.string(),
    verification_uri_complete: z.string(),
    expires_in: z.number(),
    interval: z.number(),
});

const tokenWireSchema = z.object({
    access_token: z.string().optional(),
    refresh_token: z.string().optional(),
    id_token: z.string().optional(),
    expires_in: z.number().optional(),
    error: z.string().optional(),
    error_description: z.string().optional(),
});
type TokenWire = z.infer<typeof tokenWireSchema>;

export function describeAuthError(error: AuthError): string {
    switch (error.type) {
        case "missing_config":
            return `This build has no Auth0 configuration (missing: ${error.missingVars.join(", ")}). Release binaries are built with these baked in; for development, set them in your environment or .env.`;
        case "invalid_audience":
            // Indexed by reason so exhaustiveness is enforced by construction: a new
            // AudienceInvalidReason makes this indexing a compile error for the missing key. Only the
            // truncated `valuePrefix` is interpolated — never the raw value, which may be a pasted secret.
            return {
                not_a_uri: `INFLEXA_AUTH0_AUDIENCE ("${error.valuePrefix}") is not an API identifier (a URI). Check what was pasted into INFLEXA_AUTH0_AUDIENCE — it must be the product API's identifier, not a credential.`,
                management_api:
                    "The Auth0 Management API cannot serve as the product audience — it never issues refresh tokens, so the sliding session could never renew. Set INFLEXA_AUTH0_AUDIENCE to the dedicated API identifier instead.",
            }[error.reason];
        case "not_authenticated":
            return "Not logged in — run `inflexa auth login`.";
        case "device_code_request_failed":
            return `Could not start the login flow: ${error.detail}`;
        case "token_poll_failed":
            return `Login failed: ${error.detail}`;
        case "authorization_expired":
            return "The login code expired before it was confirmed — run `inflexa auth login` again.";
        case "authorization_denied":
            return "Authorization was denied in the browser.";
        case "refresh_failed":
        case "refresh_rejected":
            return `Could not renew the session (${error.detail}) — run \`inflexa auth login\`.`;
        case "revoke_failed":
            return `Could not revoke the session at Auth0: ${error.detail}`;
        case "token_read_failed":
            return `Could not read the stored auth tokens: ${describeCause(error.cause)}`;
        case "token_write_failed":
            return `Could not write the auth token file: ${describeCause(error.cause)}`;
    }
}

/**
 * Validates a configured audience against the Auth0 domain, returning the failure reason or null when
 * the value is a usable resource-server identifier. Kept pure and dependency-free — only `URL.canParse`
 * plus a string comparison — so the release build script can share this one truth table without pulling
 * in the runtime extensions (`JSON.parseWith`, …) that only the CLI entry point installs.
 */
export function audienceInvalidReason(audience: string, domain: string): AudienceInvalidReason | null {
    // Any scheme is a legitimate API identifier (`urn:inflexa:api` is valid); a base64url secret has no
    // scheme and does not parse as a URI, which is exactly how a pasted credential is caught here.
    if (!URL.canParse(audience)) return "not_a_uri";
    // The Management API is a real URI, so it clears the parse check — reject it explicitly. A
    // third-party API whose path merely contains `/api/v2/` on a different host is not equal and passes.
    if (audience === `https://${domain}/api/v2/`) return "management_api";
    return null;
}

/**
 * Pure resolution of the three Auth0 values into a validated config. Split out from
 * {@link resolveAuth0Config} so its truth table is unit-testable: the wrapper reads `bakedEnv`, which
 * freezes `process.env` at import and so cannot be varied inside a test process (the same idiom as
 * `isDevelopmentBuild`/`devCommandsActive` in lib/env.ts). Missing-var reporting is checked
 * first so an unconfigured build names exactly which variables to set before it complains about the
 * validity of a value that is not even present.
 */
export function resolveAuth0ConfigFrom(domain: string | undefined, clientId: string | undefined, audience: string | undefined): Result<Auth0Config, AuthError> {
    if (!domain || !clientId || !audience) {
        const missingVars = [
            ...(domain ? [] : ["INFLEXA_AUTH0_DOMAIN"]),
            ...(clientId ? [] : ["INFLEXA_AUTH0_CLIENT_ID"]),
            ...(audience ? [] : ["INFLEXA_AUTH0_AUDIENCE"]),
        ];
        return err({ type: "missing_config", missingVars });
    }

    const reason = audienceInvalidReason(audience, domain);
    if (reason !== null) {
        // Truncate to the first 12 characters (with an ellipsis when clipped): this failure class exists
        // because credentials get pasted into the audience slot, so the error must never replay a full
        // secret into terminal scrollback or log files.
        const valuePrefix = audience.length > 12 ? audience.slice(0, 12) + "…" : audience;
        return err({ type: "invalid_audience", variable: "INFLEXA_AUTH0_AUDIENCE", reason, valuePrefix });
    }

    return ok({ domain, clientId, audience });
}

export function resolveAuth0Config(): Result<Auth0Config, AuthError> {
    return resolveAuth0ConfigFrom(bakedEnv.auth0Domain, bakedEnv.auth0ClientId, bakedEnv.auth0Audience);
}

export function loadAuth(): Result<StoredAuth, AuthError> {
    let raw: string;
    try {
        raw = readFileSync(env.authPath, "utf8");
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") return err({ type: "not_authenticated" });
        return err({ type: "token_read_failed", cause });
    }

    const parsed = JSON.parseWith(raw, storedAuthSchema);
    if (parsed === null) return err({ type: "token_read_failed", cause: "auth.json is malformed" });
    return ok(parsed);
}

function isAuthTempName(entry: string, name: string): boolean {
    return entry === `${name}.tmp` || (entry.startsWith(`${name}.`) && entry.endsWith(".tmp"));
}

/** Whether the auth folder holds any leftover auth temp file. A missing folder returns `false`. */
export function hasAuthTempFiles(): Result<boolean, AuthError> {
    const dir = dirname(env.authPath);
    const name = basename(env.authPath);
    try {
        return ok(readdirSync(dir).some((entry) => isAuthTempName(entry, name)));
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") return ok(false);
        return err({ type: "token_write_failed", cause });
    }
}

/**
 * Sweep leftover auth temp files. Only a verified live refresh lock removes refresh temp files at any age; login and
 * legacy temp files only go once older than {@link LOCK_STALE_MS}. Every matching file is attempted so one bad entry
 * never stops cleanup of the rest; the first non-ENOENT error is returned.
 */
export function sweepAuthTempFiles(owner?: RefreshLock): Result<void, AuthError> {
    const dir = dirname(env.authPath);
    const name = basename(env.authPath);
    const refreshPrefix = `${name}.refresh.`;
    const cutoff = Date.now() - LOCK_STALE_MS;
    let firstFailure: unknown = undefined;
    const ownsRefreshLock = (() => {
        if (owner === undefined) return false;
        const held = holdsRefreshLock(owner);
        if (held.isOk()) return held.value;
        firstFailure = held.error;
        return false;
    })();
    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") {
            return firstFailure === undefined ? ok(undefined) : err({ type: "token_write_failed", cause: firstFailure });
        }
        return err({ type: "token_write_failed", cause });
    }
    for (const entry of entries) {
        if (!isAuthTempName(entry, name)) continue;
        const candidate = join(dir, entry);
        const isOwnedRefresh = ownsRefreshLock && entry.startsWith(refreshPrefix);
        if (!isOwnedRefresh) {
            try {
                const stats = statSync(candidate);
                if (!stats.isFile() || stats.mtimeMs >= cutoff) continue;
            } catch (cause) {
                if (errnoCode(cause) === "ENOENT") continue;
                firstFailure ??= cause;
                continue;
            }
        }
        try {
            rmSync(candidate, { force: true });
        } catch (cause) {
            if (errnoCode(cause) !== "ENOENT") firstFailure ??= cause;
        }
    }
    return firstFailure === undefined ? ok(undefined) : err({ type: "token_write_failed", cause: firstFailure });
}

/**
 * Write `auth.json`. `owner` is the refresh lock that the write holds; a login holds none and passes none. A write that
 * holds a lock makes sure, right before the rename, that the lock file still holds its record: a holder whose lock was
 * taken (a reclaim that judged it dead, or a hand that removed the file) is refused, and the sign-in stays as the new
 * holder left it. The refused write gives `refresh_failed`. The check and the rename are two system calls with no
 * await between them, thus the window is one read and one rename; a different process can still act inside it,
 * because no file operation joins the two. Each write uses its own private temp file so a pre-existing file at a
 * fixed name cannot weaken permissions or collide across writers.
 */
export function saveAuth(auth: StoredAuth, owner?: RefreshLock): Result<void, AuthError> {
    const kind = owner === undefined ? "login" : "refresh";
    const tmpPath = `${env.authPath}.${kind}.${randomUUIDv7()}.tmp`;
    const writeFailed = (cause: unknown): AuthError => ({ type: "token_write_failed", cause });
    const cleanup = (e: AuthError): AuthError => {
        try {
            rmSync(tmpPath, { force: true });
        } catch {
            // Leave the original error intact if temp cleanup fails.
        }
        return e;
    };
    return Result.fromThrowable(() => {
        mkdirSync(dirname(env.authPath), { recursive: true });
        // Write-then-rename keeps the update atomic: with refresh token
        // rotation, a partially written file would strand a dead token
        // and force a re-login.
        writeFileSync(tmpPath, JSON.stringify(auth, null, 4) + "\n", { mode: 0o600, flag: "wx" });
    }, writeFailed)()
        .andThen(() => (owner === undefined ? ok(true) : holdsRefreshLock(owner).mapErr(writeFailed)))
        .andThen((held): Result<void, AuthError> => {
            if (held) return Result.fromThrowable(() => renameSync(tmpPath, env.authPath), writeFailed)();
            // The refused tokens must not stay on disk: the tmp file holds a live refresh token.
            return Result.fromThrowable(() => rmSync(tmpPath, { force: true }), writeFailed)().andThen((): Result<void, AuthError> =>
                err({ type: "refresh_failed", detail: "a different inflexa process took over the lock of the session while this refresh waited for Auth0" }),
            );
        })
        .map(() => {
            // A leftover temp file does not invalidate the newly renamed auth.json; sign-out sweeps stale temp files and reports failures.
            sweepAuthTempFiles(owner).match(
                () => undefined,
                () => undefined,
            );
        })
        .mapErr(cleanup);
}

export function deleteAuth(owner?: RefreshLock): Result<void, AuthError> {
    const removed = Result.fromThrowable(
        // force: a missing file is fine — logout is idempotent.
        () => rmSync(env.authPath, { force: true }),
        (cause): AuthError => ({ type: "token_write_failed", cause }),
    )();
    if (removed.isErr()) return removed;
    return sweepAuthTempFiles(owner);
}

function trustedVerificationUri(uri: string, domain: string): string | null {
    try {
        const expectedHost = new URL(`https://${domain}`).host;
        const parsed = new URL(uri);
        if (parsed.protocol !== "https:" || parsed.host !== expectedHost || parsed.username !== "" || parsed.password !== "") return null;
        return parsed.href;
    } catch {
        return null;
    }
}

export async function requestDeviceCode(config: Auth0Config): Promise<Result<DeviceCodeResponse, AuthError>> {
    const answer = await postForm(`https://${config.domain}/oauth/device/code`, {
        client_id: config.clientId,
        scope: AUTH_SCOPE,
        audience: config.audience,
    });
    if (answer.isErr()) return err({ type: "device_code_request_failed", detail: answer.error });
    const { status, body } = answer.value;

    if (!answer.value.ok) {
        return err({ type: "device_code_request_failed", detail: failureDetail(JSON.parseWith(body, tokenWireSchema), status) });
    }

    const wire = JSON.parseWith(body, deviceCodeWireSchema);
    if (wire === null) {
        return err({ type: "device_code_request_failed", detail: `unexpected response (HTTP ${status})` });
    }
    const verificationUriComplete = trustedVerificationUri(wire.verification_uri_complete, config.domain);
    if (verificationUriComplete === null) {
        return err({ type: "device_code_request_failed", detail: "unexpected verification URL host or scheme" });
    }

    return ok({
        deviceCode: wire.device_code,
        userCode: visibleText(wire.user_code),
        verificationUriComplete,
        expiresIn: wire.expires_in,
        interval: wire.interval,
    });
}

export async function pollForToken(config: Auth0Config, device: DeviceCodeResponse): Promise<Result<StoredAuth, AuthError>> {
    // Floor at 1s so a zero/absent server interval cannot busy-loop.
    let intervalSeconds = Math.max(device.interval, 1);
    const deadline = Date.now() + device.expiresIn * 1000;
    let consecutiveFailures = 0;

    while (Date.now() < deadline) {
        await Promise.sleep(intervalSeconds * 1000);

        const answer = await postForm(`https://${config.domain}/oauth/token`, {
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: device.deviceCode,
            client_id: config.clientId,
        });
        if (answer.isErr()) {
            // A transient blip (the 15s request timeout, or an answer past the
            // size bound) shouldn't abort a login the user may already have
            // approved — retry within budget. The loop sleeps `interval` before
            // the next attempt, so retries are already paced.
            if (++consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                return err({ type: "token_poll_failed", detail: answer.error });
            }
            continue;
        }

        const wire = JSON.parseWith(answer.value.body, tokenWireSchema);
        if (wire === null) {
            // An unparsable body is the same class of transient failure (e.g. a
            // proxy's HTML error page mid-outage) — count it, don't bail.
            if (++consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                return err({ type: "token_poll_failed", detail: `unexpected response (HTTP ${answer.value.status})` });
            }
            continue;
        }
        consecutiveFailures = 0;

        // Outcomes are classified by the body's `error` field, never the HTTP
        // status — Auth0 deviates from RFC 8628 (403 for pending, 429 for slow_down).
        switch (wire.error) {
            case undefined:
                return tokenWireToStoredAuth(wire, null).mapErr((detail): AuthError => ({ type: "token_poll_failed", detail }));
            case "authorization_pending":
                continue;
            case "slow_down":
                intervalSeconds += 5; // RFC 8628 §3.5
                continue;
            case "expired_token":
                return err({ type: "authorization_expired" });
            case "access_denied":
                return err({ type: "authorization_denied" });
            default:
                return err({ type: "token_poll_failed", detail: failureDetail(wire, answer.value.status) });
        }
    }

    return err({ type: "authorization_expired" });
}

/** Exchange the refresh token of `current` at Auth0, and save the rotated tokens as the holder of `lock`. */
export async function refreshAccessToken(config: Auth0Config, current: StoredAuth, lock: RefreshLock): Promise<Result<StoredAuth, AuthError>> {
    const answer = await postForm(`https://${config.domain}/oauth/token`, {
        grant_type: "refresh_token",
        client_id: config.clientId,
        refresh_token: current.refreshToken,
    });
    if (answer.isErr()) return err({ type: "refresh_failed", detail: answer.error });
    const { status, body } = answer.value;

    const wire = JSON.parseWith(body, tokenWireSchema);
    if (wire === null) return err({ type: "refresh_failed", detail: `unexpected response (HTTP ${status})` });
    if (!answer.value.ok || wire.error) {
        const detail = failureDetail(wire, status);
        // A 400, 401, or 403 is the verdict of Auth0 on the grant (`invalid_grant`, a revoked or reused refresh token). A
        // 429 or a 5xx is temporary, the same as a network fault.
        return err([400, 401, 403].includes(status) ? { type: "refresh_rejected", detail } : { type: "refresh_failed", detail });
    }

    // Persist before returning: rotation invalidated the refresh token we just
    // used, so the rotated one must hit disk before anyone acts on the result.
    const next = tokenWireToStoredAuth(wire, current).mapErr((detail): AuthError => ({ type: "refresh_failed", detail }));
    if (next.isErr()) return err(next.error);
    const saved = saveAuth(next.value, lock);
    // `refresh_failed` from the save is a lost lock: a sign-out can have revoked the token that this refresh used and
    // deleted the sign-in. The rotated token is then known to this process only, thus it goes too, best-effort.
    if (saved.isErr() && saved.error.type === "refresh_failed") await revokeRefreshToken(config, next.value.refreshToken).then((r) => r.isOk());
    return saved.map(() => next.value);
}

export async function getValidAccessToken(): Promise<Result<string, AuthError>> {
    return loadAuth().asyncAndThen((auth) => {
        if (!isExpiring(auth)) return okAsync<string, AuthError>(auth.accessToken);
        return resolveAuth0Config().asyncAndThen((config) => new ResultAsync(refreshUnderLock(config)));
    });
}

/**
 * Serializes the refresh across processes. Rotating refresh tokens make a
 * concurrent refresh dangerous: a second process replaying the same refresh
 * token trips Auth0's reuse-detection, which revokes the whole grant family and
 * silently logs the user out. A cross-process advisory lock pins one refresher
 * at a time; the re-read under the lock — not the lock alone — is what prevents
 * the revocation, since a process that waited must use the token the winner just
 * wrote rather than replay its own now-stale one.
 */
async function refreshUnderLock(config: Auth0Config): Promise<Result<string, AuthError>> {
    const refreshed = await withRefreshLock((lock) =>
        loadAuth().asyncAndThen((fresh) =>
            isExpiring(fresh)
                ? new ResultAsync(refreshAccessToken(config, fresh, lock)).map((next) => next.accessToken)
                : okAsync<string, AuthError>(fresh.accessToken),
        ),
    );
    return refreshed
        .mapErr((error): AuthError =>
            error.type === "timed_out"
                ? { type: "refresh_failed", detail: "timed out waiting for another inflexa process to finish renewing the session" }
                : { type: "token_write_failed", cause: error.cause },
        )
        .andThen((result) => result);
}

/** One acquisition of the lock of `auth.json`. Its record is the text of the lock file while the acquisition holds the lock. */
export type RefreshLock = { readonly record: string };

/** Why the lock of `auth.json` was not taken: a live holder kept it past {@link LOCK_WAIT_MS}, or the lock file could not be made. */
export type RefreshLockError = { readonly type: "timed_out" } | { readonly type: "io_failed"; readonly cause: unknown };

/**
 * Run `fn` under the cross-process lock of `auth.json`, and release the lock when `fn` settles. Each change of
 * `auth.json` that depends on a read of it takes this lock: the refresh, and the sign-out. Without it, a refresh that
 * loaded the tokens before a sign-out saves the rotated tokens after the delete, and the sign-in comes back.
 */
export async function withRefreshLock<T>(fn: (lock: RefreshLock) => PromiseLike<T>): Promise<Result<T, RefreshLockError>> {
    const lock = await acquireRefreshLock();
    if (lock.isErr()) return err(lock.error);
    try {
        return ok(await fn(lock.value));
    } finally {
        releaseRefreshLock(lock.value);
    }
}

export async function revokeRefreshToken(config: Auth0Config, refreshToken: string): Promise<Result<void, AuthError>> {
    const answer = await postForm(`https://${config.domain}/oauth/revoke`, {
        client_id: config.clientId,
        token: refreshToken,
    });
    if (answer.isErr()) return err({ type: "revoke_failed", detail: answer.error });
    const { status, body } = answer.value;

    if (!answer.value.ok) {
        return err({ type: "revoke_failed", detail: failureDetail(JSON.parseWith(body, tokenWireSchema), status) });
    }
    return ok(undefined);
}

/**
 * True when the access token has at most the safety buffer of validity left and
 * therefore warrants a refresh.
 */
export function isExpiring(auth: StoredAuth): boolean {
    return new Date(auth.expiresAt).getTime() - Date.now() <= EXPIRY_BUFFER_MS;
}

function refreshLockPath(): string {
    return env.authPath + ".lock";
}

/**
 * Acquires an exclusive advisory lock by atomically creating the lock file
 * (`wx` = O_EXCL). On contention, a lock whose holder process is gone is
 * reclaimed; otherwise we spin until it frees up or the wait budget elapses. Each caller locks only after loadAuth found auth.json,
 * could not read it, or found a leftover auth temp file, thus a missing parent folder is an `io_failed`, not a wait.
 * The record is the identity of this process plus a fresh token, unique for each
 * acquisition, also for two in one process; the save and the release compare it
 * to confirm we still own the lock.
 */
async function acquireRefreshLock(): Promise<Result<RefreshLock, RefreshLockError>> {
    const path = refreshLockPath();
    const record = JSON.stringify({ ...ownProcessIdentity(), token: randomUUIDv7() }) + "\n";
    const giveUpAt = Date.now() + LOCK_WAIT_MS;
    for (;;) {
        try {
            writeFileSync(path, record, { flag: "wx", mode: 0o600 });
            return ok({ record });
        } catch (cause) {
            if (errnoCode(cause) !== "EEXIST") {
                return err({ type: "io_failed", cause });
            }
        }

        if (Date.now() >= giveUpAt) {
            return err({ type: "timed_out" });
        }

        // A lock that cannot be read or moved is not a wait: no holder releases it, thus the acquisition fails at once.
        const read = readLockFile(path);
        if (read.isErr()) return err({ type: "io_failed", cause: read.error });
        const file = read.value;
        // Gone between the create and the read: the holder just released it, thus try the create at once.
        if (file === null) continue;
        const dead = file.holder === null ? lockAgeMs(path) > LOCK_STALE_MS : !isProcessAlive(file.holder);
        if (dead) {
            const reclaimed = reclaimDeadLock(path, file.raw);
            if (reclaimed.isErr()) return err({ type: "io_failed", cause: reclaimed.error });
            continue;
        }

        await Promise.sleep(LOCK_POLL_MS);
    }
}

/** Age of the lock file from its mtime; 0 if it has vanished, so the caller's next create decides. */
function lockAgeMs(path: string): number {
    try {
        return Date.now() - statSync(path).mtimeMs;
    } catch {
        return 0;
    }
}

/**
 * Whether the lock file holds the record of `lock`. A missing file is `false`: nothing holds the lock. Another read
 * error is an err, because it does not tell who holds the lock.
 */
function holdsRefreshLock(lock: RefreshLock): Result<boolean, unknown> {
    try {
        return ok(readFileSync(refreshLockPath(), "utf8") === lock.record);
    } catch (cause) {
        return errnoCode(cause) === "ENOENT" ? ok(false) : err(cause);
    }
}

/** Release the lock only if we still hold it: a lock that is no longer ours belongs to a different holder now. */
function releaseRefreshLock(lock: RefreshLock): void {
    if (holdsRefreshLock(lock).unwrapOr(false)) rmSync(refreshLockPath(), { force: true });
}

/**
 * Builds the persisted shape from a successful token response. `previous`
 * fills fields a refresh response may legally omit (rotated refresh token,
 * id_token); on first login it is null and everything must be present.
 * Returns a detail string error so callers can wrap it in the right variant.
 */
export function tokenWireToStoredAuth(wire: TokenWire, previous: StoredAuth | null): Result<StoredAuth, string> {
    const refreshToken = wire.refresh_token ?? previous?.refreshToken;
    const idToken = wire.id_token ?? previous?.idToken;
    if (!wire.access_token || typeof wire.expires_in !== "number" || !idToken) {
        return err("token response is missing required fields");
    }
    if (!refreshToken) {
        // Without a refresh token there is no sliding session — fail loudly
        // instead of silently degrading to daily re-logins.
        return err("no refresh token issued — enable 'Allow Offline Access' on the Auth0 API and the Refresh Token grant on the application");
    }
    return ok({
        accessToken: wire.access_token,
        refreshToken,
        idToken,
        expiresAt: new Date(Date.now() + wire.expires_in * 1000).toISOString(),
    });
}

/** The detail of a failed Auth0 answer: the parsed `error_description`, else the `error` code, else the HTTP status. Never the raw body. */
function failureDetail(wire: TokenWire | null, status: number): string {
    return visibleText(wire?.error_description ?? wire?.error ?? `HTTP ${status}`);
}

/** An answer of Auth0 whose body was read whole within {@link AUTH0_ANSWER_MAX_BYTES}. */
type Auth0Answer = { readonly ok: boolean; readonly status: number; readonly body: string };

/**
 * Post `fields` to `url`, and read the body of the answer within {@link AUTH0_ANSWER_MAX_BYTES} and the request
 * timeout. The failure text names the fault or the bound, never the body, because a page and a log show it.
 */
async function postForm(url: string, fields: Record<string, string>): Promise<Result<Auth0Answer, string>> {
    // A hung request should fail the command, not freeze it forever. The same signal stops a body that stalls.
    const signal = AbortSignal.timeout(15_000);
    // No redirect: a 307 or a 308 posts the form again, with the refresh token, to an origin that the request did not name.
    const response = await ResultAsync.fromPromise(
        Promise.try(() => fetch(url, { method: "POST", body: new URLSearchParams(fields), redirect: "error", signal })),
        describeCause,
    );
    if (response.isErr()) return err(response.error);
    const { status } = response.value;
    const body = await readPrefix(response.value.body, AUTH0_ANSWER_MAX_BYTES, { signal });
    switch (body.end) {
        case "whole":
            return ok({ ok: response.value.ok, status, body: body.text });
        case "bound":
            return err(`the answer of Auth0 is larger than ${formatIecBytes(AUTH0_ANSWER_MAX_BYTES)} (HTTP ${status})`);
        case "fault":
            return err(describeCause(body.cause));
    }
}
