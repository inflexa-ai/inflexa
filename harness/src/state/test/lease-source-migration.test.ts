/**
 * The migration that lets a sandbox lease and a paused workflow belong to an index root
 * (`20261216120300_give_the_leases_and_the_pauses_a_source`), run on the rows that an earlier release wrote: each row
 * stays and reads back, each new check holds for each of them, and a write of the earlier release still lands.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { initCortexState } from "../init.js";
import { queryPauses } from "../paused-work.js";
import { openLeases, readLease, requestLease } from "../sandbox-leases.js";
import { forgetMigrationsFrom, renameIndexRootsBack } from "./migration-replay.js";

const MIGRATION_NAME = "20261216120300_give_the_leases_and_the_pauses_a_source";

const LEASE_CHECKS = ["cortex_sandbox_leases_index_root_id_check", "cortex_sandbox_leases_owner_check", "cortex_sandbox_leases_root_path_check"];
const PAUSE_CHECKS = ["cortex_paused_work_index_root_id_check", "cortex_paused_work_owner_check"];

const SOURCE_LEASE_CHECKS = ["cortex_sandbox_leases_owner_check", "cortex_sandbox_leases_root_path_check", "cortex_sandbox_leases_source_id_check"];
const SOURCE_PAUSE_CHECKS = ["cortex_paused_work_owner_check", "cortex_paused_work_source_id_check"];

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("lease-source-migration"));
    // The state of a database before the migration: each lease and each pause names an analysis, and no source.
    await renameIndexRootsBack(pool);
    await pool.query(`DROP INDEX idx_cortex_sandbox_leases_source, idx_cortex_paused_work_source`);
    await pool.query(`ALTER TABLE cortex_sandbox_leases DROP CONSTRAINT ${SOURCE_LEASE_CHECKS.join(", DROP CONSTRAINT ")}`);
    await pool.query("ALTER TABLE cortex_sandbox_leases DROP COLUMN source_id, DROP COLUMN root_path, ALTER COLUMN analysis_id SET NOT NULL");
    await pool.query(`ALTER TABLE cortex_paused_work DROP CONSTRAINT ${SOURCE_PAUSE_CHECKS.join(", DROP CONSTRAINT ")}`);
    await pool.query("ALTER TABLE cortex_paused_work DROP COLUMN source_id, ALTER COLUMN analysis_id SET NOT NULL");
});

afterEach(async () => {
    await drop();
});

/** The insert of a lease by a replica of the earlier release, with its columns as they are: no source and no root. */
async function leaseAsAnOldReplica(leaseWorkflowId: string, state: string, analysisId: string): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_sandbox_leases
                 (lease_workflow_id, lease_key, generation, analysis_id, owner_workflow_id, work_kind, work_id, requested, granted, state, machine)
               VALUES ($1, $1, 1, $3, 'run-1', 'run', 'run-1', '{"cpu":1,"memoryGb":2}', $4::jsonb, $2,
                       CASE WHEN $2 = 'granted' THEN '{"sandboxId":"sbx-1","host":"127.0.0.1","port":8765,"backend":"docker"}'::jsonb END)`,
        values: [leaseWorkflowId, state, analysisId, state === "requested" ? null : '{"cpu":1,"memoryGb":2}'],
    });
}

async function pauseAsAnOldReplica(workflowId: string, analysisId: string): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at, user_id)
               VALUES ($1, 'run-1', 'run', $2, 'paused', '{"kind":"outage"}', 1, 'resume', now(), 'user-1')`,
        values: [workflowId, analysisId],
    });
}

/** Run the migration as a host start runs it: through `initCortexState`, in the migrator transaction, with its lock timeout. */
async function migrate(): Promise<void> {
    await forgetMigrationsFrom(pool, MIGRATION_NAME);
    await initCortexState(pool);
}

async function checksOf(table: string): Promise<{ name: string; valid: boolean }[]> {
    const { rows } = await pool.query<{ name: string; valid: boolean }>({
        text: "SELECT conname AS name, convalidated AS valid FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c' AND conname LIKE '%_check' ORDER BY conname",
        values: [table],
    });
    return rows.filter((row) => [...LEASE_CHECKS, ...PAUSE_CHECKS].includes(row.name));
}

