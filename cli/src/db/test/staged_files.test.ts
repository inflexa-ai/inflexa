import { beforeEach, describe, expect, test } from "bun:test";

import type { Database } from "bun:sqlite";

import { freshDb } from "../../test_support/db.ts";
import { asStr256 } from "../../lib/types.ts";
import {
    CLEAR_STAGED_FILES_SQL,
    clearStagedFiles,
    createProject,
    DELETE_STAGED_FILES_SQL,
    deleteProject,
    deleteStagedFiles,
    markProfilePending,
    type StagedFile,
    writeArrivedFiles,
    writeStagedFiles,
} from "../primary_mutation.ts";
import { getSourceState, LIST_STAGED_FILES_SQL, listStagedFiles, STAGED_FILE_PAGE, type StagedFileRecord } from "../primary_query.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

/** A project with one source, and the ids of both. */
function sourceOf(name: string): { projectId: string; sourceId: string } {
    const projectId = createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
    const sourceId = `s-${name}`;
    conn.query("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES (?, 1, 1, 'local', ?)").run(sourceId, projectId);
    return { projectId, sourceId };
}

function staged(path: string, overrides: Partial<StagedFile> = {}): StagedFile {
    return { path, versionTag: "1:1:1", sizeBytes: 1, sha256: "a".repeat(64), identity: "i-1", ...overrides };
}

function recordsOf(sourceId: string): StagedFileRecord[] {
    return listStagedFiles(sourceId, null)._unsafeUnwrap();
}

function pathsOf(sourceId: string): string[] {
    return recordsOf(sourceId).map((r) => r.path);
}

/** The identity column of each record, in the order of the paths: the reads do not show NULL and '' apart. */
function identitiesOf(sourceId: string): (string | null)[] {
    return conn
        .query<{ identity: string | null }, [string]>("SELECT identity FROM staged_files WHERE source_id = ? ORDER BY path")
        .all(sourceId)
        .map((row) => row.identity);
}

function utf8Order(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function planOf(sql: string, ...params: (string | number)[]): string[] {
    return conn
        .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => row.detail);
}

describe("listStagedFiles", () => {
    test("gives the paths in the byte order of UTF-8, for a path past the BMP and a path with a prefix of another", () => {
        const { sourceId } = sourceOf("order");
        // U+FFFD sorts before U+1F600 in UTF-8, and after it in UTF-16, the order of a comparison of JavaScript strings.
        const paths = ["\u{1F600}.csv", "a/b", "�.csv", "a-b", "a", "A", "a.b", "a0", "é.csv", 'a "quoted"\n\\name'];
        writeStagedFiles(
            sourceId,
            paths.map((path) => staged(path)),
        )._unsafeUnwrap();

        const listed = pathsOf(sourceId);

        expect(listed).toEqual([...paths].sort(utf8Order));
        expect(listed.indexOf("�.csv")).toBeLessThan(listed.indexOf("\u{1F600}.csv"));
        expect([...paths].sort().indexOf("�.csv")).toBeGreaterThan([...paths].sort().indexOf("\u{1F600}.csv"));
        expect(listed.filter((p) => p === "a" || p === "a/b" || p === "a-b")).toEqual(["a", "a-b", "a/b"]);
    });

    test("gives pages of the limit, each after the last path of the one before it, and a short page last", () => {
        const { sourceId } = sourceOf("pages");
        const { sourceId: other } = sourceOf("other");
        const paths = Array.from({ length: STAGED_FILE_PAGE * 2 + 3 }, (_, i) => `f/${String(i).padStart(5, "0")}`);
        writeStagedFiles(
            sourceId,
            paths.map((path) => staged(path)),
        )._unsafeUnwrap();
        writeStagedFiles(other, [staged("f/00000"), staged("zzz")])._unsafeUnwrap();

        const first = listStagedFiles(sourceId, null)._unsafeUnwrap();
        const second = listStagedFiles(sourceId, first.at(-1)?.path ?? null)._unsafeUnwrap();
        const third = listStagedFiles(sourceId, second.at(-1)?.path ?? null)._unsafeUnwrap();

        expect([first.length, second.length, third.length]).toEqual([STAGED_FILE_PAGE, STAGED_FILE_PAGE, 3]);
        expect([...first, ...second, ...third].map((r) => r.path)).toEqual(paths);
    });

    test("a page is one range of the key, with no sort", () => {
        expect(planOf(LIST_STAGED_FILES_SQL, "s", "", STAGED_FILE_PAGE)).toEqual(["SEARCH staged_files USING PRIMARY KEY (source_id=? AND path>?)"]);
    });

    test("says of each record whether a pass read its identity", () => {
        const { sourceId } = sourceOf("read");
        writeStagedFiles(sourceId, [staged("a"), staged("b", { identity: null })])._unsafeUnwrap();
        conn.query("INSERT INTO staged_files (path, version_tag, size_bytes, source_id) VALUES ('c', '1:1:1', 1, ?)").run(sourceId);

        expect(recordsOf(sourceId).map((r) => [r.path, r.identity, r.identityRead])).toEqual([
            ["a", "i-1", true],
            ["b", null, true],
            ["c", null, false],
        ]);
    });

    test("gives no record of a source with none", () => {
        expect(listStagedFiles("s-none", null)._unsafeUnwrap()).toEqual([]);
    });
});

