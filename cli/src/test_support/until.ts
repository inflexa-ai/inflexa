import { jest } from "bun:test";

/** Wait until `done` holds, or about `limitMs` passes. The assertion after the wait reports a condition that never held. */
export async function until(done: () => boolean, limitMs: number = 1_000): Promise<void> {
    for (let waited = 0; waited < limitMs && !done(); waited += 10) await Promise.sleep(10);
}

/**
 * {@link until} for a test under `jest.useFakeTimers()`, which stops `Bun.sleep` and each clock of the process. A blocking
 * sleep and a turn of the event loop let the files and the child processes move. Gives whether `done` held. No clock runs,
 * thus the bound is a count of turns of 1 ms or more: an idle machine does the default count in less than the 5 s of a
 * test. Output that a child wrote is not read output: a test that needs it waits on `watchNextPipe` of `processes.ts`.
 */
export async function untilUnderFakeClock(done: () => boolean, limitTurns: number = 3_000): Promise<boolean> {
    for (let turn = 0; turn < limitTurns; turn += 1) {
        if (done()) return true;
        Bun.sleepSync(1);
        await new Promise(setImmediate);
    }
    return done();
}

/**
 * Start `run`, and pass its limit of `limitMs` on a fake clock only after `ready` holds. A real limit can end a child
 * before it did what the test needs, because the start of a process takes longer on a loaded machine. The clock is real
 * again from the limit on, thus the end of the child runs as it does in production. Throws when `ready` never held: the
 * limit passes also then, thus the child ends.
 */
export async function runPastLimit<T>(run: () => Promise<T>, limitMs: number, ready: () => boolean): Promise<T> {
    jest.useFakeTimers();
    try {
        const result = run();
        const held = await untilUnderFakeClock(ready);
        jest.advanceTimersByTime(limitMs);
        jest.useRealTimers();
        const settled = await result;
        if (!held) throw new Error(`the run passed its limit of ${limitMs} ms before the test was ready for it`);
        return settled;
    } finally {
        jest.useRealTimers();
    }
}
