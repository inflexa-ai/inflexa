import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { randomUUIDv7 } from "bun";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { freshDb } from "../../test_support/db.ts";
import { asStr256 } from "../../lib/types.ts";
import {
    addItems,
    createProject,
    insertAnchor,
    relocateAnchors,
    relocatePrefixRefusal,
    removeItem,
    setDownloadDir,
    updateAnchorCachedPath,
} from "../primary_mutation.ts";
import { COUNT_ITEMS_UNDER_SQL, countItemsUnder, getAnchor, listProjectIdsUnderPrefix, underPathSql } from "../primary_query.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

function newProjectId(name: string): string {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
}

function add(projectId: string, ...paths: string[]): { sourceId: string; ids: string[] } {
    const outcome = addItems(
        projectId,
        paths.map((path) => ({ id: randomUUIDv7(), path, isDir: false })),
        randomUUIDv7(),
        new Set(),
    )._unsafeUnwrap();
    return { sourceId: outcome.sourceId ?? "", ids: outcome.items.map((item) => item.id) };
}

function addDirs(projectId: string, ...paths: string[]): string[] {
    return addItems(
        projectId,
        paths.map((path) => ({ id: randomUUIDv7(), path, isDir: true })),
        randomUUIDv7(),
        new Set(),
    )
        ._unsafeUnwrap()
        .items.map((item) => item.id);
}

/** The 8 hex characters of the SHA-256 of a folder key, computed here apart from the code under test. */
function hash8(folderKey: string): string {
    return createHash("sha256").update(folderKey).digest("hex").slice(0, 8);
}

/** The last 12 hex characters of an item id. */
function idHex12(id: string): string {
    return id.replaceAll("-", "").slice(-12);
}

function anchor(id: string, cachedPath: string): void {
    insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
}

type Row = { path: string; entry: string; removed_at: number | null };

/** The items of every source, by path, then by remove time, with the live item first. */
function rows(): Row[] {
    return conn.query<Row, []>("SELECT path, entry, removed_at FROM source_items ORDER BY path, removed_at IS NOT NULL, entry").all();
}

/** The paths of the live items of every source, in path order. */
function livePaths(): string[] {
    return rows()
        .filter((row) => row.removed_at === null)
        .map((row) => row.path);
}

type FullRow = { id: string; path: string; entry: string; gone: number };

/** The items of every source with their ids, by path, with the live item first. */
function fullRows(): FullRow[] {
    return conn.query<FullRow, []>("SELECT id, path, entry, removed_at IS NOT NULL AS gone FROM source_items ORDER BY path, gone, entry").all();
}

/** The live item at a path, for a test with one source. */
function liveAt(path: string): { id: string; entry: string; is_dir: number } | null {
    return conn
        .query<{ id: string; entry: string; is_dir: number }, [string]>("SELECT id, entry, is_dir FROM source_items WHERE path = ? AND removed_at IS NULL")
        .get(path);
}

function planOf(sql: string, params: Record<string, string>): string[] {
    return conn
        .query<{ detail: string }, Record<string, string>>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(params)
        .map((row) => row.detail);
}

/** Whether a plan line seeks `uq_source_items_path` by a source and a range of paths. */
function seeksSourcePathRange(detail: string): boolean {
    return detail.includes("INDEX uq_source_items_path (source_id=? AND path>? AND path<?)");
}

/** The count of statements that `run` prepared. */
function statements(run: () => unknown): number {
    const query = spyOn(conn, "query");
    try {
        run();
        return query.mock.calls.length;
    } finally {
        query.mockRestore();
    }
}

/** A bound on the statements of one relocate: the statements go in batches, thus the count does not follow the count of items. */
const RELOCATE_STATEMENT_CEILING = 13;

