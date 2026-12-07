import { afterEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUIDv7, type Spawn, type Subprocess } from "bun";

import { endlessLoop } from "../../test_support/endless_loop.ts";
import { awaitOk } from "../../test_support/result.ts";
import { faultyBody } from "../../test_support/stream.ts";
import { until } from "../../test_support/until.ts";
import { createCredentialSource, credentialErrorMessage, isHeaderToken, type CredentialError, type CredentialSourceOpts } from "../credential.ts";

/** The store of a source whose kind reads no store, for a token that goes into a header. */
const NO_STORE: CredentialSourceOpts = { readStored: () => Promise.reject(new Error("the test did not expect a read of the store")), forHeader: true };

/** A credential store in memory that counts its reads. `key` is what the next read gives. */
function memoryStore(key: string | undefined): { opts: CredentialSourceOpts; reads: () => number; set: (next: string | undefined) => void } {
    let held = key;
    let reads = 0;
    return {
        opts: {
            readStored: () => {
                reads++;
                return Promise.resolve(held);
            },
            forHeader: true,
        },
        reads: () => reads,
        set: (next) => {
            held = next;
        },
    };
}

// The refreshing direct-mode credential source: env + command kinds, cache/refresh, and the two output
// formats. The command kinds spawn a real `/bin/sh` (deterministic counter / JSON commands) so the
// spawn+parse boundary is exercised end-to-end. This file drives process.env directly (the lint ban on `process.env` exempts this file) to
// exercise the `env`-kind source, which reads the live environment through env.ts's seam.
describe("createCredentialSource", () => {
    const scratch: string[] = [];
    /** A file-backed counter command whose stdout increments ("1", "2", …) on every invocation — proves cached vs re-run. */
    function counterCommand(): string {
        const file = join(tmpdir(), `cred-counter-${randomUUIDv7()}`);
        scratch.push(file);
        return `printf x >> '${file}'; wc -c < '${file}' | tr -d ' \\n'`;
    }
    /** A counter command that emits ExecCredential JSON with the given expiry, so the token also increments per run. */
    function execCredCommand(expiry: string): string {
        const file = join(tmpdir(), `cred-exec-${randomUUIDv7()}`);
        scratch.push(file);
        return `printf x >> '${file}'; n=$(wc -c < '${file}' | tr -d ' \\n'); printf '{"apiVersion":"client.authentication.k8s.io/v1","status":{"token":"tok-%s","expirationTimestamp":"%s"}}' "$n" "${expiry}"`;
    }

    afterEach(() => {
        for (const f of scratch.splice(0)) rmSync(f, { force: true });
        delete process.env.CRED_TEST_TOKEN;
    });

    test("env kind reads the named variable and yields the configured scheme, no expiry", async () => {
        process.env.CRED_TEST_TOKEN = "env-tok";
        const cred = (await createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, NO_STORE).get())._unsafeUnwrap();
        expect(cred).toEqual({ token: "env-tok", scheme: "bearer" });
    });

    test("env kind errors when the variable is unset", async () => {
        const result = await createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, NO_STORE).get();
        expect(result._unsafeUnwrapErr()).toEqual({ type: "env_var_unset", var: "CRED_TEST_TOKEN" });
    });

    test("env kind caches until forceRefresh re-reads the live variable", async () => {
        process.env.CRED_TEST_TOKEN = "v1";
        const source = createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "x-api-key" }, NO_STORE);
        expect((await source.get())._unsafeUnwrap().token).toBe("v1");
        process.env.CRED_TEST_TOKEN = "v2";
        // No expiry ⇒ get() keeps serving the cached value; only forceRefresh re-reads.
        expect((await source.get())._unsafeUnwrap().token).toBe("v1");
        expect((await source.forceRefresh())._unsafeUnwrap().token).toBe("v2");
        expect((await source.get())._unsafeUnwrap().token).toBe("v2");
    });

    test("command raw token is minted once, cached across get()s, and re-minted on forceRefresh", async () => {
        // ttlMs 60s > the 30s refresh buffer, so the token stays cached across get()s within the test.
        const source = createCredentialSource({ kind: "command", command: counterCommand(), scheme: "bearer", ttlMs: 60_000 }, NO_STORE);
        const first = (await source.get())._unsafeUnwrap();
        expect(first.token).toBe("1");
        expect(first.scheme).toBe("bearer");
        expect(first.expiresAt).toBeGreaterThan(Date.now());
        // Cached: the command does not re-run per request.
        expect((await source.get())._unsafeUnwrap().token).toBe("1");
        // forceRefresh (the 401 path) re-runs the command.
        expect((await source.forceRefresh())._unsafeUnwrap().token).toBe("2");
    });

    test("command raw token with empty output errors", async () => {
        const result = await createCredentialSource({ kind: "command", command: "true", scheme: "x-api-key" }, NO_STORE).get();
        expect(result._unsafeUnwrapErr().type).toBe("command_empty_output");
    });

    test("a non-zero command exit surfaces as an actionable error, never a throw", async () => {
        const result = await createCredentialSource({ kind: "command", command: "echo boom >&2; exit 3", scheme: "bearer" }, NO_STORE).get();
        const e = result._unsafeUnwrapErr();
        expect(e.type).toBe("command_exit_nonzero");
        if (e.type === "command_exit_nonzero") expect(e.exitCode).toBe(3);
    });

    test("exec-credential format parses status.token + expirationTimestamp and caches until near expiry", async () => {
        const future = new Date(Date.now() + 3_600_000).toISOString();
        const source = createCredentialSource({ kind: "command", command: execCredCommand(future), scheme: "bearer", format: "exec-credential" }, NO_STORE);
        const cred = (await source.get())._unsafeUnwrap();
        expect(cred.token).toBe("tok-1");
        expect(cred.expiresAt).toBe(Date.parse(future));
        // Far-future expiry ⇒ cached across get()s.
        expect((await source.get())._unsafeUnwrap().token).toBe("tok-1");
    });

    test("exec-credential expiry drives refresh: a past expiry re-runs the command on the next get()", async () => {
        const past = new Date(Date.now() - 60_000).toISOString();
        const source = createCredentialSource({ kind: "command", command: execCredCommand(past), scheme: "bearer", format: "exec-credential" }, NO_STORE);
        expect((await source.get())._unsafeUnwrap().token).toBe("tok-1");
        // Already past expiry (minus buffer) ⇒ the next get() re-mints rather than serving a stale token.
        expect((await source.get())._unsafeUnwrap().token).toBe("tok-2");
    });

    /** A command printing a raw JWT (unsigned; only the payload shape matters) with the given claim set. */
    function jwtCommand(claims: Record<string, unknown>): string {
        const jwt = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
        return `printf '%s' '${jwt}'`;
    }

    test("a raw JWT ages off its own exp claim instead of the default TTL", async () => {
        const exp = Math.floor(Date.now() / 1000) + 90; // 90s out — far inside the 5-min default window
        const source = createCredentialSource({ kind: "command", command: jwtCommand({ exp }), scheme: "bearer" }, NO_STORE);
        const cred = (await source.get())._unsafeUnwrap();
        expect(cred.expiresAt).toBe(exp * 1000);
    });

    test("the earliest of exp and ttlMs wins in both directions", async () => {
        const farExp = Math.floor(Date.now() / 1000) + 3_600;
        const capped = (
            await createCredentialSource({ kind: "command", command: jwtCommand({ exp: farExp }), scheme: "bearer", ttlMs: 60_000 }, NO_STORE).get()
        )._unsafeUnwrap();
        // ttlMs (60s) is nearer than exp (1h): the cadence bound applies.
        expect(capped.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
        const nearExp = Math.floor(Date.now() / 1000) + 60;
        const floor = (
            await createCredentialSource({ kind: "command", command: jwtCommand({ exp: nearExp }), scheme: "bearer", ttlMs: 3_600_000 }, NO_STORE).get()
        )._unsafeUnwrap();
        // exp (60s) is nearer than ttlMs (1h): the hard fact wins — ttlMs can never extend a hold past exp.
        expect(floor.expiresAt).toBe(nearExp * 1000);
    });

    test("a JWT-shaped token without a readable exp falls back to the default TTL", async () => {
        // Undecodable payload segment (not base64url JSON) — degrades to opaque-raw semantics, no error.
        const source = createCredentialSource({ kind: "command", command: `printf 'eyJhbGciOiJub25lIn0.!!!not-json!!!.sig'`, scheme: "bearer" }, NO_STORE);
        const cred = (await source.get())._unsafeUnwrap();
        expect(cred.expiresAt).toBeGreaterThan(Date.now());
        const noExp = (
            await createCredentialSource({ kind: "command", command: jwtCommand({ sub: "user" }), scheme: "bearer" }, NO_STORE).get()
        )._unsafeUnwrap();
        expect(noExp.expiresAt).toBeGreaterThan(Date.now());
    });

    test("a past exp still yields the credential, and the next get() re-mints", async () => {
        const file = join(tmpdir(), `cred-jwt-${randomUUIDv7()}`);
        scratch.push(file);
        // Counter-suffixed sub claim proves re-mint; exp is 60s in the PAST on every mint.
        const exp = Math.floor(Date.now() / 1000) - 60;
        const header = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
        const command = `printf x >> '${file}'; n=$(wc -c < '${file}' | tr -d ' \\n'); p=$(printf '{"exp":${exp},"n":%s}' "$n" | base64 | tr '+/' '-_' | tr -d '=\\n'); printf '%s.%s.sig' '${header}' "$p"`;
        const source = createCredentialSource({ kind: "command", command, scheme: "bearer" }, NO_STORE);
        const first = (await source.get())._unsafeUnwrap();
        expect(first.expiresAt).toBe(exp * 1000); // expired at mint — returned anyway, marked expired
        const second = (await source.get())._unsafeUnwrap();
        expect(second.token).not.toBe(first.token); // aged out immediately ⇒ per-request re-mint, never a stale hold
    });

    test("exec-credential format rejects non-ExecCredential JSON with an actionable error", async () => {
        const result = await createCredentialSource(
            {
                kind: "command",
                command: `printf '{"hello":"world"}'`,
                scheme: "bearer",
                format: "exec-credential",
            },
            NO_STORE,
        ).get();
        expect(result._unsafeUnwrapErr().type).toBe("exec_credential_invalid");
    });
});

