import { describe, expect, test } from "bun:test";
import { err, ok } from "neverthrow";

import type { FsError } from "../../lib/fs.ts";
import { createServerLifecycle, type ServerLifecycleOpts } from "../lifecycle.ts";

/**
 * A turn registry in memory, a clock that the test advances, and an exit that records. Each event of the stop
 * goes to `events` in its order.
 */
function harness(runningTurns: number): {
    opts: ServerLifecycleOpts;
    /** The count of the successor starts. `failSuccessor` makes each later start fail with its cause. */
    successors: () => number;
    /** The count of the calls of `end` on each successor that started. */
    successorEnds: () => number;
    failSuccessor: (fault: FsError) => void;
    events: string[];
    exitCodes: number[];
    endTurns: () => void;
    elapse: (ms: number) => void;
    exited: Promise<void>;
} {
    const events: string[] = [];
    const exitCodes: number[] = [];
    let running = runningTurns;
    let idle: (() => void)[] = [];
    let timers: { at: number; fire: () => void }[] = [];
    let now = 0;
    let markExited: () => void = () => undefined;
    let successors = 0;
    let successorEnds = 0;
    let successorFault: FsError | null = null;
    const exited = new Promise<void>((resolve) => {
        markExited = resolve;
    });
    const endTurns = (): void => {
        running = 0;
        for (const release of idle.splice(0)) release();
    };
    return {
        events,
        exitCodes,
        exited,
        successors: () => successors,
        successorEnds: () => successorEnds,
        failSuccessor: (fault) => {
            successorFault = fault;
        },
        endTurns,
        elapse: (ms) => {
            now += ms;
            const due = timers.filter((timer) => timer.at <= now);
            timers = timers.filter((timer) => timer.at > now);
            for (const timer of due) timer.fire();
        },
        opts: {
            drainLimitMs: 60_000,
            abortGraceMs: 5_000,
            refuseNewTurns: () => events.push("refuse"),
            runningTurnCount: () => running,
            abortRunningTurns: () => {
                events.push(`abort ${running}`);
            },
            whenNoRunningTurns: () => (running === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve))),
            // A zero sleep is a macrotask, as `Promise.sleep(0)` is: it does not wait for the clock of the test.
            sleep: (ms) => new Promise<void>((resolve) => (ms === 0 ? setImmediate(resolve) : timers.push({ at: now + ms, fire: resolve }))),
            exit: (code) => {
                events.push("exit");
                exitCodes.push(code);
                markExited();
                idle = [];
                return Promise.resolve();
            },
            startSuccessor: () => {
                successors += 1;
                events.push("successor");
                if (successorFault !== null) return err(successorFault);
                return ok({
                    end: () => {
                        successorEnds += 1;
                        events.push("end successor");
                    },
                });
            },
        },
    };
}