describe("a heal does not move an item", () => {
    test("updateAnchorCachedPath writes only the anchor row", () => {
        const p1 = newProjectId("P1");
        anchor("anc", "/data/trial");
        add(p1, "/data/trial/counts");

        expect(updateAnchorCachedPath("anc", "/data/trial", "/data/trial-v1")._unsafeUnwrap()).toBe(1);

        expect(getAnchor("anc")._unsafeUnwrap()?.cachedPath).toBe("/data/trial-v1");
        expect(rows()).toEqual([{ path: "/data/trial/counts", entry: "trial/counts", removed_at: null }]);
    });

    test("updateAnchorCachedPath changes nothing when the folder of the row is no longer the one that the caller read", () => {
        anchor("anc", "/data/trial");
        relocateAnchors([{ id: "anc", path: "/archive/trial" }], "/data/trial", "/archive/trial")._unsafeUnwrap();
        const relocated = getAnchor("anc")._unsafeUnwrap();

        expect(updateAnchorCachedPath("anc", "/data/trial", "/data/trial-v1")._unsafeUnwrap()).toBe(0);

        expect(getAnchor("anc")._unsafeUnwrap()).toEqual(relocated);
    });
});

describe("relocateAnchors moves the items", () => {
    test("a relocate keeps the id and the entry, rewrites the path and the update time, and writes the anchor row", () => {
        const p1 = newProjectId("P1");
        anchor("anc", "/data/trial");
        const { ids } = add(p1, "/data/trial/counts");
        conn.run("UPDATE source_items SET updated_at = 1");

        const outcome = relocateAnchors([{ id: "anc", path: "/archive/trial" }], "/data/trial", "/archive/trial")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 1, items: 1, merged: [] });
        expect(conn.query("SELECT id, path, entry FROM source_items").all()).toEqual([
            { id: ids[0] ?? "", path: "/archive/trial/counts", entry: "trial/counts" },
        ]);
        expect(conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_items WHERE updated_at > 1").get()?.n).toBe(1);
        expect(getAnchor("anc")._unsafeUnwrap()?.cachedPath).toBe("/archive/trial");
    });

    test("the bulk form moves the items when no anchor is under the prefix", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data/trial/counts", "/data/trial/sub/other");

        const outcome = relocateAnchors([], "/data/trial", "/archive/trial")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 2, merged: [] });
        expect(rows().map((row) => [row.path, row.entry])).toEqual([
            ["/archive/trial/counts", "trial/counts"],
            ["/archive/trial/sub/other", "sub/other"],
        ]);
    });

    test("an item of a prefix that no item holds changes nothing", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data/trial/counts");

        expect(relocateAnchors([], "/elsewhere", "/archive")._unsafeUnwrap()).toEqual({ type: "relocated", anchors: 0, items: 0, merged: [] });
        expect(rows().map((row) => row.path)).toEqual(["/data/trial/counts"]);
    });

    test("a moved item whose target is a live item of the same source becomes a tombstone at the target, with its entry, and the function gives it", () => {
        const p1 = newProjectId("P1");
        anchor("anc", "/a/b");
        const { sourceId, ids } = add(p1, "/a/b/x", "/a/c/x");
        expect(rows().map((row) => row.entry)).toEqual(["b/x", "c/x"]);

        const outcome = relocateAnchors([{ id: "anc", path: "/a/c" }], "/a/b", "/a/c")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 1, items: 0, merged: [{ id: ids[0] ?? "", sourceId, entry: "b/x" }] });
        expect(conn.query("SELECT id, path, entry, removed_at IS NOT NULL AS gone FROM source_items ORDER BY gone").all()).toEqual([
            { id: ids[1] ?? "", path: "/a/c/x", entry: "c/x", gone: 0 },
            { id: ids[0] ?? "", path: "/a/c/x", entry: "b/x", gone: 1 },
        ]);
    });

    test("an item of another source at the target does not merge, and the moved item takes the mount of its new parent folder", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const { ids } = add(p1, "/a/b/x");
        add(p2, "/a/c/x");

        const outcome = relocateAnchors([], "/a/b", "/a/c")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        expect(rows().map((row) => [row.path, row.entry, row.removed_at !== null])).toEqual([
            ["/a/b/x", "b/x", true],
            ["/a/c/x", "c/x", false],
            ["/a/c/x", "c/x", false],
        ]);
        expect(conn.query("SELECT path, removed_at IS NOT NULL AS gone FROM source_items WHERE id = ?").get(ids[0] ?? "")).toEqual({ path: "/a/b/x", gone: 1 });
    });

    test("a tombstone under the prefix does not move, a tombstone at the target does not merge, and a file tombstone at the target path gives the moved item its own folder by its id", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "/a/b/x", "/a/c/y");
        removeItem(p1, ids[0] ?? "", 5)._unsafeUnwrap();
        removeItem(p1, ids[1] ?? "", 5)._unsafeUnwrap();
        const { ids: later } = add(p1, "/a/b/y");

        const outcome = relocateAnchors([], "/a/b", "/a/c")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        expect(conn.query("SELECT path, removed_at FROM source_items WHERE id = ?").get(ids[0] ?? "")).toEqual({ path: "/a/b/x", removed_at: 5 });
        expect(conn.query("SELECT path, removed_at FROM source_items WHERE id = ?").get(ids[1] ?? "")).toEqual({ path: "/a/c/y", removed_at: 5 });
        expect(conn.query("SELECT path, removed_at IS NOT NULL AS gone FROM source_items WHERE id = ?").get(later[0] ?? "")).toEqual({
            path: "/a/b/y",
            gone: 1,
        });
        const moved = liveAt("/a/c/y");
        expect(moved?.id).not.toBe(later[0]);
        expect(moved?.entry).toBe(`c-${idHex12(moved?.id ?? "")}/y`);
    });

    test("a relocate respects the path boundary", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/b/x", "/a/bc/y", "/a/b0/z");

        const outcome = relocateAnchors([], "/a/b", "/a/c")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        expect(livePaths()).toEqual(["/a/b0/z", "/a/bc/y", "/a/c/x"]);
        expect(liveAt("/a/c/x")?.entry).toBe("c/x");
        expect(liveAt("/a/bc/y")?.entry).toBe("bc/y");
        expect(liveAt("/a/b0/z")?.entry).toBe("b0/z");
    });

    test("a relocate of a win32 prefix respects the path boundary, and the moved item takes the mount of its new parent folder", () => {
        const p1 = newProjectId("P1");
        add(p1, "C:\\a\\b\\x", "C:\\a\\bc\\y", "C:\\a\\b]z");

        const outcome = relocateAnchors([], "C:\\a\\b", "D:\\c")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        expect(livePaths()).toEqual(["C:\\a\\b]z", "C:\\a\\bc\\y", "D:\\c\\x"]);
        expect(liveAt("D:\\c\\x")?.entry).toBe("c/x");
        expect(
            rows()
                .filter((row) => row.removed_at !== null)
                .map((row) => [row.path, row.entry]),
        ).toEqual([["C:\\a\\b\\x", "b/x"]]);
    });

    test("a relocate of a UNC prefix moves the items under the share, with the form of the prefix", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "\\\\srv\\share\\old\\x", "\\\\srv\\share\\old\\sub\\y", "\\\\srv\\share\\older\\z");

        const outcome = relocateAnchors([], "\\\\srv\\share\\old", "\\\\srv\\share\\new")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 2, merged: [] });
        expect(livePaths()).toEqual(["\\\\srv\\share\\new\\sub\\y", "\\\\srv\\share\\new\\x", "\\\\srv\\share\\older\\z"]);
        expect(liveAt("\\\\srv\\share\\new\\x")?.entry).toBe("new/x");
        expect(liveAt("\\\\srv\\share\\new\\sub\\y")).toEqual({ id: ids[1] ?? "", entry: "sub/y", is_dir: 0 });
        expect(
            rows()
                .filter((row) => row.removed_at !== null)
                .map((row) => [row.path, row.entry]),
        ).toEqual([["\\\\srv\\share\\old\\x", "old/x"]]);
    });

    test("a win32 relocate to the parent folder strands no item under the temporary prefix", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "C:\\a\\b\\x", "C:\\a\\b\\b\\x", "C:\\a\\x");

        const outcome = relocateAnchors([], "C:\\a\\b", "C:\\a")._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "relocated", items: 1, merged: [{ id: ids[0] ?? "", entry: "b/x" }] });
        expect(fullRows()).toEqual([
            { id: ids[1] ?? "", path: "C:\\a\\b\\x", entry: `b-${hash8("files:C:\\a\\b\\b")}/x`, gone: 0 },
            { id: ids[2] ?? "", path: "C:\\a\\x", entry: "a/x", gone: 0 },
            { id: ids[0] ?? "", path: "C:\\a\\x", entry: "b/x", gone: 1 },
        ]);
        expect(conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_items WHERE path LIKE '%inflexa-relocate%'").get()?.n).toBe(0);
    });

    test("a relocate to the parent folder merges the moved item into the item at the target and keeps the other", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "/a/b/x", "/a/b/b/x", "/a/x");
        expect(rows().map((row) => [row.path, row.entry])).toEqual([
            ["/a/b/b/x", `b-${hash8("files:/a/b/b")}/x`],
            ["/a/b/x", "b/x"],
            ["/a/x", "a/x"],
        ]);

        const outcome = relocateAnchors([], "/a/b", "/a")._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "relocated", items: 1, merged: [{ id: ids[0] ?? "", entry: "b/x" }] });
        expect(fullRows()).toEqual([
            { id: ids[1] ?? "", path: "/a/b/x", entry: `b-${hash8("files:/a/b/b")}/x`, gone: 0 },
            { id: ids[2] ?? "", path: "/a/x", entry: "a/x", gone: 0 },
            { id: ids[0] ?? "", path: "/a/x", entry: "b/x", gone: 1 },
        ]);
    });

    test("a relocate into a subfolder keeps the item whose parent keeps its name, and gives the other the hashed mount, because the kept item holds the plain one", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "/a/x", "/a/b/x");

        const outcome = relocateAnchors([], "/a", "/a/b")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 2, merged: [] });
        const moved = liveAt("/a/b/x");
        expect(fullRows()).toEqual([
            { id: ids[1] ?? "", path: "/a/b/b/x", entry: "b/x", gone: 0 },
            { id: moved?.id ?? "", path: "/a/b/x", entry: `b-${hash8("files:/a/b")}/x`, gone: 0 },
            { id: ids[0] ?? "", path: "/a/x", entry: "a/x", gone: 1 },
        ]);
        expect(moved?.id).not.toBe(ids[0]);
    });

    test("no temporary prefix stays after a relocate of each form", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/b/x", "/a/y", "C:\\a\\b\\x", "\\\\srv\\share\\a\\x");

        relocateAnchors([], "/a/b", "/a")._unsafeUnwrap();
        relocateAnchors([], "C:\\a", "C:\\a\\b")._unsafeUnwrap();
        relocateAnchors([], "\\\\srv\\share\\a", "\\\\srv\\share\\b")._unsafeUnwrap();

        expect(conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_items WHERE instr(path, '.inflexa-relocate-') > 0").get()?.n).toBe(0);
    });

    test("a relocate sends the same count of statements for 1 and for 50 items that take a new mount, under the ceiling", () => {
        const p1 = newProjectId("P1");
        add(p1, ...Array.from({ length: 50 }, (_, i) => `/many/f${i}`));
        add(p1, "/one/x");

        const many = statements(() => relocateAnchors([], "/many", "/moved")._unsafeUnwrap());
        const one = statements(() => relocateAnchors([], "/one", "/moved-one")._unsafeUnwrap());

        expect(many).toBe(one);
        expect(many).toBeLessThanOrEqual(RELOCATE_STATEMENT_CEILING);
        expect(rows().filter((row) => row.removed_at !== null)).toHaveLength(51);
        expect(liveAt("/moved/f7")?.entry).toBe("moved/f7");
        expect(liveAt("/moved-one/x")?.entry).toBe("moved-one/x");
    });

    test("a relocate sends the same count of statements for 1 and for 50 items that keep their mount, under the ceiling", () => {
        const p1 = newProjectId("P1");
        add(p1, ...Array.from({ length: 50 }, (_, i) => `/p/keep/f${i}`));
        add(p1, "/q/solo/x");

        const many = statements(() => relocateAnchors([], "/p", "/p2")._unsafeUnwrap());
        const one = statements(() => relocateAnchors([], "/q", "/q2")._unsafeUnwrap());

        expect(many).toBe(one);
        expect(many).toBeLessThanOrEqual(RELOCATE_STATEMENT_CEILING);
        expect(rows().filter((row) => row.removed_at !== null)).toHaveLength(0);
        expect(liveAt("/p2/keep/f7")?.entry).toBe("keep/f7");
    });

    test("the test of the path boundary in one source is a range of uq_source_items_path, and no scan of the items", () => {
        const plan = planOf(`SELECT COUNT(*) FROM source_items WHERE source_id = $source AND removed_at IS NULL AND ${underPathSql("path", "$prefix")}`, {
            $source: "s",
            $prefix: "/a/b",
            $sep: "/",
            $bound: "0",
        });

        expect(plan.some(seeksSourcePathRange)).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN source_items"))).toBe(false);
    });
});

