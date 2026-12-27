import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { asStr256 } from "../../lib/types.ts";
import { buildAnalysis } from "../../test_support/builders.ts";
import { freshDb, insertTestAnalysis } from "../../test_support/db.ts";
import type { FileKeyOwner, FileKeyRow } from "../../types/file_key.ts";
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
    LIST_LIVE_FILE_KEYS_SQL,
    LIST_STAGED_PLACES_SQL,
    LIST_STAGED_SINCE_SQL,
    listFileKeys,
    listFileKeysSql,
    listLiveFileKeys,
    listStagedPlaces,
    listStagedSince,
    STAGED_CONTENT_SQL,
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

/** Replaces the records of a source. */
function records(owner: FileKeyOwner, contents: Record<string, string>): void {
    conn.query("DELETE FROM staged_files WHERE source_id = ?").run(owner.id);
    record(owner, contents);
}

function add(owner: FileKeyOwner, key: string, path: string, letter = "a", over: string | null = null): FileKeyRow {
    const input = { key, path, identity: `id-${key}`, sizeBytes: letter.charCodeAt(0), mtimeNs: mtimeOf(letter), recorded: false, over };
    return addFileKey(owner, input)._unsafeUnwrap();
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

const fact = (key: string, path: string) => ({ key, path, identity: `id-${key}`, sure: true });

/** A file is at the path of the row, and nothing says that it is the file of the row. */
const unsure = (key: string, path: string) => ({ ...fact(key, path), sure: false });

const settle = (owner: FileKeyOwner, facts: ReturnType<typeof fact>[] = []): number => settleFileKeys(owner.id, facts)._unsafeUnwrap();

/** A source whose rows have the content of their records: each key is at its path, with the content of its letter. */
function sourceWith(files: Record<string, [path: string, letter: string]>): FileKeyOwner {
    const { owner } = sourceOf("p");
    record(owner, Object.fromEntries(Object.values(files).map(([path, letter]) => [path, letter])));
    for (const [key, [path, letter]] of Object.entries(files)) add(owner, key, path, letter);
    settle(
        owner,
        Object.entries(files).map(([key, [path]]) => fact(key, path)),
    );
    return owner;
}

describe("addFileKey", () => {
    test("gives the row, with no hash and not gone, and keeps each digit of the mtime", () => {
        const { owner } = sourceOf("add");

        const row = addFileKey(owner, {
            key: "k",
            path: "a.tiff",
            identity: null,
            sizeBytes: 5 * 1000 ** 4,
            mtimeNs: -9_223_372_036_854_775_808n,
            recorded: false,
            over: null,
        })._unsafeUnwrap();

        expect(row).toMatchObject({
            key: "k",
            path: "a.tiff",
            identity: null,
            sizeBytes: 5 * 1000 ** 4,
            mtimeNs: -9_223_372_036_854_775_808n,
            sha256: null,
            goneAt: null,
            owner,
        });
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([row]);
    });

    test("gives back the row of a key that exists, and writes nothing", () => {
        const { owner } = sourceOf("again");
        const first = add(owner, "k", "a.tiff");

        expect(add(owner, "k", "b.tiff", "z")).toEqual(first);
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([first]);
    });

    test("holds one live row for a path: the row that was there is gone", () => {
        const { owner } = sourceOf("path");
        add(owner, "old", "a.tiff");

        add(owner, "new", "a.tiff", "a", "old");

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
        const input = { key: "new", path: "a.csv", identity, sizeBytes: 1, mtimeNs: 1n, recorded: false };
        add(owner, "seen", "a.csv");
        const between = add(owner, "between", "a.csv", "a", "seen");
        const before = rowsOf(owner);

        for (const over of [null, "seen"]) {
            expect(addFileKey(owner, { ...input, over })._unsafeUnwrap()).toEqual(between);
        }
        expect(rowsOf(owner)).toEqual(before);
    });

    test.each(identities)("marks the row `over` as gone and gives its path to the new key, %s", (_name, identity) => {
        const { owner } = sourceOf("over");
        add(owner, "seen", "a.csv");

        const row = addFileKey(owner, { key: "new", path: "a.csv", identity, sizeBytes: 1, mtimeNs: 1n, recorded: false, over: "seen" })._unsafeUnwrap();

        expect(row).toMatchObject({ key: "new", path: "a.csv", identity, goneAt: null });
        expect(placesOf(owner)).toEqual({ new: "a.csv", seen: "gone a.csv" });
    });

    test("adds a key with no identity over a gone row of the path", () => {
        const { owner } = sourceOf("gone-copy");
        add(owner, "old", "a.csv");
        conn.query("UPDATE file_keys SET gone_at = 5 WHERE key = 'old'").run();

        const row = addFileKey(owner, { key: "new", path: "a.csv", identity: null, sizeBytes: 1, mtimeNs: 1n, recorded: false, over: null })._unsafeUnwrap();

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
        const input = { key: "k", path: "a", identity: null, sizeBytes: 1, mtimeNs: 1n, recorded: false, over: null };

        const result = addFileKey({ kind: "analysis", id: "none" }, input);

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
    });

    test.each([
        ["an empty key", { key: "" }],
        ["a key of 201 characters", { key: "k".repeat(201) }],
        ["an empty path", { path: "" }],
        ["an empty identity", { identity: "" }],
        ["a negative size", { sizeBytes: -1 }],
        ["a size that is a fraction", { sizeBytes: 1.5 }],
        ["an mtime past 64 bits", { mtimeNs: 9_223_372_036_854_775_808n }],
    ])("refuses %s", (_name, bad) => {
        const { owner } = sourceOf("bad");

        const result = addFileKey(owner, { key: "k", path: "a", identity: null, sizeBytes: 1, mtimeNs: 1n, recorded: false, over: null, ...bad });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check" });
    });

    test("takes a key of 200 characters", () => {
        const { owner } = sourceOf("long");

        expect(add(owner, "é".repeat(200), "a").key).toHaveLength(200);
    });

    /** A look that saw the size and the mtime of the content `letter`. */
    function addSeen(owner: FileKeyOwner, recorded: boolean, sizeBytes: number, mtimeNs: bigint): FileKeyRow {
        return addFileKey(owner, { key: "k", path: "a", identity: null, sizeBytes, mtimeNs, recorded, over: null })._unsafeUnwrap();
    }

    test("takes the size, the mtime, and the hash of the record for a look at the staged entry", () => {
        const { owner } = sourceOf("staged");
        record(owner, { a: "a" });

        const row = addSeen(owner, true, 1, mtimeOf("z"));

        expect(row).toMatchObject({ sizeBytes: 97, mtimeNs: mtimeOf("a"), sha256: hashOf("a") });
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([row]);
    });

    test.each([
        ["the size and the mtime of the record", 97, mtimeOf("a"), hashOf("a")],
        ["another size", 1, mtimeOf("a"), null],
        ["another mtime", 97, mtimeOf("a") + 1n, null],
    ])("gives a look at the file of the person with %s its hash or none", (_name, sizeBytes, mtimeNs, sha256) => {
        const { owner } = sourceOf("person");
        record(owner, { a: "a" });

        const row = addSeen(owner, false, sizeBytes, mtimeNs);

        expect(row).toMatchObject({ sizeBytes, mtimeNs, sha256 });
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([row]);
    });

    test.each([true, false])("gives no hash for a path with no record, recorded %p", (recorded) => {
        const { owner } = sourceOf("none");
        record(owner, { b: "a" });

        expect(addSeen(owner, recorded, 97, mtimeOf("a"))).toMatchObject({ sizeBytes: 97, mtimeNs: mtimeOf("a"), sha256: null });
    });

    test("gives no hash to a row of an analysis", () => {
        const { owner } = sourceOf("p");
        record(owner, { a: "a" });

        expect(addSeen(analysisOf("a1"), true, 97, mtimeOf("a"))).toMatchObject({ sha256: null });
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
    test("follows a copy that was drawn on and then renamed before one more pass", () => {
        const { owner } = sourceOf("copy");
        record(owner, { a: "a" });
        // The staged entry is a copy, thus it has an mtime of its own and no identity.
        addFileKey(owner, { key: "k", path: "a", identity: null, sizeBytes: 97, mtimeNs: mtimeOf("z"), recorded: true, over: null })._unsafeUnwrap();
        records(owner, { b: "a" });

        settle(owner);

        expect(placesOf(owner)).toEqual({ k: "b" });
    });

    test("takes the size,the mtime, and the hash from the record at the path, and changes nothing the next time", () => {
        const { owner } = sourceOf("content");
        add(owner, "k", "a", "a");
        record(owner, { a: "b" });

        expect(settle(owner, [fact("k", "a")])).toBe(1);

        expect(rowsOf(owner).get("k")).toMatchObject({ path: "a", sizeBytes: 98, mtimeNs: mtimeOf("b"), sha256: hashOf("b"), goneAt: null });
        const after = rowsOf(owner);
        expect(settle(owner, [fact("k", "a")])).toBe(0);
        expect(rowsOf(owner)).toEqual(after);
    });

    test("writes an exchange of two paths", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { a: "b", b: "a" });

        expect(settle(owner, [fact("one", "b"), fact("two", "a")])).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "b", two: "a" });
        expect(rowsOf(owner).get("one")?.sha256).toBe(hashOf("a"));
    });

    test("writes a chain: a to b, b to c", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { b: "a", c: "b" });

        expect(settle(owner, [fact("one", "b"), fact("two", "c")])).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "b", two: "c" });
    });

    test("finds a chain and an exchange by content, with no fact", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { b: "a", c: "b" });

        expect(settle(owner)).toBe(2);
        expect(placesOf(owner)).toEqual({ one: "b", two: "c" });

        records(owner, { b: "b", c: "a" });
        expect(settle(owner)).toBe(2);
        expect(placesOf(owner)).toEqual({ one: "c", two: "b" });
    });

    test("finds a file by its content, and drops its identity", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, { "x/moved": "a" });

        expect(settle(owner)).toBe(1);

        expect(rowsOf(owner).get("k")).toMatchObject({ path: "x/moved", identity: null, sha256: hashOf("a"), goneAt: null });
    });

    test.each([
        ["another hash", { sha256: hashOf("f"), sizeBytes: 97, mtime: mtimeOf("a") }],
        ["another size", { sha256: hashOf("a"), sizeBytes: 1, mtime: mtimeOf("a") }],
        ["another mtime", { sha256: hashOf("a"), sizeBytes: 97, mtime: mtimeOf("a") + 1n }],
    ])("does not take a record with %s", (_name, other) => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, {});
        writeStagedFiles(owner.id, [{ path: "b", versionTag: `1:${other.mtime}:7`, sizeBytes: other.sizeBytes, sha256: other.sha256 }])._unsafeUnwrap();

        settle(owner);

        expect(placesOf(owner)).toEqual({ k: "gone a" });
    });

    test("guesses nothing between two records with the same content", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, { b: "a", c: "a" });

        expect(settle(owner)).toBe(1);

        expect(placesOf(owner)).toEqual({ k: "gone a" });
    });

    test("guesses nothing when two rows want one record", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "a"] });
        records(owner, { c: "a" });

        expect(settle(owner)).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "gone a", two: "gone b" });
    });

    test("takes the free record of a content when a found row holds the other one", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "a"] });
        records(owner, { b: "a", c: "a" });

        expect(settle(owner, [fact("two", "b")])).toBe(1);

        expect(placesOf(owner)).toEqual({ one: "c", two: "b" });
    });

    test("keeps the time of a gone row, and brings the row back when its content comes back", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, {});
        settle(owner);
        const gone = rowsOf(owner);

        expect(settle(owner)).toBe(0);
        expect(rowsOf(owner)).toEqual(gone);

        record(owner, { back: "a" });
        expect(settle(owner)).toBe(1);
        expect(placesOf(owner)).toEqual({ k: "back" });
    });

    test("brings a gone row back by a fact", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, {});
        settle(owner);

        expect(settle(owner, [fact("k", "a")])).toBe(1);

        expect(placesOf(owner)).toEqual({ k: "a" });
    });

    test("gives no hash for a record with no hash, and never finds it by content", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, { b: "b" });
        clearStagedFileHashes(owner.id, ["b"])._unsafeUnwrap();

        settle(owner, [fact("k", "b")]);
        expect(rowsOf(owner).get("k")).toMatchObject({ path: "b", sizeBytes: 98, mtimeNs: mtimeOf("b"), sha256: null });

        record(owner, { c: "b" });
        records(owner, { c: "b" });
        settle(owner);
        expect(placesOf(owner)).toEqual({ k: "gone b" });
    });

    test("keeps the content of a row whose path has no record", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, {});

        settle(owner, [fact("k", "b")]);

        expect(rowsOf(owner).get("k")).toMatchObject({ path: "b", sizeBytes: 97, mtimeNs: mtimeOf("a"), sha256: hashOf("a"), goneAt: null });
    });

    test("takes the path of a live row that it has no fact for", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { b: "a" });

        settle(owner, [fact("one", "b")]);

        expect(placesOf(owner)).toEqual({ one: "b", two: "gone b" });
    });

    test("takes the first of two facts of one path or one key, and passes a key with no row", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { c: "a", d: "d" });

        settle(owner, [fact("none", "c"), fact("one", "c"), fact("two", "c"), fact("one", "d")]);

        expect(placesOf(owner)).toEqual({ one: "c", two: "gone b" });
    });

    test("follows a chain on facts that are not sure", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { b: "a", c: "b" });

        expect(settle(owner, [unsure("two", "b")])).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "b", two: "c" });
    });

    test("follows an exchange on facts that are not sure", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { a: "b", b: "a" });

        expect(settle(owner, [unsure("one", "a"), unsure("two", "b")])).toBe(2);

        expect(placesOf(owner)).toEqual({ one: "b", two: "a" });
        expect(rowsOf(owner).get("one")).toMatchObject({ identity: null, sha256: hashOf("a") });
    });

    test("keeps an edited file at its path on a fact that is not sure", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, { a: "e" });

        expect(settle(owner, [unsure("k", "a")])).toBe(1);

        expect(rowsOf(owner).get("k")).toMatchObject({ path: "a", identity: "id-k", sizeBytes: 101, sha256: hashOf("e"), goneAt: null });
    });

    test("gives a path to a sure fact before an earlier fact that is not sure", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        records(owner, { b: "a" });

        settle(owner, [unsure("two", "b"), fact("one", "b")]);

        expect(placesOf(owner)).toEqual({ one: "b", two: "gone b" });
    });

    test("takes the content at another path over a fact that is not sure", () => {
        const owner = sourceWith({ k: ["a", "a"] });
        records(owner, { a: "e", c: "a" });

        settle(owner, [unsure("k", "a")]);

        expect(rowsOf(owner).get("k")).toMatchObject({ path: "c", identity: null, sha256: hashOf("a"), goneAt: null });
    });

    test.each([
        ["a new name", "c"],
        ["the name of the deleted one", "a"],
    ])("follows the live one of two equal files to %s, and not the deleted one", (_name, to) => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "a"] });
        records(owner, { b: "a" });
        settle(owner, [unsure("two", "b")]);
        expect(placesOf(owner)).toEqual({ one: "gone a", two: "b" });

        records(owner, { [to]: "a" });
        settle(owner);

        expect(placesOf(owner)).toEqual({ one: "gone a", two: to });
    });

    test("finds the renamed one of two equal files while the other one stays", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "a"] });
        records(owner, { a: "a", c: "a" });

        settle(owner, [unsure("one", "a")]);

        expect(placesOf(owner)).toEqual({ one: "a", two: "c" });
        expect(rowsOf(owner).get("one")?.identity).toBe("id-one");
    });

    test("gives a gone row no content that live rows still look for", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "a"], old: ["c", "a"] });
        records(owner, { a: "a", b: "a" });
        settle(owner);
        records(owner, { d: "a" });

        settle(owner);

        expect(placesOf(owner)).toEqual({ one: "gone a", two: "gone b", old: "gone c" });
    });

    test("sends each hash of the match by content one time", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "a"] });
        records(owner, { c: "a" });
        // `query` keeps one statement for one text, thus this is the statement that the settle runs.
        const match = spyOn(conn.query(STAGED_CONTENT_SQL), "all");

        settle(owner);

        const params = match.mock.calls.map((call) => call[1]);
        match.mockRestore();
        expect(params).toEqual([JSON.stringify([hashOf("a")])]);
    });

    test("reads not each record for copies that did not change", () => {
        const owner = sourceWith({ one: ["a", "a"], two: ["b", "b"] });
        const queries = spyOn(conn, "query");

        expect(settle(owner, [unsure("one", "a"), unsure("two", "b")])).toBe(0);

        const statements = queries.mock.calls.map(([sql]) => sql);
        queries.mockRestore();
        expect(statements).toContain(STAGED_FILES_AT_SQL);
        expect(statements).not.toContain(STAGED_CONTENT_SQL);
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

describe("listLiveFileKeys", () => {
    test("gives each asked key that a live row of any owner has, one time, and no gone or unknown key", () => {
        const { owner } = sourceOf("live");
        const run = analysisOf("a1");
        add(owner, "of-source", "a");
        add(run, "of-analysis", "a");
        add(owner, "of-both", "b");
        add(run, "of-both", "b");
        add(owner, "gone", "c");
        add(owner, "gone-in-one", "d");
        add(run, "gone-in-one", "d");
        add(owner, "not-asked", "e");
        conn.query("UPDATE file_keys SET gone_at = 5 WHERE key = 'gone' OR (key = 'gone-in-one' AND source_id IS NOT NULL)").run();

        const live = listLiveFileKeys(["of-source", "of-analysis", "of-both", "of-both", "gone", "gone-in-one", "unknown"])._unsafeUnwrap();

        expect(live.sort()).toEqual(["gone-in-one", "of-analysis", "of-both", "of-source"]);
    });

    test("gives an empty list for an empty list", () => {
        const { owner } = sourceOf("empty");
        add(owner, "k", "a");

        expect(listLiveFileKeys([])._unsafeUnwrap()).toEqual([]);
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

    test("the live keys of a list are one read of the rows of the keys", () => {
        const reads = planOf(LIST_LIVE_FILE_KEYS_SQL, "[]").filter((line) => line.includes("file_keys"));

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

    test("the match by content reads the records of the source one time", () => {
        const reads = planOf(STAGED_CONTENT_SQL, "s", "[]", "[]").filter((line) => line.includes("staged_files"));

        expect(reads).toEqual(["SEARCH staged_files USING PRIMARY KEY (source_id=?)"]);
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
            ["created_at", "updated_at", "key", "path", "identity", "size_bytes", "mtime_ns", "sha256", "gone_at", "source_id", "analysis_id"].map((name) => ({
                name,
            })),
        );
    });
});
