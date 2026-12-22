import { beforeEach, describe, expect, test } from "bun:test";

import { randomUUIDv7 } from "bun";
import type { Database } from "bun:sqlite";

import { freshDb } from "../../test_support/db.ts";
import { asStr256 } from "../../lib/types.ts";
import {
    addItems,
    createProject,
    GRANT_PROJECT_COPY_SQL,
    HAND_OVER_MERGED_SQL,
    insertAnchor,
    PROBE_STANDING_SQL,
    relocateAnchors,
    removeItem,
    setCopyAnswer,
    setDownloadDir,
    setStandingItem,
    type StandingItem,
} from "../primary_mutation.ts";
import { getLiveItem, getProjectDownloads, listItems } from "../primary_query.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

function newProjectId(name: string): string {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
}

function ref(path: string, isDir = true): { id: string; path: string; isDir: boolean } {
    return { id: randomUUIDv7(), path, isDir };
}

function add(projectId: string, path: string, opts: { isDir?: boolean; copy?: boolean } = {}): string {
    const outcome = addItems(projectId, [ref(path, opts.isDir ?? true)], randomUUIDv7(), new Set(opts.copy ? [path] : []))._unsafeUnwrap();
    return outcome.items[0]?.id ?? "";
}

function stand(projectId: string, path: string): StandingItem {
    return setStandingItem(projectId, ref(path), randomUUIDv7())._unsafeUnwrap();
}

type Row = { id: string; path: string; entry: string; standing: number; copy_allowed: number; gone: number };

/** The items of every source, by path, with the live item first. */
function rows(): Row[] {
    return conn
        .query<Row, []>(
            "SELECT id, path, entry, standing, copy_allowed, removed_at IS NOT NULL AS gone FROM source_items ORDER BY path, removed_at IS NOT NULL",
        )
        .all();
}

function liveAt(path: string): Row | undefined {
    return rows().find((row) => row.path === path && row.gone === 0);
}

describe("setStandingItem", () => {
    test("with no standing item and no item at the path, it makes the source and a standing item with no consent", () => {
        const p1 = newProjectId("P1");

        const made = stand(p1, "/data/trial");

        expect(made.changed).toBe(true);
        expect(rows()).toEqual([{ id: made.itemId, path: "/data/trial", entry: "trial", standing: 1, copy_allowed: 0, gone: 0 }]);
        expect(conn.query("SELECT id, project_id FROM sources").all()).toEqual([{ id: made.sourceId, project_id: p1 }]);
    });

    test("a new standing item takes the entry rules of an add", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/trial");

        stand(p1, "/b/trial");

        const entry = liveAt("/b/trial")?.entry ?? "";
        expect([entry.startsWith("trial-"), entry.length]).toEqual([true, "trial-".length + 8]);
    });

    test("a second call with the same path changes nothing", () => {
        const p1 = newProjectId("P1");
        const first = stand(p1, "/data/trial");
        conn.run("UPDATE source_items SET updated_at = 1");

        expect(stand(p1, "/data/trial")).toEqual({ ...first, changed: false });
        expect(conn.query("SELECT updated_at FROM source_items").all()).toEqual([{ updated_at: 1 }]);
    });

    test("an item that a person added at the path becomes the standing item, with its entry and its consent", () => {
        const p1 = newProjectId("P1");
        const id = add(p1, "/data/trial", { copy: true });

        const made = stand(p1, "/data/trial");

        expect(made).toMatchObject({ itemId: id, changed: true });
        expect(rows()).toEqual([{ id, path: "/data/trial", entry: "trial", standing: 1, copy_allowed: 1, gone: 0 }]);
    });

    test("when a different live item has the new path, it becomes the standing item and the old one a tombstone", () => {
        const p1 = newProjectId("P1");
        const old = stand(p1, "/data/trial");
        const other = add(p1, "/archive/trial");

        const made = stand(p1, "/archive/trial");

        expect(made).toMatchObject({ itemId: other, changed: true });
        expect(rows().map((row) => [row.id, row.standing, row.gone])).toEqual([
            [other, 1, 0],
            [old.itemId, 1, 1],
        ]);
    });

    test("a moved folder keeps the id, the entry, and the consent", () => {
        const p1 = newProjectId("P1");
        const first = stand(p1, "/data/trial");
        conn.run("UPDATE source_items SET copy_allowed = 1");

        const made = stand(p1, "/archive/trial-v2");

        expect(made).toEqual({ ...first, changed: true });
        expect(rows()).toEqual([{ id: first.itemId, path: "/archive/trial-v2", entry: "trial", standing: 1, copy_allowed: 1, gone: 0 }]);
    });

    test("after a yes, a new, a moved, and a taken-over standing item have the consent", () => {
        const made = newProjectId("made");
        setCopyAnswer(made, true)._unsafeUnwrap();
        stand(made, "/m/new");
        expect(liveAt("/m/new")?.copy_allowed).toBe(1);

        conn.run("UPDATE source_items SET copy_allowed = 0");
        stand(made, "/m/moved");
        expect(liveAt("/m/moved")?.copy_allowed).toBe(1);

        add(made, "/m/added");
        stand(made, "/m/added");
        expect(liveAt("/m/added")?.copy_allowed).toBe(1);
    });

    test("a file item whose path is now the folder keeps no consent that the person gave for the file", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data/trial", { isDir: false, copy: true });

        stand(p1, "/data/trial");

        expect(liveAt("/data/trial")?.copy_allowed).toBe(0);
    });

    test("a project row that is gone is a foreign-key violation, and nothing is written", () => {
        const failed = setStandingItem(newProjectId("P1") + "-gone", ref("/data/trial"), randomUUIDv7());

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        expect(rows()).toEqual([]);
    });
});

