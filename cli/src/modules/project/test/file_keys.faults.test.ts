import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as promises from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { insertAnchor } from "../../../db/primary_mutation.ts";
import { listFileKeys } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { keyedSource, type KeyedSource, type StageHow } from "../../../test_support/keyed_source.ts";
import { recordsOf } from "../../../test_support/source_store.ts";
import { ageFiles } from "../../../test_support/old_file.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { lastingIdentityOf } from "../../staging/staging.ts";
import { findFileKeys, makeFileKeys, type KeyedFiles } from "../file_keys.ts";

// Each asynchronous call to the file system in one pass fails one time, one pass for each call. No failure can prove a
// source that lacks a living file, and none can give its key to another file.

const REAL = { ...promises };

let home: string;
let source: KeyedSource;

/** The calls of a pass by their name, their path, and their number for that path, and the one that fails. */
const faults: { seen: Map<string, number>; calls: string[]; fail: string; code: string; hasFailed: boolean } = {
    seen: new Map(),
    calls: [],
    fail: "",
    code: "",
    hasFailed: false,
};

const uuid = z.uuid();

/** The path of a call below the home of the test. The names of the temporary files and the numbers of the open files change in each pass. */
function placeOf(path: unknown): string {
    if (typeof path !== "string") return "";
    const segments = path.replace(home, "").split("/");
    const isOfOpenFile = path.startsWith("/proc/self/fd/");
    return segments.map((segment, at) => (uuid.safeParse(segment).success || (isOfOpenFile && at === 4) ? "*" : segment)).join("/");
}

function call<T>(name: string, place: string, real: () => Promise<T>): Promise<T> {
    const site = `${name} ${place}`;
    const nth = (faults.seen.get(site) ?? 0) + 1;
    faults.seen.set(site, nth);
    // The rules look at the folders above the home of the test again for each item: one failure of each look is enough.
    if (nth === 1 || !place.startsWith("/private/")) faults.calls.push(`${site} ${nth}`);
    if (`${site} ${nth}` !== faults.fail) return real();
    faults.hasFailed = true;
    return Promise.reject(Object.assign(new Error(`${faults.code}: a fault in ${site}`), { code: faults.code }));
}

/** Each method of an open file is a call too. A close that fails would leave the descriptor open, thus it stays real. */
function withFaults(handle: promises.FileHandle, place: string): promises.FileHandle {
    return new Proxy(handle, {
        get(target, name) {
            const value: unknown = Reflect.get(target, name, target);
            if (typeof value !== "function") return value;
            return (...args: unknown[]): unknown => {
                const real = (): unknown => Reflect.apply(value, target, args);
                return typeof name === "symbol" || name === "close" ? real() : call(`handle.${name}`, place, () => Promise.resolve(real()));
            };
        },
    });
}

const FAULTY: Record<string, unknown> = Object.fromEntries(
    Object.entries(REAL).map(([name, value]): [string, unknown] => {
        if (typeof value !== "function" || name === "open") return [name, value];
        return [
            name,
            (...args: unknown[]): Promise<unknown> => call(name, placeOf(args[0]), (): Promise<unknown> => Promise.resolve(Reflect.apply(value, REAL, args))),
        ];
    }),
);
FAULTY.open = (...args: Parameters<typeof promises.open>): Promise<promises.FileHandle> =>
    call("open", placeOf(args[0]), async () => withFaults(await REAL.open(...args), placeOf(args[0])));

// The harness makes most of the calls of a pass, and no argument of the pass reaches them.
async function useCalls(calls: Record<string, unknown>): Promise<void> {
    // oxlint-disable-next-line @inflexa-ai/no-module-mocking -- the test needs a failure of each real call, also of those in the harness; each function that does not fail is the real one
    await mock.module("node:fs/promises", () => ({ ...calls, default: calls }));
}

/** A new project of a new person. */
function start(): void {
    home = realTempDir("key-faults-");
    source = keyedSource(home, join(home, "mine"));
}

beforeEach(async () => {
    await useCalls(FAULTY);
    freshDb();
    start();
});

afterEach(async () => {
    await useCalls(REAL);
    rmSync(home, { recursive: true, force: true });
});

