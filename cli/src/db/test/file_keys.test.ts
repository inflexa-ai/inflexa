import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { asStr256 } from "../../lib/types.ts";
import { buildAnalysis } from "../../test_support/builders.ts";
import { freshDb, insertTestAnalysis } from "../../test_support/db.ts";
import type { FileKeyFact, FileKeyOwner, FileKeyRow } from "../../types/file_key.ts";
import { migrations, runMigrations } from "../primary_migrations.ts";
import {
    addFileKey,
    clearStagedFileHashes,
    createProject,
    deleteAnalysis,
    deleteProject,
    insertAnchor,
    LIFT_FILE_KEYS_SQL,
    PLACE_FILE_KEYS_SQL,
    settleFileKeys,
    writeStagedFiles,
} from "../primary_mutation.ts";
import {
    LIST_KEY_ROWS_SQL,
    LIST_STAGED_PLACES_SQL,
    LIST_STAGED_SINCE_SQL,
    listFileKeys,
    listFileKeysSql,
    listKeyRows,
    listStagedAt,
    listStagedPlaces,
    listStagedSince,
    STAGED_FILE_PAGE,
    STAGED_FILES_AT_SQL,
} from "../primary_query.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

/** A project with one source. */
function sourceOf(name: string): { projectId: string; owner: FileKeyOwner } {
    const projectId = createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
    const id = `s-${name}`;
    conn.query("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES (?, 1, 1, 'local', ?)").run(id, projectId);
    return { projectId, owner: { kind: "index_root", id } };
}

