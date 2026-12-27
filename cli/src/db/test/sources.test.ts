import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { randomUUIDv7 } from "bun";
import { SQLiteError, type Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { freshDb } from "../../test_support/db.ts";
import { z } from "zod";
import { parsedJson } from "../../test_support/json.ts";
import { entryKey } from "../../lib/source_entry.ts";
import { asStr256 } from "../../lib/types.ts";
import type { ItemPassOutcome, SourceStateWrite } from "../primary_mutation.ts";
import {
    addItems,
    ITEM_STATE_CHUNK,
    PROBE_ITEMS_SQL,
    clearProfilePending,
    createProject,
    deleteProject,
    deleteTombstones,
    markProfilePending,
    markRecordsNotWhole,
    markSourceBlocked,
    removeItem,
    UPSERT_SOURCE_STATE_SQL,
    writeArrivedFiles,
    writeSourceState,
} from "../primary_mutation.ts";
import {
    getItemOfRecordPath,
    getItemOverPath,
    getLiveItem,
    getProjectSource,
    getSource,
    getSourceReport,
    getSourceState,
    GET_VIEW_SOURCE_SQL,
    getViewSource,
    LIST_ITEMS_OF_RECORD_PATHS_SQL,
    ITEM_OVER_PATH_SQL,
    ITEM_PAGE_MAX,
    listItems,
    listItemsOfRecordPaths,
    listItemsOfSource,
    listLiveItemIds,
    listLiveItemPaths,
    listUncopiedItemPaths,
    listSourceIds,
    listTombstones,
    listTombstonesOfAllSources,
    listViewSources,
    LIST_ALL_TOMBSTONES_AFTER_SQL,
    LIST_ALL_TOMBSTONES_FIRST_SQL,
    LIST_ITEMS_SQL,
    LIST_LIVE_ITEM_IDS_SQL,
    LIST_LIVE_ITEM_PATHS_SQL,
    LIVE_ITEM_SQL,
    LIST_TOMBSTONES_SQL,
    LIST_UNCOPIED_ITEM_PATHS_SQL,
    LIST_VIEW_SOURCES_SQL,
    LIST_WALK_ITEMS_SQL,
    TOMBSTONES_FROM_START,
    type AllTombstonesCursor,
    type SourceTombstone,
    type TombstoneCursor,
    type ViewSource,
} from "../primary_query.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

function newProjectId(name: string): string {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
}

function ref(path: string, isDir = false): { id: string; path: string; isDir: boolean } {
    return { id: randomUUIDv7(), path, isDir };
}

/** Adds the paths as files to the project, with a source id that the call mints, and gives the outcome. */
function add(projectId: string, ...paths: string[]): { sourceId: string | null; items: { id: string; path: string; entry: string; isDir: boolean }[] } {
    return addItems(
        projectId,
        paths.map((path) => ref(path)),
        randomUUIDv7(),
        new Set(),
    )._unsafeUnwrap();
}

/** The entries of the add, by path. */
function entriesOf(outcome: ReturnType<typeof add>): Record<string, string> {
    return Object.fromEntries(outcome.items.map((item) => [item.path, item.entry]));
}

function count(sql: string): number {
    return conn.query<{ n: number }, []>(sql).get()?.n ?? -1;
}

/** The stored consent of the live item at `path`: 0 or 1, or `null` when no live item has the path. */
function consentAt(path: string): number | null {
    return (
        conn.query<{ copy_allowed: number }, [string]>("SELECT copy_allowed FROM source_items WHERE path = ? AND removed_at IS NULL").get(path)?.copy_allowed ??
        null
    );
}

/** The code and the message of the SQLite error that `fn` throws, or `null` when it throws none. */
function sqliteError(fn: () => unknown): { code: string | undefined; message: string } | null {
    try {
        fn();
        return null;
    } catch (cause) {
        if (cause instanceof SQLiteError) return { code: cause.code, message: cause.message };
        throw cause;
    }
}

function planOf(sql: string, ...params: (string | number)[]): string[] {
    return conn
        .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => row.detail);
}

/** The last write of a pass. By default it proves no item, thus it matters only to a source with a live item. */
function stateWrite(over: Partial<SourceStateWrite> = {}): SourceStateWrite {
    return { stagedBytes: 1, provenItems: 0, changesBefore: 0, unprovenPlaces: null, reportJson: "{}", items: [], ...over };
}

/** A source row for the tests that write the tables directly. */
function sourceRow(projectId: string, id = `s-${projectId}`): string {
    conn.query("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES (?, 1, 1, 'local', ?)").run(id, projectId);
    return id;
}

type ItemInsert = { id?: string; path: string; entry: string; key?: string; isDir?: number; removedAt?: number | null; createdAt?: number };

/** Inserts an item row directly: the key is the fold of the entry unless the test gives one. */
function itemRow(sourceId: string, item: ItemInsert): string {
    const id = item.id ?? `i-${sourceId}-${item.path}-${item.removedAt ?? "live"}`;
    conn.query(
        "INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, removed_at, source_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
        id,
        item.createdAt ?? 1,
        item.createdAt ?? 1,
        item.path,
        item.entry,
        item.key ?? entryKey(item.entry),
        item.isDir ?? 0,
        item.removedAt ?? null,
        sourceId,
    );
    return id;
}

function outcome(itemId: string, overrides: Partial<ItemPassOutcome> = {}): ItemPassOutcome {
    return {
        itemId,
        state: "staged",
        rule: null,
        reason: null,
        stagedFiles: 3,
        stagedBytes: 90,
        skippedFiles: 1,
        refusedFiles: 0,
        uncopiedFiles: 0,
        ...overrides,
    };
}

