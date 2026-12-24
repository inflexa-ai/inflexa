/**
 * The kept state of the workbench (`cortex_workbench_states`). Each test names its scenario of the `workbench-state`
 * capability.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { MAX_WORKBENCH_STATE_BYTES, readWorkbenchState, writeWorkbenchState, type WorkbenchWrite } from "@inflexa-ai/harness";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { nullProtoRecord } from "../../lib/null-proto.js";
import { presentAt } from "../../lib/present.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("workbench"));
});

afterEach(async () => {
    await drop();
});

const FIRST = { tabs: [{ id: "t1", view: { x: "log2fc", hidden: [], zoom: 1.5, note: null } }], active: "t1" };
const SECOND = { tabs: [], active: "ü" };

/** A write of the person `u1` in the analysis `a1`, on no state. */
function writeOf(over: Partial<WorkbenchWrite> = {}): WorkbenchWrite {
    return { analysisId: "a1", userId: "u1", revision: 0, format: 1, state: FIRST, ...over };
}

async function write(over: Partial<WorkbenchWrite> = {}): Promise<number> {
    return (await writeWorkbenchState(pool, writeOf(over)))._unsafeUnwrap();
}

async function refusalOf(over: Partial<WorkbenchWrite>): Promise<unknown> {
    return (await writeWorkbenchState(pool, writeOf(over)))._unsafeUnwrapErr();
}

async function read(analysisId = "a1", userId = "u1"): Promise<unknown> {
    return (await readWorkbenchState(pool, analysisId, userId))._unsafeUnwrap();
}

/** A state whose compact JSON has `characters` characters: the fill and the text around it. */
function stateOf(characters: number, fill = "x"): Record<string, unknown> {
    return { state: fill.repeat(characters - '{"state":""}'.length) };
}

/** Resolve when a backend waits for a lock of the backend `pid`. */
async function blockedBehind(pid: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
        const { rows } = await pool.query("SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
        if (rows.length > 0) return;
        await sleep(10);
    }
    throw new Error(`no backend waits for ${pid}`);
}

describe("a person has one workbench state for each analysis", () => {
    it("a pair with no state reads as nothing", async () => {
        expect(await read()).toBeNull();
    });

    it("a state round-trips", async () => {
        expect(await write({ format: 7 })).toBe(1);
        expect(await read()).toEqual({ revision: 1, format: 7, state: FIRST });
    });

    for (const [name, text] of [
        ["the character U+0000", "a\u0000b"],
        ["half of a surrogate pair", "a\ud83d"],
    ] as const) {
        it(`a state with ${name} round-trips, in a value and in a key`, async () => {
            const state = { filter: text, columns: { [text]: true } };
            expect(await write({ state })).toBe(1);
            expect(await write({ revision: 1, state })).toBe(2);
            expect(await read()).toEqual({ revision: 2, format: 1, state });
        });
    }

    it("two persons have separate states", async () => {
        await write();
        await write({ userId: "u2", format: 2, state: SECOND });
        await write({ revision: 1, state: {} });
        expect(await read("a1", "u2")).toEqual({ revision: 1, format: 2, state: SECOND });
    });

    it("two analyses have separate states", async () => {
        await write();
        expect(await read("a2")).toBeNull();
    });
});

describe("a write lands only on the revision that its caller read", () => {
    it("a write on the current revision lands, with the time of the write", async () => {
        await write();
        await pool.query("UPDATE cortex_workbench_states SET updated_at = now() - interval '1 day'");
        expect(await write({ revision: 1, format: 2, state: SECOND })).toBe(2);
        expect(await read()).toEqual({ revision: 2, format: 2, state: SECOND });
        const { rows } = await pool.query("SELECT updated_at > now() - interval '1 hour' AS now FROM cortex_workbench_states");
        expect(rows).toEqual([{ now: true }]);
    });

    for (const revision of [0, 1]) {
        it(`two ${revision === 0 ? "first" : "later"} writes at the same time: one lands, and the other is stale`, async () => {
            if (revision === 1) await write({ state: {} });
            const first = await pool.connect();
            try {
                await first.query("BEGIN");
                const { rows } = await first.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
                expect((await writeWorkbenchState(first, writeOf({ revision, state: SECOND })))._unsafeUnwrap()).toBe(revision + 1);
                const second = refusalOf({ revision });
                await blockedBehind(presentAt(rows, 0).pid);
                await first.query("COMMIT");
                expect(await second).toEqual({ type: "stale_revision", revision: revision + 1 });
            } finally {
                first.release(true);
            }
            expect(await read()).toEqual({ revision: revision + 1, format: 1, state: SECOND });
        });
    }
});

