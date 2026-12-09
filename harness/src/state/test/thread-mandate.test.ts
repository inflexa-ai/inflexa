/**
 * The mandate of a thread: a set and a read. oss-core-managed-ok: thread-mandate ledger (nullable; OSS leaves null)
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { readThreadMandate, setThreadMandate } from "../thread-mandate.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("thread-mandate"));
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ('t-1', 'a-1', 'u-1')");
});

afterEach(async () => {
    await drop();
});

describe("the mandate of a thread", () => {
    it("reads null before a set, and the mandate after it", async () => {
        expect(unwrapOrThrow(await readThreadMandate(pool, "t-1"))).toBeNull();
        expect(unwrapOrThrow(await readThreadMandate(pool, "t-missing"))).toBeNull();
        const mandate = { mandateId: "mandate-1", expiresAt: new Date("2026-12-01T10:00:00.000Z"), orgId: "org-1", subject: "user-1" };

        unwrapOrThrow(await setThreadMandate(pool, "t-1", mandate));

        expect(unwrapOrThrow(await readThreadMandate(pool, "t-1"))).toEqual(mandate);
    });
});