describe("createCredentialSource — the stored kind", () => {
    test.each(["x-api-key", "bearer"] as const)("a stored key resolves with the configured scheme %s and no expiry", async (scheme) => {
        const store = memoryStore("sk-stored-1");
        const cred = (await createCredentialSource({ kind: "stored", scheme }, store.opts).get())._unsafeUnwrap();
        expect(cred).toEqual({ token: "sk-stored-1", scheme });
    });

    test.each([
        ["an absent key", undefined],
        ["an empty key", ""],
    ])(
        "scenario: no stored key fails with the source named — %s gives stored_key_absent, whose message names the credential store, and no credential carries an empty key",
        async (_name, key) => {
            const result = await createCredentialSource({ kind: "stored", scheme: "x-api-key" }, memoryStore(key).opts).get();
            const e = result._unsafeUnwrapErr();
            expect(e).toEqual({ type: "stored_key_absent" });
            expect(credentialErrorMessage(e, "show")).toBe("the credential store holds no key for the model connection");
        },
    );

    test("a store that rejects its read gives stored_key_unreadable with the cause, not a throw", async () => {
        const cause = new Error("the Keychain is locked");
        const source = createCredentialSource({ kind: "stored", scheme: "bearer" }, { readStored: () => Promise.reject(cause), forHeader: true });
        const e = (await source.get())._unsafeUnwrapErr();
        expect(e).toEqual({ type: "stored_key_unreadable", cause });
        expect(credentialErrorMessage(e, "show")).toBe("the credential store could not be read: the Keychain is locked");
    });

    test("the source caches the key, and forceRefresh reads the store again for a replaced key", async () => {
        const store = memoryStore("sk-old");
        const source = createCredentialSource({ kind: "stored", scheme: "bearer" }, store.opts);
        expect((await source.get())._unsafeUnwrap().token).toBe("sk-old");
        store.set("sk-new");
        expect((await source.get())._unsafeUnwrap().token).toBe("sk-old");
        expect(store.reads()).toBe(1);
        expect((await source.forceRefresh())._unsafeUnwrap().token).toBe("sk-new");
        expect((await source.get())._unsafeUnwrap().token).toBe("sk-new");
        expect(store.reads()).toBe(2);
    });

    test("a get after an absent key reads the store again, thus a later write reaches the source", async () => {
        const store = memoryStore(undefined);
        const source = createCredentialSource({ kind: "stored", scheme: "x-api-key" }, store.opts);
        expect((await source.get())._unsafeUnwrapErr()).toEqual({ type: "stored_key_absent" });
        store.set("sk-written");
        expect((await source.get())._unsafeUnwrap()).toEqual({ token: "sk-written", scheme: "x-api-key" });
    });

    test("the message of an absent stored key names the credential store", () => {
        expect(credentialErrorMessage({ type: "stored_key_absent" }, "show")).toBe("the credential store holds no key for the model connection");
    });
});

