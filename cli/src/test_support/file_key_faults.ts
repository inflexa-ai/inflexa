import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as promises from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { listFileKeys } from "../db/primary_query.ts";
import { present } from "../lib/present.ts";
import { findFileKeys, makeFileKeys } from "../modules/project/file_keys.ts";
import { lastingIdentityOf } from "../modules/staging/staging.ts";
import { freshDb } from "./db.ts";
import { keyedSource, type KeyedSource, type StageHow } from "./keyed_source.ts";
import { ageFiles } from "./old_file.ts";
import { realTempDir } from "./temp_dir.ts";

// Each asynchronous call to the file system in one pass fails one time, one pass for each call. No failure can prove a
// source that lacks a living file, and none can give its key to another file.

/** The real calls. */
export const REAL = { ...promises };

/** The folder and the source of the test that runs. */
export type OwnFiles = { home: string; source: KeyedSource };

let own: OwnFiles | undefined;

/** The folder and the source of the test that runs, from the hook of {@link useOwnFiles}. */
export const ownFiles = (): OwnFiles => present(own, "the files of the test");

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
    const segments = path.replace(ownFiles().home, "").split("/");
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

// The harness makes most of the calls of a pass, and no argument of the pass reaches them. Thus this replaces the module, and
// each function that does not fail is the real one.
export async function useCalls(calls: Record<string, unknown>): Promise<void> {
    await mock.module("node:fs/promises", () => ({ ...calls, default: calls }));
}

/** A new project of a new person. */
function start(): void {
    const home = realTempDir("key-faults-");
    own = { home, source: keyedSource(home, join(home, "mine")) };
}

/** Give each test of the file new files and the calls that can fail, and take both back after it. */
export function useOwnFiles(): void {
    beforeEach(async () => {
        await useCalls(FAULTY);
        freshDb();
        start();
    });
    afterEach(async () => {
        await useCalls(REAL);
        rmSync(ownFiles().home, { recursive: true, force: true });
    });
}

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

export const at = (path: string): string => join(ownFiles().home, path);

export function write(...paths: string[]): void {
    for (const path of paths) {
        mkdirSync(dirname(at(path)), { recursive: true });
        writeFileSync(at(path), path);
    }
    ageFiles(paths.map(at));
}

/** One source with two folders and one file of the person, its keys, then the changes, and a pass whose call `fail` fails. It gives the calls of the pass. */
async function trial(how: StageHow, code: string, fail: string): Promise<string[]> {
    write(...BEFORE);
    const other = ownFiles().source.add(at("other"), true);
    const single = ownFiles().source.add(at("single/one"), false);
    const inSource = (path: string): string => {
        const [top, ...below] = path.split("/");
        return top === "mine" ? ownFiles().source.inSource(below.join("/")) : top === "other" ? `${other}/${below.join("/")}` : single;
    };
    expect(await ownFiles().source.pass(how)).toBe(true);
    const files = [...Object.keys(AFTER), "mine/deleted"];
    // Half of the files have a row, and the key of each other one is its identity.
    const rows = files.filter((_, i) => i % 2 === 0);
    const made = (await makeFileKeys(ownFiles().source.owner, rows.map(inSource)))._unsafeUnwrap();
    const found = (await findFileKeys(ownFiles().source.owner, files.map(inSource)))._unsafeUnwrap();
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
        const known = ownFiles().source.known();
        if (known.isWhole) expect([...identities.values()].filter((identity) => !known.identities.has(identity))).toEqual([]);
        for (const row of listFileKeys(ownFiles().source.owner)._unsafeUnwrap()) {
            if (identities.has(row.key)) expect([row.key, row.identity]).toEqual([row.key, identities.get(row.key) ?? null]);
        }
        const newer = (await findFileKeys(ownFiles().source.owner, NEWER.map(inSource)))._unsafeUnwrap();
        // Before a record names the new file, the older record at its path still answers.
        const staged = NEWER.map((path) => join(ownFiles().source.stagedDir, inSource(path))).map(
            (path) => existsSync(path) && readFileSync(path, "utf8").startsWith("new "),
        );
        for (const [i, key] of newer.entries()) if (staged[i] === true && key !== null) expect(living.map((one) => one.key)).not.toContain(key);
    };

    Object.assign(faults, { seen: new Map(), calls: [], fail, code, hasFailed: false });
    try {
        await ownFiles().source.pass(how);
    } catch {
        // The queue of the source makes an error of a throw.
    }
    const calls = [...faults.calls];
    expect(faults.hasFailed).toBe(fail !== "");
    faults.fail = "";
    await check();
    expect(await ownFiles().source.pass(how)).toBe(true);
    await check();
    expect(
        (
            await findFileKeys(
                ownFiles().source.owner,
                living.map(({ to }) => inSource(to)),
            )
        )._unsafeUnwrap(),
    ).toEqual(living.map(({ key }) => key));
    expect(ownFiles().source.known().isWhole).toBe(true);
    const deleted = listFileKeys(ownFiles().source.owner)
        ._unsafeUnwrap()
        .find((row) => row.key === keyOf.get("mine/deleted"));
    expect(deleted?.goneAt).toBeNumber();
    return calls;
}

/** The trials of the staged entries `how`. Each kind has its own test file, thus the two run side by side. */
export function testEachFault(how: StageHow): void {
    useOwnFiles();
    describe(`a pass whose staged entries are each a ${how}`, () => {
        test.each(["EIO", "ENOENT"])(
            "a call that fails with %s makes no living file gone, and gives no key to another file",
            async (code) => {
                const calls = await trial(how, code, "");
                // A mock that does not reach the pass would prove nothing.
                for (const name of ["stat", "realpath", "readdir", "lstat", "open", "handle.stat", "handle.read", "readlink", "rename"]) {
                    expect(calls.map((one) => one.split(" ")[0])).toContain(name);
                }
                for (const one of calls) {
                    rmSync(ownFiles().home, { recursive: true, force: true });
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
}
