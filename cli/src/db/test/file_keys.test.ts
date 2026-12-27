import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { env } from "../../lib/env.ts";
import { asStr256 } from "../../lib/types.ts";
import { buildAnalysis } from "../../test_support/builders.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../test_support/db.ts";
import type { FileKeyFact, FileKeyOwner, FileKeyRow } from "../../types/file_key.ts";
import { db as openDb } from "../primary.ts";
import { migrations, runMigrations } from "../primary_migrations.ts";
import {
    createProject,
    deleteAnalysis,
    deleteProject,
    deleteStagedFiles,
    FILE_KEY_CHUNK,
    insertAnchor,
    liftFileKeysSql,
    markProfilePending,
    writeFileKeys,
    writeFileKeysSql,
    writeSourceState,
    clearStagedFiles,
    writeStagedFiles,
} from "../primary_mutation.ts";
import {
    FIND_GONE_KEYS_SQL,
    findGoneKeys,
    getSourceState,
    LIST_STAGED_IDENTITIES_SQL,
    listFileKeys,
    listFileKeysSql,
    listStagedIdentities,
    MAX_GONE_KEYS,
    STAGED_IDENTITY_CHUNK,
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

/** The records of a source: each path has the identity of its value, or none for `null`. */
function record(owner: FileKeyOwner, identities: Record<string, string | null>): void {
    writeStagedFiles(
        owner.id,
        Object.entries(identities).map(([path, identity]) => ({ path, versionTag: "1:1:1", sizeBytes: 1, sha256: "a".repeat(64), identity })),
    )._unsafeUnwrap();
}

/** A record that no pass read: a write cannot make one. */
function recordUnread(owner: FileKeyOwner, path: string): void {
    conn.query("INSERT INTO staged_files (path, version_tag, size_bytes, source_id) VALUES (?, '1:1:1', 1, ?)").run(path, owner.id);
}

/** The last write of a pass of a source with no item: it proves `provenItems` of its items. */
function passEnds(owner: FileKeyOwner, provenItems = 0): void {
    const changesBefore = getSourceState(owner.id)._unsafeUnwrap()?.recordChanges ?? 0;
    writeSourceState(owner.id, { stagedBytes: 1, provenItems, changesBefore, unprovenPlaces: [], reportJson: "{}", items: [] })._unsafeUnwrap();
}

const fact = (key: string, path: string, identity: string | null = `id-${key}`, isLive = true): FileKeyFact => ({ key, path, identity, isLive });

const gone = (key: string, path: string, identity: string | null = `id-${key}`): FileKeyFact => fact(key, path, identity, false);

const write = (owner: FileKeyOwner, ...rows: FileKeyFact[]): void => writeFileKeys(owner, rows)._unsafeUnwrap();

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

describe("writeFileKeys", () => {
    const owners = [
        ["a source", (): FileKeyOwner => sourceOf("write").owner],
        ["an analysis", (): FileKeyOwner => analysisOf("a-write")],
    ] as const;

    test.each(owners)("adds the rows of new keys of %s, with a gone time for a row that is not live", (_name, make) => {
        const owner = make();
        const before = Date.now();

        write(owner, fact("live", "a"), gone("gone", "b"), fact("copy", "c", null));

        const rows = rowsOf(owner);
        expect(placesOf(owner)).toEqual({ live: "a", gone: "gone b", copy: "c" });
        expect(rows.get("live")).toMatchObject({ identity: "id-live", goneAt: null, owner });
        expect(rows.get("copy")?.identity).toBeNull();
        expect(rows.get("gone")?.goneAt).toBeGreaterThanOrEqual(before);
        expect(rows.get("gone")?.goneAt).toBe(rows.get("gone")?.createdAt ?? Number.NaN);
    });

    test.each(owners)("gives a row of %s the path and the identity of its fact, and keeps its creation time", (_name, make) => {
        const owner = make();
        write(owner, fact("k", "a"));
        conn.run("UPDATE file_keys SET created_at = 1, updated_at = 1");
        const before = Date.now();

        write(owner, fact("k", "b", "id-new"));

        const row = rowsOf(owner).get("k");
        expect(row).toMatchObject({ createdAt: 1, path: "b", identity: "id-new", goneAt: null });
        expect(row?.updatedAt).toBeGreaterThanOrEqual(before);
        expect(rowsOf(owner).size).toBe(1);
    });

    test("keeps the gone time of a row that stays not live, gives one to a row that leaves, and clears it for a live row", () => {
        const { owner } = sourceOf("times");
        write(owner, gone("stays", "a"), fact("leaves", "b"), gone("returns", "c"));
        conn.run("UPDATE file_keys SET gone_at = 5 WHERE key <> 'leaves'");
        const before = Date.now();

        write(owner, gone("stays", "a2"), gone("leaves", "b"), fact("returns", "c"));

        const rows = rowsOf(owner);
        expect(rows.get("stays")).toMatchObject({ path: "a2", identity: "id-stays", goneAt: 5 });
        expect(rows.get("leaves")?.goneAt).toBeGreaterThanOrEqual(before);
        expect(rows.get("returns")?.goneAt).toBeNull();
    });

    test("leaves a row that the list does not name as it is", () => {
        const { owner } = sourceOf("rest");
        write(owner, fact("named", "a"), fact("other", "b"));
        const other = rowsOf(owner).get("other");

        write(owner, fact("named", "c"));

        expect(rowsOf(owner).get("other")).toEqual(other);
    });

    test.each(owners)("exchanges the paths and the identities of two rows of %s", (_name, make) => {
        const owner = make();
        write(owner, fact("one", "a"), fact("two", "b"));

        write(owner, fact("one", "b", "id-two"), fact("two", "a", "id-one"));

        expect(placesOf(owner)).toEqual({ one: "b", two: "a" });
        expect(rowsOf(owner).get("one")?.identity).toBe("id-two");
        expect(rowsOf(owner).get("two")?.identity).toBe("id-one");
    });

    test("lets a new key and an earlier row of the list take what a later row of the list leaves", () => {
        const { owner } = sourceOf("chain");
        write(owner, fact("one", "a"), fact("two", "b"), gone("three", "c"));

        // Each row takes the path or the identity that a row after it still holds.
        write(owner, fact("new", "a", "id-one"), fact("one", "b", "id-two"), fact("two", "c", "id-three"), gone("three", "c", null));

        expect(placesOf(owner)).toEqual({ new: "a", one: "b", two: "c", three: "gone c" });
        expect([...rowsOf(owner)].map(([key, row]) => [key, row.identity]).sort()).toEqual([
            ["new", "id-one"],
            ["one", "id-two"],
            ["three", null],
            ["two", "id-three"],
        ]);
    });

    test("exchanges the paths and the identities of rows of two chunks", () => {
        const { owner } = sourceOf("chunks");
        const count = FILE_KEY_CHUNK + 1;
        const rows = Array.from({ length: count }, (_, i) => fact(`k${i}`, `p${i}`));
        write(owner, ...rows);

        // Each row takes the place of the next one, and the last row takes the place of the first, which is in the other chunk.
        write(owner, ...rows.map((row, i) => fact(row.key, `p${(i + 1) % count}`, `id-k${(i + 1) % count}`)));

        const after = rowsOf(owner);
        expect(after.size).toBe(count);
        expect(rows.every((row, i) => after.get(row.key)?.path === `p${(i + 1) % count}` && after.get(row.key)?.identity === `id-k${(i + 1) % count}`)).toBe(
            true,
        );
        expect([...after.values()].every((row) => row.goneAt === null)).toBe(true);
    });

    test("writes no row when a row of the second chunk is refused", () => {
        const { owner } = sourceOf("late");
        const rows = Array.from({ length: FILE_KEY_CHUNK }, (_, i) => fact(`k${i}`, `p${i}`));

        const result = writeFileKeys(owner, [...rows, fact("bad", "")]);

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check" });
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([]);
    });

    test.each<[string, FileKeyFact[]]>([
        ["the path of a live row that the list does not name", [fact("other", "kept")]],
        ["the identity of a row that the list does not name", [fact("other", "x", "id-kept")]],
        ["the identity of a gone row that the list does not name", [fact("other", "x", "id-lost")]],
        ["one path for two live rows of the list", [fact("other", "x"), fact("second", "x")]],
        ["one identity for two rows of the list", [fact("other", "x", "same"), gone("second", "y", "same")]],
    ])("refuses %s, and writes nothing", (_name, rows) => {
        const { owner } = sourceOf("taken");
        write(owner, fact("kept", "kept"), gone("lost", "lost"), fact("moved", "m"));
        const before = rowsOf(owner);

        const result = writeFileKeys(owner, [fact("moved", "n", "id-next"), ...rows]);

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "unique", op: "writeFileKeys" });
        expect(rowsOf(owner)).toEqual(before);
    });

    test("holds the same key, path, and identity one time in each owner", () => {
        const { owner } = sourceOf("two");
        const run = analysisOf("a1");

        write(owner, fact("k", "a"));
        write(run, fact("k", "a"));
        write(run, fact("k", "b"));

        expect(placesOf(owner)).toEqual({ k: "a" });
        expect(placesOf(run)).toEqual({ k: "b" });
        expect(rowsOf(run).get("k")?.owner).toEqual(run);
    });

    test("fails on the foreign key for an owner that is gone", () => {
        const result = writeFileKeys({ kind: "analysis", id: "none" }, [fact("k", "a")]);

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
    });

    test.each<[string, FileKeyFact]>([
        ["an empty key", fact("", "a", null)],
        ["a key of 201 characters", fact("k".repeat(201), "a", null)],
        ["an empty path", fact("k", "")],
        ["an empty identity", fact("k", "a", "")],
    ])("refuses %s, and writes no row of the list", (_name, bad) => {
        const { owner } = sourceOf("bad");

        const result = writeFileKeys(owner, [fact("good", "g"), bad]);

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check" });
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([]);
    });

    test("takes a key of 200 characters", () => {
        const { owner } = sourceOf("long");

        write(owner, fact("é".repeat(200), "a"));

        expect([...rowsOf(owner).keys()]).toEqual(["é".repeat(200)]);
    });

    test.each(["created_at", "updated_at", "gone_at"])("holds %s to an integer that is not negative", (column) => {
        const { owner } = sourceOf("integers");
        write(owner, fact("k", "a"));

        for (const bad of [-1, 1.5, "soon"]) {
            expect(() => conn.query(`UPDATE file_keys SET ${column} = ?`).run(bad)).toThrow("CHECK constraint failed");
        }
    });

    test("never changes a key, and holds a row to one owner", () => {
        const { owner } = sourceOf("fixed");
        const run = analysisOf("a1");
        write(owner, fact("k", "a"));

        expect(() => conn.run("UPDATE file_keys SET key = 'other'")).toThrow("file_keys.key never changes");
        expect(() => conn.query("UPDATE file_keys SET analysis_id = ?").run(run.id)).toThrow("CHECK constraint failed");
        expect(() => conn.run("UPDATE file_keys SET source_id = NULL")).toThrow("CHECK constraint failed");
    });

    test("sends the same statements for any count of rows, and reads no record", () => {
        const statementsOf = (count: number): string[] => {
            const { owner } = sourceOf(`n${count}`);
            const keys = Array.from({ length: count }, (_, i) => `k${i}`);
            write(owner, ...keys.map((key) => fact(key, `a/${key}`)));
            const queries = spyOn(conn, "query");
            write(owner, ...keys.map((key) => fact(key, `b/${key}`)), fact("new", "new"));
            const statements = queries.mock.calls.map(([sql]) => sql);
            queries.mockRestore();
            return statements;
        };

        const few = statementsOf(2);

        expect(statementsOf(50)).toEqual(few);
        expect(few.filter((sql) => sql.includes("staged_files"))).toEqual([]);
    });

    test("sends no statement for an empty list", () => {
        const { owner } = sourceOf("empty");
        const queries = spyOn(conn, "query");
        const transactions = spyOn(conn, "transaction");

        write(owner);

        expect(queries).not.toHaveBeenCalled();
        expect(transactions).not.toHaveBeenCalled();
        queries.mockRestore();
        transactions.mockRestore();
    });
});