describe("the standing item in the reads and the remove", () => {
    test("removeItem refuses the standing item and removes each other item", () => {
        const p1 = newProjectId("P1");
        const standing = stand(p1, "/data/trial");
        const other = add(p1, "/data/raw");

        expect(removeItem(p1, standing.itemId, 100)._unsafeUnwrap()).toBeNull();
        expect(removeItem(p1, other, 100)._unsafeUnwrap()).toMatchObject({ id: other });
        expect(liveAt("/data/trial")).toBeDefined();
    });

    test("the live item and the item page say which item is standing", () => {
        const p1 = newProjectId("P1");
        const standing = stand(p1, "/data/trial");
        const other = add(p1, "/data/raw");

        expect(getLiveItem(p1, standing.itemId)._unsafeUnwrap()?.standing).toBe(true);
        expect(getLiveItem(p1, other)._unsafeUnwrap()?.standing).toBe(false);
        expect(
            listItems(p1, { limit: 10, offset: 0 })
                ._unsafeUnwrap()
                .items.map(({ item }) => [item.path, item.standing]),
        ).toEqual([
            ["/data/raw", false],
            ["/data/trial", true],
        ]);
    });
});

describe("relocateAnchors with a standing item", () => {
    test("a standing item that keeps its row stays standing", () => {
        const p1 = newProjectId("P1");
        const made = stand(p1, "/data/trial");

        relocateAnchors([], "/data", "/archive")._unsafeUnwrap();

        expect(liveAt("/archive/trial")).toMatchObject({ id: made.itemId, standing: 1 });
    });

    test("a standing item that gets a new row stays standing and keeps its consent", () => {
        const p1 = newProjectId("P1");
        const made = stand(p1, "/data/trial");
        conn.run("UPDATE source_items SET copy_allowed = 1");

        relocateAnchors([], "/data/trial", "/data/trial-v2")._unsafeUnwrap();

        const moved = liveAt("/data/trial-v2");
        expect(moved?.id).not.toBe(made.itemId);
        expect(moved).toMatchObject({ entry: "trial-v2", standing: 1, copy_allowed: 1 });
        expect(liveAt("/data/trial")).toBeUndefined();
    });

    test("a standing item that merges into a live item makes that item standing, with the consent of a yes", () => {
        const yes = newProjectId("yes");
        const no = newProjectId("no");
        for (const projectId of [yes, no]) {
            stand(projectId, "/data/trial");
            add(projectId, "/archive/trial");
        }
        setCopyAnswer(yes, true)._unsafeUnwrap();
        conn.run("UPDATE source_items SET copy_allowed = 0");

        const outcome = relocateAnchors([], "/data", "/archive")._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "relocated", items: 0 });
        const live = conn
            .query<{ project_id: string; standing: number; copy_allowed: number; path: string }, []>(
                `SELECT s.project_id, i.path, i.standing, i.copy_allowed FROM source_items i JOIN sources s ON s.id = i.source_id
                 WHERE i.removed_at IS NULL ORDER BY s.project_id`,
            )
            .all();
        expect(live).toEqual([
            { project_id: yes, path: "/archive/trial", standing: 1, copy_allowed: 1 },
            { project_id: no, path: "/archive/trial", standing: 1, copy_allowed: 0 },
        ]);
    });
});