/** Let each settled promise run its continuation. */
async function microtasks(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Let the zero sleep at the start of a stop end, then let each settled promise run its continuation. */
async function settle(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await microtasks();
}

describe("the stop of the server", () => {
    test("`now` refuses new turns, aborts each running turn at once, and exits after they unwind", async () => {
        const h = harness(2);
        const lifecycle = createServerLifecycle(h.opts);
        expect(lifecycle.requestShutdown("now")).toEqual({ mode: "now", activeTurns: 2 });
        expect(lifecycle.stopping()).toBe("now");
        await settle();
        expect(h.events).toEqual(["refuse", "abort 2"]);
        h.endTurns();
        await h.exited;
        expect(h.events).toEqual(["refuse", "abort 2", "exit"]);
        expect(h.exitCodes).toEqual([0]);
    });

    test("`drain` waits for the running turns, and aborts none when they end in time", async () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);
        expect(lifecycle.requestShutdown("drain")).toEqual({ mode: "drain", activeTurns: 1 });
        await settle();
        h.elapse(59_000);
        await settle();
        expect(h.events).toEqual(["refuse"]);
        h.endTurns();
        await h.exited;
        expect(h.events).toEqual(["refuse", "abort 0", "exit"]);
    });

    test("`drain` aborts the turns that still run at the limit, then exits after the grace when they do not unwind", async () => {
        const h = harness(1);
        createServerLifecycle(h.opts).requestShutdown("drain");
        await settle();
        h.elapse(60_000);
        await settle();
        expect(h.events).toEqual(["refuse", "abort 1"]);
        h.elapse(5_000);
        await h.exited;
        expect(h.events).toEqual(["refuse", "abort 1", "exit"]);
    });

    test("with no running turn, either mode exits at once", async () => {
        for (const mode of ["now", "drain"] as const) {
            const h = harness(0);
            createServerLifecycle(h.opts).requestShutdown(mode);
            await h.exited;
            expect(h.events).toEqual(["refuse", "abort 0", "exit"]);
        }
    });

    // With no runtime and no turn, each later step of a stop ends within microtasks. A step in the microtasks of the
    // request that asked for the stop would exit the process before the response of that request leaves.
    test("a stop and a restart take their first step after a macrotask, not in the microtasks of the request", async () => {
        const stopped = harness(0);
        createServerLifecycle(stopped.opts).requestShutdown("now");
        const restarted = harness(0);
        createServerLifecycle(restarted.opts).requestRestart("now")._unsafeUnwrap();
        await microtasks();
        expect([stopped.events, restarted.events]).toEqual([["refuse"], ["successor", "refuse"]]);

        await Promise.all([stopped.exited, restarted.exited]);
        expect([stopped.events, restarted.events]).toEqual([
            ["refuse", "abort 0", "exit"],
            ["successor", "refuse", "abort 0", "exit"],
        ]);
    });

    test("a second request starts no second stop, and gives the mode of the first", async () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);
        lifecycle.requestShutdown("drain");
        expect(lifecycle.requestShutdown("now")).toEqual({ mode: "drain", activeTurns: 1 });
        expect(lifecycle.stopping()).toBe("drain");
        h.endTurns();
        await h.exited;
        expect(h.events.filter((event) => event === "refuse" || event === "exit")).toEqual(["refuse", "exit"]);
    });

    test("a stop that a client asked for, and a stop by signal, are not a restart, and end no successor", () => {
        const askedHarness = harness(0);
        const asked = createServerLifecycle(askedHarness.opts);
        asked.requestShutdown("now");
        asked.requestShutdown("drain");
        expect(asked.restarting()).toBe(false);
        expect(askedHarness.successorEnds()).toBe(0);
        const signalledHarness = harness(0);
        const signalled = createServerLifecycle(signalledHarness.opts);
        signalled.stopForSignal(130);
        signalled.stopForSignal(143);
        expect(signalled.restarting()).toBe(false);
        expect(signalledHarness.successorEnds()).toBe(0);
    });

    test("a server that runs is not stopping", () => {
        expect(createServerLifecycle(harness(0).opts).stopping()).toBeNull();
    });
});

describe("a stop signal: Ctrl+C, SIGTERM, or SIGHUP", () => {
    test("with no stop in progress, it starts a `now` stop that clients see, and exits with the code of the signal", async () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);
        lifecycle.stopForSignal(143);
        expect(lifecycle.stopping()).toBe("now");
        expect(lifecycle.stoppedBySignal()).toBe(true);
        await settle();
        expect(h.events).toEqual(["refuse", "abort 1"]);
        h.endTurns();
        await h.exited;
        expect(h.exitCodes).toEqual([143]);
    });

    test("during a stop that a client asked for, it exits at once with its code, and the mode of the client stays", async () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);
        lifecycle.requestShutdown("drain");
        lifecycle.stopForSignal(130);
        await h.exited;
        expect(lifecycle.stopping()).toBe("drain");
        expect(lifecycle.stoppedBySignal()).toBe(false);
        expect(h.exitCodes).toEqual([130]);
    });

    test("a stop that a client asked for is not a stop by signal", () => {
        const lifecycle = createServerLifecycle(harness(0).opts);
        lifecycle.requestShutdown("now");
        expect(lifecycle.stoppedBySignal()).toBe(false);
    });
});

