/**
 * The wake of a turn in this process when a message of the user reaches its inbox. The open of a turn in this process
 * calls `notify` directly, and the signal listener calls it for an open in a different process. A wake reaches only the
 * waits that run at that moment: a message that comes before a wait is in the inbox, and the take at the start of the
 * model step finds it.
 */

export type InboxHub = {
    notify(turnId: string): void;
    /** Resolves at the next `notify` of the turn, or when the signal aborts. */
    wait(turnId: string, signal: AbortSignal): Promise<void>;
};

export function createInboxHub(): InboxHub {
    const waiters = new Map<string, Set<() => void>>();
    return {
        notify(turnId) {
            for (const wake of [...(waiters.get(turnId) ?? [])]) wake();
        },
        wait(turnId, signal) {
            return new Promise<void>((resolve) => {
                const set = waiters.get(turnId) ?? new Set<() => void>();
                waiters.set(turnId, set);
                const done = (): void => {
                    set.delete(done);
                    if (set.size === 0 && waiters.get(turnId) === set) waiters.delete(turnId);
                    signal.removeEventListener("abort", done);
                    resolve();
                };
                set.add(done);
                if (signal.aborted) done();
                else signal.addEventListener("abort", done, { once: true });
            });
        },
    };
}