/** The pids of each process whose command line holds `pattern`. `pgrep` leaves out its own process. */
function processesOf(pattern: string): string[] {
    const found = Bun.spawnSync(["pgrep", "-f", pattern]);
    return found.stdout
        .toString()
        .split("\n")
        .filter((line) => line !== "");
}

/** What the process of a spawn gives the call in place of its own: each field that is set. */
type ProcessOverrides = {
    readonly stdout?: ReadableStream<Uint8Array>;
    readonly stderr?: ReadableStream<Uint8Array>;
    readonly kill?: (signal?: number | NodeJS.Signals) => void;
};

/**
 * Make the `Bun.spawn` of the current test run its command, and give the caller the streams and the kill of `overrides`
 * in place of those of the process. A test cannot make a pipe of Bun fail its read or hold its cancel, thus the test
 * replaces what the call reads. A reader locks a stream, thus the overrides serve one spawn. The overloads are the two
 * forms of `Bun.spawn`, thus the replacement needs no type assertion. `Bun.spawn` is writable but not configurable,
 * thus a spy replaces it, and a define of the property fails.
 */
function overrideSpawn(overrides: ProcessOverrides): void {
    const spawn = Bun.spawn;
    function overridden<const In extends Spawn.Writable = "ignore", const Out extends Spawn.Readable = "pipe", const Err extends Spawn.Readable = "inherit">(
        options: Spawn.SpawnOptions<In, Out, Err> & { cmd: string[] },
    ): Subprocess<In, Out, Err>;
    function overridden<const In extends Spawn.Writable = "ignore", const Out extends Spawn.Readable = "pipe", const Err extends Spawn.Readable = "inherit">(
        cmds: string[],
        options?: Spawn.SpawnOptions<In, Out, Err>,
    ): Subprocess<In, Out, Err>;
    function overridden<const In extends Spawn.Writable = "ignore", const Out extends Spawn.Readable = "pipe", const Err extends Spawn.Readable = "inherit">(
        first: string[] | (Spawn.SpawnOptions<In, Out, Err> & { cmd: string[] }),
        options?: Spawn.SpawnOptions<In, Out, Err>,
    ): Subprocess<In, Out, Err> {
        const proc = Array.isArray(first) ? spawn(first, options) : spawn(first);
        return new Proxy(proc, {
            get: (target, key): unknown => {
                if (key === "stdout" && overrides.stdout !== undefined) return overrides.stdout;
                if (key === "stderr" && overrides.stderr !== undefined) return overrides.stderr;
                if (key === "kill" && overrides.kill !== undefined) return overrides.kill;
                const value: unknown = Reflect.get(target, key, target);
                if (typeof value !== "function") return value;
                return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
            },
        });
    }
    const spy = spyOn(Bun, "spawn").mockImplementation(overridden);
    onTestFinished(() => spy.mockRestore());
}