describe("relocateAnchors gives each moved item the mount of its new parent folder", () => {
    test("a partial relocate to a parent folder of another name takes that name, and the item that stays keeps its mount", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "/a/study/f1.csv", "/a/study/f2.csv");

        const outcome = relocateAnchors([], "/a/study/f1.csv", "/b/other/f1.csv")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        const moved = liveAt("/b/other/f1.csv");
        expect(fullRows()).toEqual([
            { id: ids[0] ?? "", path: "/a/study/f1.csv", entry: "study/f1.csv", gone: 1 },
            { id: ids[1] ?? "", path: "/a/study/f2.csv", entry: "study/f2.csv", gone: 0 },
            { id: moved?.id ?? "", path: "/b/other/f1.csv", entry: "other/f1.csv", gone: 0 },
        ]);
        expect(moved?.id).not.toBe(ids[0]);

        const later = addItems(
            p1,
            ["/b/other/f3.csv", "/a/study/f4.csv"].map((path) => ({ id: randomUUIDv7(), path, isDir: false })),
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();

        expect(later.items.map((item) => item.entry)).toEqual(["other/f3.csv", "study/f4.csv"]);
    });

    test("an item that moves to a new entry keeps its consent to a copy, and the item that stays keeps its own", () => {
        const p1 = newProjectId("P1");
        addItems(p1, [{ id: randomUUIDv7(), path: "/a/study/f1.csv", isDir: false }], randomUUIDv7(), new Set(["/a/study/f1.csv"]))._unsafeUnwrap();
        add(p1, "/a/study/f2.csv");

        relocateAnchors([], "/a/study/f1.csv", "/b/other/f1.csv")._unsafeUnwrap();

        const consent = (path: string): number | null =>
            conn.query<{ copy_allowed: number }, [string]>("SELECT copy_allowed FROM source_items WHERE path = ? AND removed_at IS NULL").get(path)
                ?.copy_allowed ?? null;
        expect(liveAt("/b/other/f1.csv")?.entry).toBe("other/f1.csv");
        expect(consent("/b/other/f1.csv")).toBe(1);
        expect(consent("/a/study/f2.csv")).toBe(0);
        expect(consent("/a/study/f1.csv")).toBeNull();
    });

    test("a partial relocate to a parent folder of the same name takes the hashed mount of the new parent, and a later add there shares it", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "/a/study/f1.csv", "/a/study/f2.csv");
        const hashed = `study-${hash8("files:/b/study")}`;

        const outcome = relocateAnchors([], "/a/study/f1.csv", "/b/study/f1.csv")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        const moved = liveAt("/b/study/f1.csv");
        expect(fullRows()).toEqual([
            { id: ids[0] ?? "", path: "/a/study/f1.csv", entry: "study/f1.csv", gone: 1 },
            { id: ids[1] ?? "", path: "/a/study/f2.csv", entry: "study/f2.csv", gone: 0 },
            { id: moved?.id ?? "", path: "/b/study/f1.csv", entry: `${hashed}/f1.csv`, gone: 0 },
        ]);

        const later = addItems(
            p1,
            ["/b/study/f3.csv", "/a/study/f4.csv"].map((path) => ({ id: randomUUIDv7(), path, isDir: false })),
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();

        expect(later.items.map((item) => item.entry)).toEqual([`${hashed}/f3.csv`, "study/f4.csv"]);
    });

    test("a relocate into a parent folder that has live files shares the mount of that folder", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "/a/x/f1.csv", "/b/y/f2.csv");

        const outcome = relocateAnchors([], "/a/x/f1.csv", "/b/y/f1.csv")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        const moved = liveAt("/b/y/f1.csv");
        expect(fullRows()).toEqual([
            { id: ids[0] ?? "", path: "/a/x/f1.csv", entry: "x/f1.csv", gone: 1 },
            { id: moved?.id ?? "", path: "/b/y/f1.csv", entry: "y/f1.csv", gone: 0 },
            { id: ids[1] ?? "", path: "/b/y/f2.csv", entry: "y/f2.csv", gone: 0 },
        ]);
    });

    test("a whole folder that keeps its name takes the hashed mount of the target folder when that folder has live files", () => {
        const p1 = newProjectId("P1");
        const { ids } = add(p1, "/a/study/f1.csv", "/b/study/f2.csv");
        const hashed = `study-${hash8("files:/b/study")}`;
        expect(rows().map((row) => row.entry)).toEqual(["study/f1.csv", `${hashed}/f2.csv`]);

        const outcome = relocateAnchors([], "/a/study", "/b/study")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        const moved = liveAt("/b/study/f1.csv");
        expect(fullRows()).toEqual([
            { id: ids[0] ?? "", path: "/a/study/f1.csv", entry: "study/f1.csv", gone: 1 },
            { id: moved?.id ?? "", path: "/b/study/f1.csv", entry: `${hashed}/f1.csv`, gone: 0 },
            { id: ids[1] ?? "", path: "/b/study/f2.csv", entry: `${hashed}/f2.csv`, gone: 0 },
        ]);
    });

    test("a parent folder whose new name differs only in case from a mount of another folder takes the hashed mount", () => {
        const p1 = newProjectId("P1");
        add(p1, "/x/Study/a.csv");
        const { ids } = add(p1, "/a/old/f1.csv");

        relocateAnchors([], "/a/old", "/a/study")._unsafeUnwrap();

        expect(conn.query("SELECT path, removed_at IS NOT NULL AS gone FROM source_items WHERE id = ?").get(ids[0] ?? "")).toEqual({
            path: "/a/old/f1.csv",
            gone: 1,
        });
        expect(liveAt("/a/study/f1.csv")?.entry).toBe(`study-${hash8("files:/a/study")}/f1.csv`);
        expect(liveAt("/x/Study/a.csv")?.entry).toBe("Study/a.csv");
    });

    test("a moved file whose name differs only in case from a file of the target mount takes its own folder by its id", () => {
        const p1 = newProjectId("P1");
        add(p1, "/b/y/F.csv", "/a/x/f.csv");

        const outcome = relocateAnchors([], "/a/x/f.csv", "/b/y/f.csv")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        const moved = liveAt("/b/y/f.csv");
        expect(moved?.entry).toBe(`y-${idHex12(moved?.id ?? "")}/f.csv`);
        expect(liveAt("/b/y/F.csv")?.entry).toBe("y/F.csv");
    });

    test("a folder item that keeps its name keeps its id and its entry", () => {
        const p1 = newProjectId("P1");
        const ids = addDirs(p1, "/data/raw", "/data/run");

        const outcome = relocateAnchors([], "/data", "/archive")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 2, merged: [] });
        expect(fullRows()).toEqual([
            { id: ids[0] ?? "", path: "/archive/raw", entry: "raw", gone: 0 },
            { id: ids[1] ?? "", path: "/archive/run", entry: "run", gone: 0 },
        ]);
    });

    test("a renamed folder item becomes a tombstone at its old path, and a new folder item takes the new name", () => {
        const p1 = newProjectId("P1");
        const ids = addDirs(p1, "/data/raw");

        const outcome = relocateAnchors([], "/data/raw", "/data/raw2")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, items: 1, merged: [] });
        const moved = liveAt("/data/raw2");
        expect(moved).toMatchObject({ entry: "raw2", is_dir: 1 });
        expect(moved?.id).not.toBe(ids[0]);
        expect(fullRows()).toEqual([
            { id: ids[0] ?? "", path: "/data/raw", entry: "raw", gone: 1 },
            { id: moved?.id ?? "", path: "/data/raw2", entry: "raw2", gone: 0 },
        ]);
    });

    test("a folder item renamed to a name that differs only in case from another folder item takes the hashed name", () => {
        const p1 = newProjectId("P1");
        addDirs(p1, "/data/raw", "/x/Run");

        relocateAnchors([], "/data/raw", "/data/run")._unsafeUnwrap();

        expect(liveAt("/data/run")).toMatchObject({ entry: `run-${hash8("dir:/data/run")}`, is_dir: 1 });
        expect(liveAt("/x/Run")?.entry).toBe("Run");
    });
});