describe("the identity of a file key", () => {
    /** Inserts a row past the writer, thus only the schema can refuse it. */
    function insert(owner: FileKeyOwner, key: string, identity: string | null, goneAt: number | null = null): void {
        const column = owner.kind === "analysis" ? "analysis_id" : "source_id";
        conn.query(`INSERT INTO file_keys (created_at, updated_at, key, path, identity, gone_at, ${column}) VALUES (1, 1, ?, ?, ?, ?, ?)`).run(
            key,
            `p/${key}`,
            identity,
            goneAt,
            owner.id,
        );
    }

    const owners = [
        ["a source", "source_id", (): FileKeyOwner => sourceOf("identity").owner],
        ["an analysis", "analysis_id", (): FileKeyOwner => analysisOf("a-identity")],
    ] as const;

    test.each(owners)("is one time in %s, also when the row of it is gone", (_name, column, make) => {
        const owner = make();
        insert(owner, "gone", "id-1", 5);
        insert(owner, "live", "id-2");

        expect(() => insert(owner, "second", "id-1")).toThrow(`UNIQUE constraint failed: file_keys.${column}, file_keys.identity`);
        expect(() => insert(owner, "third", "id-2", 6)).toThrow(`UNIQUE constraint failed: file_keys.${column}, file_keys.identity`);
    });

    test("can be in each owner, and many rows can have none", () => {
        const first = sourceOf("first").owner;
        const second = sourceOf("second").owner;
        const run = analysisOf("a1");

        for (const owner of [first, second, run]) insert(owner, "k", "id-1");
        insert(first, "none-1", null);
        insert(first, "none-2", null);

        expect(conn.query("SELECT COUNT(*) AS n FROM file_keys").get()).toEqual({ n: 5 });
    });
});