describe("createCredentialSource — the limit of a command", () => {
    test("a command past its limit gives command_timed_out, and the kill reaches each child of the command", async () => {
        // A unique duration names the processes of this run only.
        const duration = `7.${Date.now() % 100_000}`;
        const command = `sleep ${duration} & sleep ${duration}`;
        const started = Date.now();

        const e = (
            await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs: 200 }).get()
        )._unsafeUnwrapErr();

        expect(e).toEqual({ type: "command_timed_out", command, timeoutMs: 200 });
        expect(Date.now() - started).toBeLessThan(2_000);
        // SIGKILL ends the group at once, but the process table drops an orphan only after its reap.
        await until(() => processesOf(`sleep ${duration}`).length === 0);
        expect(processesOf(`sleep ${duration}`)).toEqual([]);
    });

    test("scenario: a helper command that leaves a child stops at the limit — a child that holds stdout open does not hold the result", async () => {
        // The shell exits at once, and its child keeps the stdout pipe for 20 s. A unique duration names this child only.
        const duration = `20.${Date.now() % 100_000}`;
        const command = `sleep ${duration} & echo tok`;
        const started = Date.now();
        try {
            const e = (
                await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs: 300 }).get()
            )._unsafeUnwrapErr();

            expect(e).toEqual({ type: "command_timed_out", command, timeoutMs: 300 });
            // A result after the end of the child would come after 20 s.
            expect(Date.now() - started).toBeLessThan(10_000);
        } finally {
            // The limit does not signal a child that outlives the shell, thus the test ends it.
            Bun.spawnSync(["pkill", "-KILL", "-f", `sleep ${duration}`]);
            await until(() => processesOf(`sleep ${duration}`).length === 0);
        }
        expect(processesOf(`sleep ${duration}`)).toEqual([]);
    });

    test("a command that exits within its limit gives its token", async () => {
        const cred = await createCredentialSource(
            { kind: "command", command: "sleep 0.1; printf tok", scheme: "bearer" },
            { ...NO_STORE, commandTimeoutMs: 5_000 },
        ).get();
        expect(cred._unsafeUnwrap().token).toBe("tok");
    });

    test("a command with no limit that exits normally is not a timeout", async () => {
        const cred = await createCredentialSource({ kind: "command", command: "sleep 0.3; printf tok", scheme: "bearer" }, NO_STORE).get();
        expect(cred._unsafeUnwrap().token).toBe("tok");
    });
});

