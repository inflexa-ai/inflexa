/**
 * The migration that makes each lease row one lease of the object `sandboxlease`
 * (`20261222150000_guard_the_leases_with_an_object`), run on the rows that an earlier release wrote: each row stays with
 * its id, and each becomes `released` with no machine.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { initCortexState } from "../init.js";
import { allLeases } from "../sandbox-leases.js";
import { forgetMigrationsFrom } from "./migration-replay.js";

const MIGRATION_NAME = "20261222150000_guard_the_leases_with_an_object";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("lease-object-migration"));
});

afterEach(async () => {
    await drop();
});

describe("the migration of the leases to an object", () => {
    it("releases each row of the earlier release, with no machine, keeps its id, and drops the exec salt", async () => {
        await forgetMigrationsFrom(pool, MIGRATION_NAME);
        await pool.query(
            `INSERT INTO cortex_sandbox_leases
                 (lease_workflow_id, lease_key, generation, analysis_id, owner_workflow_id, work_kind, work_id, requested, granted, state, machine, last_used_at, released_at)
             VALUES ('sandboxlease:a1:k1:1', 'k1', 1, 'a1', 'w', 'run', 'w', '{"cpu":1,"memoryGb":2}', NULL, 'requested', NULL, NULL, NULL),
                    ('sandboxlease:a1:k2:1', 'k2', 1, 'a1', 'w', 'run', 'w', '{"cpu":1,"memoryGb":2}', '{"cpu":1,"memoryGb":2}', 'granted',
                     '{"sandboxId":"sbx-1","host":"127.0.0.1","port":8765,"backend":"docker"}', now() - interval '1 hour', NULL),
                    ('sandboxlease:a1:k3:1', 'k3', 1, 'a1', 'w', 'run', 'w', '{"cpu":1,"memoryGb":2}', NULL, 'released', NULL, NULL, now()),
                    ('sandboxlease:a1:k3:2', 'k3', 2, 'a1', 'w', 'run', 'w', '{"cpu":1,"memoryGb":2}', '{"cpu":1,"memoryGb":2}', 'idle', NULL, now(), NULL)`,
        );

        await initCortexState(pool);

        const leases = (await allLeases(pool))._unsafeUnwrap().sort((a, b) => a.leaseId.localeCompare(b.leaseId));
        expect(leases.map((lease) => [lease.leaseId, lease.state, lease.machine, lease.sandboxId])).toEqual([
            ["sandboxlease:a1:k1:1", "released", undefined, undefined],
            ["sandboxlease:a1:k2:1", "released", undefined, undefined],
            ["sandboxlease:a1:k3:1", "released", undefined, undefined],
            ["sandboxlease:a1:k3:2", "released", undefined, undefined],
        ]);
        // The sweep keeps a released row for a period from the migration, not from the last exec of the earlier release.
        expect(leases.every((lease) => lease.unusedMs < 60_000)).toBe(true);
        const { rows } = await pool.query<{ column_name: string }>(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_sandbox_leases'",
        );
        expect(rows.map((row) => row.column_name).sort()).toEqual([
            "analysis_id",
            "granted",
            "index_root_id",
            "last_used_at",
            "lease_id",
            "lease_key",
            "machine",
            "owner_workflow_id",
            "requested",
            "requested_at",
            "root_path",
            "sandbox_id",
            "state",
            "work_id",
            "work_kind",
        ]);
    });
});
