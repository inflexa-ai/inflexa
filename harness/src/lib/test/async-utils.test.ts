import { describe, expect, it } from "bun:test";

import { allWithConcurrency } from "../async-utils.js";

describe("allWithConcurrency", () => {
    it("runs tasks up to the concurrency bound and keeps input order", async () => {
        let active = 0;
        let peak = 0;
        const results = await allWithConcurrency(
            [1, 2, 3, 4, 5].map((value) => async () => {
                active += 1;
                peak = Math.max(peak, active);
                await Bun.sleep(10);
                active -= 1;
                return value * 10;
            }),
            2,
        );

        expect(results).toEqual([10, 20, 30, 40, 50]);
        expect(peak).toBe(2);
    });

    it("stops starting queued tasks after a rejection while started tasks finish", async () => {
        const started: string[] = [];
        const finished: string[] = [];
        const releaseSecond = Promise.withResolvers<undefined>();
        const boom = new Error("first failure");

        const result = allWithConcurrency(
            [
                () => {
                    started.push("first");
                    return Promise.reject(boom);
                },
                async () => {
                    started.push("second");
                    await releaseSecond.promise;
                    finished.push("second");
                    return "ok";
                },
                () => {
                    started.push("third");
                    return Promise.resolve("never");
                },
                () => {
                    started.push("fourth");
                    return Promise.resolve("never");
                },
            ],
            2,
        );

        await expect(result).rejects.toBe(boom);
        releaseSecond.resolve(undefined);
        await Bun.sleep(10);

        expect(started).toEqual(["first", "second"]);
        expect(finished).toEqual(["second"]);
    });

    it("handles synchronous throws without starting later queued tasks", async () => {
        const started: number[] = [];
        const boom = new Error("sync boom");

        await expect(
            allWithConcurrency(
                [
                    () => {
                        started.push(0);
                        throw boom;
                    },
                    () => {
                        started.push(1);
                        return "later";
                    },
                ],
                1,
            ),
        ).rejects.toBe(boom);

        expect(started).toEqual([0]);
    });

    it("returns an empty array for no tasks", async () => {
        expect(await allWithConcurrency([], 2)).toEqual([]);
    });

    it.each([0, -1, Number.NaN, 1.5])("throws a TypeError for concurrency %p", (concurrency) => {
        expect(() => allWithConcurrency([], concurrency)).toThrow(TypeError);
    });
});