describe("the schema of the sources and their items", () => {
    test("a source needs its project, and a project has one source of each kind", () => {
        const p1 = newProjectId("P1");

        expect(sqliteError(() => sourceRow("p9", "s9"))?.code).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
        sourceRow(p1, "s1");
        expect(sqliteError(() => sourceRow(p1, "s2"))?.code).toBe("SQLITE_CONSTRAINT_UNIQUE");
        expect(
            sqliteError(() => conn.run(`INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s3', 1, 1, 'other', '${p1}')`)),
        ).toBeNull();
        expect(sqliteError(() => conn.run(`INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s4', 1, 1, '', '${p1}')`))?.code).toBe(
            "SQLITE_CONSTRAINT_CHECK",
        );
        expect(sqliteError(() => sourceRow(newProjectId("P2"), "project"))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
    });

    test("a null id is refused for a source and for an item", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);

        expect(
            sqliteError(() => conn.run(`INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES (NULL, 1, 1, 'local', '${p1}')`))?.code,
        ).toBe("SQLITE_CONSTRAINT_NOTNULL");
        expect(
            sqliteError(() =>
                conn.run(
                    `INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, source_id) VALUES (NULL, 1, 1, '/a/x', 'x', 'x/', 0, '${s1}')`,
                ),
            )?.code,
        ).toBe("SQLITE_CONSTRAINT_NOTNULL");
    });

    test("two items at one path in one source are refused, and two sources hold one path", () => {
        const s1 = sourceRow(newProjectId("P1"));
        const s2 = sourceRow(newProjectId("P2"));
        itemRow(s1, { path: "/data/counts", entry: "counts" });

        expect(sqliteError(() => itemRow(s1, { id: "dup", path: "/data/counts", entry: "other" }))?.code).toBe("SQLITE_CONSTRAINT_UNIQUE");
        expect(sqliteError(() => itemRow(s2, { path: "/data/counts", entry: "counts" }))).toBeNull();
    });

    test("a path that is not canonical, a root, or a relative path is refused", () => {
        const s1 = sourceRow(newProjectId("P1"));
        const refused = ["/data/trial/", "//a", "/a/./b", "/a/../b", "/a/.", "/a/..", "/a//b", "/", "a/b", "counts", ""];
        for (const [i, path] of refused.entries()) {
            expect(sqliteError(() => itemRow(s1, { id: `r${i}`, path, entry: `e${i}` }))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        }
        for (const [i, path] of ["/a", "/a/.env", "/a/..b", "/a/.../b", "/a\\b", "/.inflexa-relocate-019b/y"].entries()) {
            expect(sqliteError(() => itemRow(s1, { id: `ok${i}`, path, entry: `ok${i}` }))).toBeNull();
        }
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(6);
    });

    test("a canonical win32 path is accepted, and a win32 path that is not canonical, a root, or a device path is refused", () => {
        const s1 = sourceRow(newProjectId("P1"));
        for (const [i, path] of [
            "C:\\data\\counts",
            "D:\\x",
            "\\\\srv\\share\\trial",
            "C:\\.inflexa-relocate-019b\\y",
            "\\\\srv\\share\\.inflexa-relocate-019b\\y",
        ].entries()) {
            expect(sqliteError(() => itemRow(s1, { id: `ok${i}`, path, entry: `ok${i}` }))).toBeNull();
        }
        const refused = [
            "c:\\data",
            "C:\\data\\",
            "C:\\data/counts",
            "C:\\data\\..\\x",
            "C:\\data\\.",
            "\\\\?\\C:\\data",
            "\\\\.\\C:\\data",
            "C:\\data\\\\x",
            "\\\\srv\\\\share\\x",
            "\\\\srv\\share\\",
            "C:x",
            "C:\\",
            "\\\\srv\\share",
        ];
        for (const [i, path] of refused.entries()) {
            expect(sqliteError(() => itemRow(s1, { id: `r${i}`, path, entry: `e${i}` }))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        }
    });

    test("an entry that is not a relative path is refused, and .env and a/b pass", () => {
        const s1 = sourceRow(newProjectId("P1"));
        for (const [i, entry] of ["", "/a", "a/", "a//b", "./a", "a/..", "..", ".", "a/./b"].entries()) {
            expect(sqliteError(() => itemRow(s1, { id: `r${i}`, path: `/p${i}`, entry, key: `${entry}/` }))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        }
        for (const [i, entry] of [".env", "a/b", "...", "a/..b"].entries()) {
            expect(sqliteError(() => itemRow(s1, { id: `ok${i}`, path: `/q${i}`, entry }))).toBeNull();
        }
    });

    test("a key that does not match its entry is refused", () => {
        const s1 = sourceRow(newProjectId("P1"));

        expect(sqliteError(() => itemRow(s1, { id: "k1", path: "/a/b", entry: "a/b", key: "a/" }))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(sqliteError(() => itemRow(s1, { id: "k2", path: "/a/c", entry: "a/b", key: "a/b" }))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(sqliteError(() => itemRow(s1, { id: "k3", path: "/a/d", entry: "d", key: "/" }))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
    });

    test("two entries with one fold are refused", () => {
        const s1 = sourceRow(newProjectId("P1"));
        itemRow(s1, { path: "/a/Data", entry: "Data" });

        expect(sqliteError(() => itemRow(s1, { id: "dup", path: "/b/data", entry: "data" }))).toEqual({
            code: "SQLITE_CONSTRAINT_TRIGGER",
            message: "source_items.entry overlaps an entry of its source",
        });
    });

    test("an entry never lands inside another entry, and an entry above one is refused", () => {
        const s1 = sourceRow(newProjectId("P1"));
        itemRow(s1, { path: "/a/y/counts.csv", entry: "y/counts.csv" });
        const overlap = { code: "SQLITE_CONSTRAINT_TRIGGER", message: "source_items.entry overlaps an entry of its source" };

        expect(sqliteError(() => itemRow(s1, { id: "above", path: "/b/y", entry: "y" }))).toEqual(overlap);
        expect(sqliteError(() => itemRow(s1, { id: "below", path: "/b/z", entry: "y/counts.csv/x" }))).toEqual(overlap);
        expect(sqliteError(() => itemRow(s1, { id: "sibling", path: "/b/s", entry: "y.csv" }))).toBeNull();
    });

    test("a name with a pattern character is only a character", () => {
        const s1 = sourceRow(newProjectId("P1"));
        itemRow(s1, { path: "/a/a%", entry: "a%" });
        itemRow(s1, { path: "/a/b_", entry: "b_" });
        itemRow(s1, { path: "/a/c*", entry: "c*" });

        expect(sqliteError(() => itemRow(s1, { id: "ab", path: "/b/ab", entry: "ab" }))).toBeNull();
        expect(sqliteError(() => itemRow(s1, { id: "bx", path: "/b/bx", entry: "bx" }))).toBeNull();
        expect(sqliteError(() => itemRow(s1, { id: "cc", path: "/b/cc", entry: "cc" }))).toBeNull();
    });

    test("the entry of a tombstone stays taken, and a new item of its path needs a new entry", () => {
        const s1 = sourceRow(newProjectId("P1"));
        itemRow(s1, { id: "tomb", path: "/a/x", entry: "x", removedAt: 5 });

        expect(sqliteError(() => itemRow(s1, { id: "same", path: "/a/x", entry: "x" }))?.code).toBe("SQLITE_CONSTRAINT_TRIGGER");
        expect(sqliteError(() => itemRow(s1, { id: "new", path: "/a/x", entry: "a/x" }))).toBeNull();
        expect(count("SELECT COUNT(*) AS n FROM source_items WHERE id = 'tomb'")).toBe(1);
    });

    test("a tombstone insert obeys the exclusion", () => {
        const s1 = sourceRow(newProjectId("P1"));
        itemRow(s1, { path: "/a/x", entry: "x" });

        expect(sqliteError(() => itemRow(s1, { id: "t", path: "/b/y", entry: "x/y", removedAt: 5 }))).toEqual({
            code: "SQLITE_CONSTRAINT_TRIGGER",
            message: "source_items.entry overlaps an entry of its source",
        });
    });

    test("a tombstone never becomes live again, and its time never changes", () => {
        const s1 = sourceRow(newProjectId("P1"));
        const tomb = itemRow(s1, { id: "tomb", path: "/a/x", entry: "x", removedAt: 5 });

        for (const value of ["NULL", "9"]) {
            expect(sqliteError(() => conn.run(`UPDATE source_items SET removed_at = ${value} WHERE id = '${tomb}'`))).toEqual({
                code: "SQLITE_CONSTRAINT_TRIGGER",
                message: "source_items.removed_at never changes again",
            });
        }
    });

    test("an entry never changes, nor does its key or its source", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const s2 = sourceRow(newProjectId("P2"));
        const item = itemRow(s1, { path: "/a/x", entry: "x" });

        for (const set of ["entry_key = 'y/'", "entry = 'y'", `source_id = '${s2}'`]) {
            expect(sqliteError(() => conn.run(`UPDATE source_items SET ${set} WHERE id = '${item}'`))).toEqual({
                code: "SQLITE_CONSTRAINT_TRIGGER",
                message: "source_items.entry never changes",
            });
        }
        expect(sqliteError(() => conn.run(`UPDATE source_items SET path = '/a/moved', updated_at = 2 WHERE id = '${item}'`))).toBeNull();
    });

    test("the kind of an item is 0 or 1", () => {
        const s1 = sourceRow(newProjectId("P1"));

        expect(sqliteError(() => itemRow(s1, { path: "/a/x", entry: "x", isDir: 2 }))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
    });

    test("the walk order is the order of the record keys: a folder sorts with its slash", () => {
        const s1 = sourceRow(newProjectId("P1"));
        itemRow(s1, { path: "/a/data", entry: "data", isDir: 1 });
        itemRow(s1, { path: "/a/data.csv", entry: "data.csv" });
        itemRow(s1, { path: "/a/Z", entry: "Z" });

        const order = listItemsOfSource(s1, "", 10)
            ._unsafeUnwrap()
            .map((item) => item.entry);

        expect(order).toEqual(["Z", "data.csv", "data"]);
    });

    test("a refused item has its rule, an unreachable item has its reason, and no other state has either", () => {
        const s1 = sourceRow(newProjectId("P1"));
        const item = itemRow(s1, { path: "/a/x", entry: "x" });
        const insert = (state: string, rule: string | null, reason: string | null, id = item): void => {
            conn.query(
                "INSERT INTO source_item_states (state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files, item_id) VALUES (?, ?, ?, 0, 0, 0, 0, ?)",
            ).run(state, rule, reason, id);
        };

        for (const [state, rule, reason] of [
            ["refused", null, null],
            ["staged", "dot_segment", null],
            ["unreachable", null, null],
            ["staged", null, "absent"],
            ["refused", "", null],
            ["other", null, null],
        ] as const) {
            expect(sqliteError(() => insert(state, rule, reason))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        }
        expect(sqliteError(() => insert("refused", "dot_segment", null))).toBeNull();
    });

    test("one state for each source, a report needs the state, and a report is JSON", () => {
        const s1 = sourceRow(newProjectId("P1"));

        expect(sqliteError(() => conn.run(`INSERT INTO source_reports (report, source_id) VALUES ('{}', '${s1}')`))?.code).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
        conn.run(`INSERT INTO source_states (source_id) VALUES ('${s1}')`);
        expect(sqliteError(() => conn.run(`INSERT INTO source_states (source_id) VALUES ('${s1}')`))?.code).toBe("SQLITE_CONSTRAINT_PRIMARYKEY");
        expect(sqliteError(() => conn.run(`INSERT INTO source_reports (report, source_id) VALUES ('{counts', '${s1}')`))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(sqliteError(() => conn.run(`INSERT INTO source_reports (report, source_id) VALUES (NULL, '${s1}')`))?.code).toBe("SQLITE_CONSTRAINT_NOTNULL");
        expect(sqliteError(() => conn.run(`INSERT INTO source_reports (report, source_id) VALUES ('{}', '${s1}')`))).toBeNull();
    });

    test("a state is not blocked by default, and the block is 0 or 1", () => {
        const s1 = sourceRow(newProjectId("P1"));
        conn.run(`INSERT INTO source_states (source_id) VALUES ('${s1}')`);

        expect(conn.query("SELECT blocked FROM source_states").all()).toEqual([{ blocked: 0 }]);
        expect(sqliteError(() => conn.run("UPDATE source_states SET blocked = 2"))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(sqliteError(() => conn.run("UPDATE source_states SET blocked = NULL"))?.code).toBe("SQLITE_CONSTRAINT_NOTNULL");
        expect(sqliteError(() => conn.run("UPDATE source_states SET blocked = 1"))).toBeNull();
    });

    test("a state has records that are not whole by default, and the flag is 0 or 1", () => {
        const s1 = sourceRow(newProjectId("P1"));
        conn.run(`INSERT INTO source_states (source_id) VALUES ('${s1}')`);

        expect(conn.query("SELECT records_whole, record_changes FROM source_states").all()).toEqual([{ records_whole: 0, record_changes: 0 }]);
        expect(sqliteError(() => conn.run("UPDATE source_states SET records_whole = 2"))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(sqliteError(() => conn.run("UPDATE source_states SET records_whole = NULL"))?.code).toBe("SQLITE_CONSTRAINT_NOTNULL");
        expect(sqliteError(() => conn.run("UPDATE source_states SET records_whole = 1"))).toBeNull();
    });

    test("the counter of the changes is an integer of 0 or more, and the unproven places are a JSON array or NULL", () => {
        const s1 = sourceRow(newProjectId("P1"));
        conn.run(`INSERT INTO source_states (source_id) VALUES ('${s1}')`);
        conn.run(`INSERT INTO source_reports (report, source_id) VALUES ('{}', '${s1}')`);

        for (const bad of ["-1", "1.5", "'soon'"]) {
            expect(sqliteError(() => conn.run(`UPDATE source_states SET record_changes = ${bad}`))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        }
        for (const bad of ["'soon'", "'{}'", "'1'"]) {
            expect(sqliteError(() => conn.run(`UPDATE source_reports SET unproven_places = ${bad}`))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        }
        for (const good of [`'["a"]'`, "'[]'", "NULL"]) expect(sqliteError(() => conn.run(`UPDATE source_reports SET unproven_places = ${good}`))).toBeNull();
    });

    test("no table of the sources has a column of a channel", () => {
        for (const table of ["sources", "source_items", "source_item_states", "source_states", "source_reports"]) {
            const columns = conn.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`).all();
            expect(columns.map((c) => c.name)).not.toContain("channel");
        }
    });

    test("the delete of a project with no analysis deletes its source, items, item states, state, and report", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const item = itemRow(s1, { path: "/a/x", entry: "x" });
        conn.run(
            `INSERT INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, item_id) VALUES ('staged', 1, 1, 0, 0, '${item}')`,
        );
        conn.run(`INSERT INTO source_states (source_id) VALUES ('${s1}')`);
        conn.run(`INSERT INTO source_reports (report, source_id) VALUES ('{}', '${s1}')`);

        conn.run(`DELETE FROM projects WHERE id = '${p1}'`);

        for (const table of ["sources", "source_items", "source_item_states", "source_states", "source_reports"]) {
            expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
        }
    });
});

/** The 8 hex characters of the SHA-256 of a folder key, computed here apart from the code under test. */
function hash8(folderKey: string): string {
    return createHash("sha256").update(folderKey).digest("hex").slice(0, 8);
}

/** The last 12 hex characters of an item id. */
function idHex12(id: string): string {
    return id.replaceAll("-", "").slice(-12);
}

/** The count of statements that `run` prepared, and what it gave. */
function counted<T>(run: () => T): { result: T; statements: number } {
    const query = spyOn(conn, "query");
    try {
        const result = run();
        return { result, statements: query.mock.calls.length };
    } finally {
        query.mockRestore();
    }
}

describe("addItems", () => {
    test("the first add makes the source of the kind local, with the entry of the parent folder and the file", () => {
        const p1 = newProjectId("P1");

        const outcome = add(p1, "/a/x/counts.csv");

        expect(entriesOf(outcome)).toEqual({ "/a/x/counts.csv": "x/counts.csv" });
        expect(conn.query("SELECT kind, project_id FROM sources").all()).toEqual([{ kind: "local", project_id: p1 }]);
        expect(outcome.sourceId).toBe(conn.query<{ id: string }, []>("SELECT id FROM sources").get()?.id ?? "");
        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
    });

    test("a new item stores the consent of its request, and an add with no consent stores 0", () => {
        const p1 = newProjectId("P1");

        addItems(p1, [ref("/a/yes.csv"), ref("/a/dir", true)], randomUUIDv7(), new Set(["/a/yes.csv", "/a/dir"]))._unsafeUnwrap();
        addItems(p1, [ref("/b/no.csv")], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(consentAt("/a/yes.csv")).toBe(1);
        expect(consentAt("/a/dir")).toBe(1);
        expect(consentAt("/b/no.csv")).toBe(0);
    });

    test("an add again of a path with no consent keeps a stored consent", () => {
        const p1 = newProjectId("P1");
        const first = addItems(p1, [ref("/a/x")], randomUUIDv7(), new Set(["/a/x"]))._unsafeUnwrap();

        const second = addItems(p1, [ref("/a/x")], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(consentAt("/a/x")).toBe(1);
        expect(second.items[0]?.id).toBe(first.items[0]?.id);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(1);
    });

    test("an add again of a path with the consent sets it, and keeps the id, the entry, and the created_at", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/x/counts.csv");
        conn.run("UPDATE source_items SET created_at = 1, updated_at = 1");
        expect(consentAt("/a/x/counts.csv")).toBe(0);

        const second = addItems(p1, [ref("/a/x/counts.csv")], randomUUIDv7(), new Set(["/a/x/counts.csv"]))._unsafeUnwrap();

        expect(second.items).toEqual(first.items);
        expect(conn.query("SELECT id, entry, created_at, copy_allowed FROM source_items").all()).toEqual([
            { id: first.items[0]?.id ?? "", entry: "x/counts.csv", created_at: 1, copy_allowed: 1 },
        ]);
        expect(count("SELECT COUNT(*) AS n FROM source_items WHERE updated_at > 1")).toBe(1);
    });

    test("one add gives each known path the greater of its stored consent and the request, and each new path the request", () => {
        const p1 = newProjectId("P1");
        addItems(p1, [ref("/a/consented")], randomUUIDv7(), new Set(["/a/consented"]))._unsafeUnwrap();
        addItems(p1, [ref("/a/plain")], randomUUIDv7(), new Set())._unsafeUnwrap();

        addItems(p1, [ref("/a/consented"), ref("/a/plain"), ref("/a/new")], randomUUIDv7(), new Set())._unsafeUnwrap();
        expect([consentAt("/a/consented"), consentAt("/a/plain"), consentAt("/a/new")]).toEqual([1, 0, 0]);

        addItems(
            p1,
            [ref("/a/consented"), ref("/a/plain"), ref("/a/newer")],
            randomUUIDv7(),
            new Set(["/a/consented", "/a/plain", "/a/newer"]),
        )._unsafeUnwrap();
        expect([consentAt("/a/consented"), consentAt("/a/plain"), consentAt("/a/newer")]).toEqual([1, 1, 1]);
    });

    test("a batch gives the consent to the paths of copyPaths only, and a path of copyPaths that no ref has gives none", () => {
        const p1 = newProjectId("P1");

        addItems(p1, [ref("/a/named.csv"), ref("/a/other.csv")], randomUUIDv7(), new Set(["/a/named.csv", "/a/absent.csv"]))._unsafeUnwrap();

        expect([consentAt("/a/named.csv"), consentAt("/a/other.csv"), consentAt("/a/absent.csv")]).toEqual([1, 0, null]);
    });

    test("a batch over known paths and new paths gives each path its own consent in one statement", () => {
        const p1 = newProjectId("P1");
        addItems(p1, [ref("/a/known-no"), ref("/a/known-yes")], randomUUIDv7(), new Set(["/a/known-yes"]))._unsafeUnwrap();

        addItems(
            p1,
            [ref("/a/known-no"), ref("/a/known-yes"), ref("/a/new-no"), ref("/a/new-yes")],
            randomUUIDv7(),
            new Set(["/a/known-no", "/a/new-yes"]),
        )._unsafeUnwrap();

        expect([consentAt("/a/known-no"), consentAt("/a/known-yes"), consentAt("/a/new-no"), consentAt("/a/new-yes")]).toEqual([1, 1, 0, 1]);
    });

    test("a live item whose kind changes takes the consent of the add, never the stored one", () => {
        const p1 = newProjectId("P1");
        addItems(p1, [ref("/a/file")], randomUUIDv7(), new Set(["/a/file"]))._unsafeUnwrap();
        addItems(p1, [ref("/a/folder", true)], randomUUIDv7(), new Set(["/a/folder"]))._unsafeUnwrap();
        addItems(p1, [ref("/a/plain-file")], randomUUIDv7(), new Set())._unsafeUnwrap();

        addItems(p1, [ref("/a/file", true), ref("/a/folder"), ref("/a/plain-file", true)], randomUUIDv7(), new Set(["/a/plain-file"]))._unsafeUnwrap();

        expect([consentAt("/a/file"), consentAt("/a/folder"), consentAt("/a/plain-file")]).toEqual([0, 0, 1]);
        expect(conn.query("SELECT path, is_dir FROM source_items ORDER BY path").all()).toEqual([
            { path: "/a/file", is_dir: 1 },
            { path: "/a/folder", is_dir: 0 },
            { path: "/a/plain-file", is_dir: 1 },
        ]);
    });

    test("a file item with the consent, added again as a file with no consent, keeps it", () => {
        const p1 = newProjectId("P1");
        addItems(p1, [ref("/a/file")], randomUUIDv7(), new Set(["/a/file"]))._unsafeUnwrap();

        addItems(p1, [ref("/a/file")], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(consentAt("/a/file")).toBe(1);
    });

    test("a path whose item is a tombstone gets a new item with the consent of the request, not the consent of the tombstone", () => {
        const p1 = newProjectId("P1");
        const first = addItems(p1, [ref("/a/x")], randomUUIDv7(), new Set(["/a/x"]))._unsafeUnwrap();
        removeItem(p1, first.items[0]?.id ?? "", 5)._unsafeUnwrap();

        const second = addItems(p1, [ref("/a/x")], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
        expect(consentAt("/a/x")).toBe(0);
        expect(conn.query("SELECT id, removed_at IS NOT NULL AS gone, copy_allowed FROM source_items ORDER BY gone DESC").all()).toEqual([
            { id: first.items[0]?.id ?? "", gone: 1, copy_allowed: 1 },
            { id: second.items[0]?.id ?? "", gone: 0, copy_allowed: 0 },
        ]);

        removeItem(p1, second.items[0]?.id ?? "", 6)._unsafeUnwrap();
        addItems(p1, [ref("/a/x")], randomUUIDv7(), new Set(["/a/x"]))._unsafeUnwrap();
        expect(consentAt("/a/x")).toBe(1);
    });

    test("the table refuses a consent other than 0 and 1", () => {
        const s1 = sourceRow(newProjectId("P1"));
        const id = itemRow(s1, { path: "/a/x", entry: "x" });

        expect(sqliteError(() => conn.query("UPDATE source_items SET copy_allowed = 2 WHERE id = ?").run(id))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(sqliteError(() => conn.query("UPDATE source_items SET copy_allowed = NULL WHERE id = ?").run(id))?.code).toBe("SQLITE_CONSTRAINT_NOTNULL");
    });

    test("an add of no ref makes no source", () => {
        const p1 = newProjectId("P1");

        expect(addItems(p1, [], randomUUIDv7(), new Set())._unsafeUnwrap()).toEqual({ sourceId: null, items: [] });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
    });

    test("a later add keeps the source row and writes the time of the add into its updated_at", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/x/counts.csv");
        conn.run("UPDATE sources SET updated_at = 1");

        const second = add(p1, "/b/y/counts.csv");

        expect(second.sourceId).toBe(first.sourceId);
        expect(entriesOf(second)).toEqual({ "/b/y/counts.csv": "y/counts.csv" });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM sources WHERE updated_at > 1")).toBe(1);
    });

    test("an added folder takes its own name", () => {
        const p1 = newProjectId("P1");

        const outcome = addItems(p1, [ref("/data/raw", true)], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(entriesOf(outcome)).toEqual({ "/data/raw": "raw" });
    });

    test("1000 files of one folder share one folder, in three statements", () => {
        const p1 = newProjectId("P1");
        const names = Array.from({ length: 1000 }, (_, i) => `f${String(i + 1).padStart(4, "0")}.csv`);

        const { result, statements } = counted(() => add(p1, ...names.map((name) => `/data/study/${name}`)));

        expect(result.items.map((item) => item.entry)).toEqual(names.map((name) => `study/${name}`));
        expect(statements).toBe(3);
    });

    test("a file added later to a folder that has a live file joins its folder", () => {
        const p1 = newProjectId("P1");
        add(p1, "/data/study/a.csv");

        expect(entriesOf(add(p1, "/data/study/b.csv"))).toEqual({ "/data/study/b.csv": "study/b.csv" });
    });

    test("a file added later joins the hashed folder of its parent", () => {
        const p1 = newProjectId("P1");
        add(p1, "/x/study/z.csv");
        expect(entriesOf(add(p1, "/data/study/a.csv"))).toEqual({ "/data/study/a.csv": `study-${hash8("files:/data/study")}/a.csv` });

        const outcome = add(p1, "/data/study/b.csv", "/x/study/y.csv");

        expect(entriesOf(outcome)).toEqual({ "/data/study/b.csv": `study-${hash8("files:/data/study")}/b.csv`, "/x/study/y.csv": "study/y.csv" });
    });

    test("two folders with one folded name get the name and the name with the hash of the second", () => {
        const p1 = newProjectId("P1");
        addItems(p1, [ref("/a/Data", true)], randomUUIDv7(), new Set())._unsafeUnwrap();

        const outcome = addItems(p1, [ref("/b/data", true)], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(entriesOf(outcome)).toEqual({ "/b/data": `data-${hash8("dir:/b/data")}` });
    });

    test("the files of two folders with one name in one request get the name and the name with the hash", () => {
        const p1 = newProjectId("P1");

        const outcome = add(p1, "/a/x/counts.csv", "/b/x/counts.csv", "/a/x/genes.tsv");

        expect(outcome.items.map((item) => item.entry)).toEqual(["x/counts.csv", `x-${hash8("files:/b/x")}/counts.csv`, "x/genes.tsv"]);
    });

    test("an added folder and a file in it do not overlap", () => {
        const p1 = newProjectId("P1");

        const outcome = addItems(p1, [ref("/a/raw", true), ref("/a/raw/x.csv")], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(entriesOf(outcome)).toEqual({ "/a/raw": "raw", "/a/raw/x.csv": `raw-${hash8("files:/a/raw")}/x.csv` });
    });

    test("a file directly under a root gets the folder root", () => {
        expect(entriesOf(add(newProjectId("P1"), "/x.csv"))).toEqual({ "/x.csv": "root/x.csv" });
        expect(entriesOf(add(newProjectId("P2"), "D:\\x.csv"))).toEqual({ "D:\\x.csv": "root/x.csv" });
    });

    test("200 folders with one 252-byte name get the name and 199 hashed names of 255 bytes, in three statements", () => {
        const p1 = newProjectId("P1");
        const base = "n".repeat(252);

        const { result, statements } = counted(() => add(p1, ...Array.from({ length: 200 }, (_, i) => `/g${i}/${base}/x.csv`)));

        const entries = result.items.map((item) => item.entry);
        expect(entries[0]).toBe(`${base}/x.csv`);
        for (let i = 1; i < 200; i += 1) expect(entries[i]).toBe(`${"n".repeat(246)}-${hash8(`files:/g${i}/${base}`)}/x.csv`);
        expect(statements).toBe(3);
    });

    test("200 folders with one Unicode name that the hash cuts get 200 different names, in three statements", () => {
        const p1 = newProjectId("P1");
        const base = "\u00e9".repeat(127);
        add(p1, `/seed/${base}/x.csv`);

        const { result, statements } = counted(() => add(p1, ...Array.from({ length: 200 }, (_, i) => `/g${i}/${base}/x.csv`)));

        const entries = result.items.map((item) => item.entry);
        for (const [i, entry] of entries.entries()) expect(entry).toBe(`${"\u00e9".repeat(123)}-${hash8(`files:/g${i}/${base}`)}/x.csv`);
        expect(entries.every((entry) => Buffer.byteLength(entry.split("/")[0] ?? "") <= 255)).toBe(true);
        expect(statements).toBe(3);
    });

    test("a re-add of the only file of a folder while its tombstone stays takes its own folder by its id, and the tombstone stays", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/study/x.csv");
        removeItem(p1, first.items[0]?.id ?? "", 100)._unsafeUnwrap();
        const again = ref("/a/study/x.csv");

        const second = addItems(p1, [again], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(second.items[0]?.entry).toBe(`study-${idHex12(again.id)}/x.csv`);
        expect(second.items[0]?.id).toBe(again.id);
        expect(conn.query("SELECT entry, removed_at FROM source_items ORDER BY removed_at").all()).toEqual([
            { entry: `study-${idHex12(again.id)}/x.csv`, removed_at: null },
            { entry: "study/x.csv", removed_at: 100 },
        ]);
    });

    test("a re-add of a file while its tombstone stays in the shared folder takes its own folder by its id", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/study/a.csv", "/a/study/x.csv");
        removeItem(p1, first.items[1]?.id ?? "", 100)._unsafeUnwrap();
        const again = ref("/a/study/x.csv");

        const second = addItems(p1, [again, ref("/a/study/y.csv")], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(second.items.map((item) => item.entry)).toEqual([`study-${idHex12(again.id)}/x.csv`, "study/y.csv"]);
        expect(second.items[0]?.id).toBe(again.id);
    });

    test("each re-add over a file tombstone takes a new folder by its id, also when the tombstone is in an id folder and the first tombstone is gone", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/study/a.csv", "/a/study/x.csv");
        const firstX = first.items[1]?.id ?? "";
        removeItem(p1, firstX, 100)._unsafeUnwrap();
        const again = ref("/a/study/x.csv");
        expect(addItems(p1, [again], randomUUIDv7(), new Set())._unsafeUnwrap().items[0]?.entry).toBe(`study-${idHex12(again.id)}/x.csv`);
        removeItem(p1, again.id, 200)._unsafeUnwrap();
        markProfilePending(first.sourceId ?? "")._unsafeUnwrap();
        expect(deleteTombstones([firstX])._unsafeUnwrap()).toBe(1);
        const third = ref("/a/study/x.csv");

        const outcome = addItems(p1, [third], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(outcome.items[0]?.entry).toBe(`study-${idHex12(third.id)}/x.csv`);
        expect(conn.query("SELECT entry, removed_at FROM source_items WHERE path = '/a/study/x.csv' ORDER BY removed_at").all()).toEqual([
            { entry: `study-${idHex12(third.id)}/x.csv`, removed_at: null },
            { entry: `study-${idHex12(again.id)}/x.csv`, removed_at: 200 },
        ]);
    });

    test("two files of one folder that differ only in case: the second gets its own folder by its id", () => {
        const p1 = newProjectId("P1");
        const lower = ref("/a/study/a.csv");

        const outcome = addItems(p1, [ref("/a/study/A.csv"), lower], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(outcome.items.map((item) => item.entry)).toEqual(["study/A.csv", `study-${idHex12(lower.id)}/a.csv`]);
    });

    test("a file of a later request that differs only in case from a live file gets its own folder by its id", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/study/A.csv");
        const lower = ref("/a/study/a.csv");

        const outcome = addItems(p1, [lower], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(outcome.items.map((item) => item.entry)).toEqual([`study-${idHex12(lower.id)}/a.csv`]);
    });

    test("a repeated add keeps the id, the entry, and the creation time, and writes the kind and the update time", () => {
        const p1 = newProjectId("P1");
        const first = addItems(p1, [ref("/a/x")], randomUUIDv7(), new Set())._unsafeUnwrap();
        const created = conn.query<{ created_at: number }, []>("SELECT created_at FROM source_items").get()?.created_at ?? 0;
        conn.run("UPDATE source_items SET created_at = 1, updated_at = 1");

        const second = addItems(p1, [{ id: randomUUIDv7(), path: "/a/x", isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(second.items).toEqual([{ id: first.items[0]?.id ?? "", path: "/a/x", entry: "a/x", isDir: true }]);
        expect(conn.query("SELECT created_at, is_dir FROM source_items").all()).toEqual([{ created_at: 1, is_dir: 1 }]);
        expect(count("SELECT COUNT(*) AS n FROM source_items WHERE updated_at > 1")).toBe(1);
        expect(created).toBeGreaterThan(1);
    });

    test("an add that has a known path and new paths gives each in the order of the request", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/x");

        const outcome = add(p1, "/c/z", "/a/x", "/d/a/x");

        expect(outcome.items.map((item) => [item.path, item.entry])).toEqual([
            ["/c/z", "c/z"],
            ["/a/x", "a/x"],
            ["/d/a/x", `a-${hash8("files:/d/a")}/x`],
        ]);
        expect(outcome.items[1]?.id).toBe(first.items[0]?.id);
    });

    test("a path that the request gives two times makes one item", () => {
        const p1 = newProjectId("P1");

        const outcome = add(p1, "/a/x", "/a/x");

        expect(outcome.items).toHaveLength(1);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(1);
    });

    test("a win32 path takes the win32 parent folder", () => {
        const p1 = newProjectId("P1");

        const outcome = add(p1, "C:\\Users\\u\\x.csv", "D:\\other\\u\\x.csv");

        expect(entriesOf(outcome)).toEqual({ "C:\\Users\\u\\x.csv": "u/x.csv", "D:\\other\\u\\x.csv": `u-${hash8("files:D:\\other\\u")}/x.csv` });
    });

    test("two projects that add one path get two items, each with its own entry", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");

        const first = add(p1, "/data/x");
        const second = add(p2, "/data/x");

        expect(first.sourceId).not.toBe(second.sourceId);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(2);
    });

    test("a gone project gives foreign_key and writes no source and no item", () => {
        const error = addItems("p9", [ref("/data/new")], randomUUIDv7(), new Set())._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(0);
    });

    test("a path that is not canonical gives a check violation and writes nothing", () => {
        const p1 = newProjectId("P1");

        const error = addItems(p1, [ref("/data/ok"), ref("/data/bad/")], randomUUIDv7(), new Set())._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "check" });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(0);
    });

    test("the count of statements is fixed: one ref and 64 refs of folders whose names clash send three statements each", () => {
        const p1 = newProjectId("P1");
        add(p1, ...Array.from({ length: 1000 }, (_, i) => `/seed/d${i}/study/counts.csv`));

        const one = counted(() => add(p1, "/one/study/counts.csv")).statements;
        const many = counted(() => add(p1, ...Array.from({ length: 64 }, (_, i) => `/many/g${i}/study/counts.csv`))).statements;

        expect(one).toBe(3);
        expect(many).toBe(3);
    });

    test("the probe seeks the live paths, the folder of a parent by a path range in its source, the reused entry and the file tombstone exactly, and scans no item", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x");
        const plan = planOf(PROBE_ITEMS_SQL, "s", "[]", "[]");
        const seeks = (index: string, columns: string): boolean => plan.some((detail) => detail.includes(`INDEX ${index} (${columns})`));

        expect(seeks("uq_source_items_path", "source_id=? AND path=?")).toBe(true);
        expect(plan).toContain("SEARCH m USING INDEX uq_source_items_path (source_id=? AND path>? AND path<?)");
        expect(seeks("uq_source_items_entry", "source_id=? AND entry_key=?")).toBe(true);
        expect(seeks("uq_source_items_entry", "source_id=? AND entry_key>? AND entry_key<?")).toBe(true);
        expect(seeks("idx_source_items_removed_path", "source_id=? AND path=?")).toBe(true);
        const itemScans = ["source_items", "e", "i", "m", "t"].map((alias) => `SCAN ${alias}`);
        expect(plan.filter((detail) => itemScans.some((scan) => detail === scan || detail.startsWith(`${scan} `)))).toEqual([]);
    });
});

/** A seeded generator of numbers in [0, 1), so a failure of the random sequence below repeats. */
function seededRandom(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe("addItems under a random sequence of adds and removes", () => {
    test("each add succeeds, a folder has one segment, a file has its mount folder and its own name, and the keys stay apart", () => {
        const names = ["a", "A", "b", "raw", "Raw", "x.csv", "X.csv", "Data", "data", "\u00e9", "\u00c9", "\u00df", "SS", "c"];
        for (const seed of [1, 2, 3]) {
            conn = freshDb();
            const p1 = newProjectId("P1");
            const random = seededRandom(seed);
            const pick = (): string => names[Math.floor(random() * names.length)] ?? "a";
            const live: string[] = [];
            for (let batch = 0; batch < 120; batch += 1) {
                const paths = [
                    ...new Set(
                        Array.from({ length: 1 + Math.floor(random() * 6) }, () => `/${Array.from({ length: 1 + Math.floor(random() * 4) }, pick).join("/")}`),
                    ),
                ];
                const refs = paths.map((path) => ref(path, random() < 0.3));
                const known = new Set(live);

                const outcome = addItems(p1, refs, randomUUIDv7(), new Set())._unsafeUnwrap();

                expect(outcome.items.map((item) => item.path)).toEqual(paths);
                for (const item of outcome.items.filter((added) => !known.has(added.id))) {
                    const segments = item.entry.split("/");
                    if (item.isDir) expect(segments).toHaveLength(1);
                    else expect(segments).toEqual([segments[0] ?? "", item.path.split("/").at(-1) ?? ""]);
                }
                live.push(...outcome.items.filter((added) => !known.has(added.id)).map((added) => added.id));
                if (random() < 0.3 && live.length > 0) removeItem(p1, live.splice(Math.floor(random() * live.length), 1)[0] ?? "", 5)._unsafeUnwrap();
            }
            const keys = conn.query<{ entry_key: string }, []>("SELECT entry_key FROM source_items ORDER BY entry_key").all();
            expect(keys.length).toBeGreaterThan(100);
            for (const [i, row] of keys.entries()) expect(keys[i + 1]?.entry_key.startsWith(row.entry_key) ?? false).toBe(false);
        }
    });
});

describe("removeItem, the tombstones, and deleteTombstones", () => {
    test("a remove keeps a tombstone, gives the item, and hides it from the list", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const added = add(p1, "/a/x");
        const id = added.items[0]?.id ?? "";

        expect(removeItem(p2, id, 100)._unsafeUnwrap()).toBeNull();
        expect(removeItem(p1, id, 100)._unsafeUnwrap()).toEqual({ id, sourceId: added.sourceId ?? "", path: "/a/x", entry: "a/x" });
        expect(removeItem(p1, id, 200)._unsafeUnwrap()).toBeNull();

        expect(conn.query("SELECT id, removed_at FROM source_items").all()).toEqual([{ id, removed_at: 100 }]);
        expect(listItems(p1, { limit: 10, offset: 0 })._unsafeUnwrap()).toEqual({ items: [], total: 0 });
        expect(listTombstones(added.sourceId ?? "", TOMBSTONES_FROM_START, 1000)._unsafeUnwrap()).toEqual([
            { id, entry: "a/x", entryKey: "a/x/", removedAt: 100 },
        ]);
        expect(getSource(added.sourceId ?? "")._unsafeUnwrap()).not.toBeNull();
    });

    test("a remove of an unknown item gives null", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x");

        expect(removeItem(p1, "no-such-item", 100)._unsafeUnwrap()).toBeNull();
    });

    test("the tombstones come in pages by the cursor, the oldest remove first, each once", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const insert = conn.query(
            "INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, removed_at, source_id) VALUES (?, 1, 1, ?, ?, ?, 0, ?, ?)",
        );
        conn.transaction(() => {
            for (let i = 0; i < 2500; i += 1) {
                const entry = `e${String(i).padStart(4, "0")}`;
                insert.run(`t${String(i).padStart(4, "0")}`, `/t/${entry}`, entry, `${entry}/`, 1000 + Math.floor(i / 7), s1);
            }
        })();

        const seen: string[] = [];
        let cursor: TombstoneCursor = TOMBSTONES_FROM_START;
        let pages = 0;
        for (;;) {
            const page = listTombstones(s1, cursor, 1000)._unsafeUnwrap();
            if (page.length === 0) break;
            pages += 1;
            seen.push(...page.map((t) => t.id));
            const last = page.at(-1);
            cursor = { removedAt: last?.removedAt ?? 0, id: last?.id ?? "" };
        }

        expect(pages).toBe(3);
        expect(seen).toHaveLength(2500);
        expect(new Set(seen).size).toBe(2500);
        expect(seen).toEqual([...seen].sort());
    });

    test("the plan of the tombstone page searches idx_source_items_tombstones, with no temporary B-tree", () => {
        const plan = planOf(LIST_TOMBSTONES_SQL, "s1", 0, "", 1000);

        expect(plan.some((detail) => detail.includes("idx_source_items_tombstones"))).toBe(true);
        expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
    });

    test("the live ids leave out a tombstone and a gone id, and read the ids of a list past the chunk of 1000", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const ids: string[] = [];
        conn.transaction(() => {
            for (let i = 0; i < 2001; i += 1) {
                const entry = `e${String(i).padStart(4, "0")}`;
                ids.push(itemRow(s1, { id: `l${entry}`, path: `/l/${entry}`, entry }));
            }
            itemRow(s1, { id: "tomb", path: "/l/tomb", entry: "tomb", removedAt: 5 });
        })();

        const live = listLiveItemIds([...ids, "tomb", "gone", ids[0] ?? ""])._unsafeUnwrap();

        expect(live).toEqual(new Set(ids));
        expect(listLiveItemIds(["tomb", "gone"])._unsafeUnwrap().size).toBe(0);
        expect(listLiveItemIds(ids.slice(999, 1001))._unsafeUnwrap()).toEqual(new Set(ids.slice(999, 1001)));
    });

    test("the live ids of an empty list send no statement, and a chunk is one statement", () => {
        const ids = Array.from({ length: 2500 }, (_, i) => `x${i}`);
        const query = spyOn(conn, "query");
        try {
            expect(listLiveItemIds([])._unsafeUnwrap().size).toBe(0);
            expect(query.mock.calls.length).toBe(0);
            listLiveItemIds(ids)._unsafeUnwrap();
            expect(query.mock.calls.length).toBe(3);
        } finally {
            query.mockRestore();
        }
    });

    test("the plan of the live ids searches the primary key of source_items, with no scan of the table", () => {
        const plan = planOf(LIST_LIVE_ITEM_IDS_SQL, "[]");

        expect(plan.some((detail) => detail.startsWith("SEARCH source_items") && detail.includes("INDEX sqlite_autoindex_source_items_1"))).toBe(true);
        expect(plan.includes("SCAN source_items")).toBe(false);
    });

    test("the tombstone pages of all sources cross the sources in the order of source, remove time, and id", () => {
        const s1 = sourceRow(newProjectId("P1"), "s-b");
        const s2 = sourceRow(newProjectId("P2"), "s-a");
        const s3 = sourceRow(newProjectId("P3"), "s-c");
        conn.transaction(() => {
            for (let i = 0; i < 1500; i += 1) {
                const entry = `e${String(i).padStart(4, "0")}`;
                itemRow(i % 2 === 0 ? s1 : s2, { id: `t${entry}`, path: `/t/${entry}`, entry, removedAt: 100 + Math.floor(i / 5) });
            }
            itemRow(s1, { id: "live", path: "/t/live", entry: "live" });
            itemRow(s3, { id: "live3", path: "/t/live3", entry: "live3" });
        })();

        const seen: SourceTombstone[] = [];
        let cursor: AllTombstonesCursor | null = null;
        let pages = 0;
        for (;;) {
            const page: SourceTombstone[] = listTombstonesOfAllSources(cursor, 400)._unsafeUnwrap();
            if (page.length === 0) break;
            pages += 1;
            seen.push(...page);
            const last: SourceTombstone | undefined = page.at(-1);
            cursor = last === undefined ? null : { sourceId: last.sourceId, removedAt: last.removedAt, id: last.id };
        }

        expect(pages).toBe(4);
        expect(seen).toHaveLength(1500);
        expect(new Set(seen.map((t) => t.id)).size).toBe(1500);
        expect(new Set(seen.map((t) => t.sourceId))).toEqual(new Set([s1, s2]));
        const order = (t: (typeof seen)[number]) => `${t.sourceId}\0${String(t.removedAt).padStart(8, "0")}\0${t.id}`;
        expect(seen.map(order)).toEqual(seen.map(order).sort());
        expect(seen[0]?.sourceId).toBe(s2);
        expect(seen.at(-1)?.sourceId).toBe(s1);
        expect(seen[0]?.entry).toBe(seen[0]?.id.slice(1));
    });

    test("the tombstone pages of all sources give nothing when no source has a tombstone", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        itemRow(s1, { path: "/t/live", entry: "live" });

        expect(listTombstonesOfAllSources(null, 1000)._unsafeUnwrap()).toEqual([]);
        expect(listTombstonesOfAllSources({ sourceId: s1, removedAt: 0, id: "" }, 1000)._unsafeUnwrap()).toEqual([]);
    });

    test("the plans of the tombstone pages of all sources search idx_source_items_tombstones, with no scan of the table and no temporary B-tree", () => {
        const plans = [planOf(LIST_ALL_TOMBSTONES_FIRST_SQL, 1000), planOf(LIST_ALL_TOMBSTONES_AFTER_SQL, "s1", 0, "", 1000)];

        for (const plan of plans) {
            expect(plan.some((detail) => detail.includes("INDEX idx_source_items_tombstones"))).toBe(true);
            expect(plan.includes("SCAN source_items")).toBe(false);
            expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
        }
    });

    test("a tombstone goes only after the mark, with its state row", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x", "/b/y");
        const sourceId = added.sourceId ?? "";
        const [live, gone] = added.items;
        removeItem(p1, gone?.id ?? "", 100)._unsafeUnwrap();
        writeSourceState(sourceId, stateWrite({ stagedBytes: 1, reportJson: "{}", items: [outcome(live?.id ?? "")] }))._unsafeUnwrap();

        expect(deleteTombstones([gone?.id ?? ""])._unsafeUnwrap()).toBe(0);
        markProfilePending(sourceId)._unsafeUnwrap();
        expect(deleteTombstones([gone?.id ?? "", live?.id ?? ""])._unsafeUnwrap()).toBe(1);

        expect(conn.query("SELECT id FROM source_items").all()).toEqual([{ id: live?.id }]);
    });

    test("the delete of a tombstone takes its state row with it", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");
        const item = added.items[0]?.id ?? "";
        const sourceId = added.sourceId ?? "";
        writeSourceState(sourceId, stateWrite({ stagedBytes: 1, reportJson: "{}", items: [outcome(item)] }))._unsafeUnwrap();
        markProfilePending(sourceId)._unsafeUnwrap();
        removeItem(p1, item, 100)._unsafeUnwrap();

        deleteTombstones([item])._unsafeUnwrap();

        expect(count("SELECT COUNT(*) AS n FROM source_item_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(0);
    });

    test("a delete of no ids sends no statement", () => {
        const query = spyOn(conn, "query");
        try {
            expect(deleteTombstones([])._unsafeUnwrap()).toBe(0);
            expect(query.mock.calls.length).toBe(0);
        } finally {
            query.mockRestore();
        }
    });
});

/** Whether a plan line is a probe of an entry index of one source by its key: the unique index, or the partial index of the live items. */
function searchesEntryKey(detail: string): boolean {
    return ["uq_source_items_entry", "idx_source_items_live"].some((index) => detail === `SEARCH i USING INDEX ${index} (source_id=? AND entry_key=?)`);
}

describe("the live item of a record path", () => {
    function sourceOf(projectId: string): string {
        return getProjectSource(projectId)._unsafeUnwrap()?.source.id ?? "";
    }

    test("an entry, a folder entry above the path, and a longer entry each give their item, and a path under no entry gives null", () => {
        const p1 = newProjectId("P1");
        const added = addItems(
            p1,
            [ref("/a/x/counts.csv"), ref("/b/y/counts.csv"), ref("/d/run1", true), ref("/d/other.csv")],
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();
        const [counts, y, run1, other] = added.items;
        const s1 = added.sourceId ?? "";

        expect(y?.entry).toBe("y/counts.csv");
        expect(getItemOfRecordPath(s1, "x/counts.csv")._unsafeUnwrap()).toEqual({
            id: counts?.id ?? "",
            path: "/a/x/counts.csv",
            entry: "x/counts.csv",
            isDir: false,
            standing: false,
        });
        expect(getItemOfRecordPath(s1, "y/counts.csv")._unsafeUnwrap()?.id).toBe(y?.id ?? "");
        expect(getItemOfRecordPath(s1, "d/other.csv")._unsafeUnwrap()?.id).toBe(other?.id ?? "");
        expect(getItemOfRecordPath(s1, "run1")._unsafeUnwrap()).toEqual({
            id: run1?.id ?? "",
            path: "/d/run1",
            entry: "run1",
            isDir: true,
            standing: false,
        });
        expect(getItemOfRecordPath(s1, "run1/sub/deep/z.csv")._unsafeUnwrap()?.id).toBe(run1?.id ?? "");
        expect(getItemOfRecordPath(s1, "y/other.csv")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(s1, "run10/z.csv")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(s1, "x/counts.csv.bak")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(s1, "y")._unsafeUnwrap()).toBeNull();
    });

    test("an empty path, a leading slash, and a path with an empty segment give null", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");

        expect(getItemOfRecordPath(added.sourceId ?? "", "")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(added.sourceId ?? "", "/x")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(added.sourceId ?? "", "/")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(added.sourceId ?? "", "x/")._unsafeUnwrap()).toBeNull();
    });

    test("a file item matches its own path only, and a folder item matches each path below it", () => {
        const p1 = newProjectId("P1");
        const added = addItems(p1, [ref("/a/counts.csv"), ref("/a/run1", true)], randomUUIDv7(), new Set())._unsafeUnwrap();
        const [counts, run1] = added.items;
        const s1 = added.sourceId ?? "";

        expect(getItemOfRecordPath(s1, "a/counts.csv")._unsafeUnwrap()?.id).toBe(counts?.id ?? "");
        expect(getItemOfRecordPath(s1, "a")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(s1, "a/counts.csv/child")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(s1, "a/counts.csv/child/deep.csv")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(s1, "run1")._unsafeUnwrap()?.id).toBe(run1?.id ?? "");
        expect(getItemOfRecordPath(s1, "run1/")._unsafeUnwrap()?.id).toBe(run1?.id ?? "");
        expect(getItemOfRecordPath(s1, "run1/child/deep.csv")._unsafeUnwrap()?.id).toBe(run1?.id ?? "");
    });

    test("the entry matches as it is stored: the case of the path is not folded", () => {
        const p1 = newProjectId("P1");
        const added = addItems(p1, [ref("/a/data", true)], randomUUIDv7(), new Set())._unsafeUnwrap();

        expect(getItemOfRecordPath(added.sourceId ?? "", "data/x.csv")._unsafeUnwrap()?.entry).toBe("data");
        expect(getItemOfRecordPath(added.sourceId ?? "", "Data/x.csv")._unsafeUnwrap()).toBeNull();
    });

    test("a tombstone, an unknown source, and the entry of another source give null", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const added = add(p1, "/a/x", "/a/y");
        const other = add(p2, "/a/x");
        removeItem(p1, added.items[0]?.id ?? "", 5)._unsafeUnwrap();

        expect(getItemOfRecordPath(added.sourceId ?? "", "a/x")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(added.sourceId ?? "", "a/x/z")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(added.sourceId ?? "", "a/y")._unsafeUnwrap()?.entry).toBe("a/y");
        expect(getItemOfRecordPath("no-source", "a/y")._unsafeUnwrap()).toBeNull();
        expect(getItemOfRecordPath(other.sourceId ?? "", "a/y")._unsafeUnwrap()).toBeNull();
        expect(sourceOf(p2)).toBe(other.sourceId ?? "");
    });

    test("a path with many segments reads one statement", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");
        const query = spyOn(conn, "query");
        try {
            getItemOfRecordPath(added.sourceId ?? "", `x/${Array.from({ length: 200 }, (_, i) => `s${i}`).join("/")}`)._unsafeUnwrap();
            expect(query.mock.calls.length).toBe(1);
        } finally {
            query.mockRestore();
        }
    });

    test("a list of paths gives the item of each, also for paths that share an item, and no key for a path with no item", () => {
        const p1 = newProjectId("P1");
        const added = addItems(p1, [ref("/a/counts.csv"), ref("/a/run1", true), ref("/a/gone", true)], randomUUIDv7(), new Set())._unsafeUnwrap();
        const [counts, run1, gone] = added.items;
        const s1 = added.sourceId ?? "";
        removeItem(p1, gone?.id ?? "", 5)._unsafeUnwrap();
        const paths = ["a/counts.csv", "run1/x.csv", "run1/sub/y.csv", "run1", "gone/z.csv", "a/counts.csv/child", "Run1/x.csv", "unknown", ""];
        const query = spyOn(conn, "query");
        try {
            const items = listItemsOfRecordPaths(s1, paths)._unsafeUnwrap();

            expect(query.mock.calls.length).toBe(1);
            expect([...items].map(([path, item]) => [path, item.id]).toSorted(([a = ""], [b = ""]) => a.localeCompare(b))).toEqual([
                ["a/counts.csv", counts?.id ?? ""],
                ["run1", run1?.id ?? ""],
                ["run1/sub/y.csv", run1?.id ?? ""],
                ["run1/x.csv", run1?.id ?? ""],
            ]);
            expect(items.get("run1/x.csv")).toEqual({ id: run1?.id ?? "", path: "/a/run1", entry: "run1", isDir: true, standing: false });
        } finally {
            query.mockRestore();
        }
    });

    test("a repeated path gives one key", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x", "/a/y");

        const items = listItemsOfRecordPaths(added.sourceId ?? "", ["a/x", "a/y", "a/x"])._unsafeUnwrap();

        expect([...items.keys()].toSorted()).toEqual(["a/x", "a/y"]);
        expect(items.get("a/x")?.id).toBe(added.items[0]?.id ?? "");
        expect(items.get("a/y")?.id).toBe(added.items[1]?.id ?? "");
    });

    test("an empty list, and a list of paths with no candidate, give an empty map and send no query", () => {
        const p1 = newProjectId("P1");
        const s1 = add(p1, "/a/x").sourceId ?? "";
        const query = spyOn(conn, "query");
        try {
            expect(listItemsOfRecordPaths(s1, [])._unsafeUnwrap().size).toBe(0);
            expect(listItemsOfRecordPaths(s1, [""])._unsafeUnwrap().size).toBe(0);
            expect(query.mock.calls.length).toBe(0);
        } finally {
            query.mockRestore();
        }
    });

    test("paths of 200 segments read one statement, and each finds its item", () => {
        const p1 = newProjectId("P1");
        const added = addItems(
            p1,
            Array.from({ length: 50 }, (_, i) => ref(`/a/run${i}`, true)),
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();
        const below = Array.from({ length: 199 }, (_, i) => `s${i}`).join("/");
        const paths = Array.from({ length: 50 }, (_, i) => `run${i}/${below}`);
        const query = spyOn(conn, "query");
        try {
            const items = listItemsOfRecordPaths(added.sourceId ?? "", paths)._unsafeUnwrap();

            expect(query.mock.calls.length).toBe(1);
            expect(paths.map((path) => items.get(path)?.id)).toEqual(added.items.map((item) => item.id));
        } finally {
            query.mockRestore();
        }
    });

    test("the plan probes the entry index for each candidate, with no scan of the table", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x", "/a/y");
        const plan = planOf(LIST_ITEMS_OF_RECORD_PATHS_SQL, "s1", "[]");

        expect(plan.some(searchesEntryKey)).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN i") || detail.startsWith("SCAN source_items"))).toBe(false);
    });
});

describe("the live items at a list of paths", () => {
    test("a file, a folder, a tombstone, an unknown path, and a path of another project give the live ones with their kind", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const added = addItems(p1, [ref("/a/f.csv"), ref("/a/dir", true), ref("/a/gone.csv")], randomUUIDv7(), new Set())._unsafeUnwrap();
        add(p2, "/b/other.csv");
        removeItem(p1, added.items[2]?.id ?? "", 5)._unsafeUnwrap();

        const live = listLiveItemPaths(p1, ["/a/f.csv", "/a/dir", "/a/gone.csv", "/a/unknown", "/b/other.csv", "/a/f.csv"])._unsafeUnwrap();

        const { sourceId } = added;
        if (sourceId === null) throw new Error("no source");
        expect([...live.entries()].toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
            ["/a/dir", { isDir: true, entry: "dir", sourceId }],
            ["/a/f.csv", { isDir: false, entry: "a/f.csv", sourceId }],
        ]);
    });

    test("a path that a new item took after a tombstone is live", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/x");
        removeItem(p1, first.items[0]?.id ?? "", 5)._unsafeUnwrap();
        expect(listLiveItemPaths(p1, ["/a/x"])._unsafeUnwrap().size).toBe(0);

        add(p1, "/a/x");

        expect([...listLiveItemPaths(p1, ["/a/x"])._unsafeUnwrap()]).toMatchObject([["/a/x", { isDir: false }]]);
    });

    test("a project with no source, and an empty list, give an empty map, and the empty list sends no query", () => {
        const p1 = newProjectId("P1");
        const query = spyOn(conn, "query");
        try {
            expect(listLiveItemPaths(p1, [])._unsafeUnwrap().size).toBe(0);
            expect(query.mock.calls.length).toBe(0);
            expect(listLiveItemPaths(p1, ["/a/x"])._unsafeUnwrap().size).toBe(0);
            expect(query.mock.calls.length).toBe(1);
        } finally {
            query.mockRestore();
        }
    });

    test("a list of 2500 paths reads one statement for each chunk of 1000, and finds the items of each chunk", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const paths = Array.from({ length: 2500 }, (_, i) => `/c/f${String(i).padStart(4, "0")}`);
        conn.transaction(() => {
            for (const [i, path] of paths.entries())
                if (i % 3 !== 0) itemRow(s1, { path, entry: `f${String(i).padStart(4, "0")}`, isDir: i % 7 === 0 ? 1 : 0 });
        })();
        const query = spyOn(conn, "query");
        try {
            const live = listLiveItemPaths(p1, paths)._unsafeUnwrap();
            expect(query.mock.calls.length).toBe(3);
            expect(live.size).toBe(paths.filter((_, i) => i % 3 !== 0).length);
            expect(live.get("/c/f0007")?.isDir).toBe(true);
            expect(live.get("/c/f0001")?.isDir).toBe(false);
            expect(live.has("/c/f0000")).toBe(false);
            expect(live.get("/c/f2498")?.isDir).toBe(false);
        } finally {
            query.mockRestore();
        }
    });

    test("the plan probes uq_source_items_path for each path, with no scan of the table", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x", "/a/y");
        const plan = planOf(LIST_LIVE_ITEM_PATHS_SQL, p1, "[]");

        expect(plan.some((detail) => detail === "SEARCH i USING INDEX uq_source_items_path (source_id=? AND path=?)")).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN i") || detail.startsWith("SCAN source_items"))).toBe(false);
    });
});

describe("the live item over a folder", () => {
    test("the item at the folder comes with each field of a walk item and the id of its source", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const id = itemRow(s1, { path: "/data/trial", entry: "trial", isDir: 1 });
        conn.run("UPDATE source_items SET copy_allowed = 1");

        expect(getItemOverPath(p1, "/data/trial")._unsafeUnwrap()).toEqual({
            id,
            path: "/data/trial",
            entry: "trial",
            isDir: true,
            copyAllowed: true,
            walkKey: "trial/",
            sourceId: s1,
        });
    });

    test("an item above the folder holds it, and of two such items the one with the longest path wins", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const outer = itemRow(s1, { path: "/data/trial", entry: "trial", isDir: 1 });
        const inner = itemRow(s1, { path: "/data/trial/refs", entry: "refs", isDir: 1 });

        expect(getItemOverPath(p1, "/data/trial/refs/hg38/index")._unsafeUnwrap()?.id).toBe(inner);
        expect(getItemOverPath(p1, "/data/trial/raw")._unsafeUnwrap()?.id).toBe(outer);
    });

    test("a file, a tombstone, a sibling, an item below, and the item of another project hold no folder", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        itemRow(s1, { path: "/a/file", entry: "file" });
        itemRow(s1, { path: "/a/gone", entry: "gone", isDir: 1, removedAt: 5 });
        itemRow(s1, { path: "/a/bc", entry: "bc", isDir: 1 });
        itemRow(s1, { path: "/a/b/below", entry: "below", isDir: 1 });
        itemRow(sourceRow(newProjectId("P2")), { path: "/a/other", entry: "other", isDir: 1 });

        for (const folder of ["/a/file", "/a/gone/x", "/a/b", "/a/other", "/"]) expect(getItemOverPath(p1, folder)._unsafeUnwrap()).toBeNull();
        expect(getItemOverPath(newProjectId("empty"), "/a/bc")._unsafeUnwrap()).toBeNull();
    });

    test("a win32 folder finds the item above it, on a drive and on a share", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const drive = itemRow(s1, { path: "C:\\data", entry: "data", isDir: 1 });
        const share = itemRow(s1, { path: "\\\\srv\\share\\lab", entry: "lab", isDir: 1 });

        expect(getItemOverPath(p1, "C:\\data\\a\\b")._unsafeUnwrap()?.id).toBe(drive);
        expect(getItemOverPath(p1, "\\\\srv\\share\\lab\\a")._unsafeUnwrap()?.id).toBe(share);
    });

    test("the plan probes uq_source_items_path for each candidate, with no scan of the table", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x");
        const plan = planOf(ITEM_OVER_PATH_SQL, p1, "[]");

        expect(plan.some((detail) => detail === "SEARCH i USING INDEX uq_source_items_path (source_id=? AND path=?)")).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN i") || detail.startsWith("SCAN source_items"))).toBe(false);
    });
});

describe("the live items with uncopied files at a list of paths", () => {
    function stateWith(sourceId: string, itemId: string, uncopiedFiles: number): void {
        writeSourceState(
            sourceId,
            stateWrite({
                stagedBytes: 0,
                reportJson: "{}",
                items: [outcome(itemId, { uncopiedFiles, skippedFiles: uncopiedFiles })],
            }),
        )._unsafeUnwrap();
    }

    test("a live item with uncopied files is in the set, and an item with 0, an item with no state, a tombstone, the item of another project, and a path that is no item are not", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const added = addItems(
            p1,
            [ref("/a/uncopied"), ref("/a/zero"), ref("/a/nostate"), ref("/a/gone"), ref("/a/dir", true)],
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();
        const sourceId = added.sourceId ?? "";
        const [uncopied, zero, , gone, dir] = added.items;
        stateWith(sourceId, uncopied?.id ?? "", 2);
        stateWith(sourceId, zero?.id ?? "", 0);
        stateWith(sourceId, gone?.id ?? "", 5);
        stateWith(sourceId, dir?.id ?? "", 1);
        removeItem(p1, gone?.id ?? "", 5)._unsafeUnwrap();
        const other = add(p2, "/b/other");
        stateWith(other.sourceId ?? "", other.items[0]?.id ?? "", 3);

        const set = listUncopiedItemPaths(p1, [
            "/a/uncopied",
            "/a/zero",
            "/a/nostate",
            "/a/gone",
            "/a/dir",
            "/b/other",
            "/a/unknown",
            "/a/uncopied",
        ])._unsafeUnwrap();

        expect([...set].toSorted()).toEqual(["/a/dir", "/a/uncopied"]);
        expect([...listUncopiedItemPaths(p2, ["/a/uncopied", "/b/other"])._unsafeUnwrap()]).toEqual(["/b/other"]);
    });

    test("a path that a new item took after a tombstone is not in the set until the pass counts a file of the new item", () => {
        const p1 = newProjectId("P1");
        const first = add(p1, "/a/x");
        stateWith(first.sourceId ?? "", first.items[0]?.id ?? "", 2);
        removeItem(p1, first.items[0]?.id ?? "", 5)._unsafeUnwrap();
        const second = add(p1, "/a/x");

        expect(listUncopiedItemPaths(p1, ["/a/x"])._unsafeUnwrap().size).toBe(0);
        stateWith(second.sourceId ?? "", second.items[0]?.id ?? "", 1);
        expect([...listUncopiedItemPaths(p1, ["/a/x"])._unsafeUnwrap()]).toEqual(["/a/x"]);
    });

    test("a project with no source and an empty list give an empty set, and the empty list sends no query", () => {
        const p1 = newProjectId("P1");
        const query = spyOn(conn, "query");
        try {
            expect(listUncopiedItemPaths(p1, [])._unsafeUnwrap().size).toBe(0);
            expect(query.mock.calls.length).toBe(0);
            expect(listUncopiedItemPaths(p1, ["/a/x"])._unsafeUnwrap().size).toBe(0);
            expect(query.mock.calls.length).toBe(1);
        } finally {
            query.mockRestore();
        }
    });

    test("a list of 2500 paths reads one statement for each chunk of 1000, and finds the items of each chunk", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const paths = Array.from({ length: 2500 }, (_, i) => `/c/f${String(i).padStart(4, "0")}`);
        conn.transaction(() => {
            for (const [i, path] of paths.entries()) {
                const id = itemRow(s1, { path, entry: `f${String(i).padStart(4, "0")}` });
                conn.query(
                    "INSERT INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, uncopied_files, item_id) VALUES ('staged', 0, 0, ?, 0, ?, ?)",
                ).run(i % 5 === 0 ? 1 : 0, i % 5 === 0 ? 1 : 0, id);
            }
        })();
        const query = spyOn(conn, "query");
        try {
            const set = listUncopiedItemPaths(p1, paths)._unsafeUnwrap();
            expect(query.mock.calls.length).toBe(3);
            expect(set).toEqual(new Set(paths.filter((_, i) => i % 5 === 0)));
        } finally {
            query.mockRestore();
        }
    });

    test("the plan probes uq_source_items_path for each path and the state by its primary key, with no scan of a table", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x");
        const plan = planOf(LIST_UNCOPIED_ITEM_PATHS_SQL, p1, "[]");

        expect(plan.some((detail) => detail === "SEARCH i USING INDEX uq_source_items_path (source_id=? AND path=?)")).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SEARCH t USING PRIMARY KEY"))).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN i") || detail.startsWith("SCAN t") || detail.startsWith("SCAN source_item"))).toBe(false);
    });
});

describe("the live item by its id", () => {
    test("an id gives its live item, and a tombstone, an unknown id, and the item of another project give null", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const added = addItems(p1, [ref("/a/x"), ref("/a/dir", true), ref("/a/gone")], randomUUIDv7(), new Set())._unsafeUnwrap();
        const other = add(p2, "/b/y");
        const [x, dir, gone] = added.items;
        removeItem(p1, gone?.id ?? "", 5)._unsafeUnwrap();

        expect(getLiveItem(p1, x?.id ?? "")._unsafeUnwrap()).toEqual({ id: x?.id ?? "", path: "/a/x", entry: "a/x", isDir: false, standing: false });
        expect(getLiveItem(p1, dir?.id ?? "")._unsafeUnwrap()).toEqual({ id: dir?.id ?? "", path: "/a/dir", entry: "dir", isDir: true, standing: false });
        expect(getLiveItem(p1, gone?.id ?? "")._unsafeUnwrap()).toBeNull();
        expect(getLiveItem(p1, "unknown")._unsafeUnwrap()).toBeNull();
        expect(getLiveItem(p1, other.items[0]?.id ?? "")._unsafeUnwrap()).toBeNull();
        expect(getLiveItem(p2, other.items[0]?.id ?? "")._unsafeUnwrap()?.path).toBe("/b/y");
    });

    test("the plan of the id lookup searches the primary key of source_items", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x");
        const plan = planOf(LIVE_ITEM_SQL, p1, "x");

        expect(plan.some((detail) => detail.startsWith("SEARCH i USING INDEX sqlite_autoindex_source_items_1 (id=?)"))).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN i") || detail.startsWith("SCAN source_items"))).toBe(false);
    });
});

describe("the item list", () => {
    test("a page reads the state of each item: a refusal with its rule, an unreachable item with its reason, and an item with no pass", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/q/a", "/q/b", "/q/c", "/q/d");
        const [a, b, c, d] = added.items;
        writeSourceState(
            added.sourceId ?? "",
            stateWrite({
                stagedBytes: 0,
                reportJson: "{}",
                items: [
                    outcome(a?.id ?? "", { state: "refused", rule: "dot_segment", stagedFiles: 0, stagedBytes: 0 }),
                    outcome(b?.id ?? "", { state: "unreachable", reason: "absent" }),
                ],
            }),
        )._unsafeUnwrap();
        removeItem(p1, d?.id ?? "", 5)._unsafeUnwrap();

        const page = listItems(p1, { limit: 10, offset: 0 })._unsafeUnwrap();

        expect(page.total).toBe(3);
        expect(page.items.map((i) => i.item.entry)).toEqual(["q/a", "q/b", "q/c"]);
        expect(page.items[0]?.outcome).toMatchObject({ state: "refused", rule: "dot_segment", reason: null });
        expect(page.items[1]?.outcome).toMatchObject({ state: "unreachable", rule: null, reason: "absent", stagedFiles: 3, stagedBytes: 90, skippedFiles: 1 });
        expect(page.items[2]?.outcome).toBeNull();
        expect(page.items[2]?.item).toMatchObject({ id: c?.id ?? "", path: "/q/c", entry: "q/c", isDir: false });
    });

    test("the uncopied files of an item go through the upsert and the list, and a change of that count alone is written", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/q/a", "/q/b", "/q/c");
        const [a, b, c] = added.items;
        const sourceId = added.sourceId ?? "";
        const write = (uncopiedA: number): void => {
            writeSourceState(
                sourceId,
                stateWrite({
                    stagedBytes: 0,
                    reportJson: "{}",
                    items: [outcome(a?.id ?? "", { uncopiedFiles: uncopiedA, skippedFiles: 4 }), outcome(b?.id ?? "")],
                }),
            )._unsafeUnwrap();
        };
        const uncopied = (): (number | undefined)[] =>
            listItems(p1, { limit: 10, offset: 0 })
                ._unsafeUnwrap()
                .items.map((i) => i.outcome?.uncopiedFiles);

        write(4);
        expect(uncopied()).toStrictEqual([4, 0, undefined]);
        expect(c).toBeDefined();

        write(0);
        expect(uncopied()).toStrictEqual([0, 0, undefined]);

        write(2);
        expect(uncopied()).toStrictEqual([2, 0, undefined]);
        expect(listItems(p1, { limit: 10, offset: 0 })._unsafeUnwrap().items[0]?.outcome).toEqual({
            state: "staged",
            rule: null,
            reason: null,
            stagedFiles: 3,
            stagedBytes: 90,
            skippedFiles: 4,
            refusedFiles: 0,
            uncopiedFiles: 2,
        });
    });

    test("a count of uncopied files below 0 is refused by the table, and the default is 0", () => {
        const s1 = sourceRow(newProjectId("P1"));
        const id = itemRow(s1, { path: "/a/x", entry: "x" });
        const insert = (n: number): void => {
            conn.query(
                "INSERT OR REPLACE INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, uncopied_files, item_id) VALUES ('staged', 0, 0, 0, 0, ?, ?)",
            ).run(n, id);
        };

        expect(sqliteError(() => insert(-1))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        conn.query(
            "INSERT INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, item_id) VALUES ('staged', 0, 0, 0, 0, ?)",
        ).run(id);
        expect(conn.query("SELECT uncopied_files FROM source_item_states").all()).toEqual([{ uncopied_files: 0 }]);
    });

    test("the table refuses a count of uncopied files that is no integer, and accepts 0 and a count that equals or exceeds the skipped files", () => {
        const s1 = sourceRow(newProjectId("P1"));
        const id = itemRow(s1, { path: "/a/x", entry: "x" });
        const insert = (skipped: number, uncopied: number | string): void => {
            conn.query(
                "INSERT OR REPLACE INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, uncopied_files, item_id) VALUES ('staged', 0, 0, ?, 0, ?, ?)",
            ).run(skipped, uncopied, id);
        };

        expect(sqliteError(() => insert(5, "invalid"))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(sqliteError(() => insert(5, 1.5))?.code).toBe("SQLITE_CONSTRAINT_CHECK");
        expect(count("SELECT COUNT(*) AS n FROM source_item_states")).toBe(0);

        expect(sqliteError(() => insert(0, 0))).toBeNull();
        expect(sqliteError(() => insert(2, 2))).toBeNull();
        expect(sqliteError(() => insert(2, 3))).toBeNull();
        expect(conn.query("SELECT skipped_files, uncopied_files, typeof(uncopied_files) AS kind FROM source_item_states").all()).toEqual([
            { skipped_files: 2, uncopied_files: 3, kind: "integer" },
        ]);
    });

    test("a page follows the order of the key, not the order of the entry bytes", () => {
        const p1 = newProjectId("P1");
        addItems(p1, [ref("/q/b", true), ref("/q/A", true), ref("/q/c", true)], randomUUIDv7(), new Set())._unsafeUnwrap();

        const page = listItems(p1, { limit: 2, offset: 0 })._unsafeUnwrap();

        expect(page.items.map((i) => i.item.entry)).toEqual(["A", "b"]);
        expect(page.total).toBe(3);
        expect(
            listItems(p1, { limit: 2, offset: 2 })
                ._unsafeUnwrap()
                .items.map((i) => i.item.entry),
        ).toEqual(["c"]);
    });

    test("a page is cut to 200 items", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        conn.transaction(() => {
            for (let i = 0; i < 1000; i += 1) itemRow(s1, { path: `/many/f${String(i).padStart(4, "0")}`, entry: `f${String(i).padStart(4, "0")}` });
        })();

        const page = listItems(p1, { limit: 500, offset: 0 })._unsafeUnwrap();

        expect(page.items).toHaveLength(ITEM_PAGE_MAX);
        expect(page.total).toBe(1000);
    });

    test("a project with no source gives no item and a total of 0", () => {
        expect(listItems(newProjectId("P1"), { limit: 10, offset: 0 })._unsafeUnwrap()).toEqual({ items: [], total: 0 });
    });

    test("a page and its total are two statements, whatever the size of the page", () => {
        const p1 = newProjectId("P1");
        add(p1, ...Array.from({ length: 30 }, (_, i) => `/q/f${i}`));
        const statements = (limit: number): number => {
            const query = spyOn(conn, "query");
            try {
                listItems(p1, { limit, offset: 0 })._unsafeUnwrap();
                return query.mock.calls.length;
            } finally {
                query.mockRestore();
            }
        };

        expect(statements(5)).toBe(2);
        expect(statements(30)).toBe(2);
    });

    test("the plan of the page searches idx_source_items_live in a co-routine, has no temporary B-tree, and reads no report", () => {
        const plan = planOf(LIST_ITEMS_SQL, "p", 10, 0);

        expect(plan[0]).toStartWith("CO-ROUTINE pg");
        expect(plan.some((detail) => detail.includes("idx_source_items_live"))).toBe(true);
        expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
        expect(plan.some((detail) => detail.includes("source_reports"))).toBe(false);
        expect(plan.some((detail) => detail.includes("SEARCH t USING PRIMARY KEY"))).toBe(true);
    });
});

describe("the source of a project", () => {
    test("a project with no source gives null, and a source gives its live items, no state, and no counts", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const added = add(p2, "/a/x", "/a/y", "/a/z");
        removeItem(p2, added.items[2]?.id ?? "", 5)._unsafeUnwrap();

        expect(getProjectSource(p1)._unsafeUnwrap()).toBeNull();
        expect(getProjectSource(p2)._unsafeUnwrap()).toMatchObject({
            source: { id: added.sourceId, kind: "local", projectId: p2 },
            itemCount: 2,
            state: null,
            countsJson: null,
        });
    });

    test("a source with a state gives the staged bytes, the pending mark, and the counts of the report with no path", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");
        const sourceId = added.sourceId ?? "";
        writeSourceState(
            sourceId,
            stateWrite({
                stagedBytes: 42,
                reportJson: JSON.stringify({ counts: { files: 3, staged: 2 }, paths: { dot: [".env"] } }),
                items: [],
            }),
        )._unsafeUnwrap();
        markProfilePending(sourceId)._unsafeUnwrap();

        const detail = getProjectSource(p1)._unsafeUnwrap();

        expect(detail?.state).toEqual({ stagedBytes: 42, profilePending: true });
        expect(parsedJson(detail?.countsJson ?? "null", z.object({ files: z.number(), staged: z.number() }))).toEqual({ files: 3, staged: 2 });
        expect(detail?.countsJson).not.toContain(".env");
    });

    test("the plan reads the source by its project and kind, the state by its key, and the live items on a partial index", () => {
        const plan = planOf(
            `SELECT s.id, (SELECT COUNT(*) FROM source_items i WHERE i.source_id = s.id AND i.removed_at IS NULL) AS item_count,
                    st.staged_bytes, json_extract(r.report, '$.counts') AS counts
             FROM sources s LEFT JOIN source_states st ON st.source_id = s.id LEFT JOIN source_reports r ON r.source_id = s.id
             WHERE s.project_id = ?1 AND s.kind = 'local'`,
            "p",
        );

        expect(plan.some((detail) => detail.includes("uq_sources_project_kind"))).toBe(true);
        // The count reads a partial index of the live items, and never `uq_source_items_entry`, which holds the tombstones too.
        expect(plan.some((detail) => detail.includes("idx_source_items_live") || detail.includes("idx_source_items_walk"))).toBe(true);
        expect(plan.some((detail) => detail.includes("uq_source_items_entry"))).toBe(false);
    });

    test("the view gives a source only once a pass made its state row, with the name of its kind", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const first = add(p1, "/a/x");
        add(p2, "/a/x");

        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([]);
        expect(getViewSource(first.sourceId ?? "")._unsafeUnwrap()).toBeNull();
        markProfilePending(first.sourceId ?? "")._unsafeUnwrap();

        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([{ id: first.sourceId ?? "", kind: "local", name: "Local files", projectId: p1 }]);
        expect(listViewSources(p2)._unsafeUnwrap()).toEqual([]);
        expect(getViewSource(first.sourceId ?? "")._unsafeUnwrap()).toEqual({ id: first.sourceId ?? "", kind: "local", name: "Local files", projectId: p1 });
    });

    test("a source that holds a tombstone is not in the view until the pass deletes the tombstone", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x", "/b/y");
        const sourceId = added.sourceId ?? "";
        const gone = added.items[0]?.id ?? "";
        markProfilePending(sourceId)._unsafeUnwrap();
        const view: ViewSource = { id: sourceId, kind: "local", name: "Local files", projectId: p1 };
        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([view]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toEqual(view);

        removeItem(p1, gone, 100)._unsafeUnwrap();

        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toBeNull();
        expect(deleteTombstones([gone])._unsafeUnwrap()).toBe(1);
        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([view]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toEqual(view);
    });

    test("a tombstone hides its own source only", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const first = add(p1, "/a/x");
        const second = add(p2, "/a/x");
        markProfilePending(first.sourceId ?? "")._unsafeUnwrap();
        markProfilePending(second.sourceId ?? "")._unsafeUnwrap();

        removeItem(p1, first.items[0]?.id ?? "", 100)._unsafeUnwrap();

        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([]);
        expect(
            listViewSources(p2)
                ._unsafeUnwrap()
                .map((source) => source.id),
        ).toEqual([second.sourceId ?? ""]);
    });

    test("a blocked source leaves both views without setting profile_pending, and the next state write clears the block and restores both views", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");
        const sourceId = added.sourceId ?? "";
        writeSourceState(sourceId, stateWrite({ stagedBytes: 7, reportJson: "{}", items: [] }))._unsafeUnwrap();
        clearProfilePending(sourceId)._unsafeUnwrap();
        const view: ViewSource = { id: sourceId, kind: "local", name: "Local files", projectId: p1 };
        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([view]);

        expect(markSourceBlocked(sourceId)._unsafeUnwrap()).toBe(1);

        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toBeNull();
        expect(conn.query("SELECT staged_bytes, profile_pending, blocked FROM source_states").all()).toEqual([
            { staged_bytes: 7, profile_pending: 0, blocked: 1 },
        ]);

        expect(writeSourceState(sourceId, stateWrite({ stagedBytes: 9, reportJson: "{}", items: [] }))._unsafeUnwrap()).toBe(1);

        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([view]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toEqual(view);
        expect(conn.query("SELECT staged_bytes, profile_pending, blocked FROM source_states").all()).toEqual([
            { staged_bytes: 9, profile_pending: 0, blocked: 0 },
        ]);
    });

    test("a state write with the block keeps the source blocked and out of both views, and a write with no block clears it", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");
        const sourceId = added.sourceId ?? "";
        const view: ViewSource = { id: sourceId, kind: "local", name: "Local files", projectId: p1 };
        writeSourceState(sourceId, stateWrite({ stagedBytes: 7, reportJson: "{}", items: [] }))._unsafeUnwrap();
        expect(getSourceState(sourceId)._unsafeUnwrap()?.blocked).toBe(false);
        expect(markSourceBlocked(sourceId)._unsafeUnwrap()).toBe(1);
        expect(getSourceState(sourceId)._unsafeUnwrap()?.blocked).toBe(true);

        expect(writeSourceState(sourceId, stateWrite({ stagedBytes: 8, reportJson: '{"n":1}', items: [], blocked: true }))._unsafeUnwrap()).toBe(1);

        expect(getSourceState(sourceId)._unsafeUnwrap()).toEqual({
            state: { stagedBytes: 8, profilePending: false },
            reportJson: '{"n":1}',
            blocked: true,
            recordsWhole: false,
            recordChanges: 0,
            unprovenPlaces: null,
        });
        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toBeNull();

        expect(writeSourceState(sourceId, stateWrite({ stagedBytes: 9, reportJson: "{}", items: [], blocked: false }))._unsafeUnwrap()).toBe(1);

        expect(getSourceState(sourceId)._unsafeUnwrap()?.blocked).toBe(false);
        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([view]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toEqual(view);
    });

    test("the first state write of a source with the block makes a blocked row", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");
        const sourceId = added.sourceId ?? "";

        expect(writeSourceState(sourceId, stateWrite({ stagedBytes: 1, reportJson: "{}", items: [], blocked: true }))._unsafeUnwrap()).toBe(1);

        expect(getSourceState(sourceId)._unsafeUnwrap()?.blocked).toBe(true);
        expect(conn.query("SELECT blocked FROM source_states").all()).toEqual([{ blocked: 1 }]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toBeNull();
    });

    test("a block of a source with no state row makes a blocked row without profile_pending, and a block of a gone source writes nothing", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");
        const sourceId = added.sourceId ?? "";

        expect(markSourceBlocked(sourceId)._unsafeUnwrap()).toBe(1);
        expect(markSourceBlocked("s9")._unsafeUnwrap()).toBe(0);

        expect(conn.query("SELECT profile_pending, blocked, source_id FROM source_states").all()).toEqual([
            { profile_pending: 0, blocked: 1, source_id: sourceId },
        ]);
        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([]);
        expect(getViewSource(sourceId)._unsafeUnwrap()).toBeNull();
    });

    test("a block hides its own source only", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        const first = add(p1, "/a/x");
        const second = add(p2, "/a/x");
        markProfilePending(first.sourceId ?? "")._unsafeUnwrap();
        markProfilePending(second.sourceId ?? "")._unsafeUnwrap();

        markSourceBlocked(first.sourceId ?? "")._unsafeUnwrap();

        expect(listViewSources(p1)._unsafeUnwrap()).toEqual([]);
        expect(getViewSource(second.sourceId ?? "")._unsafeUnwrap()?.id).toBe(second.sourceId ?? "");
    });

    test("the plans of the view search the source by its key and the tombstones on idx_source_items_tombstones, with no scan of the items", () => {
        const plans = [planOf(LIST_VIEW_SOURCES_SQL, "p"), planOf(GET_VIEW_SOURCE_SQL, "s")];

        for (const plan of plans) {
            expect(plan.some((detail) => detail.startsWith("SEARCH t USING COVERING INDEX idx_source_items_tombstones (source_id=?"))).toBe(true);
            expect(plan.some((detail) => detail.startsWith("SCAN source_items") || detail.startsWith("SCAN t"))).toBe(false);
        }
    });

    test("the row of a pass gives its id, its kind, and its project, and a gone row gives null", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x");

        expect(getSource(added.sourceId ?? "")._unsafeUnwrap()).toEqual({ id: added.sourceId ?? "", kind: "local", projectId: p1 });
        expect(getSource("s9")._unsafeUnwrap()).toBeNull();
    });

    test("the ids that name a row", () => {
        const added = add(newProjectId("P1"), "/a/x");

        expect([...listSourceIds([added.sourceId ?? "", "gone", added.sourceId ?? ""])._unsafeUnwrap()]).toEqual([added.sourceId ?? ""]);
        expect(listSourceIds([])._unsafeUnwrap().size).toBe(0);
    });
});

describe("the items of a pass in the order of the walk", () => {
    test("the pages follow the walk key, with no item twice, no tombstone, and a folder sorted with its slash", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        conn.transaction(() => {
            for (let i = 0; i < 2500; i += 1) {
                const entry = `n${String(i).padStart(4, "0")}`;
                itemRow(s1, { path: `/w/${entry}`, entry, isDir: i % 5 === 0 ? 1 : 0 });
            }
            itemRow(s1, { id: "tomb", path: "/w/gone", entry: "gone", removedAt: 5 });
        })();

        const seen: string[] = [];
        let after = "";
        for (let pages = 0; pages < 10; pages += 1) {
            const page = listItemsOfSource(s1, after, 1000)._unsafeUnwrap();
            if (page.length === 0) break;
            seen.push(...page.map((item) => item.entry));
            after = page.at(-1)?.walkKey ?? "";
        }

        expect(seen).toHaveLength(2500);
        expect(new Set(seen).size).toBe(2500);
        expect(seen).not.toContain("gone");
        expect(seen).toEqual([...seen].sort());
    });

    test("the plan of the walk page searches idx_source_items_walk, with no temporary B-tree", () => {
        const plan = planOf(LIST_WALK_ITEMS_SQL, "s1", "", 1000);

        expect(plan.some((detail) => detail.includes("idx_source_items_walk"))).toBe(true);
        expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
    });
});

describe("the consent in the walk of the items", () => {
    test("the walk gives the consent of each item, and an add that gives the consent shows in the next walk", () => {
        const p1 = newProjectId("P1");
        const yes = addItems(p1, [ref("/a/yes.csv"), ref("/a/dir", true)], randomUUIDv7(), new Set(["/a/yes.csv", "/a/dir"]))._unsafeUnwrap();
        addItems(p1, [ref("/b/no.csv")], randomUUIDv7(), new Set())._unsafeUnwrap();
        const sourceId = yes.sourceId ?? "";

        const walk = listItemsOfSource(sourceId, "", 10)._unsafeUnwrap();

        expect(walk.map((item) => [item.path, item.copyAllowed]).toSorted()).toEqual([
            ["/a/dir", true],
            ["/a/yes.csv", true],
            ["/b/no.csv", false],
        ]);

        addItems(p1, [ref("/b/no.csv")], randomUUIDv7(), new Set(["/b/no.csv"]))._unsafeUnwrap();
        expect(
            listItemsOfSource(sourceId, "", 10)
                ._unsafeUnwrap()
                .find((item) => item.path === "/b/no.csv")?.copyAllowed,
        ).toBe(true);
    });
});

describe("the state of a source", () => {
    test("the mark makes the state row, the last write keeps the mark and takes the staged bytes and the report, and the clear ends the mark", () => {
        const added = add(newProjectId("P1"), "/a/x");
        const sourceId = added.sourceId ?? "";

        expect(markProfilePending(sourceId)._unsafeUnwrap()).toBe(1);
        expect(getSourceState(sourceId)._unsafeUnwrap()).toEqual({
            state: { stagedBytes: 0, profilePending: true },
            reportJson: null,
            blocked: false,
            recordsWhole: false,
            recordChanges: 0,
            unprovenPlaces: null,
        });
        const written = writeSourceState(
            sourceId,
            stateWrite({ stagedBytes: 90, provenItems: 1, unprovenPlaces: ["x/a", "x/b"], reportJson: '{"counts":{}}' }),
        );
        expect(written._unsafeUnwrap()).toBe(1);
        expect(getSourceState(sourceId)._unsafeUnwrap()).toEqual({
            state: { stagedBytes: 90, profilePending: true },
            reportJson: '{"counts":{}}',
            blocked: false,
            recordsWhole: true,
            recordChanges: 0,
            unprovenPlaces: ["x/a", "x/b"],
        });
        expect(clearProfilePending(sourceId)._unsafeUnwrap()).toBe(1);
        expect(getSourceState(sourceId)._unsafeUnwrap()?.state.profilePending).toBe(false);
    });

    test("the mark says that the records are not whole, and it does not raise the counter", () => {
        const added = add(newProjectId("P1"), "/a/x");
        const sourceId = added.sourceId ?? "";
        writeSourceState(sourceId, stateWrite({ provenItems: 1 }))._unsafeUnwrap();

        markProfilePending(sourceId)._unsafeUnwrap();

        expect(getSourceState(sourceId)._unsafeUnwrap()).toMatchObject({ recordsWhole: false, recordChanges: 0 });
    });

    test("the mark of the records alone says that they are not whole, keeps the profile mark and the counter, and makes no row", () => {
        const projectId = newProjectId("P1");
        const sourceId = add(projectId, "/a/x").sourceId ?? "";
        expect(markRecordsNotWhole(sourceId)._unsafeUnwrap()).toBe(0);
        expect(getSourceState(sourceId)._unsafeUnwrap()).toBeNull();
        writeSourceState(sourceId, stateWrite({ provenItems: 1 }))._unsafeUnwrap();
        // The trigger of the items raises the counter, thus the next write gives a whole source with a counter of 1.
        add(projectId, "/a/y");
        writeSourceState(sourceId, stateWrite({ provenItems: 2, changesBefore: 1 }))._unsafeUnwrap();
        expect(getSourceState(sourceId)._unsafeUnwrap()).toMatchObject({ state: { profilePending: false }, recordsWhole: true, recordChanges: 1 });

        expect(markRecordsNotWhole(sourceId)._unsafeUnwrap()).toBe(1);

        expect(getSourceState(sourceId)._unsafeUnwrap()).toMatchObject({ state: { profilePending: false }, recordsWhole: false, recordChanges: 1 });
    });

    test("each write replaces the unproven places, and a value of a hand edit that is no array of strings is not known", () => {
        const added = add(newProjectId("P1"), "/a/x");
        const sourceId = added.sourceId ?? "";
        const places = (): string[] | null | undefined => getSourceState(sourceId)._unsafeUnwrap()?.unprovenPlaces;

        for (const unprovenPlaces of [["a"], [], null, ["b"]]) {
            writeSourceState(sourceId, stateWrite({ unprovenPlaces }))._unsafeUnwrap();
            expect(places()).toEqual(unprovenPlaces);
        }
        conn.run("UPDATE source_reports SET unproven_places = '[1]'");
        expect(places()).toBeNull();
    });

    /** A source with two live items and a removed one. A first write makes its state row when `hasRow`. */
    function sourceForProof(hasRow: boolean): { projectId: string; sourceId: string; changes: number } {
        const projectId = newProjectId("P1");
        const sourceId = add(projectId, "/a/x", "/a/y").sourceId ?? "";
        removeItem(projectId, add(projectId, "/a/gone").items[0]?.id ?? "", 5)._unsafeUnwrap();
        if (hasRow) markProfilePending(sourceId)._unsafeUnwrap();
        return { projectId, sourceId, changes: getSourceState(sourceId)._unsafeUnwrap()?.recordChanges ?? 0 };
    }

    const rows = [
        ["a new row", false],
        ["a row that exists", true],
    ] as const;

    test.each(rows)("a write makes the records whole in %s when the pass proved each live item and no writer came between", (_name, hasRow) => {
        const { projectId, sourceId, changes } = sourceForProof(hasRow);

        expect(writeSourceState(sourceId, stateWrite({ provenItems: 2, changesBefore: changes }))._unsafeUnwrap()).toBe(1);

        expect(getSourceState(sourceId)._unsafeUnwrap()).toMatchObject({ recordsWhole: true, recordChanges: changes });
        expect(getProjectSource(projectId)._unsafeUnwrap()?.state).toEqual({ stagedBytes: 1, profilePending: hasRow });
    });

    test.each(rows)("a write leaves the records not whole in %s when the count of the proven items is not the count of the live items", (_name, hasRow) => {
        const { sourceId, changes } = sourceForProof(hasRow);

        for (const provenItems of [0, 1, 3]) {
            writeSourceState(sourceId, stateWrite({ provenItems: 2, changesBefore: changes }))._unsafeUnwrap();
            expect(writeSourceState(sourceId, stateWrite({ provenItems, changesBefore: changes }))._unsafeUnwrap()).toBe(1);

            expect(getSourceState(sourceId)._unsafeUnwrap()?.recordsWhole).toBe(false);
        }
    });

    test.each(rows)("a write leaves the records not whole in %s when the counter is not the one of the start of the pass", (_name, hasRow) => {
        const { sourceId, changes } = sourceForProof(hasRow);

        expect(writeSourceState(sourceId, stateWrite({ provenItems: 2, changesBefore: changes + 1 }))._unsafeUnwrap()).toBe(1);

        expect(getSourceState(sourceId)._unsafeUnwrap()).toMatchObject({ recordsWhole: false, recordChanges: changes });
    });

    test("a download beside a pass leaves the records not whole, and the next pass makes them whole", () => {
        const added = add(newProjectId("P1"), "/a/x");
        const sourceId = added.sourceId ?? "";
        markProfilePending(sourceId)._unsafeUnwrap();
        const atStart = getSourceState(sourceId)._unsafeUnwrap()?.recordChanges ?? -1;

        writeArrivedFiles(sourceId, [{ path: "x/new", versionTag: "1:1:1", sizeBytes: 1, sha256: "a".repeat(64), identity: "i" }])._unsafeUnwrap();
        writeSourceState(sourceId, stateWrite({ provenItems: 1, changesBefore: atStart }))._unsafeUnwrap();
        expect(getSourceState(sourceId)._unsafeUnwrap()?.recordsWhole).toBe(false);
        const next = getSourceState(sourceId)._unsafeUnwrap()?.recordChanges ?? -1;
        writeSourceState(sourceId, stateWrite({ provenItems: 1, changesBefore: next }))._unsafeUnwrap();

        expect(getSourceState(sourceId)._unsafeUnwrap()?.recordsWhole).toBe(true);
    });

    test("the plan of the state upsert counts the live items on a partial index", () => {
        const plan = conn
            .query<{ detail: string }, Record<string, string | number>>(`EXPLAIN QUERY PLAN ${UPSERT_SOURCE_STATE_SQL}`)
            .all({ $sourceId: "s", $provenItems: 1, $stagedBytes: 1, $blocked: 0, $changesBefore: 0 })
            .map((row) => row.detail);

        expect(plan.some((detail) => detail.startsWith("SEARCH source_items USING INDEX idx_source_items_") && detail.endsWith("(source_id=?)"))).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN source_items"))).toBe(false);
    });

    test("a source with no pass has no state, and a clear of it changes nothing", () => {
        const added = add(newProjectId("P1"), "/a/x");

        expect(getSourceState(added.sourceId ?? "")._unsafeUnwrap()).toBeNull();
        expect(clearProfilePending(added.sourceId ?? "")._unsafeUnwrap()).toBe(0);
    });

    test("a write for a gone source gives 0, and no row exists", () => {
        expect(markProfilePending("s9")._unsafeUnwrap()).toBe(0);
        expect(writeSourceState("s9", stateWrite({ items: [outcome("i9")] }))._unsafeUnwrap()).toBe(0);

        for (const table of ["source_states", "source_reports", "source_item_states"]) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    });

    test("the detail of one source reads the whole report, and null with no report", () => {
        const p1 = newProjectId("P1");
        const withReport = add(p1, "/a/x");
        const without = add(newProjectId("P2"), "/a/x");
        const paths = Array.from({ length: 100 }, (_, i) => `skipped/${i}`);
        writeSourceState(
            withReport.sourceId ?? "",
            stateWrite({
                stagedBytes: 1,
                reportJson: JSON.stringify({ counts: { files: 1 }, paths: { dot: paths } }),
                items: [],
            }),
        )._unsafeUnwrap();
        markProfilePending(without.sourceId ?? "")._unsafeUnwrap();

        const report = parsedJson(
            getSourceReport(withReport.sourceId ?? "")._unsafeUnwrap() ?? "null",
            z.object({ paths: z.object({ dot: z.array(z.string()) }) }),
        );

        expect(report.paths.dot).toEqual(paths);
        expect(getSourceReport(without.sourceId ?? "")._unsafeUnwrap()).toBeNull();
        expect(getSourceReport("s9")._unsafeUnwrap()).toBeNull();
    });

    test("a pass writes the outcome of each live item, drops the outcome of a tombstone, and succeeds", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/q/a", "/q/b", "/q/c");
        const [i1, i2, i3] = added.items;
        removeItem(p1, i3?.id ?? "", 5)._unsafeUnwrap();

        const changes = writeSourceState(
            added.sourceId ?? "",
            stateWrite({
                stagedBytes: 90,
                reportJson: "{}",
                items: [
                    outcome(i1?.id ?? ""),
                    outcome(i2?.id ?? "", { state: "refused", rule: "protected_folder", stagedFiles: 0, stagedBytes: 0, skippedFiles: 0 }),
                    outcome(i3?.id ?? ""),
                ],
            }),
        )._unsafeUnwrap();

        expect(changes).toBe(1);
        expect(getSourceState(added.sourceId ?? "")._unsafeUnwrap()?.recordsWhole).toBe(false);
        expect(
            conn
                .query("SELECT item_id, state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files FROM source_item_states ORDER BY item_id")
                .all(),
        ).toEqual(
            [
                { item_id: i1?.id, state: "staged", rule: null, reason: null, staged_files: 3, staged_bytes: 90, skipped_files: 1, refused_files: 0 },
                {
                    item_id: i2?.id,
                    state: "refused",
                    rule: "protected_folder",
                    reason: null,
                    staged_files: 0,
                    staged_bytes: 0,
                    skipped_files: 0,
                    refused_files: 0,
                },
            ].sort((a, b) => (a.item_id ?? "").localeCompare(b.item_id ?? "")),
        );
    });

    test("an item state that breaks a check rolls the write back", () => {
        const added = add(newProjectId("P1"), "/q/a");

        const error = writeSourceState(
            added.sourceId ?? "",
            stateWrite({
                stagedBytes: 7,
                reportJson: "{}",
                items: [outcome(added.items[0]?.id ?? "", { state: "refused", rule: null })],
            }),
        )._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "check" });
        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
    });

    test("a write sends one upsert of the items for each chunk of 1000, and an unchanged pass changes no row", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const ids: string[] = [];
        conn.transaction(() => {
            for (let i = 0; i < 2000; i += 1) ids.push(itemRow(s1, { path: `/b/f${String(i).padStart(4, "0")}`, entry: `f${String(i).padStart(4, "0")}` }));
        })();
        const items = ids.map((id) => outcome(id));
        writeSourceState(s1, stateWrite({ items }))._unsafeUnwrap();
        const before = conn.query<{ total: number }, []>("SELECT total_changes() AS total").get()?.total ?? 0;
        const query = spyOn(conn, "query");
        try {
            writeSourceState(s1, stateWrite({ items }))._unsafeUnwrap();
            const upserts = query.mock.calls.filter((call) => call[0].includes("INTO source_item_states"));
            expect(upserts).toHaveLength(2);
        } finally {
            query.mockRestore();
        }
        const after = conn.query<{ total: number }, []>("SELECT total_changes() AS total").get()?.total ?? 0;

        // The state row and the report row are the two rows that the second write changes.
        expect(after - before).toBe(2);
        expect(count("SELECT COUNT(*) AS n FROM source_item_states")).toBe(2000);
    });

    test("a write reads a generator one chunk at a time, and writes each chunk before it reads the next", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const total = 2 * ITEM_STATE_CHUNK + 500;
        const ids: string[] = [];
        conn.transaction(() => {
            for (let i = 0; i < total; i += 1) ids.push(itemRow(s1, { path: `/b/f${String(i).padStart(5, "0")}`, entry: `f${String(i).padStart(5, "0")}` }));
        })();
        const written: number[] = [];
        function* outcomes(): Generator<ItemPassOutcome> {
            for (const [i, id] of ids.entries()) {
                if (i % ITEM_STATE_CHUNK === 0) written.push(count("SELECT COUNT(*) AS n FROM source_item_states"));
                yield outcome(id);
            }
        }
        const query = spyOn(conn, "query");
        try {
            expect(writeSourceState(s1, stateWrite({ items: outcomes() }))._unsafeUnwrap()).toBe(1);
            expect(query.mock.calls.filter((call) => call[0].includes("INTO source_item_states"))).toHaveLength(3);
        } finally {
            query.mockRestore();
        }

        expect(written).toEqual([0, ITEM_STATE_CHUNK, 2 * ITEM_STATE_CHUNK]);
        expect(count("SELECT COUNT(*) AS n FROM source_item_states")).toBe(total);
    });

    test("a generator that throws rolls back the write and gives mutation_failed", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const ids: string[] = [];
        conn.transaction(() => {
            for (let i = 0; i < ITEM_STATE_CHUNK + 10; i += 1)
                ids.push(itemRow(s1, { path: `/b/f${String(i).padStart(5, "0")}`, entry: `f${String(i).padStart(5, "0")}` }));
        })();
        function* broken(): Generator<ItemPassOutcome> {
            for (const id of ids.slice(0, ITEM_STATE_CHUNK + 5)) yield outcome(id);
            throw new Error("the spool read failed");
        }

        const error = writeSourceState(s1, stateWrite({ items: broken() }))._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "mutation_failed", op: "writeSourceState" });
        expect(count("SELECT COUNT(*) AS n FROM source_item_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_reports")).toBe(0);
    });

    test("a pass that changes 100 outcomes writes those rows", () => {
        const p1 = newProjectId("P1");
        const s1 = sourceRow(p1);
        const ids: string[] = [];
        conn.transaction(() => {
            for (let i = 0; i < 500; i += 1) ids.push(itemRow(s1, { path: `/b/f${String(i).padStart(4, "0")}`, entry: `f${String(i).padStart(4, "0")}` }));
        })();
        writeSourceState(s1, stateWrite({ items: ids.map((id) => outcome(id)) }))._unsafeUnwrap();
        const before = conn.query<{ total: number }, []>("SELECT total_changes() AS total").get()?.total ?? 0;

        writeSourceState(
            s1,
            stateWrite({
                stagedBytes: 1,
                reportJson: "{}",
                items: ids.map((id, i) => outcome(id, { stagedFiles: i < 100 ? 4 : 3 })),
            }),
        )._unsafeUnwrap();

        expect((conn.query<{ total: number }, []>("SELECT total_changes() AS total").get()?.total ?? 0) - before).toBe(102);
    });
});

describe("the delete of a project", () => {
    test("a project with an analysis gives project_not_empty, and the project, its source, and its items stay", () => {
        const p1 = newProjectId("P1");
        add(p1, "/a/x");
        conn.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('anc', 1, 1, '/data/trial', 1, 1)");
        conn.run(`INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES ('a1', 1, 1, 'a1', 'a1', 'anc', '${p1}')`);

        expect(deleteProject(p1)._unsafeUnwrapErr()).toEqual({ type: "project_not_empty", projectId: p1 });

        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(1);
    });

    test("an empty project goes with its source, its items, its states, and its report, and gives the source id", () => {
        const p1 = newProjectId("P1");
        const added = add(p1, "/a/x", "/a/y");
        writeSourceState(
            added.sourceId ?? "",
            stateWrite({
                stagedBytes: 1,
                reportJson: "{}",
                items: [outcome(added.items[0]?.id ?? "")],
            }),
        )._unsafeUnwrap();
        removeItem(p1, added.items[1]?.id ?? "", 5)._unsafeUnwrap();

        const deleted = deleteProject(p1)._unsafeUnwrap();

        expect(deleted).toEqual({ deleted: 1, deletedSourceIds: [added.sourceId ?? ""] });
        for (const table of ["projects", "sources", "source_items", "source_item_states", "source_states", "source_reports"]) {
            expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
        }
    });

    test("a project with no source gives no source id, and a gone project deletes nothing", () => {
        const p1 = newProjectId("P1");

        expect(deleteProject(p1)._unsafeUnwrap()).toEqual({ deleted: 1, deletedSourceIds: [] });
        expect(deleteProject(p1)._unsafeUnwrap()).toEqual({ deleted: 0, deletedSourceIds: [] });
    });
});