describe("relocateAnchors refuses a pair of prefixes", () => {
    test("a root as the old or the new prefix gives root_prefix, and nothing changes", () => {
        const p1 = newProjectId("P1");
        anchor("anc", "/data");
        add(p1, "/data/x", "C:\\data\\x");
        const before = rows();

        for (const [from, to] of [
            ["/", "/data"],
            ["/data", "/"],
            ["C:\\", "D:\\x"],
            ["C:\\data", "D:\\"],
            ["\\\\srv\\share", "D:\\x"],
            ["D:\\x", "\\\\srv\\share"],
            ["C:/", "C:\\x"],
            ["//", "/x"],
        ] as const) {
            expect(relocateAnchors([{ id: "anc", path: "/moved" }], from, to)._unsafeUnwrap()).toEqual({ type: "root_prefix" });
        }

        expect(rows()).toEqual(before);
        expect(getAnchor("anc")._unsafeUnwrap()?.cachedPath).toBe("/data");
    });

    test("a prefix that is not canonical gives non_canonical_prefix with the prefix, and nothing changes", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data/x");
        const before = rows();

        expect(relocateAnchors([], "/data/", "/archive")._unsafeUnwrap()).toEqual({ type: "non_canonical_prefix", prefix: "/data/" });
        expect(relocateAnchors([], "/data", "/archive/")._unsafeUnwrap()).toEqual({ type: "non_canonical_prefix", prefix: "/archive/" });
        expect(relocateAnchors([], "data", "/archive")._unsafeUnwrap()).toEqual({ type: "non_canonical_prefix", prefix: "data" });
        expect(relocateAnchors([], "c:\\data", "D:\\x")._unsafeUnwrap()).toEqual({ type: "non_canonical_prefix", prefix: "c:\\data" });
        expect(relocateAnchors([], "C:\\data\\", "D:\\x")._unsafeUnwrap()).toEqual({ type: "non_canonical_prefix", prefix: "C:\\data\\" });
        expect(rows()).toEqual(before);
    });

    test("two prefixes of two forms give mixed_prefix_forms, and nothing changes", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data/x");
        const before = rows();

        expect(relocateAnchors([], "/data", "D:\\data")._unsafeUnwrap()).toEqual({ type: "mixed_prefix_forms" });
        expect(relocateAnchors([], "D:\\data", "/data")._unsafeUnwrap()).toEqual({ type: "mixed_prefix_forms" });
        expect(relocateAnchors([], "\\\\srv\\share\\a", "/data")._unsafeUnwrap()).toEqual({ type: "mixed_prefix_forms" });
        expect(rows()).toEqual(before);
    });

    test("a refusal is the same value as the dry run gives", () => {
        expect(relocatePrefixRefusal("/", "/a")).toEqual({ type: "root_prefix" });
        expect(relocatePrefixRefusal("/a", "/b")).toBeNull();
        expect(relocatePrefixRefusal("C:\\a", "D:\\b")).toBeNull();
        expect(relocatePrefixRefusal("C:\\a", "\\\\srv\\share\\b")).toBeNull();
    });
});

