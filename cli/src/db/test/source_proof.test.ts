import { randomUUIDv7 } from "bun";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { env } from "../../lib/env.ts";
import { asStr256 } from "../../lib/types.ts";
import { freshDb, resetDb } from "../../test_support/db.ts";
import type { ProjectId } from "../../types/project.ts";
import { db as openDb } from "../primary.ts";
import { migrations, runMigrations } from "../primary_migrations.ts";
import {
    addItems,
    createProject,
    deleteTombstones,
    grantStoredCopyAnswer,
    markProfilePending,
    markSourceBlocked,
    relocateAnchors,
    removeItem,
    setCopyAnswer,
    setDownloadDir,
    setStandingItem,
} from "../primary_mutation.ts";
import { findGoneKeys } from "../primary_query.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

type Source = { projectId: ProjectId; sourceId: string };

const ref = (path: string, isDir = true): { id: string; path: string; isDir: boolean } => ({ id: randomUUIDv7(), path, isDir });

function newProject(name: string): ProjectId {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
}

function add(projectId: ProjectId, path: string, opts: { isDir?: boolean; copy?: boolean } = {}): { itemId: string; sourceId: string } {
    const outcome = addItems(projectId, [ref(path, opts.isDir ?? true)], randomUUIDv7(), new Set(opts.copy === true ? [path] : []))._unsafeUnwrap();
    return { itemId: outcome.items[0]?.id ?? "", sourceId: outcome.sourceId ?? "" };
}

/** The state of a source after a pass that proved each item: a state row whose records are whole. */
function makeWhole(sourceId: string): void {
    markProfilePending(sourceId)._unsafeUnwrap();
    conn.query("UPDATE source_states SET records_whole = 1 WHERE source_id = ?").run(sourceId);
}

const isSure = (): boolean => findGoneKeys(["k"])._unsafeUnwrap().isSure;

const stateOf = (sourceId: string): { records_whole: number; record_changes: number } | null =>
    conn.query<{ records_whole: number; record_changes: number }, [string]>("SELECT * FROM source_states WHERE source_id = ?").get(sourceId);

const stateCount = (): number => conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_states").get()?.n ?? -1;

/** A change of the live items of a source: `before` makes the items, and `change` is the write under test. */
type Writer = { name: string; before: (projectId: ProjectId) => Source; change: (source: Source) => void };

const withItem =
    (path: string, opts: { isDir?: boolean; copy?: boolean } = {}) =>
    (projectId: ProjectId): Source => ({ projectId, sourceId: add(projectId, path, opts).sourceId });

const withStanding = (projectId: ProjectId): Source => ({
    projectId,
    sourceId: setStandingItem(projectId, ref("/data/home"), randomUUIDv7())._unsafeUnwrap().sourceId,
});

const itemIdAt = (path: string): string =>
    conn.query<{ id: string }, [string]>("SELECT id FROM source_items WHERE path = ? AND removed_at IS NULL").get(path)?.id ?? "";

const WRITERS: Writer[] = [
    { name: "an add of a new item", before: withItem("/data/a"), change: ({ projectId }) => void add(projectId, "/data/b") },
    {
        name: "an add that changes the kind of an item",
        before: withItem("/data/a"),
        change: ({ projectId }) => void add(projectId, "/data/a", { isDir: false }),
    },
    {
        name: "an add that gives the consent to a copy",
        before: withItem("/data/a"),
        change: ({ projectId }) => void add(projectId, "/data/a", { copy: true }),
    },
    { name: "a new standing item", before: withItem("/data/a"), change: ({ projectId }) => void setStandingItem(projectId, ref("/data/home"), randomUUIDv7()) },
    { name: "a new path of the standing item", before: withStanding, change: ({ projectId }) => void setStandingItem(projectId, ref("/data/moved"), "s") },
    {
        name: "a standing item that takes the place of an older one",
        before: (projectId) => {
            const source = withStanding(projectId);
            add(projectId, "/data/other");
            return source;
        },
        change: ({ projectId }) => void setStandingItem(projectId, ref("/data/other"), "s"),
    },
    {
        name: "a remove of an item",
        before: withItem("/data/a"),
        change: ({ projectId }) => void removeItem(projectId, itemIdAt("/data/a"), 1)._unsafeUnwrap(),
    },
    {
        name: "a yes of the person about a copy",
        before: withStanding,
        change: ({ projectId }) => void setCopyAnswer(projectId, true)._unsafeUnwrap(),
    },
    {
        name: "a download folder in an item, after a yes",
        before: (projectId) => {
            setCopyAnswer(projectId, true)._unsafeUnwrap();
            return withItem("/data/a")(projectId);
        },
        change: ({ projectId }) => void setDownloadDir(projectId, "/data/a/downloads")._unsafeUnwrap(),
    },
    {
        name: "a grant of the stored yes",
        before: (projectId) => {
            setCopyAnswer(projectId, true)._unsafeUnwrap();
            return withItem("/data/a")(projectId);
        },
        change: ({ projectId }) => {
            grantStoredCopyAnswer(projectId, "/data/a")._unsafeUnwrap();
        },
    },
    {
        name: "a relocate that keeps the entry",
        before: withItem("/data/old/samples"),
        change: () => void relocateAnchors([], "/data/old", "/data/new")._unsafeUnwrap(),
    },
    {
        name: "a relocate that gives a new entry",
        before: withItem("/data/samples"),
        change: () => void relocateAnchors([], "/data/samples", "/data/renamed")._unsafeUnwrap(),
    },
    {
        name: "a relocate that merges an item into the item at its target path",
        before: (projectId) => {
            add(projectId, "/data/new/s");
            return withItem("/data/old/s")(projectId);
        },
        change: () => void relocateAnchors([], "/data/old", "/data/new")._unsafeUnwrap(),
    },
];

