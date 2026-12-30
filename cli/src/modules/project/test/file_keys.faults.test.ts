import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import type * as promises from "node:fs/promises";

import { insertAnchor } from "../../../db/primary_mutation.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { insertTestAnalysis } from "../../../test_support/db.ts";
import { at, ownFiles, REAL, useCalls, useOwnFiles, write } from "../../../test_support/file_key_faults.ts";
import { recordsOf } from "../../../test_support/source_store.ts";
import { findFileKeys, makeFileKeys, type KeyedFiles } from "../file_keys.ts";

useOwnFiles();

/** The workspace of an analysis with the file `a` that has a key. */
async function keyedAnalysis(): Promise<{ files: KeyedFiles & { directory: string }; key: string }> {
    const files = { kind: "analysis", id: "a1", directory: at("workspace") } as const;
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: ownFiles().home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256("A1"), slug: "a1", anchorId: "n1", projectId: ownFiles().source.projectId }));
    write("workspace/a");
    return { files, key: present((await makeFileKeys(files, ["a"]))._unsafeUnwrap()[0], "the key") };
}

/** Replace the names that a listing of a folder gives. */
function useListing(names: (path: string) => Iterable<string>): Promise<void> {
    const entries = function* (path: string): Generator<{ name: string }> {
        for (const name of names(path)) yield { name };
    };
    return useCalls({ ...REAL, opendir: (path: string) => Promise.resolve(entries(path)) });
}

test("a renamed file that gets another name while its folder is listed does not lose its key to a new file at its old path", async () => {
    const { files, key } = await keyedAnalysis();
    renameSync(at("workspace/a"), at("workspace/b"));
    write("workspace/a");
    let isListed = false;
    await useListing(function* (path) {
        const names = readdirSync(path);
        if (!isListed) renameSync(at("workspace/b"), at("workspace/c"));
        isListed = true;
        yield* names;
    });

    const during = await makeFileKeys(files, ["a"]);
    expect(during.unwrapOr([])).not.toContain(key);
    expect(during._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileKeys.list" });
    expect(isListed).toBe(true);
    const [fresh, renamed] = (await makeFileKeys(files, ["a", "c"]))._unsafeUnwrap();
    expect(renamed).toBe(key);
    expect(fresh).not.toBe(key);
});

test("a name beside a saved file that is not UTF-8 does not stop its key", async () => {
    const { files, key } = await keyedAnalysis();
    write("saved");
    renameSync(at("saved"), at("workspace/a"));
    // macOS refuses to make a name with the byte 0xFF, and Linux does not. A listing as text gives U+FFFD for it.
    await useListing(function* (path) {
        yield* [...readdirSync(path), "f\uFFFD"];
    });

    expect((await makeFileKeys(files, ["a"]))._unsafeUnwrap()).toEqual([key]);
});

test("the search beside a saved file stops one name after its limit, and the save keeps the key", async () => {
    const { files, key } = await keyedAnalysis();
    write("saved");
    renameSync(at("saved"), at("workspace/a"));
    let names = 0;
    await useListing(function* () {
        while (names < 3_000) yield `f${(names += 1)}`;
    });

    expect((await makeFileKeys(files, ["a"]))._unsafeUnwrap()).toEqual([key]);
    expect(names).toBe(2_001);
});

test("a file that comes to a listed name after the look makes the search unsure", async () => {
    const { files, key } = await keyedAnalysis();
    renameSync(at("workspace/a"), at("away"));
    write("workspace/a");
    await useCalls({
        ...REAL,
        opendir: () => Promise.resolve([{ name: "a" }, { name: "b" }]),
        lstat: (path: string, ...options: unknown[]): unknown => {
            // The older file is at `b` only after the look at `b` found no file.
            if (path === at("workspace/b")) renameSync(at("away"), path);
            return Reflect.apply(REAL.lstat, REAL, [path, ...options]);
        },
    });

    const during = await makeFileKeys(files, ["a"]);
    expect(during.unwrapOr([])).not.toContain(key);
    expect(during._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileKeys.list" });
});

describe("a pass that meets a change or a failure in the middle of its walk", () => {
    /** Run `change` one time, after the pass read the names of the folder that holds `moves`. */
    async function passWith(change: () => void): Promise<void> {
        let isChanged = false;
        await useCalls({
            ...REAL,
            readdir: async (...args: unknown[]): Promise<unknown> => {
                const names: unknown = await Reflect.apply(REAL.readdir, REAL, args);
                if (isChanged || !Array.isArray(names) || !names.map(String).includes("moves")) return names;
                isChanged = true;
                change();
                return names;
            },
        });
        expect(await ownFiles().source.pass()).toBe(true);
        expect(isChanged).toBe(true);
        await useCalls(REAL);
    }

    const moves = (): Promise<string> =>
        findFileKeys(ownFiles().source.owner, [ownFiles().source.inSource("x/moves")]).then((keys) => present(keys._unsafeUnwrap()[0], "the key"));

    beforeEach(async () => {
        await useCalls(REAL);
        write("mine/a/stays", "mine/x/moves");
        expect(await ownFiles().source.pass()).toBe(true);
        expect(ownFiles().source.known().isWhole).toBe(true);
    });

    test("a file that moves to a folder that the walk read already is no proof, and the next pass finds its key", async () => {
        const key = await moves();
        await passWith(() => renameSync(at("mine/x/moves"), at("mine/a/moves")));
        expect(ownFiles().source.known().isWhole).toBe(false);
        expect(await ownFiles().source.pass()).toBe(true);
        expect([
            ownFiles().source.known().isWhole,
            (await findFileKeys(ownFiles().source.owner, [ownFiles().source.inSource("a/moves")]))._unsafeUnwrap(),
        ]).toEqual([true, [key]]);
    });

    test("a folder that becomes a link to a folder with a file of the same name is no proof", async () => {
        write("decoy/moves");
        await passWith(() => {
            renameSync(at("mine/x"), at("away"));
            symlinkSync(at("decoy"), at("mine/x"));
        });
        expect(ownFiles().source.known().isWhole).toBe(false);
    });

    const failing = (code: string): Promise<never> => Promise.reject(Object.assign(new Error(code), { code }));

    test("a file that did not open and whose entry does not read keeps its record", async () => {
        const records = recordsOf(ownFiles().source.owner.id);
        const path = at("mine/x/moves");
        await useCalls({
            ...REAL,
            open: (...args: Parameters<typeof promises.open>) => (args[0] === path ? failing("ENOENT") : REAL.open(...args)),
            lstat: (...args: Parameters<typeof promises.lstat>) => (args[0] === path ? failing("EIO") : REAL.lstat(...args)),
        });
        expect(await ownFiles().source.pass()).toBe(true);
        expect([ownFiles().source.known().isWhole, recordsOf(ownFiles().source.owner.id)]).toEqual([false, records]);
    });

    test("a file item whose look fails is not proven to be gone, although its folder does not name it", async () => {
        write("single/one", "single/beside");
        ownFiles().source.add(at("single/one"), false);
        expect(await ownFiles().source.pass()).toBe(true);
        rmSync(at("single/one"));
        await useCalls({ ...REAL, stat: (...args: Parameters<typeof promises.stat>) => (args[0] === at("single/one") ? failing("EIO") : REAL.stat(...args)) });
        expect(await ownFiles().source.pass()).toBe(true);
        expect(ownFiles().source.known().isWhole).toBe(false);
    });
});