describe("the migration of the leases and the pauses to an owner", () => {
    it("keeps each row of the earlier release, reads it back as a row of its analysis, and each new check holds for it", async () => {
        await leaseAsAnOldReplica("lw-requested", "requested", "a1");
        await leaseAsAnOldReplica("lw-granted", "granted", "a1");
        await leaseAsAnOldReplica("lw-released", "released", "a2");
        await pauseAsAnOldReplica("wf-1", "a1");

        await migrate();

        expect((await readLease(pool, "lw-granted"))._unsafeUnwrap()).toMatchObject({ analysisId: "a1", state: "granted", machine: { sandboxId: "sbx-1" } });
        const open = (await openLeases(pool))._unsafeUnwrap().sort((a, b) => a.leaseWorkflowId.localeCompare(b.leaseWorkflowId));
        expect(open.map((lease) => [lease.leaseWorkflowId, lease.analysisId, lease.indexRootId])).toEqual([
            ["lw-granted", "a1", undefined],
            ["lw-requested", "a1", undefined],
        ]);
        expect((await queryPauses(pool))._unsafeUnwrap().map((pause) => [pause.workflowId, pause.analysisId])).toEqual([["wf-1", "a1"]]);
        expect(await checksOf("cortex_sandbox_leases")).toEqual(LEASE_CHECKS.map((name) => ({ name, valid: false })));
        expect(await checksOf("cortex_paused_work")).toEqual(PAUSE_CHECKS.map((name) => ({ name, valid: false })));
        for (const name of LEASE_CHECKS) await pool.query(`ALTER TABLE cortex_sandbox_leases VALIDATE CONSTRAINT ${name}`);
        for (const name of PAUSE_CHECKS) await pool.query(`ALTER TABLE cortex_paused_work VALIDATE CONSTRAINT ${name}`);
    });

    it("takes a write of the earlier release and a lease of an index root after it, and refuses a row with two owners or an index root row with no root", async () => {
        await leaseAsAnOldReplica("lw-before", "granted", "a1");

        await migrate();
        await leaseAsAnOldReplica("lw-after", "requested", "a1");
        await pauseAsAnOldReplica("wf-after", "a1");

        expect((await readLease(pool, "lw-after"))._unsafeUnwrap()).toMatchObject({ analysisId: "a1", state: "requested" });
        expect((await queryPauses(pool, "a1"))._unsafeUnwrap().map((pause) => pause.workflowId)).toEqual(["wf-after"]);
        (
            await requestLease(pool, {
                leaseWorkflowId: "lw-source",
                leaseKey: "lw-source",
                generation: 1,
                indexRootId: "s1",
                rootPath: "/r/s1/profile",
                ownerWorkflowId: "w",
                workKind: "profile",
                workId: "p",
                requested: { cpu: 1, memoryGb: 2 },
            })
        )._unsafeUnwrap();
        expect((await readLease(pool, "lw-source"))._unsafeUnwrap()).toMatchObject({ indexRootId: "s1", rootPath: "/r/s1/profile" });
        await expect(
            pool.query(`INSERT INTO cortex_sandbox_leases (lease_workflow_id, lease_key, generation, analysis_id, index_root_id, root_path, owner_workflow_id, work_kind, work_id, requested, state)
                        VALUES ('lw-x', 'lw-x', 1, 'a1', 's1', '/r/s1/profile', 'w', 'profile', 'p', '{}', 'requested')`),
        ).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_owner_check" });
        await expect(
            pool.query(`INSERT INTO cortex_sandbox_leases (lease_workflow_id, lease_key, generation, index_root_id, owner_workflow_id, work_kind, work_id, requested, state)
                        VALUES ('lw-y', 'lw-y', 1, 's1', 'w', 'profile', 'p', '{}', 'requested')`),
        ).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_root_path_check" });
    });

    it("changes nothing when it runs again on a database that has its result", async () => {
        await leaseAsAnOldReplica("lw-1", "granted", "a1");
        await migrate();

        await migrate();

        expect((await openLeases(pool))._unsafeUnwrap().map((lease) => lease.leaseWorkflowId)).toEqual(["lw-1"]);
        expect(await checksOf("cortex_sandbox_leases")).toEqual(LEASE_CHECKS.map((name) => ({ name, valid: false })));
        const { rows } = await pool.query<{ indexname: string }>(
            "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname ~ '^idx_cortex_(sandbox_leases|paused_work)_(source|index_root)$' ORDER BY indexname",
        );
        expect(rows.map((row) => row.indexname)).toEqual(["idx_cortex_paused_work_index_root", "idx_cortex_sandbox_leases_index_root"]);
        const columns = await pool.query<{ table_name: string }>(
            "SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('cortex_sandbox_leases', 'cortex_paused_work') AND column_name = 'source_id'",
        );
        expect(columns.rows).toEqual([]);
    });
});