describe("createCredentialSource — the bound of the output of a command", () => {
    /** The most of the stdout of a command that a read takes, and the most of the stderr that it keeps. */
    const OUTPUT_BOUND = 64 * 1024;
    /** The most of the stderr of a command that a read takes. */
    const STDERR_BOUND = 1024 * 1024;

    /** A run with no limit, as a chat request and the terminal flow give, and a run with a limit, as a write of the server gives. */
    const LIMITS = [
        ["with no limit", undefined],
        ["with a limit", 5_000],
    ] as const;

    test.each(LIMITS)(
        "scenario: a stdout past its bound fails the command — a helper command that prints on the stdout without end, %s, gives command_output_too_large for stdout, and the kill leaves no process of the command",
        async (_name, commandTimeoutMs) => {
            const { loop: command, marker } = endlessLoop();

            const e = (
                await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs }).get()
            )._unsafeUnwrapErr();

            expect(e).toEqual({ type: "command_output_too_large", command, stream: "stdout", maxBytes: OUTPUT_BOUND });
            expect(credentialErrorMessage(e, "show")).toBe(`credential command printed more than 64 KiB to stdout (${command})`);
            await until(() => processesOf(marker).length === 0);
            expect(processesOf(marker)).toEqual([]);
        },
        10_000,
    );

    test("scenario: a stdout past its bound fails the command — a helper command that leaves a child and prints on the stdout without end, with a limit, gives command_output_too_large for stdout, and the kill reaches the child", async () => {
        const { loop, marker } = endlessLoop();
        // The child prints nothing and holds the stdout and the stderr of the command. A unique duration names this child only.
        const duration = `30.${Date.now() % 100_000}`;
        onTestFinished(() => void Bun.spawnSync(["pkill", "-KILL", "-f", `sleep ${duration}`]));
        const command = `sleep ${duration} & ${loop}`;

        const e = (
            await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs: 5_000 }).get()
        )._unsafeUnwrapErr();

        expect(e).toEqual({ type: "command_output_too_large", command, stream: "stdout", maxBytes: OUTPUT_BOUND });
        await until(() => processesOf(marker).length === 0 && processesOf(`sleep ${duration}`).length === 0);
        expect([...processesOf(marker), ...processesOf(`sleep ${duration}`)]).toEqual([]);
    }, 10_000);

    test("scenario: a stdout past its bound fails the command — a stdout of exactly 64 KiB, the bound, gives all of it as the token", async () => {
        const credential = await awaitOk(
            createCredentialSource(
                { kind: "command", command: "head -c 65536 /dev/zero | tr '\\0' t", scheme: "bearer" },
                { ...NO_STORE, forHeader: false },
            ).get(),
        );

        expect(credential.token).toBe("t".repeat(OUTPUT_BOUND));
    });

    test("scenario: a stdout past its bound fails the command — a stdout of 64 KiB and one byte gives command_output_too_large for stdout", async () => {
        const command = "head -c 65537 /dev/zero | tr '\\0' t";

        const e = (await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, forHeader: false }).get())._unsafeUnwrapErr();

        expect(e).toEqual({ type: "command_output_too_large", command, stream: "stdout", maxBytes: OUTPUT_BOUND });
    });

    test.each(LIMITS)(
        "scenario: an endless stderr fails the command — a helper command that prints on the stderr without end, %s, gives command_output_too_large for stderr before the limit, and the kill leaves no process of the command",
        async (_name, commandTimeoutMs) => {
            const { loop, marker } = endlessLoop();
            const command = `${loop} >&2`;

            const e = (
                await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs }).get()
            )._unsafeUnwrapErr();

            expect(e).toEqual({ type: "command_output_too_large", command, stream: "stderr", maxBytes: STDERR_BOUND });
            expect(credentialErrorMessage(e, "show")).toBe(`credential command printed more than 1024 KiB to stderr (${command})`);
            await until(() => processesOf(marker).length === 0);
            expect(processesOf(marker)).toEqual([]);
        },
        10_000,
    );

    test("scenario: an endless stderr fails the command — a stderr of 1 MiB and one byte, then the token, gives command_output_too_large for stderr", async () => {
        const command = `head -c ${STDERR_BOUND + 1} /dev/zero >&2; echo tok`;

        const e = (await createCredentialSource({ kind: "command", command, scheme: "bearer" }, NO_STORE).get())._unsafeUnwrapErr();

        expect(e).toEqual({ type: "command_output_too_large", command, stream: "stderr", maxBytes: STDERR_BOUND });
    });

    test("scenario: a long stderr does not fail the command — a stderr of exactly 1 MiB, the bound, then the token, gives the token", async () => {
        const credential = await awaitOk(
            createCredentialSource({ kind: "command", command: `head -c ${STDERR_BOUND} /dev/zero >&2; echo tok`, scheme: "bearer" }, NO_STORE).get(),
        );

        expect(credential.token).toBe("tok");
    });

    test("a command that exits 3 after a stderr past 64 KiB gives command_exit_nonzero with the first 64 KiB of the stderr", async () => {
        const command = "head -c 200000 /dev/zero | tr '\\0' e >&2; exit 3";

        const e = (await createCredentialSource({ kind: "command", command, scheme: "bearer" }, NO_STORE).get())._unsafeUnwrapErr();

        expect(e).toEqual({ type: "command_exit_nonzero", command, exitCode: 3, stderr: "e".repeat(OUTPUT_BOUND) });
    });

    test("a read of the stdout that fails gives command_spawn_failed with the cause of the fault, and no part of the stdout as a token", async () => {
        const fault = new Error("the read of the pipe failed");
        overrideSpawn({ stdout: faultyBody("tok-", fault) });
        const command = "printf tok-1";

        const e = (await createCredentialSource({ kind: "command", command, scheme: "bearer" }, NO_STORE).get())._unsafeUnwrapErr();

        expect(e).toEqual({ type: "command_spawn_failed", command, cause: fault });
        expect(e.type === "command_spawn_failed" ? e.cause : undefined).toBe(fault);
        expect(credentialErrorMessage(e, "show")).toBe("credential command could not be run (printf tok-1): the read of the pipe failed");
    });

    /** A log line of 99 characters. With its line break, 1000 of them are 100 000 bytes: past the 65 536 that the read keeps, and under its bound. */
    const LOG_LINE = "helper log: the cache of the token is cold, thus the helper asks the issuer for a new token".padEnd(99, ".");
    const LOG_LINES = 1000;
    const TOKEN_AFTER_LOG = "tok-after-the-log";

    // If the read closes the stderr past the bytes that it keeps, each writer fails in its own way: a builtin `echo` of bash
    // puts the log text on the stdout, and awk exits 2, where perl ignores the fault. Thus each writer has its rows.
    test.each(LIMITS)(
        "scenario: a long stderr does not fail the command — a shell builtin that writes 100 000 bytes on the stderr and then the token, %s, gives exactly the token",
        async (_name, commandTimeoutMs) => {
            const command = `i=0; while [ "$i" -lt ${LOG_LINES} ]; do echo '${LOG_LINE}' >&2; i=$((i + 1)); done; echo ${TOKEN_AFTER_LOG}`;

            const credential = await awaitOk(createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs }).get());

            expect(credential.token).toBe(TOKEN_AFTER_LOG);
        },
    );

    // awk is a POSIX utility of macOS and of Linux. A host with no awk on the PATH has no external writer for these rows.
    test.skipIf(Bun.which("awk") === null).each(LIMITS)(
        "scenario: a long stderr does not fail the command — an external program that writes 100 000 bytes on the stderr and then the token, %s, gives exactly the token",
        async (_name, commandTimeoutMs) => {
            const command = `awk 'BEGIN { for (i = 0; i < ${LOG_LINES}; i++) print "${LOG_LINE}" > "/dev/stderr"; print "${TOKEN_AFTER_LOG}" }'`;

            const credential = await awaitOk(createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs }).get());

            expect(credential.token).toBe(TOKEN_AFTER_LOG);
        },
    );
});

