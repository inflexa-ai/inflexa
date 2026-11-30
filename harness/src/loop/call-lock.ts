/** Runs one body at a time, in the order of the calls of `run`. A failed body does not stop the next one. */
export type CallLock = {
    run<T>(body: () => Promise<T>): Promise<T>;
    /**
     * Take the next place in the order now, and run a body there later. The place holds until its body ends or the
     * ticket is released, thus a ticket that never runs must be released.
     */
    reserve(): CallTicket;
};

export type CallTicket = {
    run<T>(body: () => Promise<T>): Promise<T>;
    /** Give the place up. A second release, and a release after the run, change nothing. */
    release(): void;
};

export function createCallLock(): CallLock {
    let tail: Promise<unknown> = Promise.resolve();
    const reserve = (): CallTicket => {
        const before = tail;
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => (release = resolve));
        tail = released;
        return {
            async run<T>(body: () => Promise<T>): Promise<T> {
                await before;
                try {
                    return await body();
                } finally {
                    release();
                }
            },
            release,
        };
    };
    return {
        run: (body) => reserve().run(body),
        reserve,
    };
}
