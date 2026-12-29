/** The rule of the parts of a stored profile that a view does not read. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool, QueryConfig } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { presentFirst } from "../../lib/present.js";
import type { Querier } from "../db.js";
import { replaceProfileNotes, type NoteWrite, type ProfileNote } from "../file-notes.js";
import { initCortexState } from "../init.js";
import { deleteListedFiles, upsertListedFiles, type ListedFile } from "../listed-files.js";
import { queryShutParts, type AskedItem, type AskedProfile, type ViewRoot } from "../word-rights.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("word_rights"));
    await initCortexState(pool);
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('open', 'pending'), ('second', 'pending'), ('shut', 'pending')");
});

afterEach(async () => {
    await drop();
});

const VIEW: readonly ViewRoot[] = [
    { indexRootId: "open", protected: false },
    { indexRootId: "second", protected: false },
    { indexRootId: "shut", protected: true },
];

async function list(indexRootId: string, files: Readonly<Record<string, string | null>>, group: string | null = null): Promise<void> {
    const listed: ListedFile[] = Object.entries(files).map(([path, fileKey]) => ({
        kind: "file",
        path,
        sizeBytes: 1,
        format: null,
        columns: null,
        version: "v",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey,
    }));
    (await upsertListedFiles(pool, indexRootId, listed))._unsafeUnwrap();
    if (group !== null) {
        await pool.query("UPDATE cortex_listed_files SET group_key = $3 WHERE index_root_id = $1 AND path = ANY($2::text[])", [
            indexRootId,
            Object.keys(files),
            group,
        ]);
    }
}

const file = (id: string, path: string, fileKey: string | null = null): AskedItem => ({ id, kind: "file", path, fileKey });
const group = (id: string): AskedItem => ({ id, kind: "group", headerPath: null });

type Answer = Record<string, [boolean, string[]]>;

async function ask(asked: readonly AskedProfile[], viewRoots: readonly ViewRoot[] = VIEW, q: Querier = pool): Promise<Answer> {
    const answer = (await queryShutParts(q, viewRoots, asked))._unsafeUnwrap();
    return Object.fromEntries([...answer].map(([id, parts]) => [id, [parts.overview, [...parts.items.keys()].sort()]]));
}

const openProfile = (...items: AskedItem[]): AskedProfile[] => [{ indexRootId: "open", items }];

describe("queryShutParts", () => {
    it("shuts each part of an index root that the view protects, or does not have, or names as open and as protected", async () => {
        const items = [file("f", "a.csv", "k"), group("g")];
        await list("open", { "a.csv": "k" });

        expect(
            await ask(
                [
                    { indexRootId: "shut", items },
                    { indexRootId: "absent", items },
                    { indexRootId: "open", items },
                ],
                [...VIEW, { indexRootId: "open", protected: true }],
            ),
        ).toEqual({ shut: [true, ["f", "g"]], absent: [true, ["f", "g"]], open: [true, ["f", "g"]] });
    });

    it("shuts a file with a key unless an open index root lists the key and no protected one does", async () => {
        await list("open", { "open.csv": "k-open", "both.csv": "k-both" });
        await list("second", { "elsewhere.csv": "k-second" });
        await list("shut", { "copy.csv": "k-both", "clinic.csv": "k-clinic" });

        expect(
            await ask(
                openProfile(
                    file("open", "open.csv", "k-open"),
                    file("second", "gone.csv", "k-second"),
                    file("both", "both.csv", "k-both"),
                    file("protected", "clinic.csv", "k-clinic"),
                    file("nowhere", "open.csv", "k-nowhere"),
                ),
            ),
        ).toEqual({ open: [true, ["both", "nowhere", "protected"]] });
    });

    it("takes the key that the listing has at the path of a file with no key, and keeps a file with no key at all", async () => {
        await list("open", { "plain.csv": null, "keyed.csv": "k-both", "own.csv": "k-own" });
        await list("shut", { "copy.csv": "k-both", "plain.csv": null });

        expect(await ask(openProfile(file("plain", "plain.csv"), file("keyed", "keyed.csv"), file("own", "own.csv"), file("unlisted", "never.csv")))).toEqual({
            open: [true, ["keyed", "unlisted"]],
        });
    });

    it("shuts a file with no key at all that its index root does not list, also with no protected index root", async () => {
        await list("open", { "plain.csv": null, "set.zarr/0": null });
        await list("second", { "elsewhere.csv": null });
        const asked = openProfile(file("plain", "plain.csv"), file("folder", "set.zarr"), file("prefix", "set"), file("elsewhere", "elsewhere.csv"));

        expect(await ask(asked, [{ indexRootId: "open", protected: false }])).toEqual({ open: [false, ["elsewhere", "prefix"]] });
    });

    it("says why each item is shut", async () => {
        await list("open", { "g/a.csv": "k-both" }, "g");
        await list("open", { "both.csv": "k-both", "dir/in.csv": "k-both", "plain.csv": null });
        await list("shut", { "copy.csv": "k-both" });
        const items = [file("both", "both.csv", "k-both"), file("folder", "dir"), file("nowhere", "x.csv", "k-nowhere"), file("gone", "never.csv"), group("g")];

        const answer = (await queryShutParts(pool, VIEW, [...openProfile(...items), { indexRootId: "shut", items: [file("f", "a.csv")] }]))._unsafeUnwrap();

        expect(Object.fromEntries([...answer].map(([id, parts]) => [id, Object.fromEntries(parts.items)]))).toEqual({
            open: { both: "protected_files", folder: "protected_files", nowhere: "not_listed", gone: "not_listed", g: "protected_files" },
            shut: { f: "protected_files" },
        });
    });

    it("shuts a folder with no key when a listed file below it has a key of a protected index root", async () => {
        await list("open", { "a/set.zarr/0": "k-both", "a/set.zarr2/0": "k-free", "b/set.zarr/0": "k-free-too", "b/set.zarr-copy": "k-both" });
        await list("shut", { copy: "k-both" });

        expect(await ask(openProfile(file("inside", "a/set.zarr"), file("above", "a"), file("sibling", "a/set.zarr2"), file("other", "b/set.zarr")))).toEqual({
            open: [true, ["above", "inside"]],
        });
    });

    it("shuts a group with a protected file of its index root, and the overview with any protected file", async () => {
        await list("open", { "g1/a.csv": "k-both", "g1/b.csv": "k-1" }, "g1");
        await list("open", { "g2/a.csv": "k-2" }, "g2");
        // The same group key in another index root has no protected file.
        await list("second", { "g1/a.csv": "k-3" }, "g1");
        await list("shut", { "copy.csv": "k-both" });

        const items = [group("g1"), group("g2"), group("dataset/none")];

        expect(
            await ask([
                { indexRootId: "open", items },
                { indexRootId: "second", items },
            ]),
        ).toEqual({ open: [true, ["g1"]], second: [false, []] });
    });

    it("keeps a group shut when a look sees its protected member at a new path", async () => {
        await list("open", { "g1/a.csv": "k-both", "g1/b.csv": "k-1" }, "g1");
        await list("open", { "g2/a.csv": "k-2" }, "g2");
        await list("shut", { "copy.csv": "k-both" });

        await list("open", { "moved/a.csv": "k-both" });
        (await deleteListedFiles(pool, "open", ["g1/a.csv"], []))._unsafeUnwrap();

        expect(await ask(openProfile(group("g1"), group("g2")))).toEqual({ open: [true, ["g1"]] });
    });

    it("shuts each group of an index root with a protected file of no group and no words of a profile", async () => {
        await list("open", { "g1/a.csv": "k-1" }, "g1");
        await list("open", { "g2/a.csv": "k-2" }, "g2");
        await list("open", { "new.csv": "k-both" });
        await list("second", { "g1/a.csv": "k-3" }, "g1");
        await list("shut", { "copy.csv": "k-both" });
        const asked = [
            { indexRootId: "open", items: [group("g1"), group("g2")] },
            { indexRootId: "second", items: [group("g1")] },
        ];

        expect(await ask(asked)).toEqual({ open: [true, ["g1", "g2"]], second: [false, []] });

        (await deleteListedFiles(pool, "shut", ["copy.csv"], []))._unsafeUnwrap();

        expect(await ask(asked)).toEqual({ open: [false, []], second: [false, []] });
    });

    it("keeps the groups open for a protected file that a profile described alone", async () => {
        await list("open", { "g1/a.csv": "k-1" }, "g1");
        await list("open", { "alone.csv": "k-both" });
        await list("shut", { "copy.csv": "k-both" });
        const words: NoteWrite<ProfileNote> = {
            note: { target: "item", fileKey: "k-both", note: { description: "a table", kind: "result-table" } },
            embedding: null,
            textDigest: null,
        };
        (await replaceProfileNotes(pool, "open", [[words]]))._unsafeUnwrap();

        expect(await ask(openProfile(group("g1")))).toEqual({ open: [true, []] });
    });

    it("shuts each group for a protected file that only a profile of a different index root described", async () => {
        await list("open", { "g1/a.csv": "k-1" }, "g1");
        await list("open", { "alone.csv": "k-both" });
        await list("shut", { "copy.csv": "k-both" });
        const words: NoteWrite<ProfileNote> = {
            note: { target: "item", fileKey: "k-both", note: { description: "a table", kind: "result-table" } },
            embedding: null,
            textDigest: null,
        };
        (await replaceProfileNotes(pool, "shut", [[words]]))._unsafeUnwrap();

        expect(await ask(openProfile(group("g1")))).toEqual({ open: [true, ["g1"]] });
    });

    it("reads the rights of the view of the read, thus the parts show again when the index root is open again", async () => {
        await list("open", { "a.csv": "k", "g/b.csv": "k-b" }, "g");
        await list("shut", { "copy.csv": "k" });
        const asked = openProfile(file("a", "a.csv", "k"), group("g"));
        const openNow: ViewRoot[] = VIEW.map((viewRoot) => ({ ...viewRoot, protected: false }));

        expect(await ask(asked, openNow)).toEqual({ open: [false, []] });
        expect(await ask(asked)).toEqual({ open: [true, ["a", "g"]] });
        expect(await ask(asked, openNow)).toEqual({ open: [false, []] });
    });

    it("gives one entry for each asked index root, from one statement, and sends none when no index root is open", async () => {
        const counted = countingQuerier(pool);
        const asked = [
            { indexRootId: "open", items: [] },
            { indexRootId: "second", items: [file("f", "a.csv", "k")] },
            { indexRootId: "shut", items: [group("g")] },
        ];

        expect(await ask(asked, VIEW, counted.querier)).toEqual({ open: [false, []], second: [false, ["f"]], shut: [true, ["g"]] });
        expect(counted.calls()).toBe(1);
        expect(await ask([{ indexRootId: "shut", items: [group("g")] }], VIEW, counted.querier)).toEqual({ shut: [true, ["g"]] });
        expect(await ask([], VIEW, counted.querier)).toEqual({});
        expect(counted.calls()).toBe(1);
    });

    it("compares no set of rows with each file or item, before the statistics know the index roots", async () => {
        const count = 20_000;
        await pool.query("ALTER TABLE cortex_listed_files SET (autovacuum_enabled = false)");
        await pool.query(
            `INSERT INTO cortex_listed_files (index_root_id, path, file_key, version, size_bytes, shape, modified_at, group_key)
             SELECT r.id, 'd' || (g % 100) || '/' || g || '.csv', 'k' || g, 'v', 1, 'file', now(), 'g' || (g % 100)
             FROM generate_series(1, $1::int) g CROSS JOIN (VALUES ('open'), ('shut')) AS r(id)`,
            [count],
        );
        const items = Array.from({ length: 1000 }, (_, i) => [
            file(`f${i}`, `d${(i + 1) % 100}/${i + 1}.csv`),
            file(`folder${i}`, `none${i}`),
            group(`g${i}`),
        ]).flat();
        const sent: QueryConfig[] = [];
        const recording: Querier = {
            query: (config) => {
                if (typeof config !== "string") sent.push(config);
                return Promise.resolve({ rows: [], rowCount: 0 });
            },
        };
        await ask([{ indexRootId: "open", items }], VIEW, recording);
        type PlanNode = { "Rows Removed by Filter"?: number; "Rows Removed by Join Filter"?: number; "Actual Loops": number; Plans?: PlanNode[] };
        const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

        const statement = presentFirst(sent, "the statement of the rights");
        const { rows } = await pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.values);
        const thrownAway = rows
            .flatMap((row) => nodesOf(row["QUERY PLAN"][0].Plan))
            .reduce((sum, node) => sum + ((node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Join Filter"] ?? 0)) * node["Actual Loops"], 0);

        expect(thrownAway).toBeLessThan(10 * count);
    }, 60_000);
});
