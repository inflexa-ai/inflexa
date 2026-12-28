import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "../../lib/env.ts";
import { freshDb, resetDb } from "../../test_support/db.ts";
import { runStackChild } from "../../test_support/stack_child.ts";
import { until } from "../../test_support/until.ts";
import { claimPendingStoreAdds, deleteProject, enqueuePendingStoreAdd, recordRecentFile, writeSourceState } from "../primary_mutation.ts";

/** How long the other process holds the write lock. It is far below the busy timeout of 5 s. */
const HOLD_MS = 300;

let dir: string;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inflexa-contention-"));
    const conn = freshDb();
    conn.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
    conn.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local_files', 'p1')");
    enqueuePendingStoreAdd({ spelling: "alpha", specifier: "", ecosystem: "python", analysisId: null })._unsafeUnwrap();
});

afterEach(() => {
    resetDb();
    rmSync(dir, { recursive: true, force: true });
});

test.each([
    ["recordRecentFile", () => recordRecentFile({ path: "/data/a.csv", isDir: false, analysisId: null, cap: 10 }).map(() => 1)],
    ["writeSourceState", () => writeSourceState("s1", { stagedBytes: 7, provenItems: 0, changesBefore: 0, unprovenPlaces: [], reportJson: "{}", items: [] })],
    ["claimPendingStoreAdds", () => claimPendingStoreAdds().map((rows) => rows.length)],
    ["deleteProject", () => deleteProject("p1").map(({ deleted }) => deleted)],
] as const)("%s waits while a second process holds the write lock, then writes (scenario: Two processes write)", async (_name, write) => {
    const held = join(dir, "held");
    const holder = runStackChild(
        `
        const { Database } = await import("bun:sqlite");
        const { writeFileSync } = await import("node:fs");
        const conn = new Database(${JSON.stringify(env.dbPath)});
        conn.run("BEGIN IMMEDIATE");
        conn.run("UPDATE projects SET updated_at = 2");
        writeFileSync(${JSON.stringify(held)}, "");
        Bun.sleepSync(${HOLD_MS});
        conn.run("COMMIT");
        `,
        { vars: {}, killAfterMs: 10_000 },
    );
    await until(() => existsSync(held), 10_000);
    expect(existsSync(held)).toBe(true);

    const result = write();

    expect(result._unsafeUnwrap()).toBe(1);
    expect((await holder).exitCode).toBe(0);
});