/** The files before the changes: the path on the disk, below the home of the test. */
const BEFORE = ["mine/a", "mine/b", "mine/f", "mine/deleted", "mine/stays", "other/g", "other/stays", "single/one", "single/beside"];

/** Where each file with a key is after the changes. `mine/deleted` is nowhere. */
const AFTER: Readonly<Record<string, string>> = {
    "mine/a": "mine/new/a",
    "mine/b": "other/b",
    "mine/f": "single/one",
    "mine/stays": "mine/stays",
    "other/g": "mine/g",
    "other/stays": "other/stays",
};

/** New files at the older paths of files that live. */
const NEWER = ["mine/a", "mine/b", "other/g"];

const at = (path: string): string => join(home, path);

function write(...paths: string[]): void {
    for (const path of paths) {
        mkdirSync(dirname(at(path)), { recursive: true });
        writeFileSync(at(path), path);
    }
    ageFiles(paths.map(at));
}

/** One source with two folders and one file of the person, its keys, then the changes, and a pass whose call `fail` fails. It gives the calls of the pass. */
async function trial(how: StageHow, code: string, fail: string): Promise<string[]> {
    write(...BEFORE);
    const other = source.add(at("other"), true);
    const single = source.add(at("single/one"), false);
    const inSource = (path: string): string => {
        const [top, ...below] = path.split("/");
        return top === "mine" ? source.inSource(below.join("/")) : top === "other" ? `${other}/${below.join("/")}` : single;
    };
    expect(await source.pass(how)).toBe(true);
    const files = [...Object.keys(AFTER), "mine/deleted"];
    // Half of the files have a row, and the key of each other one is its identity.
    const rows = files.filter((_, i) => i % 2 === 0);
    const made = (await makeFileKeys(source.owner, rows.map(inSource)))._unsafeUnwrap();
    const found = (await findFileKeys(source.owner, files.map(inSource)))._unsafeUnwrap();
    const keyOf = new Map(files.map((path, i) => [path, found[i] ?? ""]));
    expect(rows.map((path) => keyOf.get(path) ?? null)).toEqual(made);

    for (const path of files) renameSync(at(path), at(`moving-${files.indexOf(path)}`));
    for (const [from, to] of Object.entries(AFTER)) {
        mkdirSync(dirname(at(to)), { recursive: true });
        renameSync(at(`moving-${files.indexOf(from)}`), at(to));
    }
    rmSync(at(`moving-${files.indexOf("mine/deleted")}`));
    for (const path of NEWER) {
        writeFileSync(at("saved"), `new ${path}`);
        renameSync(at("saved"), at(path));
    }
    ageFiles(NEWER.map(at));
    symlinkSync(at("mine/g"), at("mine/link"));

    const living = Object.entries(AFTER).map(([from, to]) => ({ key: keyOf.get(from) ?? "", to }));
    const check = async (): Promise<void> => {
        const identities = new Map(living.map(({ key, to }) => [key, lastingIdentityOf(lstatSync(at(to), { bigint: true }))]));
        const known = source.known();
        if (known.isWhole) expect([...identities.values()].filter((identity) => !known.identities.has(identity))).toEqual([]);
        for (const row of listFileKeys(source.owner)._unsafeUnwrap()) {
            if (identities.has(row.key)) expect([row.key, row.identity]).toEqual([row.key, identities.get(row.key) ?? null]);
        }
        const newer = (await findFileKeys(source.owner, NEWER.map(inSource)))._unsafeUnwrap();
        // Before a record names the new file, the older record at its path still answers.
        const staged = NEWER.map((path) => join(source.stagedDir, inSource(path))).map(
            (path) => existsSync(path) && readFileSync(path, "utf8").startsWith("new "),
        );
        for (const [i, key] of newer.entries()) if (staged[i] === true && key !== null) expect(living.map((one) => one.key)).not.toContain(key);
    };

    Object.assign(faults, { seen: new Map(), calls: [], fail, code, hasFailed: false });
    try {
        await source.pass(how);
    } catch {
        // The queue of the source makes an error of a throw.
    }
    const calls = [...faults.calls];
    expect(faults.hasFailed).toBe(fail !== "");
    faults.fail = "";
    await check();
    expect(await source.pass(how)).toBe(true);
    await check();
    expect(
        (
            await findFileKeys(
                source.owner,
                living.map(({ to }) => inSource(to)),
            )
        )._unsafeUnwrap(),
    ).toEqual(living.map(({ key }) => key));
    expect(source.known().isWhole).toBe(true);
    const deleted = listFileKeys(source.owner)
        ._unsafeUnwrap()
        .find((row) => row.key === keyOf.get("mine/deleted"));
    expect(deleted?.goneAt).toBeNumber();
    return calls;
}