function analysisOf(id: string): FileKeyOwner {
    insertAnchor({ id: `n-${id}`, createdAt: 1, updatedAt: 1, cachedPath: `/tmp/${id}`, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    const projectId = createProject({ name: asStr256(`of ${id}`), description: null, tags: [] })._unsafeUnwrap().id;
    insertTestAnalysis(buildAnalysis({ id, name: asStr256(id), slug: id, anchorId: `n-${id}`, projectId }));
    return { kind: "analysis", id };
}

const hashOf = (letter: string): string => letter.repeat(64);

/** The mtime of the content `letter`: past the integers that a JS number holds, thus a lossy step shows. */
const mtimeOf = (letter: string): bigint => 1_766_000_000_000_000_001n + BigInt(letter.charCodeAt(0));

/** The records of a source: each path holds the content of its letter. */
function record(owner: FileKeyOwner, contents: Record<string, string>): void {
    writeStagedFiles(
        owner.id,
        Object.entries(contents).map(([path, letter]) => ({
            path,
            versionTag: `${letter.charCodeAt(0)}:${mtimeOf(letter)}:7`,
            sizeBytes: letter.charCodeAt(0),
            sha256: hashOf(letter),
        })),
    )._unsafeUnwrap();
}

/** The row `key`, found to belong to another file, whose own file is now at `movedTo`. */
const overOf = (key: string, movedTo: string | null = null): { key: string; movedTo: string | null } => ({ key, movedTo });

function add(owner: FileKeyOwner, key: string, path: string, over: string | null = null): FileKeyRow {
    return addFileKey(owner, { key, path, identity: `id-${key}`, over: over === null ? null : overOf(over) })._unsafeUnwrap();
}

function rowsOf(owner: FileKeyOwner): Map<string, FileKeyRow> {
    return new Map(
        listFileKeys(owner)
            ._unsafeUnwrap()
            .map((row) => [row.key, row]),
    );
}

/** Where each row is: its path, or `gone` and its last path. */
function placesOf(owner: FileKeyOwner): Record<string, string> {
    return Object.fromEntries([...rowsOf(owner)].map(([key, row]) => [key, row.goneAt === null ? row.path : `gone ${row.path}`]));
}

const fact = (key: string, path: string, identity: string | null = `id-${key}`): FileKeyFact => ({ key, path, identity });

const settle = (owner: FileKeyOwner, facts: FileKeyFact[] = []): number => settleFileKeys(owner.id, facts)._unsafeUnwrap();

describe("addFileKey", () => {
    test("gives the row, not gone", () => {
        const { owner } = sourceOf("add");

        const row = addFileKey(owner, { key: "k", path: "a.tiff", identity: null, over: null })._unsafeUnwrap();

        expect(row).toMatchObject({ key: "k", path: "a.tiff", identity: null, goneAt: null, owner });
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([row]);
    });

    test("gives back the row of a key that exists, and writes nothing", () => {
        const { owner } = sourceOf("again");
        const first = add(owner, "k", "a.tiff");

        expect(add(owner, "k", "b.tiff")).toEqual(first);
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([first]);
    });

    test("holds one live row for a path: the row that was there is gone", () => {
        const { owner } = sourceOf("path");
        add(owner, "old", "a.tiff");

        add(owner, "new", "a.tiff", "old");

        expect(placesOf(owner)).toEqual({ new: "a.tiff", old: "gone a.tiff" });
        expect(() => conn.run("UPDATE file_keys SET gone_at = NULL WHERE key = 'old'")).toThrow(
            "UNIQUE constraint failed: file_keys.source_id, file_keys.path",
        );
    });

    const identities = [
        ["with an identity", "id-new"],
        ["with no identity", null],
    ] as const;

    test.each(identities)("gives back a live row of the path that the caller did not see, %s, and writes nothing", (_name, identity) => {
        const { owner } = sourceOf("between");
        const input = { key: "new", path: "a.csv", identity };
        add(owner, "seen", "a.csv");
        const between = add(owner, "between", "a.csv", "seen");
        const before = rowsOf(owner);

        for (const over of [null, overOf("seen"), overOf("seen", "b.csv")]) {
            expect(addFileKey(owner, { ...input, over })._unsafeUnwrap()).toEqual(between);
        }
        expect(rowsOf(owner)).toEqual(before);
    });

    test.each(identities)("marks the row `over` with no `movedTo` as gone and gives its path to the new key, %s", (_name, identity) => {
        const { owner } = sourceOf("over");
        add(owner, "seen", "a.csv");

        const row = addFileKey(owner, { key: "new", path: "a.csv", identity, over: overOf("seen") })._unsafeUnwrap();

        expect(row).toMatchObject({ key: "new", path: "a.csv", identity, goneAt: null });
        expect(placesOf(owner)).toEqual({ new: "a.csv", seen: "gone a.csv" });
    });

    test("moves the row `over` to `movedTo`, where it stays live, and gives its old path to the new key", () => {
        const { owner } = sourceOf("moved");
        const run = analysisOf("a1");
        add(run, "other-owner", "b.csv");
        add(owner, "gone-there", "b.csv");
        conn.query("UPDATE file_keys SET gone_at = 5 WHERE key = 'gone-there'").run();
        add(owner, "seen", "a.csv");

        const row = addFileKey(owner, { key: "new", path: "a.csv", identity: "id-new", over: overOf("seen", "b.csv") })._unsafeUnwrap();

        expect(row).toMatchObject({ key: "new", path: "a.csv", goneAt: null });
        expect(placesOf(owner)).toEqual({ new: "a.csv", seen: "b.csv", "gone-there": "gone b.csv" });
        expect(rowsOf(owner).get("seen")).toMatchObject({ identity: "id-seen", goneAt: null, updatedAt: row.createdAt });
    });

    test.each([
        ["a live row of the owner has `movedTo`", "taken.csv"],
        ["`movedTo` is the path itself", "a.csv"],
    ])("marks the row `over` as gone when %s", (_name, movedTo) => {
        const { owner } = sourceOf("taken");
        add(owner, "holder", "taken.csv");
        add(owner, "seen", "a.csv");

        addFileKey(owner, { key: "new", path: "a.csv", identity: null, over: overOf("seen", movedTo) })._unsafeUnwrap();

        expect(placesOf(owner)).toEqual({ new: "a.csv", seen: "gone a.csv", holder: "taken.csv" });
    });

    test("keeps the row `over` at its path when the new row fails", () => {
        const { owner } = sourceOf("rollback");
        add(owner, "seen", "a.csv");
        const before = rowsOf(owner);

        const result = addFileKey(owner, { key: "", path: "a.csv", identity: null, over: overOf("seen", "b.csv") });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check" });
        expect(rowsOf(owner)).toEqual(before);
    });

    test("adds a key with no identity over a gone row of the path", () => {
        const { owner } = sourceOf("gone-copy");
        add(owner, "old", "a.csv");
        conn.query("UPDATE file_keys SET gone_at = 5 WHERE key = 'old'").run();

        const row = addFileKey(owner, { key: "new", path: "a.csv", identity: null, over: null })._unsafeUnwrap();

        expect(row).toMatchObject({ key: "new", goneAt: null });
        expect(placesOf(owner)).toEqual({ old: "gone a.csv", new: "a.csv" });
    });

    test("holds the same key and path one time in each owner", () => {
        const { owner } = sourceOf("two");
        const run = analysisOf("a1");

        add(owner, "k", "a.tiff");
        add(run, "k", "a.tiff");

        expect(placesOf(owner)).toEqual({ k: "a.tiff" });
        expect(placesOf(run)).toEqual({ k: "a.tiff" });
        expect(rowsOf(run).get("k")?.owner).toEqual(run);
    });

    test("fails on the foreign key for an owner that is gone", () => {
        const input = { key: "k", path: "a", identity: null, over: null };

        const result = addFileKey({ kind: "analysis", id: "none" }, input);

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
    });

    test.each([
        ["an empty key", { key: "" }],
        ["a key of 201 characters", { key: "k".repeat(201) }],
        ["an empty path", { path: "" }],
        ["an empty identity", { identity: "" }],
    ])("refuses %s", (_name, bad) => {
        const { owner } = sourceOf("bad");

        const result = addFileKey(owner, { key: "k", path: "a", identity: null, over: null, ...bad });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check" });
    });

    test("takes a key of 200 characters", () => {
        const { owner } = sourceOf("long");

        expect(add(owner, "é".repeat(200), "a").key).toHaveLength(200);
    });

    test.each(["created_at", "updated_at", "gone_at"])("holds %s to an integer that is not negative", (column) => {
        const { owner } = sourceOf("times");
        add(owner, "k", "a");

        for (const bad of [-1, 1.5, "soon"]) {
            expect(() => conn.query(`UPDATE file_keys SET ${column} = ?`).run(bad)).toThrow("CHECK constraint failed");
        }
    });

    test("never changes a key, and holds a row to one owner", () => {
        const { owner } = sourceOf("fixed");
        const run = analysisOf("a1");
        add(owner, "k", "a");

        expect(() => conn.run("UPDATE file_keys SET key = 'other'")).toThrow("file_keys.key never changes");
        expect(() => conn.query("UPDATE file_keys SET analysis_id = ?").run(run.id)).toThrow("CHECK constraint failed");
        expect(() => conn.run("UPDATE file_keys SET source_id = NULL")).toThrow("CHECK constraint failed");
    });
});

describe("settleFileKeys", () => {
    /** A source with a live row of each key at its path. */
    function sourceWith(files: Record<string, string>): FileKeyOwner {
        const { owner } = sourceOf("p");
        for (const [key, path] of Object.entries(files)) add(owner, key, path);
        return owner;
    }

    const changes = (): unknown => conn.query("SELECT total_changes() AS n").get();

    test("gives a row the path and the identity of its fact, and writes nothing the next time", () => {
        const owner = sourceWith({ k: "a" });

        expect(settle(owner, [fact("k", "b", "id-new")])).toBe(1);

        expect(rowsOf(owner).get("k")).toMatchObject({ path: "b", identity: "id-new", goneAt: null });
        const before = changes();
        expect(settle(owner, [fact("k", "b", "id-new")])).toBe(0);
        expect(changes()).toEqual(before);
    });

    test("gives a row the identity of its fact, also when that is none", () => {
        const owner = sourceWith({ k: "a" });

        expect(settle(owner, [fact("k", "a", null)])).toBe(1);

        expect(rowsOf(owner).get("k")).toMatchObject({ path: "a", identity: null, goneAt: null });
    });

    test("marks a live row with no fact as gone, whatever the records hold", () => {
        const { owner } = sourceOf("p");
        record(owner, { a: "a", b: "b" });
        add(owner, "moved", "a");
        add(owner, "stays", "b");
        conn.query("DELETE FROM staged_files WHERE source_id = ? AND path = 'a'").run(owner.id);
        record(owner, { c: "a" });

        expect(settle(owner)).toBe(2);

        expect(placesOf(owner)).toEqual({ moved: "gone a", stays: "gone b" });
    });

    test("keeps a gone row and its time when it has no fact, and brings it back by a fact", () => {
        const { owner } = sourceOf("p");
        record(owner, { a: "a" });
        add(owner, "k", "a");
        conn.run("UPDATE file_keys SET gone_at = 5");
        const gone = rowsOf(owner);

        expect(settle(owner)).toBe(0);
        expect(rowsOf(owner)).toEqual(gone);

        expect(settle(owner, [fact("k", "b")])).toBe(1);
        expect(placesOf(owner)).toEqual({ k: "b" });
    });

    test("writes an exchange of two paths", () => {
        const owner = sourceWith({ one: "a", two: "b" });

        expect(settle(owner, [fact("one", "b"), fact("two", "a")])).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "b", two: "a" });
    });

    test("writes a chain: a to b, b to c", () => {
        const owner = sourceWith({ one: "a", two: "b" });

        expect(settle(owner, [fact("one", "b"), fact("two", "c")])).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "b", two: "c" });
    });

    test("takes the path of a live row that it has no fact for", () => {
        const owner = sourceWith({ one: "a", two: "b" });

        expect(settle(owner, [fact("one", "b")])).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "b", two: "gone b" });
    });

    test("takes the first of two facts of one path or one key, and passes a key with no row", () => {
        const owner = sourceWith({ one: "a", two: "b" });

        settle(owner, [fact("none", "c"), fact("one", "c"), fact("two", "c"), fact("one", "d")]);

        expect(placesOf(owner)).toEqual({ one: "c", two: "gone b" });
    });

    test("sends the same statements for any count of rows, and reads no record", () => {
        const statementsOf = (count: number): string[] => {
            const { owner } = sourceOf(`n${count}`);
            const keys = Array.from({ length: count }, (_, i) => `k${i}`);
            for (const key of keys) add(owner, key, `a/${key}`);
            const queries = spyOn(conn, "query");
            expect(
                settle(
                    owner,
                    keys.map((key) => fact(key, `b/${key}`)),
                ),
            ).toBe(count);
            const statements = queries.mock.calls.map(([sql]) => sql);
            queries.mockRestore();
            return statements;
        };

        const few = statementsOf(2);

        expect(statementsOf(50)).toEqual(few);
        expect(few.filter((sql) => sql.includes("staged_files"))).toEqual([]);
    });

    test("writes only the rows of its source", () => {
        const { owner } = sourceOf("mine");
        const other = sourceOf("other").owner;
        const run = analysisOf("a1");
        for (const each of [owner, other, run]) add(each, "k", "a");

        expect(settle(owner)).toBe(1);

        expect(placesOf(other)).toEqual({ k: "a" });
        expect(placesOf(run)).toEqual({ k: "a" });
    });
});

