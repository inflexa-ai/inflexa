import { randomUUIDv7 } from "bun";
import type { Database } from "bun:sqlite";
import { rmSync, writeFileSync } from "node:fs";

import { env } from "../lib/env.ts";
import { closeDb, db } from "../db/primary.ts";
import { ensureDir } from "../db/util.ts";
import { addItems, insertAnalysis } from "../db/primary_mutation.ts";
import { findProjectByRef, getAnalysis, listItems } from "../db/primary_query.ts";
import type { Analysis } from "../types/analysis.ts";
import { assertTestSandbox } from "./sandbox.ts";

/** The connection of the last {@link freshDb}. */
let fresh: Database | undefined;

/**
 * Drops the shared SQLite connection and deletes the on-disk database (plus its WAL sidecars), so the
 * next {@link db} call reopens and re-migrates an empty database. The sandbox directory itself is
 * established by the test preload (src/test_support/preload.ts); this only resets the DB *within* it.
 */
export function resetDb(): void {
    // env.dbPath (+ its WAL sidecars) is about to be deleted; refuse unless it sits inside the test
    // sandbox. assertTestSandbox is the ONE authorization shared by every destructive env-path op in
    // the suite — the full data-loss WHY lives in src/test_support/sandbox.ts.
    assertTestSandbox(env.dbPath);

    // The last close moves the WAL into the database file and waits for the disk. The file goes in the next step, and a disk
    // that stands still for 5 seconds would fail the test. The connection has the settings of the product until here.
    try {
        fresh?.run("PRAGMA synchronous = OFF");
    } catch {
        // The test closed it, or a transaction is open. Then the close waits for the disk, and nothing else changes.
    }
    fresh = undefined;
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(env.dbPath + suffix, { force: true });
    }
}

/** The bytes of an empty database after the migrations, from the first {@link freshDb} of the process. */
let migrated: Uint8Array | undefined;

/**
 * Returns a freshly-migrated shared database for an integration test: resets any prior state, then
 * reopens it. Only the first call of a process runs the migrations, and each later call opens a copy of
 * their result. The times that the migrations write (`run_seen_baseline.since` and `_migrations.applied_at`) are
 * thus the time of the first call, and a test that needs another baseline sets it.
 *
 * The returned connection is the same singleton the db/ query and mutation functions use internally
 * (they call {@link db}), so a test can drive them and then read rows back. A failed migration throws —
 * a broken harness must fail loudly, not hand back a half-open DB.
 */
export function freshDb(): Database {
    resetDb();
    if (migrated !== undefined) {
        ensureDir(env.dbPath);
        writeFileSync(env.dbPath, migrated);
    }
    const conn = db()._unsafeUnwrap();
    migrated ??= conn.serialize();
    fresh = conn;
    return conn;
}

/**
 * Insert `analysis` for a test, in the folder project of its anchor: a new folder project with the id
 * `analysis.projectId` when the folder has none. A test that makes a project first and passes its id joins that
 * project. Gives the analysis as the database holds it: its project is the folder project when the folder had one.
 */
export function insertTestAnalysis(analysis: Analysis): Analysis {
    const { projectId, ...rest } = analysis;
    const named = findProjectByRef(projectId)._unsafeUnwrap()?.id === projectId;
    const outcome = insertAnalysis(
        rest,
        named ? { type: "named", projectId, becomesHome: false } : { type: "folder", newProjectId: projectId },
    )._unsafeUnwrap();
    if (outcome?.type !== "inserted") throw new Error(`the test analysis ${analysis.id} was not inserted: ${JSON.stringify(outcome)}`);
    return outcome.analysis;
}

/** Add `path` as an item of the Local files source of the project of the analysis `analysisId`, for a test, and give the id of the item. */
export function attachTestSource(analysisId: string, path: string, isDir: boolean): string {
    const analysis = getAnalysis(analysisId)._unsafeUnwrap();
    if (analysis === null) throw new Error(`no test analysis ${analysisId}`);
    const outcome = addItems(analysis.projectId, [{ id: randomUUIDv7(), path, isDir }], randomUUIDv7(), new Set())._unsafeUnwrap();
    const item = outcome.items[0];
    if (item === undefined) throw new Error(`the test item ${path} was not added`);
    return item.id;
}

/** The live items of the Local files of a project, in the order of their entries: the id, the path, the entry, and the kind of each. */
export function itemsOf(projectId: string): { id: string; path: string; entry: string; isDir: boolean }[] {
    return listItems(projectId, { limit: 200, offset: 0 })
        ._unsafeUnwrap()
        .items.map(({ item }) => ({ id: item.id, path: item.path, entry: item.entry, isDir: item.isDir }));
}
