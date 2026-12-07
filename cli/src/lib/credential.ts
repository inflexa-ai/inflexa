import { ok, err, Result, ResultAsync } from "neverthrow";
import { z } from "zod";
import type { ModelAuthConfig } from "./config.ts";
import { readEnvCredentialVar } from "./env.ts";
import { unknownRecordSchema } from "./json_record.ts";
import { messageOf } from "./cause.ts";
import { readPrefix, type StreamPrefix } from "./bytes.ts";
import { withinDeadline } from "./timer.ts";

// A `direct` connection's wire credential, generalized from "a static key read once at boot" to a cached,
// refreshing SOURCE — so direct mode can consume a short-lived token from a credential helper (the pattern
// Claude Code's `apiKeyHelper` / kubectl exec-plugins use) that a static string can neither refresh nor send
// as a Bearer. The one `process.env` read (the `env` kind) goes through env.ts's seam so it stays the sole reader.

/** The wire scheme a resolved credential is sent under: the Anthropic `x-api-key` header, or `Authorization: Bearer`. */
export type CredentialScheme = "x-api-key" | "bearer";

/** A resolved wire credential. `expiresAt` (epoch ms) is absent for a source with no self-described lifetime. */
export type Credential = {
    readonly token: string;
    readonly scheme: CredentialScheme;
    readonly expiresAt?: number;
};

/** How a credential resolution failed — one actionable variant per boundary (env read, command spawn/exit, output parse). */
export type CredentialError =
    | { readonly type: "env_var_unset"; readonly var: string }
    | { readonly type: "command_spawn_failed"; readonly command: string; readonly cause: unknown }
    | { readonly type: "command_exit_nonzero"; readonly command: string; readonly exitCode: number; readonly stderr: string }
    | { readonly type: "command_empty_output"; readonly command: string }
    | { readonly type: "command_timed_out"; readonly command: string; readonly timeoutMs: number }
    | { readonly type: "command_output_too_large"; readonly command: string; readonly stream: "stdout" | "stderr"; readonly maxBytes: number }
    | { readonly type: "exec_credential_invalid"; readonly command: string; readonly detail: string }
    | { readonly type: "stored_key_absent" }
    | { readonly type: "stored_key_unreadable"; readonly cause: unknown }
    | { readonly type: "token_not_header_safe" };

/**
 * A cached async supplier of the wire credential. `get()` serves the cached token, refreshing once it ages
 * past its expiry (minus a safety buffer); `forceRefresh()` re-runs the source unconditionally — the reactive
 * path for an HTTP 401. Caching keyed on expiry means a command runs only on a real refresh, never per request.
 */
export type CredentialSource = {
    readonly get: () => Promise<Result<Credential, CredentialError>>;
    readonly forceRefresh: () => Promise<Result<Credential, CredentialError>>;
};

/**
 * Render a {@link CredentialError} as an actionable one-line message. `output: "hide"` leaves out each text that the
 * command printed: a helper can print its token before it fails, or print a raw token where JSON must be, and a JSON
 * parse error quotes the text. The token is not known, thus it cannot be taken out. An answer to a client, a log line,
 * and the error of a chat request hide the output, because the harness logs the error of a provider call. Only the
 * terminal flow shows it, to the person who runs the command.
 */
export function credentialErrorMessage(e: CredentialError, output: "show" | "hide"): string {
    switch (e.type) {
        case "env_var_unset":
            return `environment variable ${e.var} is not set`;
        case "command_spawn_failed":
            return `credential command could not be run (${e.command}): ${messageOf(e.cause)}`;
        case "command_exit_nonzero":
            return `credential command exited ${e.exitCode} (${e.command})${output === "show" && e.stderr.trim() ? `: ${e.stderr.trim()}` : ""}`;
        case "command_empty_output":
            return `credential command produced no token (${e.command})`;
        case "command_timed_out":
            return `credential command did not exit within ${e.timeoutMs / 1000} s (${e.command})`;
        case "command_output_too_large":
            return `credential command printed more than ${e.maxBytes / 1024} KiB to ${e.stream} (${e.command})`;
        case "exec_credential_invalid":
            return `credential command output is not valid ExecCredential JSON (${e.command})${output === "show" ? `: ${e.detail}` : ""}`;
        case "stored_key_absent":
            return "the credential store holds no key for the model connection";
        case "stored_key_unreadable":
            return `the credential store could not be read: ${messageOf(e.cause)}`;
        case "token_not_header_safe":
            return "the token is empty, or holds a character that is not visible ASCII, for example a space or a line break inside it";
    }
}