describe("createCredentialSource — the reads of a command end with the call", () => {
    /**
     * A child of the shell that outlives it and holds its pipes. When the test makes the file `go`, the child writes a line on
     * the stdout and a line on the stderr, and records each write that fails. The child ignores SIGPIPE, thus a write to a
     * closed pipe fails with EPIPE on each platform, and the child lives to record it. The paths are unique, thus `pkill -f`
     * at the end of the test ends this child only.
     */
    function lateWriter(): { child: string; go: () => void; failedWrites: () => string[] } {
        const dir = mkdtempSync(join(tmpdir(), "cred-late-writer-"));
        const go = join(dir, "go");
        const report = join(dir, "report");
        onTestFinished(() => {
            Bun.spawnSync(["pkill", "-KILL", "-f", dir]);
            rmSync(dir, { recursive: true, force: true });
        });
        return {
            child: `(trap '' PIPE; while [ ! -e '${go}' ]; do sleep 0.02; done; echo late || echo stdout-write-failed >> '${report}'; echo late >&2 || echo stderr-write-failed >> '${report}') &`,
            go: () => writeFileSync(go, ""),
            // A builtin `echo` of bash keeps the text of a write that failed, and gives it to its next write, thus the
            // report can hold `late` lines too.
            failedWrites: () =>
                existsSync(report)
                    ? readFileSync(report, "utf8")
                          .split("\n")
                          .filter((line) => line.endsWith("-write-failed"))
                    : [],
        };
    }

    test("scenario: no read outlives the call — a call that ends at the limit closes each pipe, and the next write of a child that holds the pipes fails", async () => {
        const writer = lateWriter();
        const command = `${writer.child} echo tok`;

        const e = (
            await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs: 300 }).get()
        )._unsafeUnwrapErr();
        writer.go();

        expect(e).toEqual({ type: "command_timed_out", command, timeoutMs: 300 });
        await until(() => writer.failedWrites().length === 2);
        expect(writer.failedWrites()).toEqual(["stdout-write-failed", "stderr-write-failed"]);
    });

    test("scenario: no read outlives the call — a call with no limit that ends at the bound of the stdout closes each pipe, and the next write of a child that holds the pipes fails", async () => {
        const writer = lateWriter();
        const command = `${writer.child} head -c 65537 /dev/zero`;

        const e = (await createCredentialSource({ kind: "command", command, scheme: "bearer" }, NO_STORE).get())._unsafeUnwrapErr();
        writer.go();

        expect(e).toEqual({ type: "command_output_too_large", command, stream: "stdout", maxBytes: 64 * 1024 });
        await until(() => writer.failedWrites().length === 2);
        expect(writer.failedWrites()).toEqual(["stdout-write-failed", "stderr-write-failed"]);
    });

    test("scenario: no read outlives the call — a call with no limit that ends at the bound of the stderr closes each pipe, and the next write of a child that holds the pipes fails", async () => {
        const writer = lateWriter();
        const { loop } = endlessLoop();
        const command = `${writer.child} ${loop} >&2`;

        const e = (await createCredentialSource({ kind: "command", command, scheme: "bearer" }, NO_STORE).get())._unsafeUnwrapErr();
        writer.go();

        expect(e).toEqual({ type: "command_output_too_large", command, stream: "stderr", maxBytes: 1024 * 1024 });
        await until(() => writer.failedWrites().length === 2);
        expect(writer.failedWrites()).toEqual(["stdout-write-failed", "stderr-write-failed"]);
    }, 10_000);

    /**
     * A stderr past its bound of 1 MiB at once, whose cancel holds until `release`. The read of the call then waits in its
     * cancel at its bound, after its check of the signal. `waiting` settles when the cancel starts.
     */
    function heldStderr(): { stream: ReadableStream<Uint8Array>; waiting: Promise<undefined>; release: () => void } {
        const waiting = Promise.withResolvers<undefined>();
        const released = Promise.withResolvers<undefined>();
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new Uint8Array(1024 * 1024 + 1));
            },
            cancel() {
                waiting.resolve(undefined);
                return released.promise;
            },
        });
        return { stream, waiting: waiting.promise, release: () => released.resolve(undefined) };
    }

    /** A stdout that gives 64 KiB and one byte when `after` settles. */
    function stdoutPastBoundAfter(after: Promise<undefined>): ReadableStream<Uint8Array> {
        return new ReadableStream<Uint8Array>({
            async pull(controller) {
                await after;
                controller.enqueue(new Uint8Array(64 * 1024 + 1));
            },
        });
    }

    type Kill = { readonly phase: "before the return" | "after the return"; readonly of: "the shell" | "the group" };

    test.each([
        [
            "a call with no limit that returns at the bound of the stdout",
            undefined,
            stdoutPastBoundAfter,
            (command: string): CredentialError => ({ type: "command_output_too_large", command, stream: "stdout", maxBytes: 64 * 1024 }),
            "the shell",
        ],
        [
            "a call with a limit that returns at the bound of the stdout",
            5_000,
            stdoutPastBoundAfter,
            (command: string): CredentialError => ({ type: "command_output_too_large", command, stream: "stdout", maxBytes: 64 * 1024 }),
            "the group",
        ],
        [
            "a call that returns at the limit",
            300,
            () => new ReadableStream<Uint8Array>(),
            (command: string): CredentialError => ({ type: "command_timed_out", command, timeoutMs: 300 }),
            "the group",
        ],
    ] as const)(
        "scenario: no read outlives the call — %s, while the read of the stderr waits in its cancel at its bound, kills nothing after the return",
        async (_name, commandTimeoutMs, stdoutOf, expected, killedBeforeTheReturn) => {
            // The process is real and stays alive, thus its exit code stays null, the same as before the reap of a command
            // that a kill ends. Each kill only records. A unique duration names the process of this test.
            const duration = `40.${Date.now() % 100_000}`;
            onTestFinished(() => void Bun.spawnSync(["pkill", "-KILL", "-f", `sleep ${duration}`]));
            const command = `sleep ${duration}`;
            const kills: Kill[] = [];
            let phase: Kill["phase"] = "before the return";
            const groupKill = spyOn(process, "kill").mockImplementation(() => {
                kills.push({ phase, of: "the group" });
                return true;
            });
            onTestFinished(() => groupKill.mockRestore());
            const stderr = heldStderr();
            let heldAtTheReturn = false;
            void stderr.waiting.then(() => {
                heldAtTheReturn = true;
            });
            overrideSpawn({ stdout: stdoutOf(stderr.waiting), stderr: stderr.stream, kill: () => void kills.push({ phase, of: "the shell" }) });

            const e = (
                await createCredentialSource({ kind: "command", command, scheme: "bearer" }, { ...NO_STORE, commandTimeoutMs }).get()
            )._unsafeUnwrapErr();
            phase = "after the return";
            stderr.release();
            // A kill that does not come has no event to wait on. The read of the stderr settles in microtasks after the
            // release, thus one turn of the event loop lets each of them run.
            await Promise.sleep(10);

            expect(heldAtTheReturn).toBe(true);
            expect(e).toEqual(expected(command));
            expect(kills).toEqual([{ phase: "before the return", of: killedBeforeTheReturn }]);
        },
    );
});