describe("listStagedIdentities", () => {
    test("gives each record at a path or with an identity one time, in the byte order of the paths, of one source", () => {
        const { owner } = sourceOf("asked");
        const other = sourceOf("other").owner;
        // U+FFFD sorts before U+1F600 in UTF-8, and after it in UTF-16.
        record(owner, { "\u{1F600}": "i-emoji", "\uFFFD": "i-mark", both: "i-both", "twin-a": "i-twin", "twin-b": "i-twin", unasked: "i-unasked" });
        record(other, { elsewhere: "i-twin", both: "i-other" });

        const listed = listStagedIdentities(owner.id, {
            paths: ["both", "\u{1F600}", "none", "both", "elsewhere"],
            identities: ["i-both", "i-twin", "i-mark", "i-none", "i-twin"],
        })._unsafeUnwrap();

        expect(listed).toEqual([
            { path: "both", identity: "i-both", identityRead: true },
            { path: "twin-a", identity: "i-twin", identityRead: true },
            { path: "twin-b", identity: "i-twin", identityRead: true },
            { path: "\uFFFD", identity: "i-mark", identityRead: true },
            { path: "\u{1F600}", identity: "i-emoji", identityRead: true },
        ]);
    });

    test("gives null for a record with no identity and for a record that no pass read, and finds none by an empty identity", () => {
        const { owner } = sourceOf("none");
        record(owner, { none: null, also: null });
        recordUnread(owner, "unread");

        expect(listStagedIdentities(owner.id, { paths: ["unread", "none"], identities: [""] })._unsafeUnwrap()).toEqual([
            { path: "none", identity: null, identityRead: true },
            { path: "unread", identity: null, identityRead: false },
        ]);
        expect(listStagedIdentities(owner.id, { paths: [], identities: [""] })._unsafeUnwrap()).toEqual([]);
    });

    test("a cleared record names no file: its identity finds nothing, and no key is surely gone", () => {
        const { owner } = sourceOf("cleared");
        write(owner, gone("lost", "x"));
        record(owner, { a: "id-older" });
        passEnds(owner);
        expect(findGoneKeys(["lost"])._unsafeUnwrap()).toEqual({ gone: ["lost"], isSure: true });

        clearStagedFiles(owner.id, ["a"])._unsafeUnwrap();

        expect(listStagedIdentities(owner.id, { paths: ["a"], identities: [] })._unsafeUnwrap()).toEqual([{ path: "a", identity: null, identityRead: false }]);
        expect(listStagedIdentities(owner.id, { paths: [], identities: ["id-older"] })._unsafeUnwrap()).toEqual([]);
        expect(findGoneKeys(["lost"])._unsafeUnwrap()).toEqual({ gone: ["lost"], isSure: false });
    });

    test("sends no query for two empty lists", () => {
        const queries = spyOn(conn, "query");

        expect(listStagedIdentities("s", { paths: [], identities: [] })._unsafeUnwrap()).toEqual([]);

        expect(queries).not.toHaveBeenCalled();
        queries.mockRestore();
    });
});

