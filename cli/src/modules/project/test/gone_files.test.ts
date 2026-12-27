import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, copyFile, link, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { db } from "../../../db/primary.ts";
import { createProject, deleteStagedFiles, insertAnchor, writeStagedFiles } from "../../../db/primary_mutation.ts";
import { listLiveItemPaths } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import type { FileKeyOwner } from "../../../types/file_key.ts";
import { findFileKeys, makeFileKeys, settleKeysOfSource, stagedDirIn } from "../file_keys.ts";
import { goneFileKeys } from "../gone_files.ts";

let home: string;
let mine: string;
let sourcesDir: string;
let staged: string;
let sourceId: string;
let owner: FileKeyOwner;

beforeEach(async () => {
    freshDb();
    home = await realpath(await mkdtemp(join(tmpdir(), "gone-files-")));
    mine = join(home, "mine");
    sourcesDir = join(home, "sources");
    await mkdir(mine);
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    const projectId = createProject({ name: asStr256("P1"), description: null, tags: [] })._unsafeUnwrap().id;
    insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256("A1"), slug: "a1", anchorId: "n1", projectId }));
    attachTestSource("a1", mine, true);
    sourceId = present(listLiveItemPaths(projectId, [mine])._unsafeUnwrap().get(mine), "the item").sourceId;
    owner = { kind: "index_root", id: sourceId };
    staged = stagedDirIn(sourcesDir, sourceId);
    await mkdir(staged, { recursive: true });
});

afterEach(async () => {
    await chmod(staged, 0o700).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
});

/** A file of the person with its staged entry and its record. */
async function stage(path: string, how: "link" | "copy" = "link"): Promise<void> {
    await mkdir(dirname(join(mine, path)), { recursive: true });
    await writeFile(join(mine, path), path);
    await enter(path, how);
}

async function enter(path: string, how: "link" | "copy" = "link"): Promise<void> {
    await mkdir(dirname(join(staged, path)), { recursive: true });
    await (how === "link" ? link : copyFile)(join(mine, path), join(staged, path));
    writeStagedFiles(sourceId, [{ path, versionTag: `${path.length}:1766000000000000001:7`, sizeBytes: path.length, sha256: "a".repeat(64) }])._unsafeUnwrap();
}

async function leave(path: string): Promise<void> {
    await rm(join(staged, path));
    deleteStagedFiles(sourceId, [path])._unsafeUnwrap();
}

/** The key that a listing gives, which makes no row. */
async function listedKey(path: string): Promise<string> {
    const [key] = (await findFileKeys(owner, staged, [path]))._unsafeUnwrap();
    return present(key, "the key of a linked file");
}

async function madeKey(path: string): Promise<string> {
    const [key] = (await makeFileKeys(owner, staged, [path]))._unsafeUnwrap();
    return present(key, "the key of a staged file");
}

const goneOf = async (keys: readonly string[]): Promise<readonly string[]> => (await goneFileKeys(sourcesDir, keys))._unsafeUnwrap();