describe("the restart of the server", () => {
    test("with no stop in progress, it starts the successor, then the stop in the mode, and the process exits", async () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);

        expect(lifecycle.requestRestart("drain")._unsafeUnwrap()).toEqual({ mode: "drain", activeTurns: 1 });

        expect(lifecycle.stopping()).toBe("drain");
        expect(lifecycle.restarting()).toBe(true);
        expect(h.successors()).toBe(1);
        h.endTurns();
        await h.exited;
        expect(h.events).toEqual(["successor", "refuse", "abort 0", "exit"]);
        expect(h.exitCodes).toEqual([0]);
        // No stop came during the restart: the successor waits for the exit, and the exit hands the sessions over.
        expect(h.successorEnds()).toBe(0);
        expect(lifecycle.restarting()).toBe(true);
    });

    test("a successor that does not start gives its cause, and the server does not stop", async () => {
        const h = harness(0);
        const lifecycle = createServerLifecycle(h.opts);
        const fault: FsError = { type: "io_failed", op: "start the successor of the server", cause: new Error("spawn inflexa ENOENT") };
        h.failSuccessor(fault);

        expect(lifecycle.requestRestart("now")._unsafeUnwrapErr()).toBe(fault);
        await settle();

        expect(lifecycle.stopping()).toBeNull();
        expect(lifecycle.restarting()).toBe(false);
        expect(h.events).toEqual(["successor"]);
        expect(h.exitCodes).toEqual([]);
    });

    test("a restart during a stop starts no successor, and gives the mode of the first stop", () => {
        const h = harness(2);
        const lifecycle = createServerLifecycle(h.opts);
        lifecycle.requestShutdown("drain");

        expect(lifecycle.requestRestart("now")._unsafeUnwrap()).toEqual({ mode: "drain", activeTurns: 2 });

        expect(h.successors()).toBe(0);
        expect(lifecycle.stopping()).toBe("drain");
        // The stop of a client hands no session to a successor: no successor waits.
        expect(lifecycle.restarting()).toBe(false);
    });

    test("a second restart during the stop of the first starts no second successor", () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);
        expect(lifecycle.requestRestart("drain")._unsafeUnwrap()).toEqual({ mode: "drain", activeTurns: 1 });
        expect(lifecycle.requestRestart("now")._unsafeUnwrap()).toEqual({ mode: "drain", activeTurns: 1 });
        expect(h.successors()).toBe(1);
        expect(h.successorEnds()).toBe(0);
        expect(lifecycle.restarting()).toBe(true);
    });

    test("a stop request during a restart ends the successor one time, gives the mode of the restart, and the stop is no restart", async () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);
        lifecycle.requestRestart("drain")._unsafeUnwrap();

        expect(lifecycle.requestShutdown("now")).toEqual({ mode: "drain", activeTurns: 1 });
        expect(h.successorEnds()).toBe(1);
        expect(lifecycle.restarting()).toBe(false);
        expect(lifecycle.requestShutdown("now")).toEqual({ mode: "drain", activeTurns: 1 });
        expect(h.successorEnds()).toBe(1);

        h.endTurns();
        await h.exited;
        expect(h.events).toEqual(["successor", "refuse", "end successor", "abort 0", "exit"]);
        expect(h.exitCodes).toEqual([0]);
        expect(lifecycle.restarting()).toBe(false);
    });

    test("a signal during a restart ends the successor one time, exits with the code of the signal, and the stop is no restart", async () => {
        const h = harness(1);
        const lifecycle = createServerLifecycle(h.opts);
        lifecycle.requestRestart("drain")._unsafeUnwrap();

        lifecycle.stopForSignal(143);
        await h.exited;
        expect(h.successorEnds()).toBe(1);
        expect(lifecycle.restarting()).toBe(false);
        expect(h.exitCodes).toEqual([143]);

        lifecycle.stopForSignal(130);
        expect(h.successorEnds()).toBe(1);
        expect(h.events.filter((event) => event === "end successor")).toEqual(["end successor"]);
    });

    test("a stop after a restart whose successor did not start ends no successor", () => {
        const h = harness(0);
        const lifecycle = createServerLifecycle(h.opts);
        h.failSuccessor({ type: "io_failed", op: "start the successor of the server", cause: new Error("spawn inflexa ENOENT") });
        expect(lifecycle.requestRestart("now")._unsafeUnwrapErr()).toMatchObject({ type: "io_failed" });

        lifecycle.requestShutdown("now");
        lifecycle.stopForSignal(143);

        expect(h.successorEnds()).toBe(0);
        expect(lifecycle.restarting()).toBe(false);
    });
});