describe("listStagedAt", () => {
    test("gives the size and each digit of the mtime of the records of the source at the paths", () => {
        const { owner } = sourceOf("at");
        const other = sourceOf("other").owner;
        record(owner, { a: "a", b: "b", "no-hash": "c", unasked: "d" });
        record(other, { a: "e", elsewhere: "e" });
        clearStagedFileHashes(owner.id, ["no-hash"])._unsafeUnwrap();

        const listed = listStagedAt(owner.id, ["b", "a", "no-hash", "elsewhere", "none", "a"])._unsafeUnwrap();

        expect(listed.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
            { path: "a", sizeBytes: 97, mtimeNs: String(mtimeOf("a")) },
            { path: "b", sizeBytes: 98, mtimeNs: String(mtimeOf("b")) },
            { path: "no-hash", sizeBytes: 99, mtimeNs: String(mtimeOf("c")) },
        ]);
    });

    test("gives nothing for no path", () => {
        const { owner } = sourceOf("at");
        record(owner, { a: "a" });

        expect(listStagedAt(owner.id, [])._unsafeUnwrap()).toEqual([]);
    });
});

describe("a delete of the owner", () => {
    test("of an analysis deletes its rows", () => {
        const run = analysisOf("a1");
        add(run, "k", "a");

        deleteAnalysis(run.id)._unsafeUnwrap();

        expect(conn.query("SELECT COUNT(*) AS n FROM file_keys").get()).toEqual({ n: 0 });
    });

    test("of a project deletes the rows of its source", () => {
        const { projectId, owner } = sourceOf("p");
        add(owner, "k", "a");

        deleteProject(projectId)._unsafeUnwrap();

        expect(conn.query("SELECT COUNT(*) AS n FROM file_keys").get()).toEqual({ n: 0 });
    });
});

