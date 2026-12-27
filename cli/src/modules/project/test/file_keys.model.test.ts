import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accessSync, chmodSync, constants, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { findGoneKeys, listFileKeys } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { freshDb } from "../../../test_support/db.ts";
import { keyedSource, type KeyedSource } from "../../../test_support/keyed_source.ts";
import { recordsOf } from "../../../test_support/source_store.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { SOURCE_RECORDS, type SourceRecords } from "../../staging/pass.ts";
import { findFileKeys, keyOfOpenFile, makeFileKeys, makeKeyOfOpenFile } from "../file_keys.ts";

// Random steps of a person, a pass and an agent on a real folder, with the real pass and a real SQLite, against a plain
// list that knows which file is which. The list names a file by a number that no code under test sees.

const STEPS = 1_000;
const NAMES = ["a", "b", "c", "d", "x/a", "x/b", "y/a"] as const;

/** Whether `chmod 000` closed a path: it does nothing on win32 and on exFAT, and root reads each file. */
function isClosed(path: string): boolean {
    try {
        accessSync(path, constants.R_OK);
        return false;
    } catch {
        return true;
    }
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
let mine: string;
let source: KeyedSource;

beforeEach(() => {
    freshDb();
    // With `TMPDIR` on an exFAT drive, each file is a real copy, and a new file can get the inode of a deleted one.
    root = realTempDir("key-model-");
    mine = join(root, "mine");
    source = keyedSource(root, mine);
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe.each(["link", "copy"] as const)("the keys of a source against a plain list, each staged entry a %s", (how) => {
    test.each([1, 2])(
        `${STEPS} random steps, seed %i`,
        async (seed: number) => {
            const { owner, inSource, place, stagedDir } = source;
            const sourceId = owner.id;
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
            /** The folder went away and comes back with the same files. */
            let isAway = false;

            const holder = (file: number): Held | undefined => held.find((one) => one.file === file);
            const isAlive = (file: number): boolean => [...disk.values()].includes(file);
            const write = (path: string): void => {
                mkdirSync(dirname(join(mine, path)), { recursive: true });
                writeFileSync(join(mine, path), `${path} ${random(1_000_000)}`);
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
                    const [from, to] = [pick([...disk.keys()].filter((path) => path !== "stays").concat("none")), pick(NAMES)];
                    const file = disk.get(from);
                    if (file === undefined || from === to) return;
                    mkdirSync(dirname(join(mine, to)), { recursive: true });
                    renameSync(join(mine, from), join(mine, to));
                    disk.delete(from);
                    disk.set(to, file);
                },
                exchange: () => {
                    const [one, two] = [
                        pick([...disk.keys()].filter((path) => path !== "stays").concat("none")),
                        pick([...disk.keys()].filter((path) => path !== "stays").concat("none")),
                    ];
                    const [first, second] = [disk.get(one), disk.get(two)];
                    if (first === undefined || second === undefined || one === two) return;
                    renameSync(join(mine, one), join(root, "between"));
                    renameSync(join(mine, two), join(mine, one));
                    renameSync(join(root, "between"), join(mine, two));
                    disk.set(one, second);
                    disk.set(two, first);
                },
                save: () => {
                    const path = pick([...disk.keys()].filter((path) => path !== "stays").concat("none"));
                    if (!disk.has(path)) return;
                    writeFileSync(join(root, "saved"), `a save ${random(1_000_000)}`);
                    renameSync(join(root, "saved"), join(mine, path));
                    disk.set(path, (files += 1));
                },
                copy: () => {
                    const [from, to] = [pick([...disk.keys()].filter((path) => path !== "stays").concat("none")), pick(NAMES)];
                    if (!disk.has(from) || disk.has(to)) return;
                    mkdirSync(dirname(join(mine, to)), { recursive: true });
                    writeFileSync(join(mine, to), readdirSync(mine).join());
                    disk.set(to, (files += 1));
                },
                remove: () => {
                    const path = pick([...disk.keys()].filter((path) => path !== "stays").concat("none"));
                    if (disk.delete(path)) unlinkSync(join(mine, path));
                },
                "delete, then a new file at the same path": () => {
                    const path = pick([...disk.keys()].filter((path) => path !== "stays").concat("none"));
                    if (!disk.has(path)) return;
                    unlinkSync(join(mine, path));
                    write(path);
                    disk.set(path, (files += 1));
                },
                pass: async () => {
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
                "the folder goes away for a pass": async () => {
                    renameSync(mine, `${mine}-away`);
                    isAway = true;
                    const before = [recordsOf(sourceId), listFileKeys(owner)._unsafeUnwrap()];
                    expect(await source.pass(how)).toBe(true);
                    expect([recordsOf(sourceId), listFileKeys(owner)._unsafeUnwrap()]).toEqual(before);
                    await check();
                    renameSync(`${mine}-away`, mine);
                    isAway = false;
                },
                "a failed look inside the pass": async () => {
                    const path = pick([...disk.keys()].filter((path) => path !== "stays").concat("none"));
                    // Only a file that did not change since the last pass has a record that must stay.
                    if (!disk.has(path) || staged.get(path) !== disk.get(path)) return;
                    const target = path.includes("/") && random(2) === 0 ? dirname(path) : path;
                    const covered = recordsOf(sourceId).filter((one) => one.path === inSource(target) || one.path.startsWith(`${inSource(target)}/`));
                    chmodSync(join(mine, target), 0o000);
                    try {
                        if (!isClosed(join(mine, target))) return;
                        expect(await source.pass(how)).toBe(true);
                        const after = recordsOf(sourceId).filter((one) => covered.some(({ path: at }) => at === one.path));
                        expect(after).toEqual(covered);
                        noLivingFileIsGone();
                    } finally {
                        chmodSync(join(mine, target), 0o755);
                    }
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
                        noLivingFileIsGone();
                    }
                    expect(await source.pass(how)).toBe(true);
                    settle();
                },
                "an agent makes keys": async () => {
                    const paths = [pick(NAMES), pick(NAMES), pick(NAMES)];
                    const made = await makeFileKeys(owner, paths.map(inSource));
                    if (made.isErr()) {
                        // The person drew on a newer file at one of the paths.
                        expect(made.error).toMatchObject({ type: "not_settled" });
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
                    const path = pick([...disk.keys()].filter((path) => path !== "stays").concat("none"));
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
                    const path = pick([...disk.keys()].filter((path) => path !== "stays").concat("none"));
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

            /** No key of a file that the person still has counts as gone, and an unsure answer is no answer. */
            const noLivingFileIsGone = (): void => {
                const alive = [
                    ...held.filter((one) => isAlive(one.file)).map((one) => one.key),
                    ...[...loose].filter(([file]) => isAlive(file)).map(([, key]) => key),
                ];
                const { gone, isSure } = findGoneKeys(alive)._unsafeUnwrap();
                if (isSure) expect(gone).toEqual([]);
            };

            const check = async (): Promise<void> => {
                noLivingFileIsGone();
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
                if (isAway) return;
                for (const [path, file] of disk) {
                    const key = (await keyOfOpenFile(owner, place(path), stagedDir))._unsafeUnwrap();
                    const known = holder(file);
                    if (known !== undefined) expect([path, key]).toEqual([path, known.key]);
                    // Only a save gives an older key to a file that has none: then no other file of the person has it.
                    else if (key !== null && how === "link") expect(held.filter((one) => one.key === key && isAlive(one.file))).toEqual([]);
                }
            };

            // A pass takes an empty folder for a disk that is not connected, thus one file always stays.
            write("stays");
            disk.set("stays", (files += 1));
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

            // Each key whose file the person deleted is gone after a pass, thus the cleanup is not switched off.
            await steps.pass?.();
            const deleted = held.filter((one) => !isAlive(one.file)).map((one) => one.key);
            expect(deleted.length).toBeGreaterThan(0);
            expect(findGoneKeys(deleted)._unsafeUnwrap()).toEqual({ gone: deleted, isSure: true });
        },
        60_000,
    );
});