describe("listProjectIdsUnderPrefix", () => {
    test("a project with an item or a download folder under the prefix comes one time, in the order of the ids", () => {
        const both = newProjectId("both");
        const items = newProjectId("items");
        const folder = newProjectId("folder");
        const beside = newProjectId("beside");
        add(both, "/a/b/x");
        add(items, "/a/b/y");
        add(beside, "/a/bc/n");
        setDownloadDir(both, "/a/b/downloads")._unsafeUnwrap();
        setDownloadDir(folder, "/a/b")._unsafeUnwrap();
        setDownloadDir(beside, "/a/b0")._unsafeUnwrap();

        expect(listProjectIdsUnderPrefix("/a/b")._unsafeUnwrap()).toEqual([both, items, folder].sort());
    });
});

describe("countItemsUnder", () => {
    test("a prefix counts its own path and each live path under it, and no sibling that only starts with it", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const { ids } = add(p1, "/a/b", "/a/b/x", "/a/b/y/z", "/a/bc/n", "/a/b0/n");
        add(p2, "/a/b/x");
        removeItem(p1, ids[2] ?? "", 5)._unsafeUnwrap();

        expect(countItemsUnder("/a/b")._unsafeUnwrap()).toBe(3);
        expect(countItemsUnder("/a/b/y")._unsafeUnwrap()).toBe(0);
        expect(countItemsUnder("/nothing")._unsafeUnwrap()).toBe(0);
    });

    test("a win32 prefix counts with its separator and its bound", () => {
        const p1 = newProjectId("P1");
        add(p1, "C:\\a\\b\\x", "C:\\a\\b\\y\\z", "C:\\a\\bc\\n", "C:\\a\\b]n", "C:\\a\\b!n");

        expect(countItemsUnder("C:\\a\\b")._unsafeUnwrap()).toBe(2);
    });

    test("a prefix in neither form counts 0", () => {
        add(newProjectId("P1"), "/a/b");

        expect(countItemsUnder("a/b")._unsafeUnwrap()).toBe(0);
    });

    test("the count enumerates the sources and reads a range of uq_source_items_path in each, with no scan of the items", () => {
        add(newProjectId("P1"), "/a/b");
        const plan = planOf(COUNT_ITEMS_UNDER_SQL, { $prefix: "/a/b", $sep: "/", $bound: "0" });

        expect(plan.some(seeksSourcePathRange)).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN i") || detail.startsWith("SCAN source_items"))).toBe(false);
    });
});