describe("a change of the live items of a source", () => {
    test.each(WRITERS)("$name raises the counter, and the records are not whole", ({ before, change }) => {
        const source = before(newProject("P"));
        makeWhole(source.sourceId);
        const changes = stateOf(source.sourceId)?.record_changes ?? 0;
        expect(isSure()).toBe(true);

        change(source);

        expect(isSure()).toBe(false);
        expect(stateOf(source.sourceId)?.records_whole).toBe(0);
        expect(stateOf(source.sourceId)?.record_changes).toBeGreaterThan(changes);
        expect(stateCount()).toBe(1);
    });

    test.each(WRITERS)("$name makes no state row", ({ before, change }) => {
        change(before(newProject("P")));

        expect(stateCount()).toBe(0);
    });

    test("is not a delete of a tombstone, an add that changes nothing, or a no about a copy", () => {
        const projectId = newProject("P");
        const { sourceId } = add(projectId, "/data/a", { copy: true });
        const removed = removeItem(projectId, add(projectId, "/data/b").itemId, 1)._unsafeUnwrap();
        makeWhole(sourceId);
        const before = stateOf(sourceId);

        add(projectId, "/data/a");
        setCopyAnswer(projectId, false)._unsafeUnwrap();
        expect(deleteTombstones([removed?.id ?? ""])._unsafeUnwrap()).toBe(1);

        expect(stateOf(sourceId)).toEqual(before);
        expect(isSure()).toBe(true);
    });

    test("is also a delete of a live row", () => {
        const { sourceId } = add(newProject("P"), "/data/a");
        makeWhole(sourceId);

        conn.query("DELETE FROM source_items WHERE source_id = ?").run(sourceId);

        expect(isSure()).toBe(false);
    });
});

describe("the sure answer of the gone keys", () => {
    test("comes when each source has whole records", () => {
        makeWhole(add(newProject("P"), "/data/a").sourceId);
        makeWhole(add(newProject("Q"), "/data/b").sourceId);

        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: true });
    });

    test("does not come while one source has no state row", () => {
        makeWhole(add(newProject("P"), "/data/a").sourceId);
        add(newProject("Q"), "/data/b");

        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: false });
    });

    test("does not come from a database with no source", () => {
        expect(findGoneKeys(["k"])._unsafeUnwrap()).toEqual({ gone: ["k"], isSure: false });
        expect(findGoneKeys([])._unsafeUnwrap()).toEqual({ gone: [], isSure: false });
    });

    test("is an error for more keys than the limit", () => {
        const keys = Array.from({ length: 1001 }, (_, i) => `k${i}`);

        expect(findGoneKeys(keys)._unsafeUnwrapErr()).toMatchObject({ type: "too_many_gone_keys", count: 1001, limit: 1000 });
    });
});

describe("the records of a source start as not whole", () => {
    test("in a new database, also for the state row that a block makes", () => {
        const { sourceId } = add(newProject("P"), "/data/a");
        markSourceBlocked(sourceId)._unsafeUnwrap();

        expect(stateOf(sourceId)?.records_whole).toBe(0);
        expect(isSure()).toBe(false);
    });

    /** A database at `version`, seeded by `seed`, then opened as the CLI opens it. */
    function upgradeFrom(version: number, seed: (old: Database) => void): Database {
        resetDb();
        const old = new Database(env.dbPath);
        old.run("PRAGMA foreign_keys = ON");
        runMigrations(
            old,
            migrations.filter((m) => m.version <= version),
        )._unsafeUnwrap();
        seed(old);
        old.close();
        conn = openDb()._unsafeUnwrap();
        return conn;
    }

    test("after an upgrade from version 13", () => {
        upgradeFrom(13, (old) => {
            old.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('n', 1, 1, '/w', 1, 1)");
            old.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id) VALUES ('a', 1, 1, 'a', 'a', 'n')");
            old.run("INSERT INTO analysis_inputs (path, is_dir, analysis_id, anchor_id) VALUES ('/data/in', 1, 'a', NULL)");
        });

        expect(conn.query("SELECT COUNT(*) AS n FROM sources").get()).toEqual({ n: 1 });
        expect(isSure()).toBe(false);
    });

    test("after an upgrade from version 19, for a state row that exists", () => {
        upgradeFrom(19, (old) => {
            old.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
            old.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local', 'p1')");
            old.run("INSERT INTO source_states (staged_bytes, source_id) VALUES (1, 's1')");
        });

        expect(stateOf("s1")?.records_whole).toBe(0);
        expect(isSure()).toBe(false);
    });
});
