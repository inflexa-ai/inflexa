import { describe, expect, it } from "bun:test";

import { createCallLock } from "../call-lock.js";

describe("the call lock", () => {
    it("runs the bodies in the order of the reservations, not in the order of the runs", async () => {
        const lock = createCallLock();
        const order: string[] = [];
        const first = lock.reserve();
        const second = lock.reserve();

        const late = second.run(() => {
            order.push("second");
            return Promise.resolve();
        });
        await Bun.sleep(10);
        await first.run(() => {
            order.push("first");
            return Promise.resolve();
        });
        await late;

        expect(order).toEqual(["first", "second"]);
    });

    it("gives the place of a released ticket to the next body", async () => {
        const lock = createCallLock();
        const unused = lock.reserve();
        const next = lock.run(() => Promise.resolve("ran"));

        unused.release();

        expect(await next).toBe("ran");
    });
});
