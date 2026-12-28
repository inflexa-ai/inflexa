import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { listFileKeys } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { freshDb } from "../../../test_support/db.ts";
import { keyedSource, type KeyedSource } from "../../../test_support/keyed_source.ts";
import { recordsOf } from "../../../test_support/source_store.ts";
import { writeOldFile } from "../../../test_support/old_file.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { SOURCE_RECORDS, type SourceRecords } from "../../staging/pass.ts";
import { lastingIdentityOf } from "../../staging/staging.ts";
import { findFileKeys, keyOfOpenFile, makeFileKeys, makeKeyOfOpenFile, type KeyPlace } from "../file_keys.ts";

// Random steps of a person, a pass and an agent on real folders, with the real pass and a real SQLite, against a plain
// list that knows which file is which. The list names a file by a number that no code under test sees.

const STEPS = 1_000;
/** The source has the folders `mine` and `other`, and the file `single/one`. */
const NAMES = ["mine/a", "mine/b", "mine/c", "mine/x/a", "mine/x/b", "mine/y/a", "other/a", "other/b", "other/x/a", "single/one"] as const;
/** A folder with no name in it looks like a disk that is not connected, thus these files stay. */
const STAYS: readonly string[] = ["mine/stays", "other/stays", "single/beside"];
/** A pass always finds this file new, thus it always has a file to stage after its walk. */
const TICK = "mine/tick";

/** Whether `chmod 000` closed a path: it does nothing on win32 and on exFAT, and root reads each file. */
function isClosed(path: string): boolean {
    try {
        accessSync(path, constants.R_OK);
        return false;
    } catch {
        return true;
    }
}

function isBelow(path: string, folder: string): boolean {
    return path === folder || path.startsWith(`${folder}/`);
}

/** A repeatable random source (mulberry32). */
function randomOf(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
    };
}

/** A key that the list knows: the file that has it, and where the last pass or the last call put it. */
type Held = { readonly key: string; file: number; path: string; isLive: boolean };

let root: string;
let source: KeyedSource;
/** The entry of `other` and of `single/one` in the source. */
let entries: { readonly other: string; readonly single: string };

