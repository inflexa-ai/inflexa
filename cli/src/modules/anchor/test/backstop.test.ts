import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errAsync, okAsync } from "neverthrow";
import type { AnalysisPurgeOutcome, DbError as PgError } from "@inflexa-ai/harness";

import type { BusyReason } from "../../../api/analyses.ts";
import { runCliAsync } from "../../../test_support/cli.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { startTestServer, type TestServer } from "../../../test_support/server.ts";
import { stringContaining } from "../../../test_support/matchers.ts";
import { deleteAnalysis, insertAnchor, updateAnchorCachedPath } from "../../../db/primary_mutation.ts";
import { db } from "../../../db/primary.ts";
import { getAnchor, listAnalysesByAnchor, listAnchorHomes, type AnchorHome } from "../../../db/primary_query.ts";
import type { Analysis } from "../../../types/analysis.ts";
import type { Anchor } from "../../../types/anchor.ts";
import * as fs from "../../../lib/fs.ts";
import type { PathLook } from "../../../lib/fs.ts";
import { asStr256 } from "../../../lib/types.ts";
import { canonicalPathAsync } from "../../../lib/paths.ts";
import { reclaimDeadAnchors, stillDeadAnchors, type PurgeAnalysisFn } from "../backstop.ts";
import { missingDriveAt } from "../missing_drive.ts";
import { keepHistory } from "../../prov/bundle.ts";
import { provLog, type HistoryExport } from "../../prov/log_store.ts";
import { writeMarker } from "../marker.ts";

const created: string[] = [];

function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), "inflexa-repair-"));
    created.push(dir);
    return dir;
}

