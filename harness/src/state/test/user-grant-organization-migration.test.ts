import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { AskRequest } from "../../tools/approval/contract.js";
import { createAskGateway } from "../../tools/approval/gateway.js";
import { applyMigrations, initCortexState } from "../init.js";
import { cortexMigrations } from "../migrations/index.js";
import { databaseAt } from "./migration-replay.js";

const PREVIOUS = "20261226210000_keep_the_regions_of_a_file";
const CREATED_AT = "2026-12-27T00:00:00.000Z";

let database: OwnDatabase;
let pool: Pool;

beforeEach(async () => {
    database = await databaseAt(PREVIOUS);
    pool = database.pool;
});

afterEach(async () => {
    await database.drop();
});

async function grants(): Promise<Record<string, unknown>[]> {
    return (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_user_grants ORDER BY user_id, grant_key")).rows;
}

describe("the migration of user grants into organizations", () => {
    it.each([
        "20261227120000_split_the_listing_and_the_outputs",
        "20261227200000_keep_the_line_about_an_analysis",
        "20261228090000_keep_a_user_grant_in_one_organization",
    ])("a release with no migration %s does not start, and it changes nothing", async (missing) => {
        const logger = createNoopLogger();
        const { [missing]: _missing, ...released } = cortexMigrations(logger);
        const empty = await newDatabase();
        try {
            await expect(applyMigrations(empty.pool, released, logger)).rejects.toThrow(`the release has no migration ${missing}`);
            const { rows } = await empty.pool.query("SELECT relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace");
            expect(rows).toEqual([]);
        } finally {
            await empty.drop();
        }
    });

    it("keeps the local grant and its approval, and removes the grant of a user with no known organization", async () => {
        const request: AskRequest = { title: "Download", command: "download", grantScope: "user" };
        await pool.query("INSERT INTO cortex_user_grants (user_id, grant_key, created_at) VALUES ('local', $1, $2), ('user-1', $1, $2)", [
            request.command,
            CREATED_AT,
        ]);
        const local = { user_id: "local", grant_key: request.command, created_at: CREATED_AT };
        expect(await grants()).toStrictEqual([local, { ...local, user_id: "user-1" }]);

        await initCortexState(pool);

        expect(await grants()).toStrictEqual([{ ...local, org_id: "local" }]);
        const gateway = createAskGateway({ pool });
        expect(await gateway.raise("local-ask", request, { analysisId: "local-analysis", userId: "local", orgId: "local" })).toMatchObject({
            kind: "resolved",
        });
        expect(await gateway.raise("hosted-ask", request, { analysisId: "hosted-analysis", userId: "user-1", orgId: "org-1" })).toMatchObject({
            kind: "pending",
        });
        const { rows } = await pool.query("SELECT id, org_id FROM cortex_asks ORDER BY id");
        expect(rows).toEqual([
            { id: "hosted-ask", org_id: "org-1" },
            { id: "local-ask", org_id: "local" },
        ]);
    });

    it("uses the organization, user, and grant key as the primary key and requires the organization", async () => {
        await initCortexState(pool);

        const { rows } = await pool.query<{ definition: string }>(
            `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
             WHERE conrelid = 'cortex_user_grants'::regclass AND contype = 'p'`,
        );
        expect(rows).toEqual([{ definition: "PRIMARY KEY (org_id, user_id, grant_key)" }]);
        await expect(
            pool.query("INSERT INTO cortex_user_grants (user_id, grant_key, created_at) VALUES ('local', 'download', $1)", [CREATED_AT]),
        ).rejects.toMatchObject({ code: "23502", column: "org_id" });
    });

    it("rejects a user grant with an empty organization ID", async () => {
        await initCortexState(pool);

        await expect(
            pool.query("INSERT INTO cortex_user_grants (org_id, user_id, grant_key, created_at) VALUES ('', 'user-1', 'download', $1)", [CREATED_AT]),
        ).rejects.toMatchObject({ code: "23514", constraint: "cortex_user_grants_org_id_check" });
    });

    it("resolves a user-scope ask with an empty organization ID on always without writing a grant", async () => {
        await initCortexState(pool);

        const gateway = createAskGateway({ pool });
        const request: AskRequest = { title: "Download", command: "download", grantScope: "user" };
        expect(await gateway.raise("empty-org-ask", request, { analysisId: "analysis-1", userId: "user-1", orgId: "" })).toMatchObject({ kind: "pending" });
        expect(await gateway.answer("empty-org-ask", { kind: "always" })).toBe("applied");

        const { rows } = await pool.query("SELECT org_id, status, reply FROM cortex_asks WHERE id = 'empty-org-ask'");
        expect(rows).toEqual([{ org_id: "", status: "resolved", reply: { kind: "always" } }]);
        expect(await grants()).toEqual([]);
        expect((await pool.query("SELECT 1 FROM cortex_ask_grants LIMIT 1")).rows).toEqual([]);
    });

    it("still approves an old pending ask with the user scope and no organization", async () => {
        await pool.query(
            `INSERT INTO cortex_asks (id, analysis_id, user_id, title, command, grant_scope, status, created_at)
             VALUES ('old-ask', 'analysis-1', 'user-1', 'Download', 'download', 'user', 'pending', $1)`,
            [CREATED_AT],
        );

        await initCortexState(pool);

        const gateway = createAskGateway({ pool });
        expect(await gateway.answer("old-ask", { kind: "always" })).toBe("applied");
        const { rows } = await pool.query("SELECT org_id, status, reply FROM cortex_asks WHERE id = 'old-ask'");
        expect(rows).toEqual([{ org_id: null, status: "resolved", reply: { kind: "always" } }]);
        expect(await grants()).toEqual([]);
    });
});