describe("listStagedSince", () => {
    test("gives the paths staged at or after the time, in pages by path, with no record that has no hash", () => {
        const { owner } = sourceOf("since");
        const paths = Array.from({ length: STAGED_FILE_PAGE + 3 }, (_, i) => `f/${String(i).padStart(5, "0")}`);
        record(owner, Object.fromEntries([...paths, "old", "no-hash"].map((path) => [path, "a"])));
        conn.query("UPDATE staged_files SET staged_at = iif(path = 'old', 99, 100) WHERE source_id = ?").run(owner.id);
        clearStagedFileHashes(owner.id, ["no-hash"])._unsafeUnwrap();

        const first = listStagedSince(owner.id, 100, null)._unsafeUnwrap();
        const second = listStagedSince(owner.id, 100, first.at(-1) ?? null)._unsafeUnwrap();

        expect(first).toHaveLength(STAGED_FILE_PAGE);
        expect([...first, ...second]).toEqual(paths);
    });
});

describe("listKeyRows", () => {
    test("gives each row of any owner with an asked key, live or gone, and nothing for an unknown key", () => {
        const { owner } = sourceOf("rows");
        const run = analysisOf("a1");
        add(owner, "live", "a");
        add(owner, "gone", "b");
        add(owner, "of-both", "c");
        add(run, "of-both", "c");
        addFileKey(run, { key: "no-identity", path: "d", identity: null, over: null })._unsafeUnwrap();
        add(owner, "not-asked", "e");
        conn.query("UPDATE file_keys SET gone_at = 5 WHERE key = 'gone' OR (key = 'of-both' AND source_id IS NOT NULL)").run();

        const rows = listKeyRows(["live", "gone", "of-both", "of-both", "no-identity", "unknown"])._unsafeUnwrap();

        expect(rows.sort((x, y) => x.key.localeCompare(y.key) || Number(x.isLive) - Number(y.isLive))).toEqual([
            { key: "gone", identity: "id-gone", isLive: false },
            { key: "live", identity: "id-live", isLive: true },
            { key: "no-identity", identity: null, isLive: true },
            { key: "of-both", identity: "id-of-both", isLive: false },
            { key: "of-both", identity: "id-of-both", isLive: true },
        ]);
    });

    test("gives an empty list for an empty list", () => {
        const { owner } = sourceOf("empty");
        add(owner, "k", "a");

        expect(listKeyRows([])._unsafeUnwrap()).toEqual([]);
    });
});