beforeEach(() => {
    freshDb();
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

// `repair` is a client of the local server: the child sends the path to the server of this process, which
// reads the marker and writes the row of the sandboxed database.
const keep = (analysis: Analysis): ReturnType<typeof keepHistory> => keepHistory(analysis, null);

describe("inflexa repair and prune (e2e)", () => {
    let server: TestServer;

    beforeEach(() => {
        server = startTestServer();
    });

    afterEach(async () => {
        await server.stop();
    });

    test("re-points an anchor's cached path to the marker's current location", async () => {
        const moved = tmp();
        (await writeMarker(moved, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/stale/old/path", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();

        const result = await runCliAsync(["repair", moved], { env: server.childEnv });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Repaired anchor A1");
        // Read back through the DB: the cached path now matches the marker's (canonical) location.
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(await canonicalPathAsync(moved));
    });

    test("prune with no dead anchor says so and asks nothing", async () => {
        const result = await runCliAsync(["prune"], { env: server.childEnv });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Nothing to prune.");
    });

    test("with no terminal, a piped yes deletes only the anchors with no warning, and the command names what it kept (scenario: A prune with no terminal)", async () => {
        const lived = tmp();
        writeFileSync(join(lived, "notes.txt"), "x");
        const mountPoint = tmp();
        for (const [id, cachedPath] of [
            ["clear", join(lived, "study")],
            ["warned", join(mountPoint, "study")],
        ] as const)
            insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();

        const result = await runCliAsync(["prune"], { env: server.childEnv, stdin: "y\n" });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Pruned 1 anchor(s).");
        expect(result.stdout).toContain(`Kept anchor warned  ${join(mountPoint, "study")}: ${mountPoint} can be the place of a drive that is not connected.`);
        expect(getAnchor("clear")._unsafeUnwrap()).toBeNull();
        expect(getAnchor("warned")._unsafeUnwrap()).not.toBeNull();
    });

    test("fails when there is no marker at the path", async () => {
        const empty = tmp();
        const result = await runCliAsync(["repair", empty], { env: server.childEnv });
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("No marker");
    });
});

// The reclaim stage's contract IS its order: the SQLite rows hold the only copy of the analysis ids
// the purge is addressed by, so deleting them first strands every footprint beyond any retry — in
// bulk, and while reporting success. These drive the REAL SQLite store and have each purge read it
// back, so "the rows were still there when the purge ran" is observed rather than inferred from a
// recorded call order. Only the Postgres purge is faked; the server passes the purge over its own pool.
describe("prune reclaims Postgres before it touches SQLite", () => {
    const DEAD_ANCHOR = "anchor-dead";
    const PURGED: AnalysisPurgeOutcome = { threads: 2, messages: 40, workflows: 3 };
    const pgErr: PgError = { type: "query_failed", op: "purgeAnalysis", cause: new Error("boom") };

    /** Seed a dead anchor with `count` analyses homed in it, and hand back the analyses. */
    function seedDeadAnchor(count: number): Analysis[] {
        insertAnchor({ id: DEAD_ANCHOR, createdAt: 1, updatedAt: 1, cachedPath: "/gone/forever", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const analyses: Analysis[] = [];
        for (let i = 0; i < count; i += 1) {
            analyses.push(
                insertTestAnalysis({
                    id: `analysis-${i}`,
                    createdAt: 1,
                    updatedAt: 1,
                    name: asStr256(`Analysis ${i}`),
                    slug: `analysis-${i}`,
                    anchorId: DEAD_ANCHOR,
                    projectId: "p1",
                }),
            );
        }
        return analyses;
    }

    /** The dead anchor row, read back through the store the prune actually deletes from. */
    function deadAnchor(): Anchor | null {
        return getAnchor(DEAD_ANCHOR)._unsafeUnwrap();
    }

    /** The dead anchor with its analyses, as the prune route reads them before the reclaim. */
    function listed(): AnchorHome[] {
        return listAnchorHomes([DEAD_ANCHOR])._unsafeUnwrap();
    }

    /** The busy gate of an analysis that no work holds. */
    const idle = (): Promise<BusyReason[]> => Promise.resolve([]);

    /** Ids still homed at the dead anchor, newest-first as the query returns them. */
    function survivingAnalysisIds(): string[] {
        return listAnalysesByAnchor(DEAD_ANCHOR)
            ._unsafeUnwrap()
            .map((a) => a.id);
    }

    /**
     * A purge over a fixed outcome, recording what each call saw. `sqliteAtPurge` is the order proof: it
     * captures the live SQLite row set at the instant of each call, so a reclaim that deleted first would
     * record an empty store here even though every call still happened.
     */
    function recordingPurge(fail?: (attempt: number) => boolean): { purge: PurgeAnalysisFn; purged: string[]; sqliteAtPurge: string[][] } {
        const purged: string[] = [];
        const sqliteAtPurge: string[][] = [];
        const purge: PurgeAnalysisFn = (analysisId) => {
            purged.push(analysisId);
            sqliteAtPurge.push(survivingAnalysisIds());
            return fail?.(purged.length) ? errAsync<AnalysisPurgeOutcome, PgError>(pgErr) : okAsync<AnalysisPurgeOutcome, PgError>(PURGED);
        };
        return { purge, purged, sqliteAtPurge };
    }

    test("every analysis is purged while its SQLite row is still present, and only then deleted", async () => {
        const seeded = seedDeadAnchor(2);
        const t = recordingPurge();

        const outcome = await reclaimDeadAnchors(listed(), t.purge, idle, provLog, keep);

        expect(outcome.isOk()).toBe(true);
        expect(t.purged.toSorted()).toEqual(seeded.map((a) => a.id).toSorted());
        // The whole point: at BOTH purges the store still held BOTH rows. A reclaim that deleted an
        // anchor's rows as it went would show the set shrinking here while every call still happened.
        for (const seen of t.sqliteAtPurge) expect(seen.toSorted()).toEqual(seeded.map((a) => a.id).toSorted());
        // And afterwards the rows and the anchor are gone, so the prune did complete.
        expect(survivingAnalysisIds()).toEqual([]);
        expect(deadAnchor()).toBeNull();
        expect(outcome._unsafeUnwrap()).toEqual({ pruned: [DEAD_ANCHOR], purged: seeded.length, histories: [] });
    });

    test("an anchor that held no analyses is pruned with no purge at all", async () => {
        insertAnchor({ id: DEAD_ANCHOR, createdAt: 1, updatedAt: 1, cachedPath: "/gone/forever", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const t = recordingPurge();

        const outcome = await reclaimDeadAnchors(listed(), t.purge, idle, provLog, keep);

        // Nothing to reclaim ⇒ the purge, and with it the need for a booted runtime, never comes.
        expect(t.purged).toEqual([]);
        // The anchor is still pruned; skipping the reclaim skips only the reclaim.
        expect(outcome._unsafeUnwrap()).toEqual({ pruned: [DEAD_ANCHOR], purged: 0, histories: [] });
        expect(deadAnchor()).toBeNull();
    });

    test("a failed purge leaves every row standing, and the re-run completes", async () => {
        const seeded = seedDeadAnchor(2);
        // Fails on the SECOND analysis: a failure on the first could pass with the deletes running
        // ahead of the purges for every analysis but that one.
        const failing = recordingPurge((attempt) => attempt === 2);

        const aborted = await reclaimDeadAnchors(listed(), failing.purge, idle, provLog, keep);

        expect(aborted._unsafeUnwrapErr()).toMatchObject({ type: "purge_failed", cause: pgErr });
        // Including the analysis whose purge DID succeed: the anchor is deleted as a unit, so keeping
        // one of its rows and dropping the other would leave a half-pruned anchor no retry can finish.
        expect(survivingAnalysisIds().toSorted()).toEqual(seeded.map((a) => a.id).toSorted());
        expect(deadAnchor()).not.toBeNull();

        // The recovery the abort promises: the anchor is still dead, the analyses are still listed, and
        // the purge is idempotent — so running it again is all it takes.
        const retry = recordingPurge();
        const outcome = await reclaimDeadAnchors(listed(), retry.purge, idle, provLog, keep);

        expect(outcome.isOk()).toBe(true);
        expect(retry.purged.toSorted()).toEqual(seeded.map((a) => a.id).toSorted());
        expect(survivingAnalysisIds()).toEqual([]);
        expect(deadAnchor()).toBeNull();
    });

    test("an analysis that another process deleted during the purges does not stop the prune", async () => {
        seedDeadAnchor(2);
        const purge: PurgeAnalysisFn = (analysisId) => {
            if (analysisId === "analysis-0") deleteAnalysis(analysisId, "any")._unsafeUnwrap();
            return okAsync(PURGED);
        };

        const outcome = await reclaimDeadAnchors(listed(), purge, idle, provLog, keep);

        expect(outcome._unsafeUnwrap()).toEqual({ pruned: [DEAD_ANCHOR], purged: 2, histories: [] });
        expect(survivingAnalysisIds()).toEqual([]);
    });

    test("a failed delete of an analysis stops the prune and keeps the anchor, and the re-run completes", async () => {
        const [kept] = seedDeadAnchor(2);
        const alone = { id: "anchor-alone", path: "/gone/alone" };
        insertAnchor({ id: alone.id, createdAt: 1, updatedAt: 1, cachedPath: alone.path, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const dead = [...listed(), { anchorId: alone.id, path: alone.path, analyses: [] }];
        const conn = db()._unsafeUnwrap();
        conn.run("CREATE TEMP TRIGGER fault BEFORE DELETE ON analyses WHEN OLD.id = 'analysis-0' BEGIN SELECT RAISE(ABORT, 'a fault'); END");

        const stopped = await reclaimDeadAnchors(dead, recordingPurge().purge, idle, provLog, keep);

        expect(stopped._unsafeUnwrapErr()).toMatchObject({
            type: "delete_failed",
            analysisId: "analysis-0",
            reason: stringContaining("a fault"),
            deleted: 0,
            histories: [],
        });
        expect(survivingAnalysisIds()).toContain(kept?.id ?? "");
        expect([deadAnchor()?.id, getAnchor(alone.id)._unsafeUnwrap()?.id]).toEqual([DEAD_ANCHOR, alone.id]);

        conn.run("DROP TRIGGER fault");
        const outcome = await reclaimDeadAnchors(listed(), recordingPurge().purge, idle, provLog, keep);
        expect(outcome._unsafeUnwrap().pruned).toEqual([DEAD_ANCHOR]);
    });

    test("a delete that is not on the disk stops the prune, and the count has it", async () => {
        seedDeadAnchor(2);
        const unflushed = {
            ...provLog,
            deleteAnalysis: (id: string, history: HistoryExport) => provLog.deleteAnalysis(id, history).map(() => ({ unflushed: "the disk is full" })),
        };

        const stopped = await reclaimDeadAnchors(listed(), recordingPurge().purge, idle, unflushed, keep);

        expect(stopped._unsafeUnwrapErr()).toMatchObject({ type: "delete_failed", reason: stringContaining("the disk is full"), deleted: 1 });
        expect(survivingAnalysisIds()).toHaveLength(1);
        expect(deadAnchor()?.id).toBe(DEAD_ANCHOR);
    });

    test("a failed delete of the anchors leaves them with no analysis, and the re-run completes", async () => {
        seedDeadAnchor(2);
        const conn = db()._unsafeUnwrap();
        conn.run("CREATE TEMP TRIGGER fault BEFORE DELETE ON anchors BEGIN SELECT RAISE(ABORT, 'a fault'); END");

        const stopped = await reclaimDeadAnchors(listed(), recordingPurge().purge, idle, provLog, keep);

        expect(stopped._unsafeUnwrapErr()).toMatchObject({ type: "sqlite_failed", cause: { cause: { message: "a fault" } } });
        expect([survivingAnalysisIds(), deadAnchor()?.id]).toEqual([[], DEAD_ANCHOR]);

        conn.run("DROP TRIGGER fault");
        expect((await reclaimDeadAnchors(listed(), recordingPurge().purge, idle, provLog, keep))._unsafeUnwrap()).toEqual({
            pruned: [DEAD_ANCHOR],
            purged: 0,
            histories: [],
        });
    });
});

describe("stillDeadAnchors", () => {
    test("keeps only the anchors whose folder is gone and that got no new folder, and ends at the deadline", async () => {
        const ids = ["gone", "back", "hung", "repaired", "locked"];
        for (const id of ids) insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath: `/x/${id}`, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const listed = listAnchorHomes(ids)._unsafeUnwrap();
        const lookAt = (path: string): Promise<PathLook> => {
            if (path === "/x/hung") return new Promise<PathLook>(() => undefined);
            if (path === "/x/repaired") updateAnchorCachedPath("repaired", "/x/repaired", "/x/new")._unsafeUnwrap();
            if (path === "/x/locked") return Promise.resolve("unreadable");
            return Promise.resolve(path === "/x/back" ? "there" : "gone");
        };

        const still = (await stillDeadAnchors(listed, lookAt, 20))._unsafeUnwrap();

        expect(still.dead.map((a) => a.anchorId)).toEqual(["gone"]);
        expect(still.kept.toSorted((a, b) => a.anchorId.localeCompare(b.anchorId))).toEqual([
            { anchorId: "hung", path: "/x/hung", places: [{ path: "/x/hung", reason: "no_answer" }] },
            { anchorId: "locked", path: "/x/locked", places: [{ path: "/x/locked", reason: "unreadable" }] },
        ]);
    });
});

describe("missingDriveAt with an empty folder above", () => {
    test.each<[string, "drive" | "empty_folder"]>([
        ["/mnt/usb", "drive"],
        ["/Volumes/lab", "drive"],
        ["/media/ada/usb", "drive"],
        ["/home/ada/Inflexa", "empty_folder"],
    ])("%s is `%s`", async (folder, reason) => {
        const spy = spyOn(fs, "isEmptyFolder").mockImplementation(() => okAsync(true));
        const missing = await missingDriveAt(join(folder, "study"), (path) => Promise.resolve(path === folder ? "there" : "gone"));
        spy.mockRestore();
        expect(missing).toEqual({ path: folder, reason });
    });
});