describe("a stale write changes nothing and names the current revision", () => {
    it("a stale write changes nothing", async () => {
        await write();
        await write({ revision: 1, state: SECOND });
        expect(await refusalOf({ revision: 1 })).toEqual({ type: "stale_revision", revision: 2 });
        expect(await read()).toEqual({ revision: 2, format: 1, state: SECOND });
    });

    it("a first write on an existing state is stale", async () => {
        await write();
        expect(await refusalOf({ state: SECOND })).toEqual({ type: "stale_revision", revision: 1 });
        expect(await read()).toEqual({ revision: 1, format: 1, state: FIRST });
    });

    it("a revision above 32 bits is stale", async () => {
        expect(await refusalOf({ revision: 2 ** 31 })).toEqual({ type: "stale_revision", revision: 0 });
        await write();
        expect(await refusalOf({ revision: 2 ** 40 })).toEqual({ type: "stale_revision", revision: 1 });
    });

    it("a write on an absent state is stale", async () => {
        expect(await refusalOf({ revision: 3 })).toEqual({ type: "stale_revision", revision: 0 });
        expect(await read()).toBeNull();
    });
});

describe("a failure is a typed error, and the state stays", () => {
    it("a value that JSON cannot hold", async () => {
        await write();
        const cycle: Record<string, unknown> = {};
        cycle.self = cycle;
        for (const state of [{ n: 1n }, cycle, { toJSON: () => undefined }]) {
            expect(await refusalOf({ revision: 1, state })).toMatchObject({ type: "mutation_failed", op: "workbenchStates.write" });
        }
        expect(await read()).toEqual({ revision: 1, format: 1, state: FIRST });
    });

    it("a refusal of the database", async () => {
        await write();
        expect(await refusalOf({ revision: 1, format: 2 ** 31 })).toMatchObject({ type: "mutation_failed", op: "workbenchStates.write" });
        expect(await read()).toEqual({ revision: 1, format: 1, state: FIRST });
    });

    it("the table refuses the revision 0 and a state that is no object", async () => {
        const insert = (revision: number, state: string) =>
            pool.query("INSERT INTO cortex_workbench_states (analysis_id, user_id, revision, format, state) VALUES ('a9', 'u1', $1, 1, $2)", [revision, state]);
        for (const [revision, state] of [
            [0, "{}"],
            [1, "[]"],
        ] as const) {
            const refused = await insert(revision, state).then(
                () => undefined,
                (cause: unknown) => cause,
            );
            expect(refused).toMatchObject({ code: "23514" });
        }
    });
});

describe("a state has a maximum of 256 KiB", () => {
    it("a state at the limit lands", async () => {
        const state = stateOf(262_144);
        expect(await write({ state })).toBe(1);
        expect(await read()).toEqual({ revision: 1, format: 1, state });
    });

    it("a state above the limit is refused", async () => {
        expect(MAX_WORKBENCH_STATE_BYTES).toBe(262_144);
        await write();
        expect(await refusalOf({ revision: 1, state: stateOf(262_145) })).toEqual({ type: "state_too_large", bytes: 262_145, maxBytes: 262_144 });
        expect(await read()).toEqual({ revision: 1, format: 1, state: FIRST });
    });

    it("the measure counts bytes, not characters", async () => {
        expect(await refusalOf({ state: stateOf(200_000, "é") })).toEqual({ type: "state_too_large", bytes: 399_988, maxBytes: 262_144 });
        expect(await read()).toBeNull();
    });
});

describe("a state has a maximum of 100 levels", () => {
    it("a bracket in a text or in a key is no level", async () => {
        const text = '[{"\\'.repeat(200);
        const state = { [text]: text };
        expect(await write({ state })).toBe(1);
        expect(await read()).toEqual({ revision: 1, format: 1, state });
    });

    it("many levels side by side are not deep", async () => {
        expect(await write({ state: { a: Array.from({ length: 500 }, () => ({ b: [] })) } })).toBe(1);
    });

    /** Objects and arrays in turn, `levels` deep with the state itself. */
    function nested(levels: number): Record<string, unknown> {
        let inner: unknown = levels % 2 === 0 ? [] : {};
        for (let level = levels - 1; level > 1; level--) inner = level % 2 === 0 ? [inner] : { a: inner };
        return { a: inner };
    }

    it("a state at the limit lands", async () => {
        const state = nested(100);
        expect(await write({ state })).toBe(1);
        expect(await read()).toEqual({ revision: 1, format: 1, state });
    });

    // Node fails to serialize the second depth, Postgres refuses the text of the third one, and Bun fails to serialize the last one.
    for (const levels of [101, 7_000, 30_000, 1_000_000]) {
        it(`a state of ${levels} levels is refused`, async () => {
            await write();
            expect(await refusalOf({ revision: 1, state: nested(levels) })).toEqual({ type: "state_too_deep", maxDepth: 100 });
            expect(await read()).toEqual({ revision: 1, format: 1, state: FIRST });
        });
    }

    it("a state that nests under the key `__proto__` is refused", async () => {
        const state = { a: { ["__proto__"]: nested(99) } };
        expect(await refusalOf({ state })).toEqual({ type: "state_too_deep", maxDepth: 100 });
    });

    it("a state that nests in objects with no prototype is refused", async () => {
        let inner: Record<string, unknown> = {};
        for (let level = 1; level < 100; level++) {
            const outer = nullProtoRecord<unknown>();
            outer.a = inner;
            inner = outer;
        }
        expect(await refusalOf({ state: { a: inner } })).toEqual({ type: "state_too_deep", maxDepth: 100 });
    });
});
