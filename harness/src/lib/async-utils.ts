/**
 * Shared async utilities — sleep, a time limit, and a bounded-concurrency `Promise.all`.
 */

import { setTimeout as timerSleep } from "node:timers/promises";

import { errorOf } from "./thrown.js";
import { textOf } from "./unknown-text.js";

/** Promise-based delay. */
export function sleep(ms: number): Promise<void> {
    return timerSleep(ms);
}

/** The value of `work`, or `undefined` after `ms` or at the abort of `end`. The work then goes on, and nobody reads its value. */
export async function within<T>(ms: number, work: PromiseLike<T>, end?: AbortSignal): Promise<T | undefined> {
    const limit = new AbortController();
    const signal = end === undefined ? limit.signal : AbortSignal.any([limit.signal, end]);
    const wait = timerSleep(ms, undefined, { signal }).catch(() => undefined);
    try {
        return await Promise.race([work, wait]);
    } finally {
        limit.abort();
    }
}

/**
 * Run each task with a cap on how many run at the same time, and give back the results in the order of
 * the input.
 *
 * The input is an array of thunks and not an array of promises, because a promise is already running when
 * it is made, and a cap over a set of started promises caps nothing.
 *
 * `concurrency` must be an integer at or above 1, or `Infinity`. Any other value throws a `TypeError`.
 *
 * The failure behavior is that of `Promise.all`. The first rejection rejects the whole call, no
 * queued task starts after it, and each task that already started still runs to completion.
 */
export function allWithConcurrency<R>(tasks: ReadonlyArray<() => R | PromiseLike<R>>, concurrency: number): Promise<Awaited<R>[]> {
    if (!((Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) && concurrency >= 1)) {
        throw new TypeError(`Expected concurrency to be an integer from 1 and up (or Infinity), got ${concurrency}`);
    }
    const results = new Array<Awaited<R>>(tasks.length);
    if (tasks.length === 0) return Promise.resolve(results);
    let next = 0;
    let done = 0;
    const state = { failed: false };
    const settled = Promise.withResolvers<Awaited<R>[]>();
    const finish = (): void => {
        if (!state.failed && done === tasks.length) settled.resolve(results);
    };
    const fail = (cause: unknown): void => {
        if (state.failed) return;
        state.failed = true;
        settled.reject(errorOf(cause) ?? new Error(textOf(cause), { cause }));
    };
    const workers = Math.min(concurrency, tasks.length);
    const run = async (): Promise<void> => {
        while (!state.failed && next < tasks.length) {
            const index = next;
            next += 1;
            const task = tasks[index];
            if (task === undefined) {
                done += 1;
                finish();
                continue;
            }
            try {
                results[index] = await task();
            } catch (cause) {
                fail(cause);
                return;
            }
            done += 1;
            finish();
        }
    };
    for (let i = 0; i < workers; i += 1) void run();
    return settled.promise;
}