describe("listStagedIdentities with lists of more than one chunk", () => {
    test("gives each record one time, in the byte order of the paths", () => {
        const { owner } = sourceOf("many");
        // UTF-16 puts the character past the BMP before `\uffff`, and UTF-8 puts it after.
        const paths = [...Array.from({ length: STAGED_IDENTITY_CHUNK }, (_, i) => `f${String(i).padStart(5, "0")}`), "\uffff", "\u{10000}"];
        record(owner, Object.fromEntries(paths.map((path) => [path, `id-${path}`])));

        // The first path comes last, thus its identity finds it in the first chunk, and its path in the second.
        const found = listStagedIdentities(owner.id, { paths: paths.toReversed(), identities: ["id-f00000"] })._unsafeUnwrap();
        const byIdentity = listStagedIdentities(owner.id, { paths: [], identities: paths.map((path) => `id-${path}`) })._unsafeUnwrap();

        const expected = paths.map((path) => ({ path, identity: `id-${path}`, identityRead: true }));
        expect(found).toEqual(expected);
        expect(byIdentity).toEqual(expected);
    });
});

describe("findGoneKeys", () => {
    test("gives the keys with no live row and no record of their file, each one time, in the order of the list", () => {
        const { owner } = sourceOf("gone");
        const other = sourceOf("other").owner;
        const run = analysisOf("a1");
        write(owner, fact("live", "l"), gone("returned", "r"), gone("lost", "x"), gone("of-both", "o"), gone("no-identity", "n", null));
        write(run, fact("of-both", "o"), gone("lost-of-run", "y"));
        record(owner, { a: "id-returned", b: "linked" });
        record(other, { c: "of-the-other-source" });
        passEnds(owner);
        passEnds(other);

        const found = findGoneKeys([
            "unknown",
            "live",
            "returned",
            "lost",
            "linked",
            "of-both",
            "unknown",
            "of-the-other-source",
            "no-identity",
            "lost-of-run",
            "id-returned",
        ])._unsafeUnwrap();

        // A record keeps the key that is its identity, also with no row, and the key of a row with its identity.
        expect(found).toEqual({ gone: ["unknown", "lost", "no-identity", "lost-of-run"], isSure: true });
    });

    test("keeps a key that is the identity of a record, also when the row of the key has another identity", () => {
        const { owner } = sourceOf("saved");
        write(owner, gone("old-file", "a", "new-file"));
        record(owner, { elsewhere: "old-file" });
        passEnds(owner);

        expect(findGoneKeys(["old-file"])._unsafeUnwrap()).toEqual({ gone: [], isSure: true });
    });

    test("is not sure when a record of any source has no identity yet", () => {
        const { owner } = sourceOf("p");
        const other = sourceOf("other").owner;
        record(owner, { none: null });
        passEnds(owner);
        passEnds(other);
        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: true });

        recordUnread(other, "unread");

        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: false });
        expect(findGoneKeys([])._unsafeUnwrap()).toEqual({ gone: [], isSure: false });
    });

    test("is not sure while the records of one source are not whole", () => {
        const { owner } = sourceOf("p");
        const other = sourceOf("other").owner;
        passEnds(owner);
        passEnds(other);
        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: true });

        markProfilePending(other.id)._unsafeUnwrap();

        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: false });
        expect(findGoneKeys([])._unsafeUnwrap()).toEqual({ gone: [], isSure: false });

        passEnds(other);

        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: true });

        passEnds(owner, 1);

        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: false });
    });

    test("follows the records: a key is gone after the delete of the record of its file", () => {
        const { owner } = sourceOf("delete");
        record(owner, { a: "file" });
        passEnds(owner);
        expect(findGoneKeys(["file"])._unsafeUnwrap()).toEqual({ gone: [], isSure: true });

        deleteStagedFiles(owner.id, ["a"])._unsafeUnwrap();

        expect(findGoneKeys(["file"])._unsafeUnwrap()).toEqual({ gone: ["file"], isSure: true });
    });

    test("reads one time for a list of 1,000 keys", () => {
        const keys = Array.from({ length: MAX_GONE_KEYS }, (_, i) => `k${i}`);
        passEnds(sourceOf("limit").owner);
        const queries = spyOn(conn, "query");

        expect(findGoneKeys(keys)._unsafeUnwrap()).toEqual({ gone: keys, isSure: true });

        expect(queries.mock.calls.map(([sql]) => sql)).toEqual([FIND_GONE_KEYS_SQL]);
        queries.mockRestore();
    });
});