describe("relocateAnchors with a download folder", () => {
    test("a download folder item that merges into a live item gives that item the consent of a yes, and no other merged item does", () => {
        const yes = newProjectId("yes");
        const no = newProjectId("no");
        for (const projectId of [yes, no]) {
            add(projectId, "/data/refs");
            add(projectId, "/archive/refs");
            setDownloadDir(projectId, "/data/refs")._unsafeUnwrap();
        }
        add(yes, "/data/other");
        add(yes, "/archive/other");
        setCopyAnswer(yes, true)._unsafeUnwrap();
        setCopyAnswer(no, false)._unsafeUnwrap();
        conn.run("UPDATE source_items SET copy_allowed = 0");

        relocateAnchors([], "/data", "/archive")._unsafeUnwrap();

        const live = conn
            .query<{ project: string; path: string; standing: number; copy_allowed: number }, []>(
                `SELECT p.name AS project, i.path, i.standing, i.copy_allowed
                 FROM source_items i JOIN sources s ON s.id = i.source_id JOIN projects p ON p.id = s.project_id
                 WHERE i.removed_at IS NULL ORDER BY p.name, i.path`,
            )
            .all();
        expect(live).toEqual([
            { project: "no", path: "/archive/refs", standing: 0, copy_allowed: 0 },
            { project: "yes", path: "/archive/other", standing: 0, copy_allowed: 0 },
            { project: "yes", path: "/archive/refs", standing: 0, copy_allowed: 1 },
        ]);
    });

    test("a folder at or below the prefix moves with it, and a folder beside it stays", () => {
        const at = newProjectId("at");
        const below = newProjectId("below");
        const beside = newProjectId("beside");
        const unset = newProjectId("unset");
        setDownloadDir(at, "/a/b")._unsafeUnwrap();
        setDownloadDir(below, "/a/b/downloads")._unsafeUnwrap();
        setDownloadDir(beside, "/a/bc")._unsafeUnwrap();

        relocateAnchors([], "/a/b", "/x")._unsafeUnwrap();

        expect([at, below, beside, unset].map((id) => getProjectDownloads(id)._unsafeUnwrap()?.downloadDir)).toEqual(["/x", "/x/downloads", "/a/bc", null]);
    });
});

