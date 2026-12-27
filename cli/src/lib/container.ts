// Container-runtime registry + execution wrapper. Selecting Docker vs Podman is
// a config key (lib/config.ts), but the runtime descriptors, the spawn core, and
// the readiness probe live here. Kept config-free — mirroring lib/design_system.ts — so
// lib/config.ts can import `runtimeIds` for its zod enum without a cycle. The
// config-reading resolvers (`selectedRuntime` / `ensureRuntime`) therefore live in
// lib/config.ts, not here.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Result, ok, err } from "neverthrow";
import { z } from "zod";
import type { ExecutorUser, SandboxExecutor } from "@inflexa-ai/harness";

import { currentEngineRefusal, env } from "./env.ts";
import { runBounded } from "./bounded_run.ts";
import { messageOf } from "./cause.ts";
import { runAfter, withinDeadline } from "./timer.ts";

/**
 * Ordered id list — single source of truth for the picker order, the
 * `ContainerRuntimeId` union, and the config zod enum. Docker is first: it is the
 * default and the first option in the settings list.
 */
export const runtimeIds = ["docker", "podman"] as const;

/** A supported container backing system. */
export type ContainerRuntimeId = (typeof runtimeIds)[number];

/**
 * Everything that differs between runtimes. The common command surface (`run`,
 * `ps`, `pull`, …) is identical, so callers pass raw arg arrays to {@link capture}
 * / {@link inherit}; only the genuinely divergent pieces are fields here.
 */
export type ContainerRuntime = {
    /** The runtime id, also the config value. */
    id: ContainerRuntimeId;
    /** Executable name spawned for every command (`docker` / `podman`). */
    bin: string;
    /** Human-facing name for UI rows and error text. */
    label: string;
    /** Actionable message when {@link bin} is not on `PATH`. */
    notFoundHint: string;
    /** Actionable message when the runtime is installed but not usable. */
    notReadyHint: string;
    /** Actionable message when the runtime refuses this user access to its socket ("permission denied"). */
    deniedHint: string;
    /**
     * Build a `-v` bind-mount argument. Podman appends `:z` (shared SELinux
     * relabel) because the proxy and the one-shot login container mount the same
     * host dirs; a private `:Z` would let a re-login lock out the running proxy.
     * Docker uses the bare `host:container` form.
     */
    mountArg(host: string, ctr: string): string;
    /** A read-only bind of a host directory. The store mounts through this in the sandbox-image runs, because a check must not write the store. */
    mountArgRo(host: string, ctr: string): string;
};

/** The supported runtimes, keyed by id. */
export const runtimes: Record<ContainerRuntimeId, ContainerRuntime> = {
    docker: {
        id: "docker",
        bin: "docker",
        label: "Docker",
        notFoundHint: "Docker is required but was not found.\n  Install Docker Desktop (https://docs.docker.com/get-docker/) and re-run `inflexa setup`.",
        notReadyHint: "Docker is installed but the daemon isn't running.\n  Start Docker (Docker Desktop, or `sudo systemctl start docker`) and re-run.",
        deniedHint:
            "Docker runs, but this user may not use its socket (permission denied).\n" +
            "  Add the user to the `docker` group (`sudo usermod -aG docker $USER`), then sign out and in again, and re-run.",
        mountArg(host: string, ctr: string): string {
            return `${host}:${ctr}`;
        },
        mountArgRo(host: string, ctr: string): string {
            return `${host}:${ctr}:ro`;
        },
    },
    podman: {
        id: "podman",
        bin: "podman",
        label: "Podman",
        notFoundHint: "Podman is required but was not found.\n  Install Podman (https://podman.io/docs/installation) and re-run `inflexa setup`.",
        notReadyHint:
            "Podman is installed but not ready.\n  On macOS, start the Podman machine (`podman machine start`); on Linux, ensure rootless Podman is configured, then re-run.",
        deniedHint:
            "Podman refused this user access to its socket (permission denied).\n  Run Podman rootless as this user, or ask the administrator for access to the socket, then re-run.",
        mountArg(host: string, ctr: string): string {
            return `${host}:${ctr}:z`;
        },
        mountArgRo(host: string, ctr: string): string {
            return `${host}:${ctr}:ro,z`;
        },
    },
};

/**
 * Expected, user-actionable runtime failures (binary missing, runtime not ready).
 * Owned here rather than reusing the proxy's `ProxyError` because `lib/` must
 * never import a module. Callers print `.message` and exit instead of dumping a
 * stack.
 */
export class ContainerRuntimeError extends Error {}

/** Why an engine does not answer: the reason that a GUI puts in its own words, apart from the remedy of the message. */
export type EngineFault = "not_installed" | "not_running" | "denied";

/** A {@link ContainerRuntimeError} of {@link ensureReady}, with its {@link EngineFault}. */
export class EngineNotReadyError extends ContainerRuntimeError {
    constructor(
        message: string,
        readonly reason: EngineFault,
    ) {
        super(message);
    }
}

/**
 * Stop a test that is about to run an engine command on a stack of the person. Each spawn of an engine command calls it first. A `throw`, not a `Result`: a caller with no `catch` cannot go on.
 */
export function assertOwnStack(): void {
    const refusal = currentEngineRefusal();
    if (refusal !== null) throw new Error(refusal);
}

/** Captured result of a container command. */
export type CaptureResult = { code: number; stdout: string; stderr: string };

/**
 * The deadline of a query of the engine, for example `info` or `image inspect`. Such a query answers in a second,
 * but an engine that hangs, for example Docker Desktop after a sleep of the host, answers never.
 */
export const ENGINE_QUERY_TIMEOUT_MS = 30_000;

/** The exit code of a command that {@link capture} stopped at its deadline. It is the code of `timeout(1)`. */
export const CAPTURE_TIMEOUT_CODE = 124;