beforeEach(() => {
    freshDb();
    // With `TMPDIR` on an exFAT drive, each file is a real copy, and a new file can get the inode of a deleted one.
    root = realTempDir("key-model-");
    source = keyedSource(root, join(root, "mine"));
    for (const folder of ["other", "single"]) mkdirSync(join(root, folder));
    writeOldFile(join(root, "single/one"), "one");
    entries = { other: source.add(join(root, "other"), true), single: source.add(join(root, "single/one"), false) };
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe.each(["link", "copy"] as const)("the keys of a source against a plain list, each staged entry a %s", (how) => {
    test.each([1, 2])(
        `${STEPS} random steps, seed %i`,
        async (seed: number) => {
            const { owner, stagedDir } = source;
            const sourceId = owner.id;
            const at = (path: string): string => join(root, path);
            const place = (path: string): KeyPlace => {
                if (path.startsWith("mine/")) return source.place(path.slice("mine/".length));
                if (path === "single/one") return { path: entries.single, root: at("single"), below: "one", alone: true };
                const below = path.slice("other/".length);
                return { path: `${entries.other}/${below}`, root: at("other"), below, alone: false };
            };
            const inSource = (path: string): string => place(path).path;
            const random = randomOf(seed);
            const pick = <T>(from: readonly T[]): T => present(from[random(from.length)], "a choice");
            const log: string[] = [];
            const count: Record<string, number> = {};

            /** Where each file of the person is, by the number of the file. */
            const disk = new Map<string, number>();
            /** What the last pass saw, thus what an agent reads. */
            let staged = new Map<string, number>();
            const held: Held[] = [];
            /** The key of each file with no row that a call gave. */
            const loose = new Map<number, string>();
            let files = 0;
            const links = new Set<string>();

            const holder = (file: number): Held | undefined => held.find((one) => one.file === file);
            const isAlive = (file: number): boolean => [...disk.values()].includes(file);
            /** A path that a file or a link can come to: a write through a link would change another file. */
            const clear = (path: string): void => {
                mkdirSync(dirname(at(path)), { recursive: true });
                if (links.delete(path)) unlinkSync(at(path));
            };
            const write = (path: string): void => {
                clear(path);
                writeOldFile(at(path), `${path} ${random(1_000_000)}`);
            };
            /** A file that the steps can move, or `none`. */
            const anyFile = (): string => pick([...[...disk.keys()].filter((path) => path !== TICK && !STAYS.includes(path)), "none"]);
            const tick = (): void => {
                rmSync(at(TICK), { force: true });
                write(TICK);
                disk.set(TICK, (files += 1));
            };

            /** Give a key that a call made to its file, at `path`. */
            const give = (key: string, file: number, path: string): void => {
                for (const one of held) if (one.isLive && one.path === path) one.isLive = false;
                held.push({ key, file, path, isLive: true });
            };

            /** The end of a pass, as the list has it: a file is where it is, and a new file at the path of a file that went is a save. */
            const settle = (): void => {
                staged = new Map(disk);
                for (const one of held) {
                    const at = [...disk].find(([, file]) => file === one.file)?.[0];
                    if (at !== undefined) Object.assign(one, { path: at, isLive: true });
                }
                for (const one of held) {
                    if (!one.isLive || isAlive(one.file)) continue;
                    const here = disk.get(one.path);
                    if (here === undefined || holder(here) !== undefined) one.isLive = false;
                    else one.file = here;
                }
            };

            const steps: Record<string, () => Promise<void> | void> = {
                write: () => {
                    const path = pick(NAMES);
                    write(path);
                    if (!disk.has(path)) disk.set(path, (files += 1));
                },
                rename: () => {
                    const [from, to] = [anyFile(), pick(NAMES)];
                    const file = disk.get(from);
                    if (file === undefined || from === to) return;
                    clear(to);
                    renameSync(at(from), at(to));
                    disk.delete(from);
                    disk.set(to, file);
                },
                exchange: () => {
                    const [one, two] = [anyFile(), anyFile()];
                    const [first, second] = [disk.get(one), disk.get(two)];
                    if (first === undefined || second === undefined || one === two) return;
                    renameSync(at(one), at("between"));
                    renameSync(at(two), at(one));
                    renameSync(at("between"), at(two));
                    disk.set(one, second);
                    disk.set(two, first);
                },
                save: () => {
                    const path = anyFile();
                    if (!disk.has(path)) return;
                    writeOldFile(at("saved"), `a save ${random(1_000_000)}`);
                    renameSync(at("saved"), at(path));
                    disk.set(path, (files += 1));
                },
                copy: () => {
                    const [from, to] = [anyFile(), pick(NAMES)];
                    if (!disk.has(from) || disk.has(to)) return;
                    write(to);
                    disk.set(to, (files += 1));
                },
                "a link comes to a path": () => {
                    const [to, target] = [pick(NAMES), pick(NAMES)];
                    // The pass takes the target of a link at the path of a file item as the file of the item.
                    if (disk.has(to) || links.has(to) || to === target || to === "single/one") return;
                    clear(to);
                    symlinkSync(at(target), at(to));
                    links.add(to);
                },
                remove: () => {
                    const path = anyFile();
                    if (disk.delete(path)) unlinkSync(at(path));
                },
                "delete, then a new file at the same path": () => {
                    const path = anyFile();
                    if (!disk.has(path)) return;
                    unlinkSync(at(path));
                    write(path);
                    disk.set(path, (files += 1));
                },
                pass: async () => {
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
                "a folder goes away for a pass": async () => {
                    const folder = pick(["mine", "other", "single"]);
                    renameSync(at(folder), at("away"));
                    const under = (): unknown => recordsOf(sourceId).filter((one) => one.path.startsWith(`${dirname(inSource(`${folder}/one`))}/`));
                    const before = under();
                    expect(await source.pass(how)).toBe(true);
                    expect(under()).toEqual(before);
                    renameSync(at("away"), at(folder));
                    noKeyIsWrong();
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
                "a download comes beside a pass": async () => {
                    const [from, to] = [anyFile(), pick(NAMES)];
                    const file = disk.get(from);
                    if (file === undefined || disk.has(to) || !from.startsWith("mine/")) return;
                    tick();
                    const passed = await source.pass(how, {
                        afterWalk: async () => {
                            clear(to);
                            renameSync(at(from), at(to));
                            write(from);
                            disk.set(to, file);
                            disk.set(from, (files += 1));
                            expect(await source.arrive(from.slice("mine/".length), how)).toMatchObject([{ kind: "staged" }]);
                        },
                    });
                    expect(passed).toBe(true);
                    noKeyIsWrong();
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
                "a failed look inside the pass": async () => {
                    const path = anyFile();
                    // Only a file that did not change since the last pass has a record that must stay.
                    if (!disk.has(path) || staged.get(path) !== disk.get(path)) return;
                    // Also the folder of an item, and the folder of a file item.
                    const target = random(2) === 0 ? dirname(path) : path;
                    const covered = recordsOf(sourceId).filter((one) => [...disk.keys()].some((name) => isBelow(name, target) && one.path === inSource(name)));
                    chmodSync(at(target), 0o000);
                    try {
                        if (!isClosed(at(target))) return;
                        expect(await source.pass(how)).toBe(true);
                        const after = recordsOf(sourceId).filter((one) => covered.some((older) => older.path === one.path));
                        expect(after).toEqual(covered);
                        expect(source.known().isWhole).toBe(false);
                    } finally {
                        chmodSync(at(target), 0o755);
                    }
                    noKeyIsWrong();
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
                "a pass that stops in the middle": async () => {
                    let writes = 0;
                    const stops = random(3);
                    const failing: SourceRecords = {
                        ...SOURCE_RECORDS,
                        write: (id, given) => (writes++ < stops ? SOURCE_RECORDS.write(id, given) : SOURCE_RECORDS.write("no such source", given)),
                    };
                    const rows = listFileKeys(owner)._unsafeUnwrap();
                    if (!(await source.pass(how, { records: failing }))) {
                        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual(rows);
                        noKeyIsWrong();
                    }
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
                "an agent makes keys": async () => {
                    const paths = [pick(NAMES), pick(NAMES), pick(NAMES)];
                    const made = await makeFileKeys(owner, paths.map(inSource));
                    if (made.isErr()) {
                        // A person drew on a newer file at one of the paths, and no pass ended since.
                        expect(made.error).toMatchObject({ type: "not_settled" });
                        expect(paths.some((path) => held.some((one) => one.isLive && one.path === path && one.file !== staged.get(path)))).toBe(true);
                        return;
                    }
                    for (const [at, key] of made.value.entries()) {
                        const path = present(paths[at], "the path");
                        const file = staged.get(path);
                        expect([path, key === null]).toEqual([path, file === undefined]);
                        if (file === undefined || key === null) continue;
                        const known = holder(file);
                        if (known === undefined) give(key, file, path);
                        else expect([path, key]).toEqual([path, known.key]);
                    }
                },
                "two draw at one time": async () => {
                    const path = anyFile();
                    const file = disk.get(path);
                    // Before a pass, a new file at an old path is a save to a person, and unknown to an agent.
                    if (file === undefined || staged.get(path) !== file) return;
                    const [person, agent, again] = await Promise.all([
                        makeKeyOfOpenFile(owner, place(path), stagedDir),
                        makeFileKeys(owner, [inSource(path)]),
                        makeKeyOfOpenFile(owner, place(path), stagedDir),
                    ]);
                    const key = present(person._unsafeUnwrap(), "the key of the person");
                    expect([agent._unsafeUnwrap()[0], again._unsafeUnwrap()]).toEqual([key, key]);
                    const known = holder(file);
                    if (known === undefined) give(key, file, path);
                    else expect(key).toBe(known.key);
                },
                "a person draws while a pass runs": async () => {
                    const path = anyFile();
                    const file = disk.get(path);
                    if (file === undefined || staged.get(path) !== file) return;
                    const [passed, drawn] = await Promise.all([source.pass(how), makeKeyOfOpenFile(owner, place(path), stagedDir)]);
                    expect(passed).toBe(true);
                    const key = present(drawn._unsafeUnwrap(), "the key of the person");
                    const known = holder(file);
                    if (known === undefined) give(key, file, path);
                    else expect(key).toBe(known.key);
                    // A row that changed during the pass waits for the next one.
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
            };

            /** A source that a pass proved knows each file with a key that the person still has. */
            const noLivingFileIsLost = (): void => {
                const { isWhole, identities } = source.known();
                if (!isWhole) return;
                for (const [path, file] of disk) {
                    if (holder(file) === undefined && !loose.has(file)) continue;
                    expect([path, identities.has(lastingIdentityOf(lstatSync(at(path), { bigint: true })))]).toEqual([path, true]);
                }
            };

            /** Also in the middle of the work: the row of each file that lives still has the identity of that file. */
            const noKeyIsWrong = (): void => {
                noLivingFileIsLost();
                const rows = new Map(
                    listFileKeys(owner)
                        ._unsafeUnwrap()
                        .map((row) => [row.key, row.identity]),
                );
                for (const one of held) {
                    const path = [...disk].find(([, file]) => file === one.file)?.[0];
                    if (path === undefined) continue;
                    expect([one.key, rows.get(one.key)]).toEqual([one.key, lastingIdentityOf(lstatSync(at(path), { bigint: true }))]);
                }
            };

            const check = async (): Promise<void> => {
                noKeyIsWrong();
                const paths = [...staged.keys()];
                const found = (await findFileKeys(owner, paths.map(inSource)))._unsafeUnwrap();
                const namedBy = new Map<string, number>();
                for (const [at, key] of found.entries()) {
                    const file = present(staged.get(present(paths[at], "the path")), "the file");
                    const known = holder(file);
                    if (known !== undefined) expect([paths[at], key]).toEqual([paths[at], known.key]);
                    if (key === null) continue;
                    expect([key, namedBy.get(key) ?? file]).toEqual([key, file]);
                    namedBy.set(key, file);
                    if (known !== undefined) continue;
                    expect(loose.get(file) ?? key).toBe(key);
                    loose.set(file, key);
                }
                for (const path of links) expect([path, (await keyOfOpenFile(owner, place(path), stagedDir))._unsafeUnwrap()]).toEqual([path, null]);
                for (const [path, file] of disk) {
                    const key = (await keyOfOpenFile(owner, place(path), stagedDir))._unsafeUnwrap();
                    const known = holder(file);
                    if (known !== undefined) expect([path, key]).toEqual([path, known.key]);
                    // Only a save gives an older key to a file that has none: then no other file of the person has it.
                    else if (key !== null && how === "link") expect(held.filter((one) => one.key === key && isAlive(one.file))).toEqual([]);
                }
            };

            for (const path of ["single/one", ...STAYS]) {
                write(path);
                disk.set(path, (files += 1));
            }
            // No item holds the file beside the file item.
            disk.delete("single/beside");
            tick();
            const names = Object.keys(steps);
            for (let at = 0; at < STEPS; at++) {
                const name = pick(names);
                log.push(name);
                count[name] = (count[name] ?? 0) + 1;
                try {
                    await present(steps[name], "the step")();
                    await check();
                } catch (cause) {
                    throw new Error(`step ${at} of seed ${seed}: ${log.slice(-12).join(" | ")}`, { cause });
                }
            }
            expect(Object.keys(count).toSorted()).toEqual(names.toSorted());

            // The row of each file that the person deleted is not live after a pass, thus a pass can prove the source.
            await steps.pass?.();
            const deleted = held.filter((one) => !isAlive(one.file)).map((one) => one.key);
            expect(deleted.length).toBeGreaterThan(0);
            expect(source.known().isWhole).toBe(true);
            const live = listFileKeys(owner)
                ._unsafeUnwrap()
                .flatMap((row) => (row.goneAt === null ? [row.key] : []));
            expect(live.filter((key) => deleted.includes(key))).toEqual([]);
        },
        60_000,
    );
});