describe("listStagedPlaces", () => {
    test("gives each record of each source one time, in pages in the order of the source and the path", () => {
        const first = sourceOf("a").owner;
        const second = sourceOf("b").owner;
        const paths = (count: number): string[] => Array.from({ length: count }, (_, i) => `f/${String(i).padStart(5, "0")}`);
        // The paths of the second source sort below the path of the cursor, thus a bound on the path alone would skip them.
        record(second, Object.fromEntries(paths(STAGED_FILE_PAGE).map((path) => [path, "a"])));
        record(first, Object.fromEntries(paths(STAGED_FILE_PAGE + 2).map((path) => [path, "a"])));

        const pages = [listStagedPlaces(null)._unsafeUnwrap()];
        for (let page = pages[0]; page?.length === STAGED_FILE_PAGE; pages.push(page)) page = listStagedPlaces(page.at(-1) ?? null)._unsafeUnwrap();

        expect(pages.map((page) => page.length)).toEqual([STAGED_FILE_PAGE, STAGED_FILE_PAGE, 2]);
        expect(pages.flat()).toEqual([
            ...paths(STAGED_FILE_PAGE + 2).map((path) => ({ sourceId: first.id, path })),
            ...paths(STAGED_FILE_PAGE).map((path) => ({ sourceId: second.id, path })),
        ]);
    });

    test("gives an empty page for an empty table", () => {
        expect(listStagedPlaces(null)._unsafeUnwrap()).toEqual([]);
    });
});