/**
 * True when an HTTP header can carry `token` as it is: each character is visible ASCII. A token never needs a
 * different character, and `fetch` refuses a header value with a line break or a character past U+00FF in an error
 * that quotes the whole value. Thus a token is checked before the first request, and the error holds no text of it.
 */
export function isHeaderToken(token: string): boolean {
    if (token === "") return false;
    for (let i = 0; i < token.length; i++) {
        const code = token.charCodeAt(i);
        if (code < 0x21 || code > 0x7e) return false;
    }
    return true;
}

/** Refresh a credential slightly ahead of its stated expiry, never in its final moments. */
const CREDENTIAL_REFRESH_BUFFER_MS = 30_000;
/** Lifetime for a raw command token with no self-described expiry — Claude Code's `apiKeyHelper` refresh cadence. */
const DEFAULT_RAW_TOKEN_TTL_MS = 5 * 60_000;

/**
 * The subset of a Kubernetes client-go `ExecCredential` this reads. `apiVersion` is required (so a plain blob
 * that merely carries `status.token` is not mistaken for one) but matched on the `client.authentication.k8s.io/`
 * prefix, not pinned to `v1`, so a helper emitting the equally-common `v1beta1` still interops.
 */
const execCredentialSchema = z.object({
    apiVersion: z.string().startsWith("client.authentication.k8s.io/"),
    status: z.object({
        token: z.string().min(1),
        expirationTimestamp: z.string().optional(),
    }),
});

/** The most output of a credential command that a read keeps. A token, or an ExecCredential JSON with a certificate, is far smaller. */
const COMMAND_OUTPUT_MAX_BYTES = 64 * 1024;
/** The most stderr of a credential command that a read takes. The bytes past {@link COMMAND_OUTPUT_MAX_BYTES} are dropped. */
const COMMAND_STDERR_MAX_BYTES = 1024 * 1024;

/**
 * Run a credential command and capture its stdout, boundary-wrapped to a {@link Result}. Executed through
 * `sh -c` so a command string with arguments / flags / pipes runs exactly as a Claude Code `apiKeyHelper` would.
 */
async function runCredentialCommand(command: string, timeoutMs: number | undefined): Promise<Result<string, CredentialError>> {
    // The call owns the reads of the pipes: at its return it cancels each read that is still open. A cancel closes the
    // pipe, thus a child that outlives the shell fails its next write, and no read outlives the call.
    const reads = new AbortController();
    try {
        // Inferred from the piped options (not annotated) so `proc.stdout`/`.stderr` narrow to `ReadableStream`. A run
        // with a limit gets its own process group, thus the kill of the limit also reaches each child of the command. A
        // run with no limit keeps the group of the caller, thus a helper that asks on the terminal still reaches it.
        const proc = Bun.spawn(["/bin/sh", "-c", command], { stdout: "pipe", stderr: "pipe", detached: timeoutMs !== undefined });
        // The group id is the pid of the shell. Before Bun reports the exit, the shell is not reaped, thus the id names
        // this group. After the reap, a child that stays in the group keeps the id, but a child that left the group (its
        // own session) can hold the pipe of an empty group, whose id can then name a different process. Thus the end
        // runs only before the exit. A run with no limit shares the group of the caller, thus only the shell gets it.
        const end = (): void => {
            if (proc.exitCode !== null || proc.signalCode !== null) return;
            if (timeoutMs !== undefined) killGroup(proc.pid);
            else proc.kill("SIGKILL");
        };
        // The reads start with the process, thus a full pipe cannot stop it. An output past its bound ends the command:
        // no token is that large, and a child that outlives the shell can hold the other pipe open, thus the call ends at
        // the overflow and waits for nothing else. Stderr is only a message, thus the read keeps its start and drops the
        // rest up to its own bound: a closed stderr would fail a helper that succeeds.
        const overflow = Promise.withResolvers<"stdout" | "stderr">();
        // A read can end at its bound after the return, when its cancel was still open. The call ended the command before
        // its return, thus such a read signals nothing.
        const read = (stream: "stdout" | "stderr", maxBytes: number): Promise<StreamPrefix> =>
            readPrefix(proc[stream], maxBytes, { keepBytes: COMMAND_OUTPUT_MAX_BYTES, signal: reads.signal }).then((out) => {
                if (out.end === "bound" && !reads.signal.aborted) {
                    end();
                    overflow.resolve(stream);
                }
                return out;
            });
        const run = Promise.race([
            Promise.all([proc.exited, read("stdout", COMMAND_OUTPUT_MAX_BYTES), read("stderr", COMMAND_STDERR_MAX_BYTES)]),
            overflow.promise,
        ]);
        let ended: [number, StreamPrefix, StreamPrefix] | "stdout" | "stderr";
        if (timeoutMs === undefined) ended = await run;
        else {
            // The limit covers the reads too: a child that outlives the shell can hold a pipe open.
            const limited = await withinDeadline(run, timeoutMs);
            if (limited.kind === "timeout") {
                end();
                return err({ type: "command_timed_out", command, timeoutMs });
            }
            ended = limited.value;
        }
        if (ended === "stdout") return err({ type: "command_output_too_large", command, stream: ended, maxBytes: COMMAND_OUTPUT_MAX_BYTES });
        if (ended === "stderr") return err({ type: "command_output_too_large", command, stream: ended, maxBytes: COMMAND_STDERR_MAX_BYTES });
        const [exitCode, stdout, stderr] = ended;
        if (stdout.end === "fault") return err({ type: "command_spawn_failed", command, cause: stdout.cause });
        if (exitCode !== 0) return err({ type: "command_exit_nonzero", command, exitCode, stderr: stderr.text });
        return ok(stdout.text);
    } catch (cause) {
        // A spawn throw (missing shell / bad exec) and a stream-read throw both mean "the command could not be run".
        return err({ type: "command_spawn_failed", command, cause });
    } finally {
        reads.abort(new Error("the run of the credential command ended"));
    }
}

