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

/** The interrupts of the model requests in flight in this process, by their turn. A turn has one request in flight at most. */
export type InterruptHub = {
    /** Register the interrupt of the request in flight of a turn. Gives its removal. */
    register(turnId: string, interrupt: () => boolean): () => void;
    /** Interrupt the request in flight of a turn. False when the turn has none, or when its request cannot stop. */
    interrupt(turnId: string): boolean;
    /** Remove the request of a turn that ended. */
    clear(turnId: string): void;
};

export function createInterruptHub(): InterruptHub {
    const requests = new Map<string, () => boolean>();
    return {
        register(turnId, interrupt) {
            requests.set(turnId, interrupt);
            return () => {
                if (requests.get(turnId) === interrupt) requests.delete(turnId);
            };
        },
        interrupt(turnId) {
            return requests.get(turnId)?.() ?? false;
        },
        clear(turnId) {
            requests.delete(turnId);
        },
    };
}