describe("writeStagedFiles", () => {
    test("writes each field, with the staged time in epoch milliseconds", () => {
        const { sourceId } = sourceOf("write");
        const before = Date.now();

        writeStagedFiles(sourceId, [staged("x.csv", { versionTag: "12:34:56", sizeBytes: 5 * 1000 ** 4, sha256: "0f".repeat(32) })])._unsafeUnwrap();

        const [record] = recordsOf(sourceId);
        expect(record).toMatchObject({ path: "x.csv", versionTag: "12:34:56", sizeBytes: 5 * 1000 ** 4, sha256: "0f".repeat(32) });
        expect(record?.stagedAt).toBeGreaterThanOrEqual(before);
        expect(record?.stagedAt).toBeLessThanOrEqual(Date.now());
    });

    test("replaces the record of a path, and a path named two times keeps its last entry", () => {
        const { sourceId } = sourceOf("upsert");
        writeStagedFiles(sourceId, [staged("a", { sizeBytes: 1 }), staged("b", { sizeBytes: 1 })])._unsafeUnwrap();
        clearStagedFiles(sourceId, ["a"])._unsafeUnwrap();

        writeStagedFiles(sourceId, [
            staged("a", { sizeBytes: 2 }),
            staged("c", { sizeBytes: 3 }),
            staged("a", { sizeBytes: 4, versionTag: "last", sha256: "b".repeat(64) }),
            staged("c", { sizeBytes: 5 }),
        ])._unsafeUnwrap();

        expect(recordsOf(sourceId).map((r) => [r.path, r.sizeBytes, r.versionTag, r.sha256])).toEqual([
            ["a", 4, "last", "b".repeat(64)],
            ["b", 1, "1:1:1", "a".repeat(64)],
            ["c", 5, "1:1:1", "a".repeat(64)],
        ]);
    });

    test("writes the identity, '' for a file with none, and replaces it with the record", () => {
        const { sourceId } = sourceOf("identity");

        writeStagedFiles(sourceId, [staged("a", { identity: "i-a" }), staged("b", { identity: null })])._unsafeUnwrap();
        expect(identitiesOf(sourceId)).toEqual(["i-a", ""]);
        writeStagedFiles(sourceId, [staged("a", { identity: null }), staged("b", { identity: "i-b" })])._unsafeUnwrap();

        expect(identitiesOf(sourceId)).toEqual(["", "i-b"]);
    });

    test.each<[string, Partial<StagedFile>]>([
        ["an empty path", { path: "" }],
        ["an empty version tag", { versionTag: "" }],
        ["a negative size", { sizeBytes: -1 }],
        ["a size with a fraction", { sizeBytes: 1.5 }],
        ["a short hash", { sha256: "a".repeat(63) }],
        ["an upper-case hash", { sha256: "A".repeat(64) }],
        ["a hash with a character that is no hex digit", { sha256: `${"a".repeat(63)}g` }],
    ])("refuses %s, and writes no record of the list", (_, bad) => {
        const { sourceId } = sourceOf("check");

        const written = writeStagedFiles(sourceId, [staged("before"), staged("bad", bad), staged("after")]);

        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check", op: "writeStagedFiles" });
        expect(recordsOf(sourceId)).toEqual([]);
    });

    test("fails on the foreign key for a source with no row", () => {
        const written = writeStagedFiles("s-deleted", [staged("a")]);

        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "foreign_key", op: "writeStagedFiles" });
        expect(recordsOf("s-deleted")).toEqual([]);
    });

    test("an empty list writes nothing, also for a source with no row", () => {
        expect(writeStagedFiles("s-deleted", []).isOk()).toBe(true);
    });
});