/** Kill the process group of a command that its limit stopped. A group that ended already gives an error, which changes nothing. */
function killGroup(pid: number): void {
    Result.fromThrowable(
        () => process.kill(-pid, "SIGKILL"),
        (cause) => cause,
    )().match(
        () => {},
        // The group ended between the limit and the kill.
        () => {},
    );
}

/**
 * The self-described expiry (epoch ms) of a JWT-shaped raw token, or `null` when the token carries none
 * we can read. Reads the `exp` claim (seconds) from the base64url payload of a JWS compact form
 * (`header.payload.signature`); every failure — not JWT-shaped, wrong segment count, undecodable payload,
 * missing/non-numeric `exp` — degrades to `null` (no self-described expiry), NEVER an error: the token is
 * presumed valid and ages off the configured/default TTL instead, mirroring how an unparseable
 * ExecCredential timestamp degrades.
 */
function jwtExpiryMs(token: string): number | null {
    // eyJ = base64url of `{"` — the invariant prefix of every JWT header. Anything else is opaque.
    if (!token.startsWith("eyJ")) return null;
    const segments = token.split(".");
    const payloadSegment = segments[1];
    if (segments.length !== 3 || payloadSegment === undefined) return null;
    try {
        const payload = JSON.parseWith(Buffer.from(payloadSegment, "base64url").toString("utf8"), unknownRecordSchema);
        if (payload === null) return null;
        const exp = payload.exp;
        return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
    } catch {
        return null;
    }
}