describe("the download settings", () => {
    test("a new project has no folder and no answer, a set reads back, and a project that is gone gives null and 0", () => {
        const p1 = newProjectId("P1");
        expect(getProjectDownloads(p1)._unsafeUnwrap()).toEqual({ downloadDir: null, copyAnswer: null, homeAnchorId: null });

        insertAnchor({ id: "anc", createdAt: 1, updatedAt: 1, cachedPath: "/data/trial", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        conn.run("UPDATE projects SET anchor_id = 'anc'");
        expect(setDownloadDir(p1, "/data/refs")._unsafeUnwrap()).toBe(1);
        expect(setCopyAnswer(p1, false)._unsafeUnwrap()).toBe(1);

        expect(getProjectDownloads(p1)._unsafeUnwrap()).toEqual({ downloadDir: "/data/refs", copyAnswer: false, homeAnchorId: "anc" });
        expect(getProjectDownloads("gone")._unsafeUnwrap()).toBeNull();
        expect(setDownloadDir("gone", "/x")._unsafeUnwrap()).toBe(0);
        expect(setCopyAnswer("gone", true)._unsafeUnwrap()).toBe(0);
    });

    test("an empty download folder is refused", () => {
        const p1 = newProjectId("P1");

        expect(setDownloadDir(p1, "")._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check" });
    });

    test("a yes gives the consent to the standing item and to the item of the download folder, and to no other item", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        stand(p1, "/data/trial");
        add(p1, "/disk/refs");
        add(p1, "/disk/other");
        add(p2, "/disk/refs");
        setDownloadDir(p1, "/disk/refs")._unsafeUnwrap();

        setCopyAnswer(p1, true)._unsafeUnwrap();

        expect(
            rows()
                .filter((row) => row.copy_allowed === 1)
                .map((row) => row.path),
        ).toEqual(["/data/trial", "/disk/refs"]);
        expect(getProjectDownloads(p1)._unsafeUnwrap()?.copyAnswer).toBe(true);
    });

    test("a no gives no consent and takes none back", () => {
        const p1 = newProjectId("P1");
        stand(p1, "/data/trial");
        add(p1, "/data/raw", { copy: true });

        add(p1, "/disk");
        setDownloadDir(p1, "/disk/refs")._unsafeUnwrap();

        setCopyAnswer(p1, false)._unsafeUnwrap();

        expect(liveAt("/data/trial")?.copy_allowed).toBe(0);
        expect(liveAt("/data/raw")?.copy_allowed).toBe(1);
        expect(liveAt("/disk")?.copy_allowed).toBe(0);
    });

    test("a yes gives the consent to an item above the download folder", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data");
        setDownloadDir(p1, "/data/refs")._unsafeUnwrap();

        setCopyAnswer(p1, true)._unsafeUnwrap();

        expect(liveAt("/data")?.copy_allowed).toBe(1);
    });

    test("a download folder below an item gives that item the consent of an earlier yes", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data");
        setCopyAnswer(p1, true)._unsafeUnwrap();

        setDownloadDir(p1, "/data/refs")._unsafeUnwrap();

        expect(liveAt("/data")?.copy_allowed).toBe(1);
    });

    test("of the items around the download folder, only the nearest one that holds it gets the consent", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        for (const path of ["/disk", "/disk/lab", "/disk/lab2", "/disk/lab/refs/hg38"]) add(p1, path);
        add(p2, "/disk/lab/refs");
        setDownloadDir(p1, "/disk/lab/refs")._unsafeUnwrap();

        setCopyAnswer(p1, true)._unsafeUnwrap();

        expect(
            rows()
                .filter((row) => row.copy_allowed === 1)
                .map((row) => row.path),
        ).toEqual(["/disk/lab"]);
    });

    test("a download folder that is an item already gets the consent of an earlier yes", () => {
        const p1 = newProjectId("P1");
        add(p1, "/disk/refs");
        setCopyAnswer(p1, true)._unsafeUnwrap();
        expect(liveAt("/disk/refs")?.copy_allowed).toBe(0);

        setDownloadDir(p1, "/disk/refs")._unsafeUnwrap();

        expect(liveAt("/disk/refs")?.copy_allowed).toBe(1);
    });
});

describe("the plans of the standing item", () => {
    function planOf(sql: string, ...params: (string | number)[]): string[] {
        return conn
            .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...params)
            .map((row) => row.detail);
    }

    test.each([
        ["the probe", PROBE_STANDING_SQL, ["p1", "/data/trial"]],
        ["the grant", GRANT_PROJECT_COPY_SQL, ["p1", '["/data/trial"]', 1]],
    ])("%s reads the standing index and the path index, and scans no table", (_name, sql, params) => {
        const plan = planOf(sql, ...params);

        expect(plan.some((detail) => detail.includes("uq_source_items_standing (source_id=?)"))).toBe(true);
        expect(plan.some((detail) => detail.includes("uq_source_items_path (source_id=? AND path=?)"))).toBe(true);
        // `held` is the one item that the grant derives from the candidates in `j`, thus neither scan reads a table.
        expect(plan.filter((detail) => detail.startsWith("SCAN") && detail !== "SCAN held" && !detail.startsWith("SCAN j VIRTUAL TABLE"))).toEqual([]);
    });

    test("the hand-over reads the path index, and scans only its list of ids", () => {
        const plan = planOf(HAND_OVER_MERGED_SQL, 1, "[]");

        expect(plan.some((detail) => detail.includes("uq_source_items_path (source_id=? AND path=?)"))).toBe(true);
        // `h` holds the rows that the statement derives from the list, thus its scan is a scan of the list.
        expect(plan.filter((detail) => detail.startsWith("SCAN") && detail !== "SCAN h" && !detail.startsWith("SCAN j VIRTUAL TABLE"))).toEqual([]);
    });
});
