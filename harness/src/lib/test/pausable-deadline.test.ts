import { describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createPausableDeadline } from "../pausable-deadline.js";

describe("a pausable deadline", () => {
    it("aborts its signal after its time", async () => {
        const deadline = createPausableDeadline(100);
        await sleep(160);
        expect(deadline.signal.aborted).toBe(true);
        deadline.dispose();
    });

    it("does not count the time of a pause", async () => {
        const deadline = createPausableDeadline(150);
        await sleep(50);
        deadline.pause();
        await sleep(250);
        expect(deadline.signal.aborted).toBe(false);
        deadline.resume();
        await sleep(50);
        expect(deadline.signal.aborted).toBe(false);
        await sleep(120);
        expect(deadline.signal.aborted).toBe(true);
        deadline.dispose();
    });

    it("counts a nested pause one time", async () => {
        const deadline = createPausableDeadline(100);
        deadline.pause();
        deadline.pause();
        deadline.resume();
        await sleep(160);
        expect(deadline.signal.aborted).toBe(false);
        deadline.resume();
        await sleep(160);
        expect(deadline.signal.aborted).toBe(true);
        deadline.dispose();
    });
});