/**
 * Run a container command and capture its stdout/stderr/exit code. With `timeoutMs`, a command that has not ended
 * at the deadline is killed and gives {@link CAPTURE_TIMEOUT_CODE}, thus each caller reads it as a failed command.
 * A pull or a compose run takes as long as its bytes, thus only a query or a bounded step, for example the restart of
 * one container, sets a deadline. `input` is the stdin of the command: a secret goes there, because each user of the
 * machine can read the arguments of a process. The result then comes at the deadline, also when a child of the client holds the pipes.
 */
export async function capture(
    rt: ContainerRuntime,
    args: string[],
    opts: { readonly timeoutMs?: number; readonly input?: string } = {},
): Promise<CaptureResult> {
    return captureCommand([rt.bin, ...args], opts);
}

/**
 * {@link capture} for a command that is not the binary of a runtime, for example the `open` of macOS. With
 * `keepChildren`, the deadline ends only the command, because the command starts a process that must outlive it.
 */
async function captureCommand(
    cmd: readonly string[],
    opts: { readonly timeoutMs?: number; readonly keepChildren?: boolean; readonly input?: string },
): Promise<CaptureResult> {
    assertOwnStack();
    const whole = { maxBytes: Infinity };
    const run = await runBounded(cmd, { stdout: whole, stderr: whole, timeoutMs: opts.timeoutMs, keepChildren: opts.keepChildren, input: opts.input });
    // TODO(slop): neverthrow
    if (run.isErr()) throw run.error.cause;
    const ran = run.value;
    switch (ran.kind) {
        case "exited":
            // TODO(slop): neverthrow
            for (const out of [ran.stdout, ran.stderr]) if (out.end === "fault") throw out.cause;
            return { code: ran.code, stdout: ran.stdout.text, stderr: ran.stderr.text };
        case "timeout":
            return {
                code: CAPTURE_TIMEOUT_CODE,
                stdout: ran.stdout.text,
                stderr: `${ran.stderr.text}${cmd.join(" ")} did not end within ${String(ran.limitMs)} ms.\n`,
            };
        case "overflow":
            // TODO(slop): neverthrow
            throw new Error(`the ${ran.stream} of ${cmd.join(" ")} passed the bound of its read`);
        default: {
            const exhaustive: never = ran;
            throw new Error(`unhandled run: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Run a container command, delivering each output line to `onLine` as it lands, and capture both
 * streams whole.
 *
 * `onLine` is a notification, never a control channel. A caller that must not let a failing observer
 * abort a run in flight wraps it before it reaches here (the reference-store installer's `reportProgress`
 * pattern); this function does not guard the callback itself.
 *
 * `signal` is the control channel, and it is the ONLY one: an aborted signal kills the child, both pumps
 * then reach end of stream, and the run reports the exit code that the signal produced. A caller that
 * must stop work in flight — an acquisition flight whose last subscriber cancelled — needs a handle on
 * the process, and only this function holds one.
 *
 * `killAfterMs` is how long an aborted child can go on before SIGKILL. Give it only for a command that leaves nothing behind,
 * for example a pull: a killed `run` leaves its container.
 */
export async function stream(
    rt: ContainerRuntime,
    args: string[],
    onLine: (line: string) => void,
    signal?: AbortSignal,
    killAfterMs?: number,
): Promise<CaptureResult> {
    assertOwnStack();
    const proc = Bun.spawn({ cmd: [rt.bin, ...args], stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    // A signal that was already aborted kills the child at once, because `addEventListener` fires for a
    // later abort only and the caller asked for no work.
    let stopKill = (): void => {};
    const onAbort = (): void => {
        proc.kill();
        if (killAfterMs !== undefined) stopKill = runAfter(killAfterMs, () => proc.kill("SIGKILL"));
    };
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const captured = { stdout: "", stderr: "" };
    // Read a piped stream to end, splitting on newlines so the observer sees whole lines. `stream: true`
    // decoding keeps a multi-byte character that straddles two chunks intact.
    const pump = async (readable: ReadableStream<Uint8Array>, key: "stdout" | "stderr"): Promise<void> => {
        const reader = readable.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            let newline = pending.indexOf("\n");
            while (newline !== -1) {
                const line = pending.slice(0, newline);
                pending = pending.slice(newline + 1);
                captured[key] += `${line}\n`;
                onLine(line);
                newline = pending.indexOf("\n");
            }
        }
        // A final line with no trailing newline still counts.
        if (pending !== "") {
            captured[key] += pending;
            onLine(pending);
        }
    };
    try {
        await Promise.all([pump(proc.stdout, "stdout"), pump(proc.stderr, "stderr")]);
        const code = await proc.exited;
        return { code, stdout: captured.stdout, stderr: captured.stderr };
    } finally {
        signal?.removeEventListener("abort", onAbort);
        stopKill();
    }
}

/** Run a container command with inherited stdio (pull progress, interactive login). */
export async function inherit(rt: ContainerRuntime, args: string[]): Promise<number> {
    assertOwnStack();
    const proc = Bun.spawn({ cmd: [rt.bin, ...args], stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return proc.exited;
}

/**
 * Verify the runtime is installed and usable before issuing commands. Returns
 * a {@link ContainerRuntimeError} on the error channel with runtime-specific
 * guidance: `notFoundHint` when the binary is absent, `deniedHint` when `info` fails with "permission denied"
 * on the socket, and `notReadyHint` when `info` fails otherwise (daemon down / Podman machine not started).
 */
export async function ensureReady(rt: ContainerRuntime): Promise<Result<void, EngineNotReadyError>> {
    if (!Bun.which(rt.bin)) return err(new EngineNotReadyError(rt.notFoundHint, "not_installed"));
    // `info` exits non-zero when the runtime is installed but not reachable. A socket that refuses this user
    // (EACCES) also exits non-zero, and a "start the daemon" hint then sends the person to a daemon that runs.
    const { code, stderr } = await capture(rt, ["info"], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    if (code !== 0) {
        return err(
            stderr.toLowerCase().includes("permission denied")
                ? new EngineNotReadyError(rt.deniedHint, "denied")
                : new EngineNotReadyError(rt.notReadyHint, "not_running"),
        );
    }
    return ok(undefined);
}

/** How long the boot waits for a stopped engine to start and answer. A cold start of Docker Desktop takes up to a minute. */
const ENGINE_START_LIMIT_MS = 120_000;

/** The app that Inflexa starts for a stopped engine on macOS: Docker Desktop, or the Podman machine. */
export type EngineApp = "docker_desktop" | "podman_machine";

/** Why {@link readyEngine} could not give an engine that answers. */
export type EngineStartError = {
    readonly type: EngineFault | "start_failed" | "start_timeout";
    readonly message: string;
    /** The app that Inflexa started, or that a start request starts. `null` when Inflexa cannot start the engine. */
    readonly app: EngineApp | null;
    /** The version of {@link EngineStartError.app}, for a bug report. `null` when `app` is null or its version does not read. */
    readonly version: string | null;
    /** How long Inflexa waited for the engine from its start command, or `null` when no start command ran. */
    readonly waitedMs: number | null;
};

/** What {@link readyEngine} does with an installed engine that does not run. */
export type EngineStartRequest = {
    /** Start the engine when Inflexa can start it. False only probes the engine. */
    readonly start: boolean;
    /** Runs when the start command starts. */
    readonly onStart: (app: EngineApp) => void;
};

/** The effects of {@link readyEngine}. The tests give a fake engine. */
export type EngineStartOpts = {
    /** Only `darwin` starts an engine: on Linux a start needs administrator rights (`systemctl start docker`). */
    readonly platform: NodeJS.Platform;
    /** The variables that point the engine clients at an engine that the user set. Each one names an engine that Inflexa must not start. */
    readonly vars: Pick<typeof env, "dockerHost" | "containerHost" | "containerConnection">;
    /** The home folder, which holds the socket of Docker Desktop. */
    readonly homeDir: string;
    /** True when `path` exists on disk: here the bundle of Docker Desktop. */
    readonly exists: (path: string) => boolean;
    /** Runs a command, and kills it at `timeoutMs`. A killed command gives {@link CAPTURE_TIMEOUT_CODE}. */
    readonly run: (cmd: readonly string[], timeoutMs: number) => Promise<CaptureResult>;
    /** The readiness probe of the engine, which gives the fault of an engine that does not answer. */
    readonly probe: (rt: ContainerRuntime) => Promise<Result<void, EngineNotReadyError>>;
    /** The wait between two probes of an engine that starts. */
    readonly pause: () => Promise<void>;
    /** The clock of {@link EngineStartError.waitedMs}, in milliseconds. */
    readonly now: () => number;
    /** The limit of the start command and of the wait for an answer, from the start command. The result comes at the limit, and the runner kills the start command at the limit. */
    readonly limitMs: number;
};

/** The production {@link EngineStartOpts}. */
export const DEFAULT_ENGINE_START_OPTS: EngineStartOpts = {
    platform: process.platform,
    vars: env,
    homeDir: homedir(),
    exists: existsSync,
    // `podman machine start` starts the virtual machine, which must not end with a start command that is slow.
    run: (cmd, timeoutMs) => captureCommand(cmd, { timeoutMs, keepChildren: true }),
    probe: ensureReady,
    pause: () => Promise.sleep(2_000),
    now: () => performance.now(),
    limitMs: ENGINE_START_LIMIT_MS,
};

/** The bundle of Docker Desktop. Inflexa opens it by path: a lookup by name can find a different bundle of that name. */
const DOCKER_DESKTOP_APP = "/Applications/Docker.app";

/** The fields of `podman machine list --format json` that select the machine of the default connection. */
const podmanMachinesSchema = z.array(z.object({ Name: z.string(), Default: z.boolean() }));

/** A start that Inflexa can do: the app, and the command that starts it without administrator rights. */
type EngineStarter = { readonly app: EngineApp; readonly command: readonly string[] };

/**
 * The start of `rt`, or `null` when Inflexa must not start it. Docker starts only as Docker Desktop, and only when the
 * endpoint of the current context is the socket of Docker Desktop. A context name does not prove the endpoint, and
 * OrbStack, Colima, and Rancher Desktop are different engines. A start of Docker Desktop beside them can take the
 * current context. Podman starts only the machine of its default connection, and not when a variable points Podman at a
 * different service.
 */
async function engineStarter(rt: ContainerRuntime, opts: EngineStartOpts): Promise<EngineStarter | null> {
    if (opts.platform !== "darwin") return null;
    const set = (value: string | undefined): boolean => value !== undefined && value !== "";
    switch (rt.id) {
        case "podman": {
            if (set(opts.vars.containerHost) || set(opts.vars.containerConnection) || set(opts.vars.dockerHost)) return null;
            // Podman marks a machine `Default` only when the default connection is that machine, thus a default connection to
            // a different service marks none.
            const list = await opts.run([rt.bin, "machine", "list", "--format", "json"], ENGINE_QUERY_TIMEOUT_MS);
            const machine = list.code === 0 ? JSON.parseWith(list.stdout, podmanMachinesSchema)?.find((m) => m.Default)?.Name : undefined;
            return machine === undefined || machine === "" ? null : { app: "podman_machine", command: [rt.bin, "machine", "start", "--", machine] };
        }
        case "docker": {
            if (set(opts.vars.dockerHost)) return null;
            const endpoint = await opts.run([rt.bin, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], ENGINE_QUERY_TIMEOUT_MS);
            const desktopSocket = `unix://${join(opts.homeDir, ".docker", "run", "docker.sock")}`;
            if (endpoint.code !== 0 || endpoint.stdout.trim() !== desktopSocket || !opts.exists(DOCKER_DESKTOP_APP)) return null;
            return { app: "docker_desktop", command: ["/usr/bin/open", "-g", DOCKER_DESKTOP_APP] };
        }
        default: {
            const exhaustive: never = rt.id;
            throw new Error(`unhandled runtime: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The version of `app` for a bug report: the bundle version of Docker Desktop, or the version of Podman. `null` when it does not read. */
async function appVersion(rt: ContainerRuntime, app: EngineApp, opts: EngineStartOpts): Promise<string | null> {
    const cmd =
        app === "docker_desktop"
            ? ["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(DOCKER_DESKTOP_APP, "Contents", "Info.plist")]
            : [rt.bin, "--version"];
    const read = await opts.run(cmd, ENGINE_QUERY_TIMEOUT_MS);
    // `podman --version` prints `podman version 5.2.1`, and `plutil` prints the bare version.
    const version = read.stdout.trim().split(" ").at(-1) ?? "";
    return read.code === 0 && version !== "" ? version : null;
}

/**
 * Make the selected engine answer: start it on a start request when it is installed and does not run, and wait until
 * it answers, within {@link EngineStartOpts.limitMs}. An engine that is not installed, a socket that refuses the user,
 * and an engine that {@link engineStarter} must not start give the fault of the probe, with no start.
 */
export async function readyEngine(
    rt: ContainerRuntime,
    request: EngineStartRequest,
    opts: EngineStartOpts = DEFAULT_ENGINE_START_OPTS,
): Promise<Result<void, EngineStartError>> {
    const ready = await opts.probe(rt);
    if (ready.isOk()) return ok(undefined);
    const { reason, message } = ready.error;
    if (reason !== "not_running") return err({ type: reason, message, app: null, version: null, waitedMs: null });
    const starter = await engineStarter(rt, opts);
    if (starter === null) return err({ type: "not_running", message, app: null, version: null, waitedMs: null });
    // Read before the start, thus a failed start gives its result at the limit and not after one more command.
    const version = await appVersion(rt, starter.app, opts);
    const failure = (type: EngineStartError["type"], text: string, waitedMs: number | null): Result<never, EngineStartError> =>
        err({ type, message: text, app: starter.app, version, waitedMs });
    if (!request.start) return failure("not_running", message, null);

    request.onStart(starter.app);
    const startedAt = opts.now();
    const timedOut = {
        type: "start_timeout",
        message: `${rt.label} did not answer within ${String(opts.limitMs / 1000)} s of its start.\n  Start ${rt.label} and try again.`,
    } as const;
    // The deadline does not stop the probe that runs at that time, thus the flag ends the loop at its next turn.
    const deadline = { passed: false };
    const start = async (): Promise<Result<void, Pick<EngineStartError, "type" | "message">>> => {
        const started = await opts.run(starter.command, opts.limitMs);
        // The runner kills a command at the limit, thus its kill and the deadline give the same error in either order. A
        // start command that exits 124 by itself also reads as a timeout: neither `open` nor `podman` uses that code.
        if (started.code === CAPTURE_TIMEOUT_CODE) return err(timedOut);
        if (started.code !== 0) {
            const output = (started.stderr.trim() || started.stdout.trim()).split("\n").slice(-5).join("\n  ");
            const exited = `Could not start ${rt.label}: \`${starter.command.join(" ")}\` exited with ${String(started.code)}.`;
            return err({ type: "start_failed", message: output === "" ? exited : `${exited}\n  ${output}` });
        }
        while (!deadline.passed) {
            const probed = await opts.probe(rt);
            if (probed.isOk()) return ok(undefined);
            // A started engine that refuses this user, or a binary that went away, does not answer later.
            if (probed.error.reason !== "not_running") return err({ type: probed.error.reason, message: probed.error.message });
            await opts.pause();
        }
        return err(timedOut);
    };
    const outcome = await withinDeadline(start(), opts.limitMs);
    deadline.passed = true;
    const result = outcome.kind === "settled" ? outcome.value : err(timedOut);
    if (result.isOk()) return ok(undefined);
    return failure(result.error.type, result.error.message, result.error.type === "start_timeout" ? opts.limitMs : Math.round(opts.now() - startedAt));
}

/** What the engine can give its containers: its cores, and its memory in whole GB. */
export type EngineCapacity = { readonly cpu: number; readonly memoryGb: number };

/**
 * Read the cores and the memory of the engine. A podman machine or a Docker Desktop VM can be smaller than the host,
 * and a container can never use more than its engine has. `undefined` when the engine gives no answer that parses:
 * the caller then keeps the figures of the host.
 */
export async function engineCapacity(rt: ContainerRuntime, run: typeof capture = capture): Promise<EngineCapacity | undefined> {
    const format = rt.id === "podman" ? "{{.Host.CPUs}},{{.Host.MemTotal}}" : "{{.NCPU}},{{.MemTotal}}";
    const { code, stdout } = await run(rt, ["info", "--format", format], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    if (code !== 0) return undefined;
    const [cpu, memoryBytes] = stdout.trim().split(",").map(Number);
    if (cpu === undefined || memoryBytes === undefined || !Number.isInteger(cpu) || cpu < 1 || !Number.isFinite(memoryBytes) || memoryBytes <= 0) {
        return undefined;
    }
    return { cpu, memoryGb: Math.max(1, Math.floor(memoryBytes / 1024 ** 3)) };
}

/**
 * Probe `candidates` in preference order and return the first usable runtime.
 * Probing stops at the first success — a ready first choice never spawns the
 * others' binaries. When none is ready, the error aggregates every candidate's
 * specific guidance so the user sees each runtime's remediation, not just the
 * preferred one's. The setup flow uses this to fall back even from an explicit
 * but dead selection ("Docker configured but stopped, Podman running" proceeds
 * with Podman); `ensureRuntime` (lib/config.ts) uses it to detect a runtime when
 * none is selected yet.
 *
 * `probe` is injectable for tests only — the real check spawns the runtime
 * binary, so unit tests substitute a fake to exercise the ordering and
 * aggregation logic.
 */
export async function firstReadyRuntime(
    candidates: readonly ContainerRuntime[],
    probe: (rt: ContainerRuntime) => Promise<Result<void, ContainerRuntimeError>> = ensureReady,
): Promise<Result<ContainerRuntime, ContainerRuntimeError>> {
    const failures: string[] = [];
    for (const rt of candidates) {
        const ready = await probe(rt);
        if (ready.isOk()) return ok(rt);
        failures.push(ready.error.message);
    }
    const needs = candidates.map((rt) => rt.label).join(", ");
    return err(new ContainerRuntimeError([`No usable container runtime found — inflexa needs one of ${needs}.`, ...failures].join("\n\n")));
}

/**
 * The effectful probes {@link resolveEngineSocket} uses, injectable so tests can
 * exercise every runtime/platform branch without spawning a real binary or
 * touching the filesystem — the same test seam {@link firstReadyRuntime}'s `probe`
 * parameter provides.
 */
export type EngineSocketProbes = {
    /** Host platform: selects the podman resolution path (`podman machine inspect` on darwin, `podman info` elsewhere). */
    readonly platform: NodeJS.Platform;
    /** Runs a runtime command and captures its output; the real one spawns the binary. */
    readonly capture: (rt: ContainerRuntime, args: string[]) => Promise<CaptureResult>;
    /**
     * True when `path` exists on disk. Gates BOTH podman socket paths: the Linux REST
     * socket (a reachable CLI does not imply a listening socket) and the macOS compat
     * socket (the gvproxy forward backing it exists only while the machine runs, so a
     * missing file detects a stopped machine that `machine inspect` still reports a
     * path for).
     */
    readonly exists: (path: string) => boolean;
    /** The `DOCKER_HOST` that the user set. It wins over the current Docker context, as in the Docker CLI. */
    readonly dockerHost: string | undefined;
};

/** The path of a `unix://` daemon address, or `undefined` for each other scheme (`tcp://`, `ssh://`, `npipe://`). */
function unixSocketPath(address: string): string | undefined {
    return address.startsWith("unix://") ? address.slice("unix://".length) : undefined;
}

/**
 * Resolve the Docker-API socket the embedded harness dials to create sandbox
 * containers on the pinned runtime, per platform. This keeps the per-runtime
 * divergence on the descriptor surface (the `mountArg` `:z` precedent) rather than
 * as a conditional in the harness composition root.
 *
 * - **Docker** obeys the order of the Docker CLI: a `DOCKER_HOST` wins over the
 *   current context. A `DOCKER_HOST` that is not a unix socket gives `undefined`
 *   without a look at the context, because dockerode reads that `DOCKER_HOST`
 *   itself. With no `DOCKER_HOST`, `docker context inspect` gives the endpoint of
 *   the current context, which covers Docker Desktop, Colima, and rootless Docker.
 *   The path counts only when it exists on disk. Each other case gives `undefined`,
 *   and dockerode then dials `/var/run/docker.sock`.
 * - **Podman/macOS** resolves the running machine's host-forwarded compat socket
 *   (`podman machine inspect`), gated on that socket EXISTING on disk. Inspect
 *   reports the persisted socket path on a zero exit even for a stopped machine, so
 *   the reported path is NOT proof of a live machine; the gvproxy forward backing
 *   the socket is torn down when the machine stops, so the socket file exists only
 *   while the machine runs — which is what makes the stat a real stopped-machine
 *   detector. A missing path, empty path, or non-zero exit is an actionable error
 *   hinting `podman machine start`.
 * - **Podman/Linux** (and any other non-darwin host) resolves `podman info`'s
 *   reported REST socket, gated on that path EXISTING on disk: the podman CLI talks
 *   to the engine directly, so a reachable CLI does NOT imply a listening REST
 *   socket (it exists only when `podman.socket` is enabled or `podman system
 *   service` runs). A missing path or non-zero exit hints
 *   `systemctl --user enable --now podman.socket`.
 *
 * The result rides the ok channel as `string | undefined` — absence is in-band,
 * not an error. It is per-boot state and MUST NOT be persisted: the macOS compat
 * socket lives under `$TMPDIR` and moves across machine restarts, so a saved path
 * is a future ECONNREFUSED. `probes` is injectable for tests only.
 */
export async function resolveEngineSocket(
    rt: ContainerRuntime,
    probes: EngineSocketProbes = {
        platform: process.platform,
        capture: (runtime, args) => capture(runtime, args, { timeoutMs: ENGINE_QUERY_TIMEOUT_MS }),
        exists: existsSync,
        dockerHost: env.dockerHost,
    },
): Promise<Result<string | undefined, ContainerRuntimeError>> {
    switch (rt.id) {
        case "docker": {
            const fromHost = probes.dockerHost === undefined || probes.dockerHost === "" ? null : unixSocketPath(probes.dockerHost);
            if (fromHost !== null) return ok(fromHost !== undefined && probes.exists(fromHost) ? fromHost : undefined);
            const { code, stdout } = await probes.capture(rt, ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
            if (code !== 0) return ok(undefined);
            const socket = unixSocketPath(stdout.trim());
            return ok(socket !== undefined && probes.exists(socket) ? socket : undefined);
        }
        case "podman": {
            if (probes.platform === "darwin") {
                const { code, stdout } = await probes.capture(rt, ["machine", "inspect", "--format", "{{.ConnectionInfo.PodmanSocket.Path}}"]);
                const socket = stdout.trim();
                // `podman machine inspect` reports the persisted socket path on a zero exit
                // even when the machine is stopped, so the path alone cannot tell running from
                // stopped. The gvproxy forward backing that socket exists only while the machine
                // runs, so statting it on disk is the real liveness gate (mirrors the Linux
                // REST-socket check below).
                if (code !== 0 || socket === "" || !probes.exists(socket)) {
                    return err(
                        new ContainerRuntimeError(
                            "Could not resolve the Podman sandbox-engine socket — the Podman machine is not running.\n  Start it with `podman machine start`, then re-run.",
                        ),
                    );
                }
                return ok(socket);
            }
            const { code, stdout } = await probes.capture(rt, ["info", "--format", "{{.Host.RemoteSocket.Path}}"]);
            const socket = stdout.trim();
            // `podman info` succeeding does not imply the REST API is listening, so the
            // reported path only counts when it is actually present on disk.
            if (code !== 0 || socket === "" || !probes.exists(socket)) {
                return err(
                    new ContainerRuntimeError(
                        "Could not resolve the Podman sandbox-engine socket — the Podman API service is not listening.\n  Enable it with `systemctl --user enable --now podman.socket`, then re-run.",
                    ),
                );
            }
            return ok(socket);
        }
        default: {
            const exhaustive: never = rt.id;
            throw new Error(`unhandled runtime: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The socket of {@link resolveEngineSocket} for the image pull, which dials it for its byte progress, or
 * `undefined` when the pull must go through the CLI. It never fails: a socket that is absent costs only the byte
 * readout.
 */
export async function resolveEngineApiSocket(rt: ContainerRuntime, probes?: EngineSocketProbes): Promise<string | undefined> {
    return (await resolveEngineSocket(rt, probes)).unwrapOr(undefined);
}

/** The user ids of this process, or `undefined` on a platform with no POSIX ids. */
function processUser(): ExecutorUser | undefined {
    if (process.getuid === undefined || process.getgid === undefined || process.getgroups === undefined) return undefined;
    return { uid: process.getuid(), gid: process.getgid(), groups: [...new Set(process.getgroups())] };
}

/** The effectful probes of {@link resolveSandboxExecutor}, injectable so tests spawn no engine. */
export type SandboxExecutorProbes = {
    readonly platform: NodeJS.Platform;
    readonly capture: (rt: ContainerRuntime, args: string[]) => Promise<CaptureResult>;
    /** The `DOCKER_HOST` that the user set. dockerode in the harness dials it, else its default socket. */
    readonly dockerHost: string | undefined;
    /** True when `path` exists on disk. It selects the default socket of dockerode. */
    readonly exists: (path: string) => boolean;
    readonly homeDir: string;
    /** The user that the sandbox acts for. The engine runs on this machine, thus its user is the user of this process. */
    readonly user: () => ExecutorUser | undefined;
};

/** The executor fact, and the OCI runtime that Podman reports. */
export type DetectedExecutor = {
    readonly executor: SandboxExecutor;
    /** The OCI runtime of a Linux Podman engine. Only crun keeps the groups of the user for rootless Podman. */
    readonly ociRuntime: string | undefined;
    /** The version of a Linux Podman engine, for the boot warning of a Podman with no keep-id user mapping. */
    readonly podmanVersion: string | undefined;
};

/** Why no executor fact comes from the engine. */
export type SandboxExecutorError = { type: "unsupported_docker"; message: string } | { type: "engine_info_failed"; message: string };

/**
 * The socket that dockerode (docker-modem) dials when no `DOCKER_HOST` names one: the socket of a
 * Docker Desktop install in the home directory when it exists, else the system socket.
 */
function dockerodeDefaultSocket(probes: SandboxExecutorProbes): string {
    const desktop = join(probes.homeDir, ".docker", "run", "docker.sock");
    return probes.exists(desktop) ? desktop : "/var/run/docker.sock";
}

const dockerInfoSchema = z.looseObject({
    OperatingSystem: z.string().optional(),
    SecurityOptions: z.array(z.string()).nullish(),
});

const podmanInfoSchema = z.looseObject({
    host: z.looseObject({
        security: z.looseObject({ rootless: z.boolean().optional(), selinuxEnabled: z.boolean().optional() }).optional(),
        ociRuntime: z.looseObject({ name: z.string().optional() }).optional(),
    }),
    // A version that is not a string reads as absent: the engine info stays usable, and the version counts as old.
    version: z.looseObject({ Version: z.string().optional().catch(undefined) }).optional(),
});

/**
 * What the Docker-compat API of a Podman version takes for the user of the sandbox. Podman 4.3
 * added `--userns=keep-id:uid=,gid=`. The compat create endpoint reads `HostConfig.Annotations`,
 * and with it the annotation that keeps the groups of the user, only from Podman 5.1. A version
 * that does not parse counts as the oldest: the fallback still runs a sandbox, and the keep-id
 * option stops each create on an engine that does not know it.
 */
function podmanKeepIdLevel(version: string | undefined): "unsupported" | "user" | "user-and-groups" {
    const [major, minor] = (version ?? "").split(".").map(Number);
    if (major === undefined || minor === undefined || !Number.isInteger(major) || !Number.isInteger(minor)) return "unsupported";
    const atLeast = (wantMajor: number, wantMinor: number): boolean => major > wantMajor || (major === wantMajor && minor >= wantMinor);
    if (atLeast(5, 1)) return "user-and-groups";
    return atLeast(4, 3) ? "user" : "unsupported";
}

/** True when a `SecurityOptions` entry of the Docker info is `name=<name>`, with or without its settings. */
function hasSecurityOption(options: readonly string[], name: string): boolean {
    return options.some((option) => option.split(",")[0] === `name=${name}`);
}

/**
 * Detect how the engine that runs the sandbox maps container ids onto the host files: the
 * executor fact that the harness selects the workload user from.
 *
 * - **macOS and Windows** run the engine in a VM. Docker Desktop and OrbStack mask the owner
 *   of a shared file. A Podman machine shows the true owner.
 * - **Docker on Linux** reads the info of the daemon that the harness dials: the `DOCKER_HOST`
 *   of the user, else the default socket of dockerode, not the current context of the CLI.
 *   `Docker Desktop` is a VM. `name=rootless` and `name=userns` (userns-remap) are refused: there
 *   each container uid other than root is a subordinate uid, thus no drop reaches the files of the
 *   user. Each other daemon is rootful.
 * - **Podman on Linux** gives the keep-id level of its version: before 4.3 no `keep-id:uid=,gid=`,
 *   and before 5.1 no annotation that keeps the groups of the user.
 * - **Podman on Linux** reads `podman info`, the engine of the user that serves the socket of
 *   the harness.
 *
 * `probes` is injectable for tests only.
 */
export async function resolveSandboxExecutor(
    rt: ContainerRuntime,
    probes: SandboxExecutorProbes = {
        platform: process.platform,
        capture,
        dockerHost: env.dockerHost,
        exists: existsSync,
        homeDir: homedir(),
        user: processUser,
    },
): Promise<Result<DetectedExecutor, SandboxExecutorError>> {
    if (probes.platform !== "linux") {
        return ok({
            executor: { kind: "vm", bindOwnership: rt.id === "podman" ? "host-preserved" : "masked" },
            ociRuntime: undefined,
            podmanVersion: undefined,
        });
    }
    const hostUser = (): Result<ExecutorUser, SandboxExecutorError> => {
        const user = probes.user();
        return user === undefined ? err({ type: "engine_info_failed", message: "Could not read the uid and the gids of this user." }) : ok(user);
    };
    switch (rt.id) {
        case "docker": {
            // dockerode reads an empty DOCKER_HOST, and a `unix://` with no path, as unset.
            const dockerHost = probes.dockerHost === "" || probes.dockerHost === "unix://" ? undefined : probes.dockerHost;
            const where = dockerHost !== undefined ? `DOCKER_HOST (${dockerHost})` : `unix://${dockerodeDefaultSocket(probes)}`;
            const args = dockerHost !== undefined ? ["info", "--format", "{{json .}}"] : ["-H", where, "info", "--format", "{{json .}}"];
            const { code, stdout, stderr } = await probes.capture(rt, args);
            const info = code === 0 ? JSON.parseWith(stdout, dockerInfoSchema) : null;
            if (info === null) {
                return err({
                    type: "engine_info_failed",
                    message: `Could not read the Docker engine info at ${where}, the engine that the sandbox uses.\n  ${stderr.trim() || "The engine gave no readable info."}`,
                });
            }
            if (info.OperatingSystem === "Docker Desktop")
                return ok({ executor: { kind: "vm", bindOwnership: "masked" }, ociRuntime: undefined, podmanVersion: undefined });
            const options = info.SecurityOptions ?? [];
            // Both modes map each container uid other than root to a subordinate uid, thus no drop
            // reaches the files of the user.
            const unsupported = hasSecurityOption(options, "rootless")
                ? "Rootless Docker"
                : hasSecurityOption(options, "userns")
                  ? "Docker with user namespace remapping (userns-remap)"
                  : null;
            if (unsupported !== null) {
                return err({
                    type: "unsupported_docker",
                    message: `${unsupported} at ${where} cannot run the sandbox: each container uid other than root is a subordinate uid, thus the sandbox cannot read your files.\n  Use rootful Docker, Docker Desktop, or Podman, then re-run.`,
                });
            }
            return hostUser().map((user) => ({
                executor: { kind: "rootful", user, selinux: hasSecurityOption(options, "selinux") },
                ociRuntime: undefined,
                podmanVersion: undefined,
            }));
        }
        case "podman": {
            const { code, stdout, stderr } = await probes.capture(rt, ["info", "--format", "json"]);
            const info = code === 0 ? JSON.parseWith(stdout, podmanInfoSchema) : null;
            if (info === null) {
                return err({
                    type: "engine_info_failed",
                    message: `Could not read the Podman engine info.\n  ${stderr.trim() || "Podman gave no readable info."}`,
                });
            }
            const selinux = info.host.security?.selinuxEnabled === true;
            const ociRuntime = info.host.ociRuntime?.name;
            const podmanVersion = info.version?.Version;
            if (info.host.security?.rootless === true) {
                return ok({ executor: { kind: "rootless-podman", selinux, keepId: podmanKeepIdLevel(podmanVersion) }, ociRuntime, podmanVersion });
            }
            return hostUser().map((user) => ({ executor: { kind: "rootful", user, selinux }, ociRuntime, podmanVersion }));
        }
        default: {
            const exhaustive: never = rt.id;
            throw new Error(`unhandled runtime: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The docker-API architecture name of this host, for the manifest-index pick. */
function hostArchitecture(): string {
    return process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : process.arch;
}

/**
 * An image reference split for the docker-compat pull API: the repository, and the reference that the pull
 * sends as `tag`. A `name:tag@sha256:…` or `name@sha256:…` reference gives the digest, because the digest is
 * what the registry resolves. Else the reference is the tag, or `latest` when the image names none.
 */
export function splitImageRef(image: string): { repo: string; reference: string } {
    const at = image.indexOf("@");
    const named = at < 0 ? image : image.slice(0, at);
    const slash = named.lastIndexOf("/");
    const name = named.slice(slash + 1);
    const colon = name.indexOf(":");
    const repo = colon < 0 ? named : named.slice(0, slash + 1) + name.slice(0, colon);
    if (at >= 0) return { repo, reference: image.slice(at + 1) };
    return { repo, reference: colon < 0 ? "latest" : name.slice(colon + 1) };
}

/** One registry manifest, leniently: an image manifest carries `layers`, and an index carries `manifests`. */
const manifestSchema = z.looseObject({
    layers: z.array(z.looseObject({ size: z.int().nonnegative() })).optional(),
    manifests: z.array(z.looseObject({ digest: z.string(), platform: z.looseObject({ architecture: z.string() }).optional() })).optional(),
});

/**
 * The total bytes of an image, summed over the layer sizes of its registry
 * manifest. A reference that pins a digest reads the manifest of that digest.
 * An index resolves through the entry of this host architecture. Each read has
 * the deadline of an engine query, because a registry that does not answer
 * must not hold the caller. `null` when the manifest cannot answer, and the
 * caller then renders the moved bytes alone.
 */
export async function resolveImageTotalBytes(rt: ContainerRuntime, image: string): Promise<number | null> {
    const probe = async (ref: string): Promise<{ code: number; stdout: string } | null> => {
        try {
            return await capture(rt, ["manifest", "inspect", ref], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
        } catch {
            return null;
        }
    };
    const sumLayers = (raw: string): number | null => {
        const parsed = JSON.parseWith(raw, manifestSchema);
        if (parsed?.layers === undefined || parsed.layers.length === 0) return null;
        const total = parsed.layers.reduce((n, layer) => n + layer.size, 0);
        return Number.isSafeInteger(total) ? total : null;
    };
    const { repo, reference } = splitImageRef(image);
    // A tag cannot hold a colon, thus a reference with one is a digest.
    const first = await probe(reference.includes(":") ? `${repo}@${reference}` : image);
    if (first === null || first.code !== 0) return null;
    const direct = sumLayers(first.stdout);
    if (direct !== null) return direct;
    const parsed = JSON.parseWith(first.stdout, manifestSchema);
    const entry = parsed?.manifests?.find((candidate) => candidate.platform?.architecture === hostArchitecture());
    if (entry === undefined) return null;
    const arch = await probe(`${repo}@${entry.digest}`);
    if (arch === null || arch.code !== 0) return null;
    return sumLayers(arch.stdout);
}

/** One progress event of the docker-compat pull stream. An `error` event ends the pull with that reason. */
const pullEventSchema = z.looseObject({
    id: z.string().optional(),
    status: z.string().optional(),
    error: z.string().optional(),
    progressDetail: z.object({ current: z.number().optional(), total: z.number().optional() }).optional(),
});

/** The moved bytes of one engine pull, and the layers that completed. */
export type EnginePullProgress = { doneBytes: number; layersCompleted: number };

/** How one engine pull ended. `unavailable` sends the caller to the CLI pull, and it is not a failure. */
export type EnginePullOutcome = { kind: "completed" } | { kind: "failed"; message: string } | { kind: "unavailable" };

/**
 * Pull through the docker-compat API of the engine, and report the per-layer
 * byte progress. The engine serves `POST /images/create` as a line stream of
 * JSON events, and each `progressDetail.current` is the bytes of one layer so
 * far — the sum is what a meter renders. The CLI `pull` reports no byte figure
 * at all, which is the reason this path exists.
 *
 * `onProgress` runs after each chunk of the stream, and one time at the end.
 * It is a notification: this function does not guard it, as {@link stream} does
 * not guard `onLine`.
 *
 * Outside of a test it never rejects. A socket that does not answer, and a response that is not
 * OK or has no body, read as `unavailable`: the caller then pulls through the
 * CLI, and only the byte readout is lost. An `error` event, and a stream that
 * breaks before its end, read as `failed`.
 */
export async function pullImageThroughEngine(socket: string, image: string, onProgress: (progress: EnginePullProgress) => void): Promise<EnginePullOutcome> {
    assertOwnStack();
    const { repo, reference } = splitImageRef(image);
    let response: Response;
    try {
        // `unix` is the Bun fetch extension that dials a unix socket; the host
        // name of the URL is decoration the engine never reads.
        response = await fetch(`http://engine/v1.41/images/create?fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(reference)}`, {
            method: "POST",
            unix: socket,
        });
    } catch {
        return { kind: "unavailable" };
    }
    if (!response.ok || response.body === null) return { kind: "unavailable" };

    const layerBytes = new Map<string, number>();
    const layersDone = new Set<string>();
    let failure: string | undefined;
    let buffer = "";
    const decoder = new TextDecoder();
    const report = (): void => onProgress({ doneBytes: [...layerBytes.values()].reduce((n, b) => n + b, 0), layersCompleted: layersDone.size });
    const consume = (line: string): void => {
        const event = JSON.parseWith(line, pullEventSchema);
        if (event === null) return;
        if (event.error !== undefined) failure = event.error;
        if (event.id === undefined) return;
        const current = event.progressDetail?.current;
        // The stream repeats each layer with a growing `current`; the map keeps
        // the newest figure, and the sum over the map is the moved total.
        if (current !== undefined) layerBytes.set(event.id, Math.max(current, layerBytes.get(event.id) ?? 0));
        if (event.status === "Pull complete" || event.status === "Already exists") layersDone.add(event.id);
    };
    try {
        for await (const chunk of response.body) {
            buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
            for (;;) {
                const newline = buffer.indexOf("\n");
                if (newline < 0) break;
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                if (line !== "") consume(line);
            }
            report();
        }
    } catch (cause) {
        return { kind: "failed", message: `The pull stream of the engine broke: ${messageOf(cause)}` };
    }
    if (buffer.trim() !== "") consume(buffer.trim());
    report();
    if (failure !== undefined) return { kind: "failed", message: failure };
    return { kind: "completed" };
}