describe("the schema of the identity of a record", () => {
    test.each(["i-1", ""])("a record with no hash takes no identity %j, at its insert and at an update", (identity) => {
        const { sourceId } = sourceOf("no-hash");
        writeStagedFiles(sourceId, [staged("a")])._unsafeUnwrap();
        const insert = conn.query("INSERT INTO staged_files (path, version_tag, size_bytes, identity, source_id) VALUES ('b', '1:1:1', 1, ?, ?)");
        const clearHashOnly = conn.query("UPDATE staged_files SET sha256 = NULL, staged_at = NULL, identity = ? WHERE source_id = ?");

        expect(() => insert.run(identity, sourceId)).toThrow("CHECK constraint failed: identity IS NULL OR sha256 IS NOT NULL");
        expect(() => clearHashOnly.run(identity, sourceId)).toThrow("CHECK constraint failed: identity IS NULL OR sha256 IS NOT NULL");

        expect(pathsOf(sourceId)).toEqual(["a"]);
        expect(identitiesOf(sourceId)).toEqual(["i-1"]);
    });
});

describe("writeArrivedFiles", () => {
    /** A source with whole records: it has no item, thus only the flag says so. */
    function wholeSource(): string {
        const { sourceId } = sourceOf("arrived");
        markProfilePending(sourceId)._unsafeUnwrap();
        conn.query("UPDATE source_states SET records_whole = 1 WHERE source_id = ?").run(sourceId);
        return sourceId;
    }

    const proofOf = (sourceId: string): { recordsWhole: boolean; recordChanges: number } | null => {
        const state = getSourceState(sourceId)._unsafeUnwrap();
        return state === null ? null : { recordsWhole: state.recordsWhole, recordChanges: state.recordChanges };
    };

    test("writes the records, raises the counter, and says that the records are not whole, also in a source that was whole", () => {
        const sourceId = wholeSource();

        writeArrivedFiles(sourceId, [staged("a"), staged("b")])._unsafeUnwrap();

        expect(pathsOf(sourceId)).toEqual(["a", "b"]);
        expect(proofOf(sourceId)).toEqual({ recordsWhole: false, recordChanges: 1 });

        writeArrivedFiles(sourceId, [staged("a")])._unsafeUnwrap();

        expect(proofOf(sourceId)).toEqual({ recordsWhole: false, recordChanges: 2 });
    });

    test("writes no record and keeps the proof when a record is refused", () => {
        const sourceId = wholeSource();

        const written = writeArrivedFiles(sourceId, [staged("a"), staged("")]);

        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "check" });
        expect(pathsOf(sourceId)).toEqual([]);
        expect(proofOf(sourceId)).toEqual({ recordsWhole: true, recordChanges: 0 });
    });

    test("keeps the proof for an empty list, and for the write of a pass", () => {
        const sourceId = wholeSource();

        writeArrivedFiles(sourceId, [])._unsafeUnwrap();
        writeStagedFiles(sourceId, [staged("a")])._unsafeUnwrap();

        expect(proofOf(sourceId)).toEqual({ recordsWhole: true, recordChanges: 0 });
    });

    test("makes no state row", () => {
        const { sourceId } = sourceOf("no-row");

        writeArrivedFiles(sourceId, [staged("a")])._unsafeUnwrap();

        expect(pathsOf(sourceId)).toEqual(["a"]);
        expect(proofOf(sourceId)).toBeNull();
    });
});

