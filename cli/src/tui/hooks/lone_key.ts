import { useRenderer } from "@opentui/solid";
import { onCleanup } from "solid-js";

import { runAfter } from "../../lib/timer.ts";

/** A key press with no other key press in this time stands alone. */
const BURST_MS = 30;

/**
 * Runs an action for a key press that stands alone, if the focus is still where the key found it. A key with another
 * key next to it is a part of a text, and its action does not run.
 */
export function useLoneKey(): <Args extends unknown[]>(run: (...args: Args) => void, ...args: Args) => void {
    const renderer = useRenderer();
    let lastAt = -Infinity;
    let followsKey = false;
    let cancel = (): void => undefined;
    const onKey = (): void => {
        cancel();
        const now = Date.now();
        followsKey = now - lastAt <= BURST_MS;
        lastAt = now;
    };
    // First of all listeners, thus the state is about the key that the action below belongs to.
    renderer.keyInput.prependListener("keypress", onKey);
    onCleanup(() => {
        renderer.keyInput.off("keypress", onKey);
        cancel();
    });
    return (run, ...args) => {
        if (followsKey) return;
        const focused = renderer.currentFocusedRenderable;
        cancel = runAfter(BURST_MS, () => {
            if (renderer.currentFocusedRenderable === focused) run(...args);
        });
    };
}
