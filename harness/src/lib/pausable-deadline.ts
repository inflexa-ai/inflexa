/**
 * A deadline whose clock stops during a pause. The signal aborts when the time outside the pauses reaches the limit.
 * Pauses nest: the clock runs again at the last resume.
 */

export type PausableDeadline = {
    readonly signal: AbortSignal;
    pause(): void;
    resume(): void;
    /** Stop the timer. The signal keeps its state. */
    dispose(): void;
};

export function createPausableDeadline(ms: number): PausableDeadline {
    const controller = new AbortController();
    let remaining = ms;
    let startedAt = Date.now();
    let pauses = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => {
        startedAt = Date.now();
        // The reason is the one that `AbortSignal.timeout` gives, so a reader of a timeout sees the same error. `DOMException` is a global of the runtime.
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the timer is the deadline itself, and pause and dispose clear it.
        timer = setTimeout(() => controller.abort(new DOMException("The deadline passed.", "TimeoutError")), Math.max(remaining, 0));
    };
    const disarm = (): void => {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
        remaining -= Date.now() - startedAt;
    };
    arm();
    return {
        signal: controller.signal,
        pause() {
            pauses += 1;
            if (pauses === 1 && !controller.signal.aborted) disarm();
        },
        resume() {
            if (pauses === 0) return;
            pauses -= 1;
            if (pauses === 0 && !controller.signal.aborted) arm();
        },
        dispose() {
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
        },
    };
}