describe("the plans", () => {
    function planOf(sql: string, ...params: (string | number)[]): string[] {
        return conn
            .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...params)
            .map((row) => row.detail);
    }

    test("the rows of an owner are one range of the index of the keys", () => {
        expect(planOf(listFileKeysSql("source_id"), "s")).toEqual(["SEARCH file_keys USING INDEX uq_file_keys_source_key (source_id=?)"]);
        expect(planOf(listFileKeysSql("analysis_id"), "a")).toEqual(["SEARCH file_keys USING INDEX uq_file_keys_analysis_key (analysis_id=?)"]);
    });

    test("a page of the staged paths is one range of the key of the records, with no sort", () => {
        expect(planOf(LIST_STAGED_SINCE_SQL, "s", "", 0, STAGED_FILE_PAGE)).toEqual(["SEARCH staged_files USING PRIMARY KEY (source_id=? AND path>?)"]);
    });

    test("a page of the places of all sources is one range of the key of the records, with no sort", () => {
        expect(planOf(LIST_STAGED_PLACES_SQL, "s", "a", STAGED_FILE_PAGE)).toEqual(["SEARCH staged_files USING PRIMARY KEY ((source_id,path)>(?,?))"]);
    });

    test("the rows of a list of keys are one read of the table", () => {
        const reads = planOf(LIST_KEY_ROWS_SQL, "[]").filter((line) => line.includes("file_keys"));

        expect(reads).toEqual(["SCAN file_keys"]);
    });

    test("the records at a set of paths are lookups of the key", () => {
        expect(planOf(STAGED_FILES_AT_SQL, "s", "[]")[0]).toBe("SEARCH staged_files USING PRIMARY KEY (source_id=? AND path=?)");
    });

    test("each changed row of a settle is one lookup of the index of the keys", () => {
        const lookup = "file_keys USING COVERING INDEX uq_file_keys_source_key (source_id=? AND key=?)";

        expect(planOf(PLACE_FILE_KEYS_SQL, "s", 1, "[]")).toEqual(["MATERIALIZE c", "SCAN json_each VIRTUAL TABLE INDEX 1:", "SCAN c", `SEARCH ${lookup}`]);
        expect(planOf(LIFT_FILE_KEYS_SQL, "s", 1, "[]")[0]).toBe("SEARCH file_keys USING INDEX uq_file_keys_source_key (source_id=? AND key=?)");
    });
});

describe("the migration of file_keys", () => {
    // The test finds the migration by its statement, thus it holds no version number of its own.
    const version = migrations.find((m) => m.up.includes("CREATE TABLE file_keys"))?.version ?? Number.NaN;

    test("makes an empty table in a database at the version before it, and changes no row", () => {
        const db = new Database(":memory:");
        db.run("PRAGMA foreign_keys = ON");
        runMigrations(
            db,
            migrations.filter((m) => m.version < version),
        )._unsafeUnwrap();
        db.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
        db.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local', 'p1')");
        db.run("INSERT INTO staged_files (path, version_tag, size_bytes, sha256, staged_at, source_id) VALUES ('a', '1:1:1', 1, NULL, NULL, 's1')");
        const rows = (): unknown[][] => ["projects", "sources", "staged_files"].map((table) => db.query(`SELECT * FROM ${table}`).all());
        const before = rows();

        runMigrations(db, migrations)._unsafeUnwrap();

        expect(version).toBe(20);
        expect(rows()).toEqual(before);
        expect(db.query("SELECT * FROM file_keys").all()).toEqual([]);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(db.query("SELECT name FROM pragma_table_info('file_keys') ORDER BY cid").all()).toEqual(
            ["created_at", "updated_at", "key", "path", "identity", "gone_at", "source_id", "analysis_id"].map((name) => ({
                name,
            })),
        );
    });
});