describe("the keys whose file is gone", () => {
    test("a living file with a key and no row is not gone, and a deleted one is", async () => {
        await stage("a.csv");
        await stage("sub/b.csv");
        const [a, b] = [await listedKey("a.csv"), await listedKey("sub/b.csv")];
        expect(await goneOf([a, b])).toEqual([]);
        await leave("a.csv");
        expect(await goneOf([a, b, "never-seen"])).toEqual([a, "never-seen"]);
    });

    test("a file of another source is not gone", async () => {
        await stage("a.csv");
        const projectId = createProject({ name: asStr256("P2"), description: null, tags: [] })._unsafeUnwrap().id;
        insertTestAnalysis(buildAnalysis({ id: "b1", name: asStr256("B1"), slug: "b1", anchorId: "n1", projectId }));
        attachTestSource("b1", mine, true);
        const other = present(listLiveItemPaths(projectId, [mine])._unsafeUnwrap().get(mine), "the item").sourceId;
        const key = await listedKey("a.csv");
        const entry = join(stagedDirIn(sourcesDir, other), "x", "a.csv");
        await mkdir(dirname(entry), { recursive: true });
        await link(join(mine, "a.csv"), entry);
        writeStagedFiles(other, [{ path: "x/a.csv", versionTag: "5:1766000000000000001:7", sizeBytes: 5, sha256: "a".repeat(64) }])._unsafeUnwrap();
        await leave("a.csv");
        expect(await goneOf([key])).toEqual([]);
    });

    test("a moved file is not gone, before the pass and after it, with a row and with none", async () => {
        for (const path of ["with.csv", "none.csv"]) await stage(path);
        const keys = [await madeKey("with.csv"), await listedKey("none.csv")];
        const since = Date.now();
        for (const path of ["with.csv", "none.csv"]) {
            await mkdir(join(mine, "new"), { recursive: true });
            await rename(join(mine, path), join(mine, "new", path));
        }
        expect(await goneOf(keys)).toEqual([]);
        for (const path of ["with.csv", "none.csv"]) {
            await leave(path);
            await enter(`new/${path}`);
        }
        (await settleKeysOfSource(sourceId, staged, since))._unsafeUnwrap();
        expect(await goneOf(keys)).toEqual([]);
    });

    test("a file that is back is not gone, although a pass marked its row and a save gave it another identity than its key", async () => {
        await stage("a.csv");
        const key = await madeKey("a.csv");
        const again = async (): Promise<void> => {
            await rm(join(staged, "a.csv"));
            await enter("a.csv");
        };
        await writeFile(join(mine, "tmp"), "a save");
        await rename(join(mine, "tmp"), join(mine, "a.csv"));
        await again();
        (await settleKeysOfSource(sourceId, staged, 0))._unsafeUnwrap();
        await leave("a.csv");
        (await settleKeysOfSource(sourceId, staged, 0))._unsafeUnwrap();
        expect(await goneOf([key])).toEqual([key]);
        await enter("a.csv");
        expect(await goneOf([key])).toEqual([]);
    });

    test("a copy keeps its key while its row lives, and the key of a deleted copy is gone after the pass", async () => {
        await stage("a.csv", "copy");
        const key = await madeKey("a.csv");
        expect(await goneOf([key])).toEqual([]);
        await leave("a.csv");
        (await settleKeysOfSource(sourceId, staged, 0))._unsafeUnwrap();
        expect(await goneOf([key])).toEqual([key]);
    });

    test("files of a folder that is not mounted, whose entries stay, are not gone", async () => {
        await stage("a.csv");
        const key = await listedKey("a.csv");
        await rename(mine, join(home, "unmounted"));
        expect(await goneOf([key])).toEqual([]);
    });
});

describe("an answer that is not sure is an error, and no key is gone", () => {
    test("the staged entries are not there, although the records name them", async () => {
        await stage("a.csv");
        const key = await listedKey("a.csv");
        await rename(sourcesDir, join(home, "elsewhere"));
        expect((await goneFileKeys(sourcesDir, [key, "never-seen"]))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "goneFiles.look" });
    });

    test("the folder of the entries cannot be read", async () => {
        await stage("a.csv");
        const key = await listedKey("a.csv");
        await chmod(staged, 0o000);
        expect((await goneFileKeys(sourcesDir, [key]))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "goneFiles.look" });
    });

    test.each([
        ["file_keys", "listKeyRows"],
        ["staged_files", "listStagedPlaces"],
    ])("the read of %s fails", async (table, op) => {
        await stage("a.csv");
        const key = await listedKey("a.csv");
        db()._unsafeUnwrap().run(`ALTER TABLE ${table} RENAME TO hidden_rows`);
        expect((await goneFileKeys(sourcesDir, [key]))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "goneFiles.read", cause: { op } });
    });
});