describe("a delete of the owner", () => {
    test("of an analysis deletes its rows", () => {
        const run = analysisOf("a1");
        write(run, fact("k", "a"));

        deleteAnalysis(run.id)._unsafeUnwrap();

        expect(conn.query("SELECT COUNT(*) AS n FROM file_keys").get()).toEqual({ n: 0 });
    });

    test("of a project deletes the rows of its source", () => {
        const { projectId, owner } = sourceOf("p");
        write(owner, fact("k", "a"));

        deleteProject(projectId)._unsafeUnwrap();

        expect(conn.query("SELECT COUNT(*) AS n FROM file_keys").get()).toEqual({ n: 0 });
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

    test("the records at paths are lookups of the key, and those with identities are lookups of the index", () => {
        const reads = planOf(LIST_STAGED_IDENTITIES_SQL, "s", "[]", "[]").filter((line) => line.includes("staged_files"));

        expect(reads).toEqual([
            "SEARCH staged_files USING PRIMARY KEY (source_id=? AND path=?)",
            "SEARCH staged_files USING COVERING INDEX idx_staged_files_identity (identity=? AND source_id=?)",
        ]);
    });

    test("the gone keys read file_keys one time, each record by the index of the identities, and each state by its key", () => {
        const tables = ["staged_files", "file_keys", " sources ", "SCAN s ", "SEARCH st "];
        const reads = planOf(FIND_GONE_KEYS_SQL, "[]").filter((line) => tables.some((table) => line.includes(table)));

        expect(reads).toEqual([
            "SCAN file_keys",
            "SEARCH staged_files USING COVERING INDEX idx_staged_files_identity (identity=?)",
            "SEARCH staged_files USING COVERING INDEX idx_staged_files_identity (identity=?)",
            "SCAN sources USING COVERING INDEX sqlite_autoindex_sources_1",
            "SCAN s USING COVERING INDEX sqlite_autoindex_sources_1",
            "SEARCH st USING PRIMARY KEY (source_id=?) LEFT-JOIN",
        ]);
    });

    test.each(["source_id", "analysis_id"] as const)("each row of a write is one lookup of the index of the keys of %s", (column) => {
        const index = column === "source_id" ? "uq_file_keys_source_key" : "uq_file_keys_analysis_key";

        expect(planOf(liftFileKeysSql(column), "o", 1, "[]")[0]).toBe(`SEARCH file_keys USING COVERING INDEX ${index} (${column}=? AND key=?)`);
        expect(planOf(writeFileKeysSql(column), "o", 1, "[]")).toEqual(["SCAN json_each VIRTUAL TABLE INDEX 1:"]);
    });
});

describe("the migration of file_keys", () => {
    // The test finds the migration by its statement, thus it holds no version number of its own.
    const version = migrations.find((m) => m.up.includes("CREATE TABLE file_keys"))?.version ?? Number.NaN;

    test("makes an empty table in a database at the version before it, and changes no row", () => {
        resetDb();
        const old = new Database(env.dbPath);
        old.run("PRAGMA foreign_keys = ON");
        runMigrations(
            old,
            migrations.filter((m) => m.version < version),
        )._unsafeUnwrap();
        old.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
        old.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local', 'p1')");
        old.run("INSERT INTO source_states (staged_bytes, source_id) VALUES (1, 's1')");
        old.run("INSERT INTO staged_files (path, version_tag, size_bytes, sha256, staged_at, source_id) VALUES ('a', '1:1:1', 1, NULL, NULL, 's1')");
        const tables = ["projects", "sources", "source_states", "staged_files"];
        const [projects, sources] = tables.map((table) => old.query(`SELECT * FROM ${table}`).all());
        expect(old.query("SELECT name FROM pragma_table_info('source_states') WHERE name = 'records_whole'").all()).toEqual([]);
        old.close();

        const upgraded = openDb()._unsafeUnwrap();

        expect(version).toBe(20);
        expect(tables.map((table) => upgraded.query(`SELECT * FROM ${table}`).all())).toEqual([
            projects ?? [],
            sources ?? [],
            [{ staged_bytes: 1, profile_pending: 0, blocked: 0, source_id: "s1", records_whole: 0, record_changes: 0 }],
            [{ path: "a", version_tag: "1:1:1", size_bytes: 1, sha256: null, staged_at: null, source_id: "s1", identity: null }],
        ]);
        // The row from before the column has no hash, thus the schema refuses an identity for it.
        expect(() => upgraded.run("UPDATE staged_files SET identity = ''")).toThrow("CHECK constraint failed: identity IS NULL OR sha256 IS NOT NULL");
        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: false });
        expect(upgraded.query("SELECT * FROM file_keys").all()).toEqual([]);
        expect(upgraded.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(upgraded.query("SELECT name FROM pragma_table_info('file_keys') ORDER BY cid").all()).toEqual(
            ["created_at", "updated_at", "key", "path", "identity", "gone_at", "source_id", "analysis_id"].map((name) => ({
                name,
            })),
        );
    });
});