describe.each(["link", "copy"] as const)("a pass whose staged entries are each a %s", (how) => {
    test.each(["EIO", "ENOENT"])(
        "a call that fails with %s makes no living file gone, and gives no key to another file",
        async (code) => {
            const calls = await trial(how, code, "");
            // A mock that does not reach the pass would prove nothing.
            for (const name of ["stat", "realpath", "readdir", "lstat", "open", "handle.stat", "handle.read", "readlink", "rename"]) {
                expect(calls.map((one) => one.split(" ")[0])).toContain(name);
            }
            for (const one of calls) {
                rmSync(home, { recursive: true, force: true });
                start();
                try {
                    await trial(how, code, one);
                } catch (cause) {
                    throw new Error(`the pass whose call failed: ${one}`, { cause });
                }
            }
        },
        60_000,
    );
});

/** The workspace of an analysis with the file `a` that has a key. */
async function keyedAnalysis(): Promise<{ files: KeyedFiles & { directory: string }; key: string }> {
    const files = { kind: "analysis", id: "a1", directory: at("workspace") } as const;
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256("A1"), slug: "a1", anchorId: "n1", projectId: source.projectId }));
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
        expect(await source.pass()).toBe(true);
        expect(isChanged).toBe(true);
        await useCalls(REAL);
    }

    const moves = (): Promise<string> => findFileKeys(source.owner, [source.inSource("x/moves")]).then((keys) => present(keys._unsafeUnwrap()[0], "the key"));

    beforeEach(async () => {
        await useCalls(REAL);
        write("mine/a/stays", "mine/x/moves");
        expect(await source.pass()).toBe(true);
        expect(source.known().isWhole).toBe(true);
    });

    test("a file that moves to a folder that the walk read already is no proof, and the next pass finds its key", async () => {
        const key = await moves();
        await passWith(() => renameSync(at("mine/x/moves"), at("mine/a/moves")));
        expect(source.known().isWhole).toBe(false);
        expect(await source.pass()).toBe(true);
        expect([source.known().isWhole, (await findFileKeys(source.owner, [source.inSource("a/moves")]))._unsafeUnwrap()]).toEqual([true, [key]]);
    });

    test("a folder that becomes a link to a folder with a file of the same name is no proof", async () => {
        write("decoy/moves");
        await passWith(() => {
            renameSync(at("mine/x"), at("away"));
            symlinkSync(at("decoy"), at("mine/x"));
        });
        expect(source.known().isWhole).toBe(false);
    });

    const failing = (code: string): Promise<never> => Promise.reject(Object.assign(new Error(code), { code }));

    test("a file that did not open and whose entry does not read keeps its record", async () => {
        const records = recordsOf(source.owner.id);
        const path = at("mine/x/moves");
        await useCalls({
            ...REAL,
            open: (...args: Parameters<typeof promises.open>) => (args[0] === path ? failing("ENOENT") : REAL.open(...args)),
            lstat: (...args: Parameters<typeof promises.lstat>) => (args[0] === path ? failing("EIO") : REAL.lstat(...args)),
        });
        expect(await source.pass()).toBe(true);
        expect([source.known().isWhole, recordsOf(source.owner.id)]).toEqual([false, records]);
    });

    test("a file item whose look fails is not proven to be gone, although its folder does not name it", async () => {
        write("single/one", "single/beside");
        source.add(at("single/one"), false);
        expect(await source.pass()).toBe(true);
        rmSync(at("single/one"));
        await useCalls({ ...REAL, stat: (...args: Parameters<typeof promises.stat>) => (args[0] === at("single/one") ? failing("EIO") : REAL.stat(...args)) });
        expect(await source.pass()).toBe(true);
        expect(source.known().isWhole).toBe(false);
    });
});
