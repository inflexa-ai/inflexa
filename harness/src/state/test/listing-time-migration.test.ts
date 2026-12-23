/**
 * The migration that keeps the time of a listing (`20261224150000_keep_the_time_of_a_listing`), run on a row that the
 * earlier release wrote.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { initCortexState } from "../init.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261224120000_name_the_chat_of_a_plan_and_keep_the_pauses_of_a_run";

let database: OwnDatabase;

beforeEach(async () => {
    database = await newDatabase();
    await migrateTo(database.pool, PREVIOUS);
});

afterEach(async () => {
    await database.drop();
});

describe("the migration of the time of a listing", () => {
    it("gives no time to a row of the earlier release", async () => {
        const { pool } = database;
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status, completed_at) VALUES ('s1', 'completed', now())");

        await initCortexState(pool);

        const { rows } = await pool.query("SELECT index_root_id, listed_at FROM cortex_index_root_profiles");
        expect(rows).toEqual([{ index_root_id: "s1", listed_at: null }]);
    });
});