describe("isHeaderToken", () => {
    test.each([
        ["a key of letters, digits, and dashes", "sk-ant-secret-0123456789abcdef", true],
        ["one character", "a", true],
        ["the lowest visible character `!` (0x21)", "!", true],
        ["the highest visible character `~` (0x7e)", "~", true],
        ["the characters of a JWT", "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1In0.sig_-", true],
        ["no character", "", false],
        ["a space (0x20) inside", "sk ant", false],
        ["a trailing space", "sk-ant ", false],
        ["a line break inside", "sk-ant\nsecret", false],
        ["a carriage return", "sk-ant\r", false],
        ["a tab", "sk-ant\tsecret", false],
        ["DEL (0x7f)", "sk-ant\u007f", false],
        ["a Latin-1 character (U+00E9)", "sk-ant-\u00e9", false],
        ["a trailing zero-width space (U+200B)", "sk-ant\u200b", false],
        ["a character past U+FFFF, as a surrogate pair", "sk-ant-\u{1f511}", false],
    ])("%s gives %p", (_name, token, expected) => {
        expect(isHeaderToken(token)).toBe(expected);
    });
});

describe("createCredentialSource — a token that a header cannot carry", () => {
    afterEach(() => {
        delete process.env.CRED_TEST_TOKEN;
    });

    const REFUSED = { type: "token_not_header_safe" } as const;

    test("the message names the kind of the character, and no text of the token", () => {
        expect(credentialErrorMessage(REFUSED, "show")).toBe(
            "the token is empty, or holds a character that is not visible ASCII, for example a space or a line break inside it",
        );
    });

    test("a source whose token goes into no header gives a token with a space or a line break as it is", async () => {
        process.env.CRED_TEST_TOKEN = "key with spaces";
        const noHeader: CredentialSourceOpts = { ...NO_STORE, forHeader: false };

        const env = await createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, noHeader).get();
        const command = await createCredentialSource({ kind: "command", command: "printf 'warning: cache miss\\ntok-1'", scheme: "bearer" }, noHeader).get();

        expect(env._unsafeUnwrap().token).toBe("key with spaces");
        expect(command._unsafeUnwrap().token).toBe("warning: cache miss\ntok-1");
    });

    test("an env token with a space gives token_not_header_safe", async () => {
        process.env.CRED_TEST_TOKEN = "Bearer env-tok";
        const result = await createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, NO_STORE).get();
        expect(result._unsafeUnwrapErr()).toEqual(REFUSED);
    });

    test("a raw command token with a warning line before it gives token_not_header_safe", async () => {
        const result = await createCredentialSource({ kind: "command", command: "printf 'warning: cache miss\\ntok-1'", scheme: "bearer" }, NO_STORE).get();
        expect(result._unsafeUnwrapErr()).toEqual(REFUSED);
    });

    test("a raw command token with a trailing line break is the token with no line break", async () => {
        const result = await createCredentialSource({ kind: "command", command: "echo tok-1", scheme: "bearer" }, NO_STORE).get();
        expect(result._unsafeUnwrap().token).toBe("tok-1");
    });

    /** A command that prints an ExecCredential whose `status.token` is `token`. The token holds no single quote. */
    function execCredentialOf(token: string): string {
        return `printf '%s' '${JSON.stringify({ apiVersion: "client.authentication.k8s.io/v1", status: { token } })}'`;
    }

    test.each([
        ["a space at each end", " tok-1 "],
        ["a trailing line break", "tok-1\n"],
        ["a tab and a line break at the ends", "\ttok-1\r\n"],
    ])("an env token with %s gives the token with no white space at its ends", async (_name, value) => {
        process.env.CRED_TEST_TOKEN = value;
        const credential = await awaitOk(createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, NO_STORE).get());
        expect(credential).toEqual({ token: "tok-1", scheme: "bearer" });
    });

    test.each([
        ["a space", " "],
        ["a space, a line break, and a tab", " \n\t"],
    ])("an env value and an ExecCredential token of only white space (%s) give token_not_header_safe", async (_name, value) => {
        process.env.CRED_TEST_TOKEN = value;
        const env = await createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, NO_STORE).get();
        const exec = await createCredentialSource(
            { kind: "command", command: execCredentialOf(value), scheme: "bearer", format: "exec-credential" },
            NO_STORE,
        ).get();

        expect(env._unsafeUnwrapErr()).toEqual(REFUSED);
        expect(exec._unsafeUnwrapErr()).toEqual(REFUSED);
    });

    test("a source whose token goes into no header keeps the white space at the ends of an env value and of an ExecCredential token", async () => {
        process.env.CRED_TEST_TOKEN = " tok-1\n";
        const noHeader: CredentialSourceOpts = { ...NO_STORE, forHeader: false };

        const env = await awaitOk(createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, noHeader).get());
        const exec = await awaitOk(
            createCredentialSource({ kind: "command", command: execCredentialOf("\ttok-2 "), scheme: "bearer", format: "exec-credential" }, noHeader).get(),
        );

        expect(env.token).toBe(" tok-1\n");
        expect(exec.token).toBe("\ttok-2 ");
    });

    test.each([
        ["a space at each end", " tok-1 "],
        ["a trailing line break", "tok-1\n"],
    ])("an ExecCredential token with %s gives the token with no white space at its ends", async (_name, token) => {
        const source = createCredentialSource({ kind: "command", command: execCredentialOf(token), scheme: "bearer", format: "exec-credential" }, NO_STORE);
        expect((await awaitOk(source.get())).token).toBe("tok-1");
    });

    test.each([
        ["a space", "tok 1"],
        ["a line break", "tok\n1"],
    ])("a token with %s inside gives token_not_header_safe: only the ends lose their white space", async (_name, token) => {
        process.env.CRED_TEST_TOKEN = ` ${token} `;
        const env = await createCredentialSource({ kind: "env", var: "CRED_TEST_TOKEN", scheme: "bearer" }, NO_STORE).get();
        const exec = await createCredentialSource(
            { kind: "command", command: execCredentialOf(` ${token} `), scheme: "bearer", format: "exec-credential" },
            NO_STORE,
        ).get();

        expect(env._unsafeUnwrapErr()).toEqual(REFUSED);
        expect(exec._unsafeUnwrapErr()).toEqual(REFUSED);
    });

    test("a stored key with a character past U+00FF gives token_not_header_safe, and a later good key reaches the source", async () => {
        const store = memoryStore("sk-stored\u200b");
        const source = createCredentialSource({ kind: "stored", scheme: "x-api-key" }, store.opts);
        expect((await source.get())._unsafeUnwrapErr()).toEqual(REFUSED);

        // The refused token is not cached, thus the next get reads the store again.
        store.set("sk-stored-2");
        expect((await source.get())._unsafeUnwrap()).toEqual({ token: "sk-stored-2", scheme: "x-api-key" });
        expect(store.reads()).toBe(2);
    });

    test("a forceRefresh that gets a refused token keeps no token in the cache", async () => {
        const store = memoryStore("sk-good");
        const source = createCredentialSource({ kind: "stored", scheme: "bearer" }, store.opts);
        expect((await source.get())._unsafeUnwrap().token).toBe("sk-good");

        store.set("sk bad");
        expect((await source.forceRefresh())._unsafeUnwrapErr()).toEqual(REFUSED);
        // The cache keeps the good token of before: a get serves it until the next refresh.
        expect((await source.get())._unsafeUnwrap().token).toBe("sk-good");
    });
});