/** Parse a credential command's stdout into a {@link Credential} per the configured format. */
function parseCommandCredential(
    command: string,
    stdout: string,
    scheme: CredentialScheme,
    format: "raw" | "exec-credential",
    ttlMs: number | undefined,
): Result<Credential, CredentialError> {
    if (format === "exec-credential") {
        const parsed = JSON.parseResult(stdout, execCredentialSchema); // command output
        if (parsed.isErr()) {
            const { error } = parsed;
            if (error.type === "malformed") {
                return err({ type: "exec_credential_invalid", command, detail: messageOf(error.cause) });
            }
            return err({ type: "exec_credential_invalid", command, detail: error.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
        }
        const ts = parsed.value.status.expirationTimestamp;
        const expiresAt = ts !== undefined ? Date.parse(ts) : NaN;
        // An unparseable timestamp degrades to "no expiry" rather than an error: the token is valid, and the
        // 401 forceRefresh path still covers a rotation we didn't foresee.
        return ok({ token: parsed.value.status.token, scheme, expiresAt: Number.isNaN(expiresAt) ? undefined : expiresAt });
    }
    const token = stdout.trim(); // raw: the whole stdout IS the token, minus the trailing newline — apiKeyHelper parity
    if (token === "") return err({ type: "command_empty_output", command });
    // A raw JWT ages off its own `exp` claim, and the EARLIEST of `exp` and `ttlMs` wins: `exp` is a hard
    // fact while `ttlMs` is only a refresh cadence, and a helper that serves CACHED tokens can hand out a
    // token with far less remaining lifetime than any fixed TTL assumes — holding past `exp` fails hard on
    // gateways that reject with a non-401 status (the reactive refresh never fires there). An `exp` already
    // in the past still yields the credential: the next get() re-mints, so a helper serving nearly-dead
    // cached tokens degrades to per-request minting, never a failure loop.
    const selfDescribed = jwtExpiryMs(token);
    if (selfDescribed !== null) {
        return ok({ token, scheme, expiresAt: ttlMs !== undefined ? Math.min(selfDescribed, Date.now() + ttlMs) : selfDescribed });
    }
    // An opaque raw token describes no lifetime, so it ages off ttlMs (or the apiKeyHelper-default window) and is re-minted on expiry.
    return ok({ token, scheme, expiresAt: Date.now() + (ttlMs ?? DEFAULT_RAW_TOKEN_TTL_MS) });
}

/** Where a credential source reads a `stored` key. The store is a module, and `lib/` imports no module. */
export type CredentialSourceOpts = {
    /** The stored key, or `undefined` when the store holds none. */
    readonly readStored: () => Promise<string | undefined>;
    /**
     * True when the token goes into an HTTP header: the source then refuses a token that a header cannot carry
     * ({@link isHeaderToken}), with no text of it. A named credential can fill a value that is not a header, for
     * example an environment value of an MCP server, thus its reader gives false.
     */
    readonly forHeader: boolean;
    /**
     * The limit of one run of a `command` source, in ms. Absent: no limit, the same as a terminal `apiKeyHelper`, which
     * can wait on a sign-in in a browser. The server write gives a limit, because a run holds its one connection change.
     */
    readonly commandTimeoutMs?: number;
};

/** Resolve one credential from its source config, uncached (the `env` read through env.ts, the `command` run, or the store read). */
async function resolveCredentialOnce(config: ModelAuthConfig, opts: CredentialSourceOpts): Promise<Result<Credential, CredentialError>> {
    switch (config.kind) {
        case "env": {
            // Expiry-less: a rotated var is picked up when the user re-exports it, and a 401 forceRefresh re-reads it live.
            const token = readEnvCredentialVar(config.var);
            if (token === undefined) return err({ type: "env_var_unset", var: config.var });
            return ok({ token, scheme: config.scheme });
        }
        case "stored": {
            // Expiry-less like `env`: a key that a client replaces reaches a cached source at its next 401.
            const read = await ResultAsync.fromPromise(opts.readStored(), (cause): CredentialError => ({ type: "stored_key_unreadable", cause }));
            if (read.isErr()) return err(read.error);
            if (read.value === undefined || read.value === "") return err({ type: "stored_key_absent" });
            return ok({ token: read.value, scheme: config.scheme });
        }
        case "command": {
            const out = await runCredentialCommand(config.command, opts.commandTimeoutMs);
            return out.andThen((stdout) => parseCommandCredential(config.command, stdout, config.scheme, config.format ?? "raw", config.ttlMs));
        }
        default: {
            const exhaustive: never = config;
            throw new Error(`unhandled credential source: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** True once a cached credential has aged within the refresh buffer of its expiry; an expiry-less credential never ages out. */
function credentialExpired(cred: Credential): boolean {
    return cred.expiresAt !== undefined && Date.now() >= cred.expiresAt - CREDENTIAL_REFRESH_BUFFER_MS;
}

/**
 * The credential as a header takes it: the white space at the ends of the token goes, as an exported value or a JSON
 * string can keep a line end, and the rest must be visible ASCII ({@link isHeaderToken}). A credential that goes into
 * no header stays as the source gave it.
 */
function headerCredential(credential: Credential, forHeader: boolean): Result<Credential, CredentialError> {
    if (!forHeader) return ok(credential);
    const token = credential.token.trim();
    return isHeaderToken(token) ? ok({ ...credential, token }) : err({ type: "token_not_header_safe" });
}

/**
 * Build a cached, refreshing {@link CredentialSource} from a declarative {@link ModelAuthConfig}. Nothing runs
 * until the first {@link CredentialSource.get}; the result is cached until it ages past its expiry (minus
 * {@link CREDENTIAL_REFRESH_BUFFER_MS}) or {@link CredentialSource.forceRefresh} is called. The token is
 * obtained lazily and never logged or persisted — only the config's name/command/scheme are written to disk.
 */
export function createCredentialSource(config: ModelAuthConfig, opts: CredentialSourceOpts): CredentialSource {
    let cached: Credential | null = null;
    const refresh = async (): Promise<Result<Credential, CredentialError>> => {
        const resolved = (await resolveCredentialOnce(config, opts)).andThen((credential) => headerCredential(credential, opts.forHeader));
        if (resolved.isOk()) cached = resolved.value;
        return resolved;
    };
    return {
        get: () => (cached !== null && !credentialExpired(cached) ? Promise.resolve(ok(cached)) : refresh()),
        forceRefresh: refresh,
    };
}
