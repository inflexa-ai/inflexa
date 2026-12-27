import { err, ok, Result } from "neverthrow";

import { readPrefix, type StreamPrefix } from "./bytes.ts";
import { withinDeadline } from "./timer.ts";

/** A pipe of the child that the run reads: at most `maxBytes`, of which the text keeps the first `keepBytes`. */
export type PipeRead = { readonly maxBytes: number; readonly keepBytes?: number };

/** Options of {@link runBounded}. */
export type BoundedRunOpts = {
    /** The environment of the child. Absent: the environment of this process. */
    readonly env?: Readonly<Record<string, string | undefined>>;
    /** The text that the child reads on its stdin. Absent: an empty stdin. */
    readonly input?: string;
    readonly stdout: "inherit" | PipeRead;
    readonly stderr: "inherit" | PipeRead;
    /** The limit of the run, the reads included. Absent: the run waits for the exit of the child and the end of each read. */
    readonly timeoutMs?: number;
    /** The end of the run ends the child only, not its descendants: the child starts a process that must outlive it. */
    readonly keepChildren?: boolean;
};

/** How a run ended. A pipe that the run does not read gives an empty text that ended `whole`. */
export type BoundedRun =
    /**
     * The child exited, and each read ended, within the limit. `code` is 128 plus the number of a signal that ended the
     * child. `signal` is that number for a signal with no name, for example a Linux real-time signal.
     */
    | {
          readonly kind: "exited";
          readonly code: number;
          readonly signal: NodeJS.Signals | number | null;
          readonly stdout: StreamPrefix;
          readonly stderr: StreamPrefix;
      }
    /** The read of `stream` passed its bound. The run ended the child at once, and waited only for its exit. */
    | { readonly kind: "overflow"; readonly stream: "stdout" | "stderr" }
    /**
     * The limit came first. The run ended the child and the reads, waited for the exit, and the texts hold what came before
     * the limit. `code` or `signal` is the end of a child that ended before the limit while a descendant held a pipe open.
     * Both are `null` when the limit ended the child.
     */
    | {
          readonly kind: "timeout";
          readonly limitMs: number;
          readonly code: number | null;
          readonly signal: NodeJS.Signals | number | null;
          readonly stdout: StreamPrefix;
          readonly stderr: StreamPrefix;
      };

/**
 * The wait for the exit of a child that the run ended, and for the texts of the reads after the limit. A child exits on
 * SIGKILL, and an aborted read of a pipe settles, in under 1 ms (measured: 0.62 ms and 0.21 ms at most in 50 runs). But a
 * child in an uninterruptible sleep exits late, a read can wait in the cancel of its stream, and the run must still return.
 */
const END_GRACE_MS = 100;

/** A child that did not start. */
export type SpawnFailed = { readonly type: "spawn_failed"; readonly cause: unknown };

/**
 * Run `cmd`, and end it at its limit or at a read past its bound. A run with a limit, except with
 * `keepChildren`, leads its own process group, and its end sends SIGKILL to the group: a child can ignore SIGTERM, and a
 * descendant, for example the compose provider of `podman compose` or a child of `brew`, can hold a pipe open. A run with no
 * limit keeps the group of the caller, thus a child that asks on the terminal still reaches it, and its end reaches the
 * child only. The Ctrl+C of the terminal does not reach a group of its own: a CLI that exits leaves such a child to its own
 * end. Windows has no process group. A child that the run ended exited at the return, unless {@link END_GRACE_MS} passed.
 * At its return the run cancels each read that is still open, thus a descendant that holds a pipe fails its next write,
 * and no read outlives the run.
 */