describe("clearStagedFiles and deleteStagedFiles", () => {
    test("clear sets the hash, the staged time, and the identity of the named paths of one source to null", () => {
        const { sourceId } = sourceOf("clear");
        const { sourceId: other } = sourceOf("clear-other");
        writeStagedFiles(sourceId, [staged("a"), staged("b")])._unsafeUnwrap();
        writeStagedFiles(other, [staged("a")])._unsafeUnwrap();

        clearStagedFiles(sourceId, ["a", "a", "missing"])._unsafeUnwrap();

        expect(recordsOf(sourceId).map((r) => [r.path, r.sha256 === null, r.stagedAt === null])).toEqual([
            ["a", true, true],
            ["b", false, false],
        ]);
        expect(recordsOf(other)[0]?.sha256).toBe("a".repeat(64));
        expect(identitiesOf(sourceId)).toEqual([null, "i-1"]);
        expect(identitiesOf(other)).toEqual(["i-1"]);
        expect(recordsOf(sourceId).map((r) => [r.identity, r.identityRead])).toEqual([
            [null, false],
            ["i-1", true],
        ]);
    });

    test("delete removes the records of the named paths of one source", () => {
        const { sourceId } = sourceOf("delete");
        const { sourceId: other } = sourceOf("delete-other");
        writeStagedFiles(sourceId, [staged("a"), staged("b")])._unsafeUnwrap();
        writeStagedFiles(other, [staged("a")])._unsafeUnwrap();

        deleteStagedFiles(sourceId, ["a", "a", "missing"])._unsafeUnwrap();

        expect(pathsOf(sourceId)).toEqual(["b"]);
        expect(pathsOf(other)).toEqual(["a"]);
    });

    test("a list past the ceiling of bound parameters goes in one statement", () => {
        const { sourceId } = sourceOf("large");
        const paths = Array.from({ length: 40_000 }, (_, i) => `f/${i}`);
        writeStagedFiles(
            sourceId,
            paths.map((path) => staged(path)),
        )._unsafeUnwrap();

        clearStagedFiles(sourceId, paths)._unsafeUnwrap();
        expect(conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM staged_files WHERE sha256 IS NULL").get()?.n).toBe(paths.length);
        deleteStagedFiles(sourceId, paths)._unsafeUnwrap();
        expect(recordsOf(sourceId)).toEqual([]);
    });

    test("each statement probes the key once for each path", () => {
        for (const sql of [CLEAR_STAGED_FILES_SQL, DELETE_STAGED_FILES_SQL]) {
            expect(planOf(sql, "s", "[]")[0]).toBe("SEARCH staged_files USING PRIMARY KEY (source_id=? AND path=?)");
        }
    });

    test("a source with no row and an empty list are no error", () => {
        expect(clearStagedFiles("s-deleted", ["a"]).isOk()).toBe(true);
        expect(deleteStagedFiles("s-deleted", ["a"]).isOk()).toBe(true);
        expect(clearStagedFiles("s-deleted", []).isOk()).toBe(true);
        expect(deleteStagedFiles("s-deleted", []).isOk()).toBe(true);
    });
});

describe("the delete of a source", () => {
    test("deletes its 10,000 records by the foreign key, and keeps the records of another source", () => {
        const { projectId, sourceId } = sourceOf("gone");
        const { sourceId: other } = sourceOf("kept");
        const files = Array.from({ length: 10_000 }, (_, i) => staged(`trial/sample-${String(i).padStart(5, "0")}/counts.csv`));
        writeStagedFiles(sourceId, files)._unsafeUnwrap();
        writeStagedFiles(other, [staged("a")])._unsafeUnwrap();

        const start = performance.now();
        deleteProject(projectId)._unsafeUnwrap();
        const elapsed = performance.now() - start;

        expect(recordsOf(sourceId)).toEqual([]);
        expect(pathsOf(other)).toEqual(["a"]);
        // The delete took 8 to 20 ms on a laptop. The ceiling is far above that, thus a slow runner does not fail it.
        expect(elapsed).toBeLessThan(2000);
    });
});