describe("credentialErrorMessage — command_timed_out", () => {
    // The kill path of the 60 s deadline is not run here: the deadline is a constant of credential.ts, and a test must not wait 60 s.
    test("the message of a command that did not exit names the deadline and the command", () => {
        expect(credentialErrorMessage({ type: "command_timed_out", command: "my-helper", timeoutMs: 60_000 }, "show")).toBe(
            "credential command did not exit within 60 s (my-helper)",
        );
    });
});

describe("credentialErrorMessage — the output of a command", () => {
    const COMMAND = "my-helper";
    /** One error of each kind. The mapped type fails the build when a kind is added and not listed here. */
    const ONE_OF_EACH_KIND: { readonly [K in CredentialError["type"]]: Extract<CredentialError, { type: K }> } = {
        env_var_unset: { type: "env_var_unset", var: "CRED_TEST_TOKEN" },
        command_spawn_failed: { type: "command_spawn_failed", command: COMMAND, cause: new Error("no such file") },
        command_exit_nonzero: { type: "command_exit_nonzero", command: COMMAND, exitCode: 3, stderr: "tok-secret\n" },
        command_empty_output: { type: "command_empty_output", command: COMMAND },
        command_timed_out: { type: "command_timed_out", command: COMMAND, timeoutMs: 60_000 },
        command_output_too_large: { type: "command_output_too_large", command: COMMAND, stream: "stderr", maxBytes: 1024 * 1024 },
        exec_credential_invalid: { type: "exec_credential_invalid", command: COMMAND, detail: 'JSON Parse error: Unexpected identifier "tok-secret"' },
        stored_key_absent: { type: "stored_key_absent" },
        stored_key_unreadable: { type: "stored_key_unreadable", cause: new Error("the Keychain is locked") },
        token_not_header_safe: { type: "token_not_header_safe" },
    };

    test.each([
        [
            "command_exit_nonzero",
            ONE_OF_EACH_KIND.command_exit_nonzero,
            "credential command exited 3 (my-helper): tok-secret",
            "credential command exited 3 (my-helper)",
        ],
        [
            "exec_credential_invalid",
            ONE_OF_EACH_KIND.exec_credential_invalid,
            'credential command output is not valid ExecCredential JSON (my-helper): JSON Parse error: Unexpected identifier "tok-secret"',
            "credential command output is not valid ExecCredential JSON (my-helper)",
        ],
    ])("%s: show gives the text that the command printed, and hide leaves it out", (_kind, e, shown, hidden) => {
        expect(credentialErrorMessage(e, "show")).toBe(shown);
        expect(credentialErrorMessage(e, "hide")).toBe(hidden);
    });

    test.each(
        Object.values(ONE_OF_EACH_KIND)
            .filter((e) => e.type !== "command_exit_nonzero" && e.type !== "exec_credential_invalid")
            .map((e) => [e.type, e] as const),
    )("%s gives the same text with show and with hide", (_kind, e) => {
        expect(credentialErrorMessage(e, "hide")).toBe(credentialErrorMessage(e, "show"));
    });
});