export async function runBounded(cmd: readonly string[], opts: BoundedRunOpts): Promise<Result<BoundedRun, SpawnFailed>> {
    const { timeoutMs } = opts;
    const grouped = timeoutMs !== undefined && opts.keepChildren !== true && process.platform !== "win32";
    const spawned = Result.fromThrowable(
        () =>
            Bun.spawn([...cmd], {
                env: opts.env === undefined ? undefined : { ...opts.env },
                stdin: opts.input === undefined ? "ignore" : new TextEncoder().encode(opts.input),
                stdout: opts.stdout === "inherit" ? "inherit" : "pipe",
                stderr: opts.stderr === "inherit" ? "inherit" : "pipe",
                detached: grouped,
            }),
        (cause): SpawnFailed => ({ type: "spawn_failed", cause }),
    )();
    if (spawned.isErr()) return err(spawned.error);
    const proc = spawned.value;

    // The group id is the pid of the child. Before Bun reports the exit, the child is not reaped, thus the id names this
    // group. After the reap, a descendant that left the group (its own session) can hold a pipe of an empty group, whose id
    // can then name a different process. Thus the end runs only before the exit.
    function end(): void {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        Result.fromThrowable(
            () => (grouped ? process.kill(-proc.pid, "SIGKILL") : proc.kill("SIGKILL")),
            (cause) => cause,
        )().match(
            () => {},
            // A child that ended between the check and the kill, or that runs as a different user (EPERM), changes nothing:
            // the reads still end at the return.
            () => {},
        );
    }

    const reads = new AbortController();
    const overflow = Promise.withResolvers<"stdout" | "stderr">();
    // The reads start with the process, thus a full pipe cannot stop it. A read can end at its bound after the return, when
    // its cancel was still open: the run ended the child before its return, thus such a read signals nothing.
    function read(stream: "stdout" | "stderr", how: "inherit" | PipeRead): Promise<StreamPrefix> {
        const pipe = proc[stream];
        if (how === "inherit") return Promise.resolve({ text: "", end: "whole" });
        if (!(pipe instanceof ReadableStream))
            return Promise.resolve({ text: "", end: "fault", cause: new Error(`Bun gave no pipe for the ${stream} of ${cmd.join(" ")}`) });
        return readPrefix(pipe, how.maxBytes, { keepBytes: how.keepBytes, signal: reads.signal }).then((out) => {
            if (out.end === "bound" && !reads.signal.aborted) {
                end();
                overflow.resolve(stream);
            }
            return out;
        });
    }
    const stdout = read("stdout", opts.stdout);
    const stderr = read("stderr", opts.stderr);
    const run = Promise.race([
        Promise.all([proc.exited, stdout, stderr]).then(([code, out, errOut]): BoundedRun => ({
            kind: "exited",
            code,
            signal: proc.signalCode,
            stdout: out,
            stderr: errOut,
        })),
        overflow.promise.then((stream): BoundedRun => ({ kind: "overflow", stream })),
    ]);
    async function reaped(ran: BoundedRun): Promise<BoundedRun> {
        if (ran.kind === "overflow") await withinDeadline(proc.exited, END_GRACE_MS);
        return ran;
    }
    try {
        if (timeoutMs === undefined) return ok(await reaped(await run));
        const limited = await withinDeadline(run, timeoutMs);
        if (limited.kind === "settled") return ok(await reaped(limited.value));
        const { exitCode, signalCode } = proc;
        end();
        const reason = new Error(`${cmd.join(" ")} did not end within ${String(timeoutMs)} ms`);
        reads.abort(reason);
        const [texts] = await Promise.all([withinDeadline(Promise.all([stdout, stderr]), END_GRACE_MS), withinDeadline(proc.exited, END_GRACE_MS)]);
        const unread: StreamPrefix = { text: "", end: "fault", cause: reason };
        const [out, errOut] = texts.kind === "settled" ? texts.value : [unread, unread];
        return ok({ kind: "timeout", limitMs: timeoutMs, code: exitCode, signal: signalCode, stdout: out, stderr: errOut });
    } finally {
        reads.abort(new Error(`the run of ${cmd.join(" ")} ended`));
    }
}
