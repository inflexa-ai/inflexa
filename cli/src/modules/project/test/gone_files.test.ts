import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { randomUUIDv7 } from "bun";

import { db } from "../../../db/primary.ts";
import { addItems } from "../../../db/primary_mutation.ts";
import { listFileKeys } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { freshDb } from "../../../test_support/db.ts";
import { fakeTransactionalPool } from "../../../test_support/fake_pool.ts";
import { keyedSource, type KeyedSource } from "../../../test_support/keyed_source.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { SOURCE_RECORDS } from "../../staging/pass.ts";
import { findFileKeys, makeFileKeys } from "../file_keys.ts";
import { clearGoneFiles, goneFileKeys } from "../gone_files.ts";

let home: string;
let mine: string;
let source: KeyedSource;

beforeEach(() => {
    freshDb();
    home = realTempDir("gone-files-");
    mine = join(home, "mine");
    source = keyedSource(home, mine);
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

async function write(path: string): Promise<void> {
    await mkdir(dirname(join(mine, path)), { recursive: true });
    await writeFile(join(mine, path), path);
}

async function move(from: string, to: string): Promise<void> {
    await mkdir(dirname(join(mine, to)), { recursive: true });
    await rename(join(mine, from), join(mine, to));
}

/** The key that a listing gives, which makes no row. */
async function listedKey(path: string): Promise<string> {
    const [key] = (await findFileKeys(source.owner, [source.inSource(path)]))._unsafeUnwrap();
    return present(key, "the key of a staged file");
}

async function madeKey(path: string): Promise<string> {
    const [key] = (await makeFileKeys(source.owner, [source.inSource(path)]))._unsafeUnwrap();
    return present(key, "the key of a staged file");
}

const goneOf = (keys: readonly string[]): readonly string[] => goneFileKeys(keys)._unsafeUnwrap();
const refusalOf = (keys: readonly string[]): unknown => goneFileKeys(keys)._unsafeUnwrapErr();

describe.each(["link", "copy"] as const)("the keys whose file is gone, each staged entry a %s", (how) => {
    test("a living file with a key and no row is not gone, and a deleted one is", async () => {
        await write("a.csv");
        await write("sub/b.csv");
        await source.pass(how);
        const [a, b] = [await listedKey("a.csv"), await listedKey("sub/b.csv")];
        expect(goneOf([a, b])).toEqual([]);
        await rm(join(mine, "a.csv"));
        await source.pass(how);
        expect(goneOf([a, b, "never-seen"])).toEqual([a, "never-seen"]);
    });

    test("a file of another source is not gone", async () => {
        await write("a.csv");
        await source.pass(how);
        const key = await listedKey("a.csv");
        const other = keyedSource(join(home, "other"), join(home, "other", "mine"));
        await rename(join(mine, "a.csv"), join(home, "other", "mine", "x.csv"));
        await other.pass(how);
        await source.pass(how);
        expect(goneOf([key])).toEqual([]);
    });

    test("a moved file is not gone, before the pass and after it, with a row and with none", async () => {
        for (const path of ["with.csv", "none.csv"]) await write(path);
        await source.pass(how);
        const keys = [await madeKey("with.csv"), await listedKey("none.csv")];
        for (const path of ["with.csv", "none.csv"]) await move(path, `new/${path}`);
        expect(goneOf(keys)).toEqual([]);
        await source.pass(how);
        expect(goneOf(keys)).toEqual([]);
    });

    test("a file that is back is not gone, although a pass marked its row and a save gave it another identity than its key", async () => {
        // A pass takes an empty folder for a disk that is not connected.
        await write("other.csv");
        await write("a.csv");
        await source.pass(how);
        const key = await madeKey("a.csv");
        await writeFile(join(home, "tmp"), "a save");
        await rename(join(home, "tmp"), join(mine, "a.csv"));
        await source.pass(how);
        await rename(join(mine, "a.csv"), join(home, "away"));
        await source.pass(how);
        expect(goneOf([key])).toEqual([key]);
        await rename(join(home, "away"), join(mine, "back.csv"));
        await source.pass(how, {
            // The row is not live before the keys settle.
            beforeSettle: () => {
                expect(listFileKeys(source.owner)._unsafeUnwrap()[0]?.goneAt).not.toBeNull();
                expect(goneOf([key])).toEqual([]);
                return Promise.resolve();
            },
        });
        expect(goneOf([key])).toEqual([]);
    });

    test("files of a folder that is not mounted are not gone, before a pass and after it", async () => {
        await write("a.csv");
        await write("b.csv");
        await source.pass(how);
        const keys = [await listedKey("a.csv"), await madeKey("b.csv")];
        await rename(mine, join(home, "unmounted"));
        expect(goneOf(keys)).toEqual([]);
        await source.pass(how);
        expect(goneOf(keys)).toEqual([]);
    });
});

describe("an answer that is not sure is an error, and no key is gone", () => {
    test("a pass removed the record of a moved file and stopped before it wrote the new one", async () => {
        await write("a.csv");
        await source.pass();
        const key = await listedKey("a.csv");
        await move("a.csv", "b.csv");
        expect(await source.pass("link", { records: { ...SOURCE_RECORDS, write: (_id, files) => SOURCE_RECORDS.write("no such source", files) } })).toBe(false);
        expect(refusalOf([key])).toMatchObject({ type: "read_failed", op: "goneFiles.read" });
        await source.pass();
        expect(goneOf([key, "never-seen"])).toEqual(["never-seen"]);
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a pass could not read a moved file, or its folder", async () => {
        await write("a.csv");
        await write("x/b.csv");
        await source.pass();
        const keys = [await listedKey("a.csv"), await madeKey("x/b.csv")];
        await move("a.csv", "c.csv");
        await rename(join(mine, "x"), join(mine, "y"));
        for (const [path, mode] of [
            ["c.csv", 0o644],
            ["y", 0o755],
        ] as const) {
            for (const both of ["c.csv", "y"]) chmodSync(join(mine, both), both === path ? 0o000 : both === "y" ? 0o755 : 0o644);
            await source.pass();
            expect(refusalOf([...keys, "never-seen"])).toMatchObject({ type: "read_failed", op: "goneFiles.read" });
            chmodSync(join(mine, path), mode);
        }
        await source.pass();
        expect(goneOf([...keys, "never-seen"])).toEqual(["never-seen"]);
        expect(await listedKey("y/b.csv")).toBe(present(keys[1], "the key"));
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a file moved to another folder of the source, which the pass could not read",
        async () => {
            const other = join(home, "other");
            await mkdir(other);
            addItems(source.projectId, [{ id: randomUUIDv7(), path: other, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
            await write("a.csv");
            await write("stays.csv");
            await source.pass();
            const key = await listedKey("a.csv");
            await rename(join(mine, "a.csv"), join(other, "a.csv"));
            chmodSync(other, 0o000);
            await source.pass();
            expect(refusalOf([key])).toMatchObject({ type: "read_failed", op: "goneFiles.read" });
            chmodSync(other, 0o755);
            await source.pass();
            expect(goneOf([key])).toEqual([]);
        },
    );

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a file moved to the place of a file item, whose folder the pass could not read",
        async () => {
            const other = join(home, "other");
            await mkdir(other);
            await writeFile(join(other, "b.csv"), "b");
            source.add(join(other, "b.csv"), false);
            await write("a.csv");
            await write("stays.csv");
            await source.pass();
            const key = await listedKey("a.csv");
            await rename(join(mine, "a.csv"), join(other, "b.csv"));
            chmodSync(other, 0o000);
            await source.pass();
            chmodSync(other, 0o755);
            expect(refusalOf([key])).toMatchObject({ type: "read_failed", op: "goneFiles.read" });
            await source.pass();
            expect(goneOf([key])).toEqual([]);
        },
    );

    test("a download took the path of a file that moved while the pass ran", async () => {
        await write("a.csv");
        await source.pass();
        const key = await listedKey("a.csv");
        await write("new.csv");
        await source.pass("link", {
            afterWalk: async () => {
                await move("a.csv", "0.csv");
                await write("a.csv");
                expect(await source.arrive("a.csv")).toMatchObject([{ kind: "staged" }]);
            },
        });
        expect(refusalOf([key])).toMatchObject({ type: "read_failed", op: "goneFiles.read" });
        await source.pass();
        expect(goneOf([key])).toEqual([]);
    });

    test("no pass read the identity of a staged file yet, and the next pass reads it", async () => {
        await write("a.csv");
        await source.pass();
        const key = await listedKey("a.csv");
        db()._unsafeUnwrap().run("UPDATE staged_files SET identity = NULL");
        expect(refusalOf([key])).toMatchObject({ type: "read_failed", op: "goneFiles.read" });
        await source.pass();
        expect(goneOf([key])).toEqual([]);
    });

    test.each(["file_keys", "staged_files"])("the read of %s fails", async (table) => {
        await write("a.csv");
        await source.pass();
        const key = await listedKey("a.csv");
        db()._unsafeUnwrap().run(`ALTER TABLE ${table} RENAME TO hidden_rows`);
        expect(refusalOf([key])).toMatchObject({ type: "read_failed", op: "goneFiles.read", cause: { op: "findGoneKeys" } });
    });
});

describe("the cleanup of the files that are gone", () => {
    /** The keys that the harness marks as gone, when it asks one time about `asked`. */
    async function marked(asked: readonly string[]): Promise<{ marks: unknown[]; asked: number }> {
        const marks: unknown[] = [];
        let pages = 0;
        await clearGoneFiles(
            fakeTransactionalPool(({ text, values }) => {
                if (text.startsWith("SELECT k.file_key")) return pages++ === 0 ? asked.map((key) => ({ file_key: key })) : [];
                if (text.startsWith("INSERT INTO cortex_gone_files")) marks.push(values);
                return [];
            }),
        );
        return { marks, asked: pages };
    }

    test("it marks the key of a deleted file, and not the one of a file that lives", async () => {
        await write("a.csv");
        await write("b.csv");
        await source.pass();
        const [a, b] = [await listedKey("a.csv"), await listedKey("b.csv")];
        await rm(join(mine, "a.csv"));
        await source.pass();
        expect(await marked([a, b])).toEqual({ marks: [["local", [a]]], asked: 2 });
    });

    test("an answer that is not sure marks nothing, and the call ends", async () => {
        await write("a.csv");
        expect(await marked(["never-seen"])).toEqual({ marks: [], asked: 1 });
    });
});
