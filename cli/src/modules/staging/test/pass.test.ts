import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    appendFileSync,
    chmodSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { link } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { diskVersionOf } from "@inflexa-ai/harness/workspace/confined-open.js";
import { err } from "neverthrow";

import { addItems, clearProfilePending, createProject, removeItem, writeStagedFiles, type StagedFile } from "../../../db/primary_mutation.ts";
import {
    getItemOverPath,
    getSourceState,
    listItems,
    listTombstones,
    listViewSources,
    TOMBSTONES_FROM_START,
    type HoldingItem,
    type ItemPageItem,
} from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { db } from "../../../db/primary.ts";
import { freshDb } from "../../../test_support/db.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { memoryProfileRows, recordOf, recordsOf, watchedRecords, type MemoryProfileRows, type WatchedRecords } from "../../../test_support/source_store.ts";
import type { ProjectId } from "../../../types/project.ts";
import { DEFAULT_LINK, type LinkCall } from "../link.ts";
import { arrivedDirOf, runPass, stageArrived, type ArrivedFile, type PassOpts, type PassOutcome, type PublishLock, type SourceRecords } from "../pass.ts";
import { readProtectedFolders, type ProtectedFolders } from "../rules.ts";

// A pass over real folders and a real SQLite. The rows of the profiles in Postgres are in memory.

/** win32 keeps only the read-only attribute of a POSIX mode, thus it has no private folder and no `chmod 000`. */
const noPosixModes = process.platform === "win32";

/** win32 has no named pipe in the file system (`mkfifo`). */
const noNamedPipes = process.platform === "win32";

const created: string[] = [];

function tmp(prefix: string): string {
    const dir = realTempDir(prefix);
    created.push(dir);
    return dir;
}

let sourcesDir = "";
let records: WatchedRecords;
let profileRows: MemoryProfileRows;

beforeEach(() => {
    freshDb();
    sourcesDir = join(tmp("inflexa-pass-sources-"), "sources");
    records = watchedRecords();
    profileRows = memoryProfileRows();
});

function removeCreated(): void {
    for (const dir of created.splice(0)) {
        // A test sets the mode 000 on an entry; the cleanup needs to read it again.
        if (!noPosixModes && existsSync(dir)) execFileSync("chmod", ["-R", "u+rwx", dir]);
        rmSync(dir, { recursive: true, force: true });
    }
}

afterEach(removeCreated);

/** No lock: one pass runs at one time in a test, unless the test gives its own lock. */
const noLock: PublishLock = (_sourceId, fn) => fn();

function optsWith(overrides: Partial<PassOpts> = {}): PassOpts {
    return {
        sourcesDir,
        records,
        profileStatus: profileRows.status,
        link: DEFAULT_LINK,
        protectedFolders: () => readProtectedFolders(),
        publish: noLock,
        arrived: () => false,
        ...overrides,
    };
}

function newProject(): ProjectId {
    return createProject({ name: asStr256(`p-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap().id;
}

/** An item of the Local files source of `projectId`. */
type Added = { sourceId: string; itemId: string; entry: string; projectId: ProjectId };

/** Add `path` to the Local files source of `projectId` (a new project by default), with the consent of `copyAllowed` to a copy. */
function add(path: string, isDir = true, projectId: ProjectId = newProject(), copyAllowed = false): Added {
    const outcome = addItems(projectId, [{ id: randomUUIDv7(), path, isDir }], randomUUIDv7(), new Set(copyAllowed ? [path] : []))._unsafeUnwrap();
    const item = outcome.items[0];
    if (item === undefined || outcome.sourceId === null) throw new Error(`no add of ${path}`);
    return { sourceId: outcome.sourceId, itemId: item.id, entry: item.entry, projectId };
}

async function pass(sourceId: string, opts: PassOpts = optsWith(), cause: "add" | "refresh" | "chat_open" = "add"): Promise<PassOutcome> {
    return (await runPass(sourceId, cause, opts))._unsafeUnwrap();
}

function passed(outcome: PassOutcome): Extract<PassOutcome, { kind: "passed" }> {
    if (outcome.kind !== "passed") throw new Error(`the pass gave ${JSON.stringify(outcome)}`);
    return outcome;
}

/** The paths under `files/` of a source, in sorted order. */
function staged(sourceId: string): string[] {
    const files = join(sourcesDir, sourceId, "files");
    if (!existsSync(files)) return [];
    return readdirSync(files, { recursive: true, encoding: "utf8" })
        .filter((path) => statSync(join(files, path)).isFile())
        .map((path) => path.split(sep).join("/"))
        .sort();
}

function stagedPath(sourceId: string, rel: string): string {
    return join(sourcesDir, sourceId, "files", rel);
}

/** The exact file id of `path` itself, not of a link target: a hard link shares it, and a symbolic link does not. */
function fileIdOf(path: string): string {
    const facts = lstatSync(path, { bigint: true });
    return `${facts.dev}:${facts.ino}`;
}

function sha256(bytes: string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** The item of a project with its outcome of the last pass. */
function itemOf(projectId: ProjectId, itemId: string): ItemPageItem | undefined {
    return listItems(projectId, { limit: 200, offset: 0 })
        ._unsafeUnwrap()
        .items.find((row) => row.item.id === itemId);
}

/** A folder `trial` with `files`, each a path below it and its text. Its entry is `trial`. */
function folderWith(files: Record<string, string>, name = "trial"): string {
    const dir = join(tmp("inflexa-pass-src-"), name);
    mkdirSync(dir);
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), text);
    }
    return dir;
}

/** A link that fails with `code`, as a file system with no links or a file on another device. */
function failingLink(code: string): LinkCall {
    return () => Promise.reject(Object.assign(new Error(code), { code }));
}

/** Clear the mark as the trigger does after the harness started the profile, and give the profile `completed`. */
function profiled(sourceId: string): void {
    profileRows.states.set(sourceId, "completed");
    clearProfilePending(sourceId)._unsafeUnwrap();
}

describe("the walk of a folder item", () => {
    test("the metadata files of a Zarr store of version 2 are staged, and a folder with such a name is not", async () => {
        const { sourceId } = add(
            folderWith({ "cells.zarr/.zgroup": "{}", "cells.zarr/X/.zarray": "{}", "cells.zarr/X/0.0": "x", ".zattrs/a.csv": "a", ".env": "s" }),
        );

        const outcome = passed(await pass(sourceId));

        expect(staged(sourceId)).toEqual(["trial/cells.zarr/.zgroup", "trial/cells.zarr/X/.zarray", "trial/cells.zarr/X/0.0"]);
        expect(outcome.report.paths.dot).toEqual(["trial/.env", "trial/.zattrs"]);
    });

    test("dot entries and links stay out, and a skipped link names its target", async () => {
        const dir = folderWith({ "counts.csv": "a", ".env": "SECRET=1", ".git/config": "x" });
        const target = folderWith({ "other.csv": "o" }, "other");
        symlinkSync(join(target, "other.csv"), join(dir, "ref.csv"));
        const { sourceId } = add(dir);

        const outcome = passed(await pass(sourceId));

        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(outcome.report.paths.link).toEqual([`trial/ref.csv -> ${join(target, "other.csv")}`]);
        expect(outcome.report.counts.dot).toBe(2);
    });

    test("a folder that is a link to the home folder stages no file of it", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        symlinkSync(homedir(), join(dir, "raw"));
        const { sourceId } = add(dir);

        const outcome = passed(await pass(sourceId));

        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(outcome.report.paths.link).toEqual([`trial/raw -> ${homedir()}`]);
    });

    test("the walk gives the paths in the order of COLLATE C: data-1.csv, data.csv, then data/x.csv", async () => {
        const { sourceId } = add(folderWith({ "data/x.csv": "x", "data.csv": "d", "data-1.csv": "1" }));

        await pass(sourceId);

        expect(records.writes.map((page) => page.map((file) => file.path))).toEqual([["trial/data-1.csv", "trial/data.csv", "trial/data/x.csv"]]);
    });

    test("a noise folder is counted in the report, and its files stay out", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a", "node_modules/pkg/index.js": "x" }));

        const outcome = passed(await pass(sourceId));

        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(outcome.report.paths.noise).toEqual(["trial/node_modules"]);
    });

    test("quarantined names and the trees of the engines are not staged", async () => {
        const { sourceId } = add(
            folderWith({ "counts.csv": "a", "._counts.csv": "x", "reads.bam.part": "x", "work/ab/cd/out.txt": "x", "__MACOSX/counts.csv": "x" }),
        );

        const outcome = passed(await pass(sourceId));

        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(outcome.report.paths.quarantined).toEqual(["trial/reads.bam.part"]);
        expect(outcome.report.paths.noise).toEqual(["trial/__MACOSX", "trial/work"]);
    });

    test.skipIf(noNamedPipes)("a named pipe does not block a pass, and the report counts it", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        execFileSync("mkfifo", [join(dir, "pipe")]);
        const { sourceId } = add(dir);

        const outcome = passed(await pass(sourceId));

        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(outcome.report.paths.special).toEqual(["trial/pipe"]);
    });

    test.skipIf(noPosixModes || process.getuid?.() === 0)("an unreadable file keeps its staged file and its record", async () => {
        const dir = folderWith({ "a.csv": "first", "b.csv": "b" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        const before = recordOf(sourceId, "trial/a.csv");
        chmodSync(join(dir, "a.csv"), 0o000);

        const outcome = passed(await pass(sourceId, optsWith(), "refresh"));

        expect(staged(sourceId)).toEqual(["trial/a.csv", "trial/b.csv"]);
        expect(recordOf(sourceId, "trial/a.csv")).toEqual(before);
        expect(outcome.report.paths.unreadable).toEqual(["trial/a.csv"]);
        expect(outcome.report.counts.kept).toBe(1);
    });

    test.skipIf(noPosixModes || process.getuid?.() === 0)("an unreadable folder keeps the staged files and the records under it", async () => {
        const dir = folderWith({ "raw/a.csv": "a", "raw/b.csv": "b", "raw.csv": "r", "z.csv": "z" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        chmodSync(join(dir, "raw"), 0o000);

        const outcome = passed(await pass(sourceId, optsWith(), "refresh"));

        expect(staged(sourceId)).toEqual(["trial/raw.csv", "trial/raw/a.csv", "trial/raw/b.csv", "trial/z.csv"]);
        expect(recordOf(sourceId, "trial/raw/a.csv")?.sha256).toBe(sha256("a"));
        expect(outcome.report.paths.unreadable).toEqual(["trial/raw"]);
        expect(outcome.report.counts).toMatchObject({ kept: 2, removed: 0 });
    });

    test("a folder whose identity is a protected folder is skipped, and the report names it", async () => {
        const dir = folderWith({ "counts.csv": "a", "view/credentials.json": "secret" });
        const view = statSync(join(dir, "view"), { bigint: true });
        const real = await readProtectedFolders();
        // The identity of `view` stands for a bind mount of the data root inside the item.
        const folders: ProtectedFolders = {
            ...real,
            cliFolders: new Set([`${view.dev}:${view.ino}`]),
            cliFoldersAndAbove: new Set([`${view.dev}:${view.ino}`]),
        };
        const { sourceId } = add(dir);

        const outcome = passed(await pass(sourceId, optsWith({ protectedFolders: () => Promise.resolve(folders) })));

        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(outcome.report.paths.protected).toEqual(["trial/view"]);
    });

    test("a file item stages its file at files/{mount}/{name}", async () => {
        const dir = folderWith({ "counts.csv": "gene,count\n" });
        const { sourceId, entry } = add(join(dir, "counts.csv"), false);

        await pass(sourceId);

        expect(entry).toBe("trial/counts.csv");
        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("gene,count\n"));
    });

    test("file items group by parent folder, and two folders with the same name get a hash suffix", async () => {
        const first = folderWith({ "counts.csv": "a" }, "x");
        const second = folderWith({ "counts.csv": "b" }, "y");
        const third = folderWith({ "counts.csv": "c" }, "x");
        const a = add(join(first, "counts.csv"), false);
        const b = add(join(second, "counts.csv"), false, a.projectId);
        const c = add(join(third, "counts.csv"), false, a.projectId);

        await pass(a.sourceId);

        expect(b.sourceId).toBe(a.sourceId);
        expect(c.sourceId).toBe(a.sourceId);
        expect([a.entry, b.entry, c.entry]).toEqual(["x/counts.csv", "y/counts.csv", `x-${sha256(`files:${third}`).slice(0, 8)}/counts.csv`]);
        expect(staged(a.sourceId)).toEqual(["x/counts.csv", c.entry, "y/counts.csv"].sort());
        expect(readFileSync(stagedPath(a.sourceId, "y/counts.csv"), "utf8")).toBe("b");
        expect(readFileSync(stagedPath(a.sourceId, c.entry), "utf8")).toBe("c");
    });
});

/** True when the temporary folder keeps two names that differ only in case: a case-sensitive file system. */
const caseSensitive = ((): boolean => {
    const dir = realTempDir("inflexa-case-");
    try {
        writeFileSync(join(dir, "a"), "1");
        writeFileSync(join(dir, "A"), "2");
        return readdirSync(dir).length === 2;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
})();

describe("two names of one fold in a folder", () => {
    test.skipIf(!caseSensitive)("scenario: A later name of the same fold does not replace a staged name", async () => {
        const dir = folderWith({ "a.csv": "lower" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        writeFileSync(join(dir, "A.csv"), "upper");

        const outcome = passed(await pass(sourceId, optsWith(), "refresh"));

        expect(staged(sourceId)).toEqual(["trial/a.csv"]);
        expect(outcome.report.paths.case_clash).toEqual(["trial/A.csv"]);
    });

    test.skipIf(!caseSensitive)("scenario: Two names that differ only in case stage the first in byte order", async () => {
        const { sourceId } = add(folderWith({ "a.csv": "lower", "A.csv": "upper" }));

        const outcome = passed(await pass(sourceId));

        expect(staged(sourceId)).toEqual(["trial/A.csv"]);
        expect(outcome.report.paths.case_clash).toEqual(["trial/a.csv"]);
    });
});

describe("the root of a source", () => {
    test.skipIf(noPosixModes)("the sources dir and the root are private, and the folders under files/ are 0755", async () => {
        const { sourceId } = add(folderWith({ "raw/counts.csv": "a" }));

        await pass(sourceId);

        const root = join(sourcesDir, sourceId);
        expect(statSync(sourcesDir).mode & 0o777).toBe(0o700);
        expect(statSync(root).mode & 0o777).toBe(0o700);
        expect(statSync(join(root, "files")).mode & 0o777).toBe(0o755);
        expect(statSync(join(root, "files", "trial", "raw")).mode & 0o777).toBe(0o755);
    });

    test.skipIf(noPosixModes)("a sources dir and a root that exist with a wider mode are private again after a pass", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));
        mkdirSync(join(sourcesDir, sourceId), { recursive: true });
        chmodSync(sourcesDir, 0o755);
        chmodSync(join(sourcesDir, sourceId), 0o777);

        await pass(sourceId);

        expect(statSync(sourcesDir).mode & 0o777).toBe(0o700);
        expect(statSync(join(sourcesDir, sourceId)).mode & 0o777).toBe(0o700);
    });

    test("a partial stage of an earlier stop goes at the start of a pass", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));
        mkdirSync(join(sourcesDir, sourceId, ".staging"), { recursive: true });
        writeFileSync(join(sourcesDir, sourceId, ".staging", "partial"), "half");

        await pass(sourceId);

        expect(readdirSync(join(sourcesDir, sourceId, ".staging"))).toEqual([]);
    });
});

describe("staging links each file, and copies only a file that cannot be linked", () => {
    test("scenario: A linked file is the file of the person, and its mode is unchanged", async () => {
        const dir = folderWith({ "counts.csv": "gene,count\n" });
        if (!noPosixModes) chmodSync(join(dir, "counts.csv"), 0o640);
        const { sourceId } = add(dir);

        const outcome = passed(await pass(sourceId));

        expect(fileIdOf(stagedPath(sourceId, "trial/counts.csv"))).toBe(fileIdOf(join(dir, "counts.csv")));
        if (!noPosixModes) expect(statSync(join(dir, "counts.csv")).mode & 0o777).toBe(0o640);
        expect(outcome.report.counts.copied).toBe(0);
    });

    test("scenario: A stable linked file is not staged again: the tag equals the tag of the file, and the pass links nothing", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        const facts = statSync(join(dir, "counts.csv"), { bigint: true });
        const first = recordOf(sourceId, "trial/counts.csv");
        let links = 0;
        const counting: LinkCall = (existing, target) => {
            links += 1;
            return link(existing, target);
        };

        const outcome = passed(await pass(sourceId, optsWith({ link: counting }), "chat_open"));

        expect(first?.versionTag).toBe(`${facts.size}:${facts.mtimeNs}:${facts.ctimeNs}`);
        expect(links).toBe(0);
        expect(records.writes).toHaveLength(1);
        expect(outcome.report.counts.unchanged).toBe(1);
    });

    test("scenario: Another name of the file changes only its change time: an equal hash writes the tag and marks nothing", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        profiled(sourceId);
        linkSync(join(dir, "counts.csv"), join(tmp("inflexa-pass-other-"), "second-name.csv"));

        const outcome = passed(await pass(sourceId, optsWith(), "chat_open"));

        const facts = statSync(join(dir, "counts.csv"), { bigint: true });
        expect(recordOf(sourceId, "trial/counts.csv")?.versionTag).toBe(`${facts.size}:${facts.mtimeNs}:${facts.ctimeNs}`);
        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("a"));
        expect(outcome.pending).toBe(false);
        expect(records.clears).toHaveLength(0);
    });

    test("scenario: An edit in place changes the staged bytes until the next pass, which writes the new hash and marks the profile", async () => {
        const dir = folderWith({ "counts.csv": "first" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        profiled(sourceId);
        writeFileSync(join(dir, "counts.csv"), "other");

        expect(readFileSync(stagedPath(sourceId, "trial/counts.csv"), "utf8")).toBe("other");
        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("first"));

        const outcome = passed(await pass(sourceId, optsWith(), "chat_open"));

        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("other"));
        expect(outcome.pending).toBe(true);
    });

    test("scenario: A replace by a rename keeps the old bytes until the next pass, which links the new file", async () => {
        const dir = folderWith({ "counts.csv": "first" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        writeFileSync(join(dir, "counts.csv.new"), "second");
        renameSync(join(dir, "counts.csv.new"), join(dir, "counts.csv"));

        expect(readFileSync(stagedPath(sourceId, "trial/counts.csv"), "utf8")).toBe("first");

        await pass(sourceId, optsWith(), "refresh");

        expect(readFileSync(stagedPath(sourceId, "trial/counts.csv"), "utf8")).toBe("second");
        expect(fileIdOf(stagedPath(sourceId, "trial/counts.csv"))).toBe(fileIdOf(join(dir, "counts.csv")));
        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("second"));
    });

    test("scenario: A swapped parent folder does not change the link: a link of another inode is removed, and no file of the other tree is staged", async () => {
        const dir = folderWith({ "counts.csv": "mine" });
        const other = folderWith({ "counts.csv": "secret" }, "other");
        const { sourceId } = add(dir);
        // The link reaches the file of another tree, as after a swap of a folder above the file between the open and the link.
        const swapped: LinkCall = (_existing, target) => link(join(other, "counts.csv"), target);

        const outcome = passed(await pass(sourceId, optsWith({ link: swapped })));

        expect(staged(sourceId)).toEqual([]);
        expect(recordOf(sourceId, "trial/counts.csv")).toBeUndefined();
        expect(outcome.report.paths.unstable).toEqual(["trial/counts.csv"]);
        expect(readdirSync(join(sourcesDir, sourceId, ".staging"))).toEqual([]);
    });

    describe("the folder of an item is another one after its check", () => {
        /** Put `other` at the path of `dir` one time. */
        function replaced(dir: string, other: string): () => void {
            let isDone = false;
            return () => {
                if (isDone) return;
                isDone = true;
                renameSync(dir, `${dir}-before`);
                symlinkSync(other, dir, process.platform === "win32" ? "junction" : "dir");
            };
        }

        test("before the walk: the pass reads no file of it", async () => {
            const dir = folderWith({ "counts.csv": "mine" });
            const { sourceId } = add(dir);
            const replace = replaced(dir, folderWith({ "counts.csv": "other", "more.csv": "other" }, "other"));
            const page: typeof records.page = (id, after) => {
                replace();
                return records.page(id, after);
            };

            passed(await pass(sourceId, optsWith({ records: { ...records, page } })));

            expect(staged(sourceId)).toEqual([]);
            expect(recordsOf(sourceId)).toEqual([]);
        });

        test("before the files are staged: each staged file stays as it was", async () => {
            const dir = folderWith({ "counts.csv": "mine" });
            const { sourceId } = add(dir);
            passed(await pass(sourceId));
            rmSync(join(dir, "counts.csv"));
            writeFileSync(join(dir, "counts.csv"), "mine, saved again");
            const replace = replaced(dir, folderWith({ "counts.csv": "other" }, "other"));
            const clear: typeof records.clear = (id, paths) => {
                replace();
                return records.clear(id, paths);
            };

            passed(await pass(sourceId, optsWith({ records: { ...records, clear } })));

            expect(lstatSync(dir).isSymbolicLink()).toBe(true);
            expect(readFileSync(stagedPath(sourceId, "trial/counts.csv"), "utf8")).toBe("mine");
        });
    });

    for (const code of ["EXDEV", "EPERM", "EACCES", "EMLINK", "ENOTSUP", "EOPNOTSUPP"]) {
        test(`a link that fails with ${code} copies the file, and each report counts the copy`, async () => {
            const dir = folderWith({ "counts.csv": "abc" });
            const { sourceId } = add(dir, true, newProject(), true);

            const first = passed(await pass(sourceId, optsWith({ link: failingLink(code) })));
            const second = passed(await pass(sourceId, optsWith({ link: failingLink(code) }), "chat_open"));

            expect(lstatSync(stagedPath(sourceId, "trial/counts.csv")).isFile()).toBe(true);
            expect(fileIdOf(stagedPath(sourceId, "trial/counts.csv"))).not.toBe(fileIdOf(join(dir, "counts.csv")));
            if (!noPosixModes) expect(statSync(stagedPath(sourceId, "trial/counts.csv")).mode & 0o777).toBe(0o444);
            expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("abc"));
            expect(first.report.counts).toMatchObject({ copied: 1, copiedBytes: 3 });
            expect(second.report.counts).toMatchObject({ unchanged: 1, copied: 1, copiedBytes: 3 });
        });
    }

    test("scenario: A clean probe does not let a pass copy", async () => {
        const dir = folderWith({ "counts.csv": "abc", "notes.txt": "n" });
        const { sourceId, itemId, projectId } = add(dir);
        // The mount of another device inside the item: each link of `counts.csv` fails, and `notes.txt` links.
        const mounted: LinkCall = (existing, target) =>
            existing.endsWith("counts.csv") ? Promise.reject(Object.assign(new Error("EXDEV"), { code: "EXDEV" })) : DEFAULT_LINK(existing, target);

        const outcome = passed(await pass(sourceId, optsWith({ link: mounted })));

        expect(staged(sourceId)).toEqual(["trial/notes.txt"]);
        expect(recordOf(sourceId, "trial/counts.csv")).toBeUndefined();
        expect(outcome.report.counts).toMatchObject({ uncopied: 1, copied: 0 });
        expect(outcome.report.paths.uncopied).toEqual(["trial/counts.csv"]);
        expect(itemOf(projectId, itemId)?.outcome).toMatchObject({ stagedFiles: 1, skippedFiles: 1, uncopiedFiles: 1 });
        expect(readdirSync(join(sourcesDir, sourceId, ".staging"))).toEqual([]);
    });

    test("scenario: An add again with the consent stages the copy", async () => {
        const dir = folderWith({ "counts.csv": "abc" });
        const { sourceId, itemId, projectId } = add(dir);
        await pass(sourceId, optsWith({ link: failingLink("EXDEV") }));

        const again = addItems(projectId, [{ id: randomUUIDv7(), path: dir, isDir: true }], randomUUIDv7(), new Set([dir]))._unsafeUnwrap();
        const outcome = passed(await pass(sourceId, optsWith({ link: failingLink("EXDEV") }), "refresh"));

        expect(again.items[0]?.id).toBe(itemId);
        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("abc"));
        expect(outcome.report.counts).toMatchObject({ copied: 1 });
        expect(outcome.report.counts.uncopied).toBeUndefined();
        expect(itemOf(projectId, itemId)?.outcome?.uncopiedFiles).toBe(0);
    });

    test("a link that fails with another error stages nothing, and the report names the file", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "abc" }));

        const outcome = passed(await pass(sourceId, optsWith({ link: failingLink("EIO") })));

        expect(staged(sourceId)).toEqual([]);
        expect(outcome.report.paths.copy_failed).toEqual(["trial/counts.csv"]);
    });

    test("scenario: A write during the stage of a copy is not paired with a hash", async () => {
        const dir = folderWith({ "busy.log": "start", "counts.csv": "a" });
        const { sourceId } = add(dir, true, newProject(), true);
        // The write of the program comes after the first `fstat` of each try, and the link fails, thus the pass copies.
        const writing: LinkCall = (existing) => {
            if (existing.endsWith("busy.log")) appendFileSync(existing, "x");
            return Promise.reject(Object.assign(new Error("EXDEV"), { code: "EXDEV" }));
        };

        const outcome = passed(await pass(sourceId, optsWith({ link: writing })));

        expect(recordOf(sourceId, "trial/busy.log")).toBeUndefined();
        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(outcome.report.paths.unstable).toEqual(["trial/busy.log"]);
        expect(readdirSync(join(sourcesDir, sourceId, ".staging"))).toEqual([]);
    });

    test("a staged file that a person deleted under the root is staged again", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));
        await pass(sourceId);
        rmSync(stagedPath(sourceId, "trial/counts.csv"));

        await pass(sourceId, optsWith(), "refresh");

        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("a"));
    });
});

describe("the merge of the walk and the records", () => {
    test("an unchanged pass of 5000 files reads its 5 pages and writes no record", async () => {
        const dir = folderWith({});
        for (let i = 0; i < 5000; i += 1) writeFileSync(join(dir, `f${String(i).padStart(5, "0")}.csv`), `${i}`);
        const { sourceId } = add(dir);
        await pass(sourceId);
        records.pageReads = 0;
        records.writes = [];

        const outcome = passed(await pass(sourceId, optsWith(), "chat_open"));

        // The 5 pages hold the 5000 records. A page of exactly 1000 records is not known to be the last, thus one
        // more read finds no record.
        expect(records.pageReads).toBe(6);
        expect(records.writes).toEqual([]);
        expect(records.clears).toHaveLength(0);
        expect(outcome.report.counts).toMatchObject({ files: 5000, unchanged: 5000, staged: 0 });

        // The removal of 5000 files on Windows can pass the 5 seconds of a hook, thus it counts to the limit of this test.
        removeCreated();
    }, 60_000);

    test("scenario: A deleted file leaves the staged files, and its record goes", async () => {
        const dir = folderWith({ "counts.csv": "a", "other.csv": "b" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        rmSync(join(dir, "counts.csv"));

        const outcome = passed(await pass(sourceId, optsWith(), "refresh"));

        expect(staged(sourceId)).toEqual(["trial/other.csv"]);
        expect(recordOf(sourceId, "trial/counts.csv")).toBeUndefined();
        expect(outcome.report.counts.removed).toBe(1);
        expect(existsSync(join(dir, "other.csv"))).toBe(true);
    });

    test("a deleted folder leaves no empty folder under files/", async () => {
        const dir = folderWith({ "raw/a/b.csv": "b", "other.csv": "o" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        rmSync(join(dir, "raw"), { recursive: true });

        await pass(sourceId, optsWith(), "refresh");

        expect(readdirSync(stagedPath(sourceId, "trial"))).toEqual(["other.csv"]);
    });

    test("a folder that became a file of the same name is staged in its place", async () => {
        const dir = folderWith({ "data/x.csv": "x", "z.csv": "z" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        rmSync(join(dir, "data"), { recursive: true });
        writeFileSync(join(dir, "data"), "a file");

        const outcome = passed(await pass(sourceId, optsWith(), "refresh"));

        expect(staged(sourceId)).toEqual(["trial/data", "trial/z.csv"]);
        expect(recordOf(sourceId, "trial/data/x.csv")).toBeUndefined();
        expect(recordOf(sourceId, "trial/data")?.sha256).toBe(sha256("a file"));
        expect(outcome.report.paths.copy_failed).toBeUndefined();
    });

    test("the staged bytes of a source past 500 GB are in its state", async () => {
        const { sourceId } = add(folderWith({ "big.bam": "x" }));
        await pass(sourceId);
        const record = recordOf(sourceId, "trial/big.bam");
        if (record === undefined) throw new Error("no record");
        // A record of 600 GB with the version tag of the file stands for a staged file of that size.
        writeStagedFiles(sourceId, [
            { path: record.path, versionTag: record.versionTag, sizeBytes: 600 * 1000 ** 3, sha256: sha256("x"), identity: null },
        ])._unsafeUnwrap();

        await pass(sourceId, optsWith(), "chat_open");

        expect(getSourceState(sourceId)._unsafeUnwrap()?.state.stagedBytes).toBe(600 * 1000 ** 3);
    });

    test("a failed read of the records stops the pass with no report", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));
        const failing: SourceRecords = { ...records, page: () => err({ type: "query_failed", op: "listStagedFiles", cause: new Error("down") }) };

        const outcome = await runPass(sourceId, "add", optsWith({ records: failing }));

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ type: "store_failed" });
        expect(getSourceState(sourceId)._unsafeUnwrap()?.reportJson ?? null).toBeNull();
    });
});

describe("the state of each item", () => {
    test("a staged item has its counts of staged and skipped files", async () => {
        const { sourceId, itemId, projectId } = add(folderWith({ "a.csv": "aa", "b.csv": "b", ".env": "x" }));

        await pass(sourceId);

        expect(itemOf(projectId, itemId)?.outcome).toEqual({
            state: "staged",
            rule: null,
            reason: null,
            stagedFiles: 2,
            stagedBytes: 3,
            skippedFiles: 1,
            refusedFiles: 0,
            uncopiedFiles: 0,
        });
    });

    test("scenario: A removed disk keeps the staged files, and the item shows unreachable absent", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId, itemId, projectId } = add(dir);
        await pass(sourceId);
        renameSync(dir, `${dir}-moved`);

        await pass(sourceId, optsWith(), "refresh");

        expect(itemOf(projectId, itemId)?.outcome).toMatchObject({ state: "unreachable", reason: "absent", stagedFiles: 1 });
        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
        expect(recordOf(sourceId, "trial/counts.csv")?.sha256).toBe(sha256("a"));
        expect(getSourceState(sourceId)._unsafeUnwrap()?.state.stagedBytes).toBe(1);
    });

    test("scenario: An empty mount point keeps the staged files, and the item shows unreachable empty", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId, itemId, projectId } = add(dir);
        await pass(sourceId);
        rmSync(join(dir, "counts.csv"));

        await pass(sourceId, optsWith(), "refresh");

        expect(itemOf(projectId, itemId)?.outcome).toMatchObject({ state: "unreachable", reason: "empty" });
        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
    });

    test("scenario: An empty folder to fill later is ready, with files/ and a pending profile", async () => {
        const { sourceId, itemId, projectId } = add(folderWith({}));

        const outcome = passed(await pass(sourceId));

        expect(itemOf(projectId, itemId)?.outcome).toMatchObject({ state: "staged", stagedFiles: 0 });
        expect(existsSync(join(sourcesDir, sourceId, "files"))).toBe(true);
        expect(outcome.pending).toBe(true);
    });

    test("a folder item whose path is now a file shows unreachable kind_changed, and keeps its files", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId, itemId, projectId } = add(dir);
        await pass(sourceId);
        rmSync(dir, { recursive: true });
        writeFileSync(dir, "a file now");

        await pass(sourceId, optsWith(), "refresh");

        expect(itemOf(projectId, itemId)?.outcome).toMatchObject({ state: "unreachable", reason: "kind_changed" });
        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
    });

    test("a file item whose file went from a folder with other entries loses its staged file", async () => {
        const dir = folderWith({ "counts.csv": "a", "other.csv": "b" });
        const { sourceId } = add(join(dir, "counts.csv"), false);
        await pass(sourceId);
        rmSync(join(dir, "counts.csv"));

        await pass(sourceId, optsWith(), "refresh");

        expect(staged(sourceId)).toEqual([]);
        expect(recordOf(sourceId, "trial/counts.csv")).toBeUndefined();
    });

    test("a file item whose folder is empty keeps its staged file", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId, itemId, projectId } = add(join(dir, "counts.csv"), false);
        await pass(sourceId);
        rmSync(join(dir, "counts.csv"));

        await pass(sourceId, optsWith(), "refresh");

        expect(itemOf(projectId, itemId)?.outcome).toMatchObject({ state: "unreachable", reason: "empty" });
        expect(staged(sourceId)).toEqual(["trial/counts.csv"]);
    });

    test("scenarios: An item refused after a pass loses its staged files, and a refused item does not stop the other items", async () => {
        const refusedDir = folderWith({ "counts.csv": "a" }, "data");
        const okDir = folderWith({ "keep.csv": "k" }, "ok");
        const first = add(refusedDir);
        const second = add(okDir, true, first.projectId);
        await pass(first.sourceId);
        profiled(first.sourceId);
        const facts = statSync(refusedDir, { bigint: true });
        // The folder of the first item is now the data root: the rules refuse it.
        const refusing: ProtectedFolders = {
            ...(await readProtectedFolders()),
            cliFolders: new Set([`${facts.dev}:${facts.ino}`]),
            cliFoldersAndAbove: new Set([`${facts.dev}:${facts.ino}`]),
        };

        const outcome = passed(await pass(first.sourceId, optsWith({ protectedFolders: () => Promise.resolve(refusing) }), "chat_open"));

        expect(itemOf(first.projectId, first.itemId)?.outcome).toMatchObject({ state: "refused", rule: "protected_folder" });
        expect(itemOf(first.projectId, second.itemId)?.outcome).toMatchObject({ state: "staged", stagedFiles: 1 });
        expect(staged(first.sourceId)).toEqual(["ok/keep.csv"]);
        expect(recordOf(first.sourceId, "data/counts.csv")).toBeUndefined();
        expect(outcome.pending).toBe(true);
        expect(existsSync(join(refusedDir, "counts.csv"))).toBe(true);
    });
});

describe("what a pass proves", () => {
    const isWhole = (sourceId: string): boolean | undefined => getSourceState(sourceId)._unsafeUnwrap()?.recordsWhole;
    const stagedFileOf = (path: string): StagedFile => ({ path, versionTag: "1:1:1", sizeBytes: 1, sha256: sha256("a"), identity: null });
    const placesOf = (sourceId: string): string[] | null | undefined => getSourceState(sourceId)._unsafeUnwrap()?.unprovenPlaces;
    /** Run `work` one time after the walk of a pass, at its first link. */
    const afterWalk = (work: () => void): LinkCall => {
        let isDone = false;
        return (from, to) => {
            if (!isDone) work();
            isDone = true;
            return DEFAULT_LINK(from, to);
        };
    };

    test("each file with a record, and each name that a rule leaves out, is a proof", async () => {
        const dir = folderWith({ "a.csv": "a", "x/b.csv": "b", ".env": "s", "node_modules/c.js": "c", "._a.csv": "q" });
        symlinkSync(join(dir, "a.csv"), join(dir, "link.csv"));
        symlinkSync(join(dir, "nothing"), join(dir, "broken.csv"));
        const { sourceId, projectId } = add(dir);
        add(join(folderWith({ "one.csv": "1", "two.csv": "2" }, "single"), "one.csv"), false, projectId);
        add(folderWith({}, "empty"), true, projectId);

        for (let i = 0; i < 2; i++) {
            const { sight } = passed(await pass(sourceId));
            expect([isWhole(sourceId), placesOf(sourceId), sight.isLost]).toEqual([true, [], false]);
        }
    });

    test("a file item whose folder lists other names and not the one of the item is proven to be gone", async () => {
        const dir = folderWith({ "one.csv": "1", "two.csv": "2" });
        const { sourceId } = add(join(dir, "one.csv"), false);
        await pass(sourceId);
        rmSync(join(dir, "one.csv"));
        await pass(sourceId);
        expect([recordsOf(sourceId), isWhole(sourceId)]).toEqual([[], true]);
    });

    const files = { "a.csv": "a", "x/b.csv": "b" };
    type Case = { name: string; isDir?: boolean; place: string; make: (dir: string) => void; opts?: () => Partial<PassOpts> };
    const cases: Case[] = [
        { name: "a folder that is not there", place: "trial", make: (dir) => renameSync(dir, `${dir}-away`) },
        {
            name: "a folder that is now a file",
            place: "trial",
            make: (dir) => {
                renameSync(dir, `${dir}-away`);
                writeFileSync(dir, "a file");
            },
        },
        {
            name: "a folder that is empty and was not",
            place: "trial",
            make: (dir) => {
                renameSync(dir, `${dir}-away`);
                mkdirSync(dir);
            },
        },
        {
            name: "a file item whose folder is not there",
            isDir: false,
            place: "trial/a.csv",
            make: (dir) => renameSync(dir, `${dir}-away`),
        },
        {
            name: "a file item that is a link to nothing",
            isDir: false,
            place: "trial/a.csv",
            make: (dir) => {
                rmSync(join(dir, "a.csv"));
                symlinkSync(join(dir, "nothing"), join(dir, "a.csv"));
            },
        },
        {
            name: "a file that needs a copy and has no consent",
            place: "trial/new.csv",
            make: (dir) => writeFileSync(join(dir, "new.csv"), "new"),
            opts: () => ({ link: failingLink("EXDEV") }),
        },
    ];
    const closed: Case[] = [
        { name: "a folder that cannot be read", place: "trial", make: (dir) => chmodSync(dir, 0o000) },
        { name: "a folder in a folder that cannot be read", place: "trial/x", make: (dir) => chmodSync(join(dir, "x"), 0o000) },
        { name: "a file that cannot be read", place: "trial/a.csv", make: (dir) => chmodSync(join(dir, "a.csv"), 0o000) },
        { name: "a file item whose folder cannot be read", isDir: false, place: "trial/a.csv", make: (dir) => chmodSync(dir, 0o000) },
    ];
    const isRoot = process.getuid?.() === 0;

    test.each([...cases, ...(noPosixModes || isRoot ? [] : closed)])(
        "$name is no proof, and only the first pass that meets it lost sight",
        async ({ isDir = true, place, make, opts = () => ({}) }) => {
            const dir = folderWith(files);
            const { sourceId } = add(isDir ? dir : join(dir, "a.csv"), isDir);
            await pass(sourceId);
            const before = recordsOf(sourceId);
            expect(isWhole(sourceId)).toBe(true);
            make(dir);
            const first = passed(await pass(sourceId, optsWith(opts())));
            expect([isWhole(sourceId), placesOf(sourceId), first.sight.isLost]).toEqual([false, [place], true]);
            const second = passed(await pass(sourceId, optsWith(opts())));
            expect([isWhole(sourceId), placesOf(sourceId), second.sight.isLost]).toEqual([false, [place], false]);
            expect(recordsOf(sourceId)).toEqual(before);
        },
    );

    test.skipIf(noPosixModes || isRoot)("a folder that is empty now is no proof while its staged files do not read", async () => {
        const dir = folderWith(files);
        const { sourceId } = add(dir);
        await pass(sourceId);
        const before = recordsOf(sourceId);
        renameSync(dir, `${dir}-away`);
        mkdirSync(dir);
        const stagedEntry = join(sourcesDir, sourceId, "files", "trial");
        chmodSync(stagedEntry, 0o000);
        await pass(sourceId).finally(() => chmodSync(stagedEntry, 0o755));
        expect([isWhole(sourceId), placesOf(sourceId), recordsOf(sourceId)]).toEqual([false, ["trial"], before]);
    });

    test("a refused item is no proof", async () => {
        const dir = folderWith(files);
        const { sourceId } = add(dir);
        const facts = statSync(dir, { bigint: true });
        const identity = new Set([`${facts.dev}:${facts.ino}`]);
        const folders: ProtectedFolders = { ...(await readProtectedFolders()), cliFolders: identity, cliFoldersAndAbove: identity };
        await pass(sourceId, optsWith({ protectedFolders: () => Promise.resolve(folders) }));
        expect([isWhole(sourceId), placesOf(sourceId)]).toEqual([false, ["trial"]]);
    });

    test.each<[string, (path: string) => void]>([
        ["goes", (path) => rmSync(path)],
        [
            "becomes a link",
            (path) => {
                rmSync(path);
                symlinkSync(`${path}-target`, path);
            },
        ],
    ])("a file that %s after the walk saw it is no proof, because it can be at a place that the walk read before", async (_, change) => {
        // The files before it fill the stage, thus the stage opens it after the change.
        const dir = folderWith({ ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.csv`, "f"])), "z.csv": "z" });
        const { sourceId } = add(dir);
        const lost = passed(await pass(sourceId, optsWith({ link: afterWalk(() => change(join(dir, "z.csv"))) })));
        expect([isWhole(sourceId), placesOf(sourceId), lost.sight.isLost]).toEqual([false, ["trial/z.csv"], true]);
        await pass(sourceId);
        expect([isWhole(sourceId), placesOf(sourceId)]).toEqual([true, []]);
    });

    test("more places than the state holds are a lost sight in each pass", async () => {
        const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`${i}.csv`, "x"]));
        const { sourceId } = add(folderWith(many));
        for (let i = 0; i < 2; i++) {
            const { sight } = passed(await pass(sourceId, optsWith({ link: failingLink("EXDEV") })));
            expect([isWhole(sourceId), placesOf(sourceId), sight.isLost]).toEqual([false, null, true]);
        }
    });

    test("an item that a person adds, removes, or adds while the pass runs is no proof before the next pass", async () => {
        const { sourceId, projectId } = add(folderWith(files));
        await pass(sourceId);
        const second = add(folderWith({ "c.csv": "c" }, "second"), true, projectId);
        expect(isWhole(sourceId)).toBe(false);
        await pass(sourceId);
        expect(isWhole(sourceId)).toBe(true);
        removeItem(projectId, second.itemId, Date.now())._unsafeUnwrap();
        expect(isWhole(sourceId)).toBe(false);
        const third = folderWith({ "d.csv": "d" }, "third");
        const link = afterWalk(() => add(folderWith({ "e.csv": "e" }, "fourth"), true, projectId));
        add(third, true, projectId);
        await pass(sourceId, optsWith({ link }));
        expect(isWhole(sourceId)).toBe(false);
        await pass(sourceId);
        expect(isWhole(sourceId)).toBe(true);
    });

    test("a file whose stage fails after its publish leaves a record that names no file", async () => {
        const dir = folderWith({ "a.csv": "older" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        writeFileSync(join(dir, "new"), "newer");
        renameSync(join(dir, "new"), join(dir, "a.csv"));
        // The file changes again after each publish, thus no hash of it is true.
        let count = 0;
        const publish: PublishLock = async (_sourceId, fn) => {
            const result = await fn();
            renameSync(join(dir, "a.csv"), join(tmp("inflexa-pass-old-"), "a.csv"));
            writeFileSync(join(dir, "a.csv"), `newest ${count++}`);
            return result;
        };
        await pass(sourceId, optsWith({ publish }));
        expect(recordOf(sourceId, "trial/a.csv")).toMatchObject({ sha256: null, identity: null, identityRead: false });
        expect([isWhole(sourceId), placesOf(sourceId)]).toEqual([false, ["trial/a.csv"]]);
        await pass(sourceId);
        expect(recordOf(sourceId, "trial/a.csv")).toMatchObject({ sha256: sha256(`newest ${count - 1}`), identityRead: true });
        expect(isWhole(sourceId)).toBe(true);
    });

    test("a file with the tag of its record and another identity gets the new identity, and no byte is staged again", async () => {
        const dir = folderWith({ "a.csv": "a" });
        const { sourceId } = add(dir);
        await pass(sourceId);
        const before = recordOf(sourceId, "trial/a.csv");
        db()._unsafeUnwrap().run("UPDATE staged_files SET identity = 'of-the-last-connection'");
        const outcome = passed(await pass(sourceId, optsWith({ link: () => Promise.reject(new Error("no stage")) })));
        const { identity, sha256: hash } = recordOf(sourceId, "trial/a.csv") ?? {};
        expect([identity, hash]).toEqual([before?.identity, before?.sha256]);
        expect([outcome.report.counts.unchanged, outcome.retagged, isWhole(sourceId)]).toEqual([1, true, true]);
    });

    test("a pass that stops between two new identities leaves the source not whole", async () => {
        const { sourceId } = add(folderWith({ "a.csv": "a", "b.csv": "b" }));
        await pass(sourceId);
        // Without a profile, a pass marks the source at its start.
        profiled(sourceId);
        db()._unsafeUnwrap().run("UPDATE staged_files SET identity = 'of-the-last-connection'");
        expect(isWhole(sourceId)).toBe(true);
        const failing: SourceRecords = { ...records, write: () => writeStagedFiles("no such source", [stagedFileOf("trial/a.csv")]) };
        (await runPass(sourceId, "refresh", optsWith({ records: failing })))._unsafeUnwrapErr();
        expect(isWhole(sourceId)).toBe(false);
    });

    test("a source that goes during its pass gives `gone`", async () => {
        const { sourceId, projectId } = add(folderWith(files));
        await pass(sourceId);
        const status: PassOpts["protectedFolders"] = () => {
            db()._unsafeUnwrap().run("DELETE FROM projects WHERE id = ?", [projectId]);
            return readProtectedFolders();
        };
        expect(await pass(sourceId, optsWith({ protectedFolders: status }))).toEqual({ kind: "gone" });
    });
});

describe("the remove of an item", () => {
    test("scenario: A removed item leaves the staged files: the pass removes its entry and records, marks the profile, and deletes the tombstone", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId, itemId, projectId } = add(dir);
        await pass(sourceId);
        profiled(sourceId);
        removeItem(projectId, itemId, Date.now())._unsafeUnwrap();

        const outcome = passed(await pass(sourceId, optsWith(), "refresh"));

        expect(staged(sourceId)).toEqual([]);
        expect(recordOf(sourceId, "trial/counts.csv")).toBeUndefined();
        expect(outcome.pending).toBe(true);
        expect(listTombstones(sourceId, TOMBSTONES_FROM_START, 10)._unsafeUnwrap()).toEqual([]);
        expect(existsSync(join(sourcesDir, sourceId, ".trash"))).toBe(false);
        expect(readFileSync(join(dir, "counts.csv"), "utf8")).toBe("a");
    });

    test("a tombstone with no staged file is deleted at the next pass", async () => {
        const { sourceId, itemId, projectId } = add(folderWith({ "counts.csv": "a" }));
        removeItem(projectId, itemId, Date.now())._unsafeUnwrap();

        await pass(sourceId);

        expect(listTombstones(sourceId, TOMBSTONES_FROM_START, 10)._unsafeUnwrap()).toEqual([]);
    });

    test("scenario: A pass that read the item before the remove publishes nothing of it", async () => {
        const { sourceId, itemId, projectId } = add(folderWith({ "counts.csv": "a" }));
        // The remove comes between the walk of the pass and its first publish: it writes the tombstone, then takes the lock.
        let removed = false;
        const removing: PublishLock = (id, fn) => {
            if (!removed) {
                removed = true;
                removeItem(projectId, itemId, Date.now())._unsafeUnwrap();
            }
            return noLock(id, fn);
        };

        await pass(sourceId, optsWith({ publish: removing }));

        expect(staged(sourceId)).toEqual([]);
        expect(recordOf(sourceId, "trial/counts.csv")).toBeUndefined();
        expect(readdirSync(join(sourcesDir, sourceId, ".staging"))).toEqual([]);
    });
});

describe("the pending profile of a source", () => {
    test("the first pass marks the profile before its first record", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));

        const outcome = passed(await pass(sourceId));

        expect(records.markedAtWrite).toEqual([true]);
        expect(outcome.pending).toBe(true);
    });

    test("scenario: An open with no change triggers nothing", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));
        await pass(sourceId);
        profiled(sourceId);

        const outcome = passed(await pass(sourceId, optsWith(), "chat_open"));

        expect(outcome.pending).toBe(false);
    });

    test("a changed file of a copy marks the profile before the clear of its hash", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId } = add(dir, true, newProject(), true);
        await pass(sourceId, optsWith({ link: failingLink("EXDEV") }));
        profiled(sourceId);
        writeFileSync(join(dir, "counts.csv"), "changed");
        const markedAtClear: boolean[] = [];
        const watching: SourceRecords = {
            ...records,
            clear: (id, paths) => {
                markedAtClear.push(getSourceState(id)._unsafeUnwrap()?.state.profilePending ?? false);
                return records.clear(id, paths);
            },
        };

        const outcome = passed(await pass(sourceId, optsWith({ records: watching, link: failingLink("EXDEV") }), "chat_open"));

        expect(markedAtClear).toEqual([true]);
        expect(outcome.pending).toBe(true);
    });

    test("scenarios: A refresh retries a failed profile, and a chat open does not", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));
        await pass(sourceId);
        profileRows.states.set(sourceId, "failed");
        clearProfilePending(sourceId)._unsafeUnwrap();

        expect(passed(await pass(sourceId, optsWith(), "chat_open")).pending).toBe(false);
        expect(passed(await pass(sourceId, optsWith(), "refresh")).pending).toBe(true);
    });

    test("a chat open asks for a new profile when an upgrade of the harness cleared the earlier one, and no file changed", async () => {
        const { sourceId } = add(folderWith({ "counts.csv": "a" }));
        await pass(sourceId);
        profiled(sourceId);
        expect(passed(await pass(sourceId, optsWith(), "chat_open")).pending).toBe(false);

        profileRows.states.set(sourceId, "pending");

        expect(passed(await pass(sourceId, optsWith(), "chat_open")).pending).toBe(true);
    });

    test("a pass of a source whose row is gone writes nothing", async () => {
        const id = randomUUIDv7();

        expect(await pass(id)).toEqual({ kind: "gone" });
        expect(existsSync(join(sourcesDir, id))).toBe(false);
    });
});

describe("a failed read of the items", () => {
    test("stops the pass, and keeps each staged file and record", async () => {
        const top = tmp("inflexa-pass-page-");
        mkdirSync(join(top, "trial"));
        writeFileSync(join(top, "trial", "a.csv"), "a");
        const { sourceId } = add(join(top, "trial"));
        passed(await pass(sourceId));
        expect(staged(sourceId)).toEqual(["trial/a.csv"]);

        // The read of the protected folders runs before the walk: a lost table there fails the first read of the items.
        const broken = optsWith({
            protectedFolders: () => {
                db()._unsafeUnwrap().run("ALTER TABLE source_items RENAME TO source_items_gone");
                return readProtectedFolders();
            },
        });
        const outcome = await runPass(sourceId, "refresh", broken);

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ type: "store_failed" });
        expect(staged(sourceId)).toEqual(["trial/a.csv"]);
        expect(recordOf(sourceId, "trial/a.csv")?.sha256).toBe(sha256("a"));
    });
});

describe("review regressions", () => {
    test("K7: a file item uses its entry without duplicating its filename in records or skips", async () => {
        const dir = folderWith({ "counts.csv": "ok", "reads.bam.part": "partial" });
        const first = add(join(dir, "counts.csv"), false);
        const second = add(join(dir, "reads.bam.part"), false, first.projectId);

        const outcome = passed(await pass(first.sourceId));

        expect(outcome.report.counts.path_rule ?? 0).toBe(0);
        expect(staged(first.sourceId)).toEqual([first.entry]);
        expect(recordOf(first.sourceId, first.entry)?.sha256).toBe(sha256("ok"));
        expect(outcome.report.paths.quarantined).toEqual([second.entry]);
    });

    test("K4 + S2/R2/DB1: a failed refusal rename hides the source from views until a later pass completes cleanup", async () => {
        const refusedDir = folderWith({ "counts.csv": "a" }, "data");
        const first = add(refusedDir);
        await pass(first.sourceId);
        profiled(first.sourceId);
        expect(
            listViewSources(first.projectId)
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual([first.sourceId]);
        const facts = statSync(refusedDir, { bigint: true });
        const refusing: ProtectedFolders = {
            ...(await readProtectedFolders()),
            cliFolders: new Set([`${facts.dev}:${facts.ino}`]),
            cliFoldersAndAbove: new Set([`${facts.dev}:${facts.ino}`]),
        };
        // A regular file at `.trash` makes `mkdir(.trash)` fail with EEXIST, simulating a failed rename.
        writeFileSync(join(sourcesDir, first.sourceId, ".trash"), "block");
        const order: string[] = [];
        const watching: SourceRecords = {
            ...records,
            clear: (id, paths) => {
                order.push(`clear:${String(getSourceState(id)._unsafeUnwrap()?.state.profilePending ?? false)}`);
                return records.clear(id, paths);
            },
        };
        const trackingPublish: PublishLock = (id, fn) => {
            order.push("trash");
            return noLock(id, fn);
        };

        const outcome = await runPass(
            first.sourceId,
            "chat_open",
            optsWith({ records: watching, protectedFolders: () => Promise.resolve(refusing), publish: trackingPublish }),
        );

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ type: "io_failed" });
        expect(order).toEqual(["clear:true", "trash"]);
        expect(getSourceState(first.sourceId)._unsafeUnwrap()?.state.profilePending).toBe(true);
        expect(listViewSources(first.projectId)._unsafeUnwrap()).toEqual([]);
        expect(recordOf(first.sourceId, "data/counts.csv")?.sha256).toBeNull();

        rmSync(join(sourcesDir, first.sourceId, ".trash"), { force: true });
        passed(await pass(first.sourceId, optsWith({ protectedFolders: () => Promise.resolve(refusing) }), "refresh"));
        expect(staged(first.sourceId)).toEqual([]);
        expect(recordOf(first.sourceId, "data/counts.csv")).toBeUndefined();
        expect(
            listViewSources(first.projectId)
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual([first.sourceId]);
    });

    test("B3-S2/K3: a refusal blocks the source before any cursor page read can fail", async () => {
        const refusedDir = folderWith({ "counts.csv": "a" }, "data");
        const first = add(refusedDir);
        await pass(first.sourceId);
        profiled(first.sourceId);
        const facts = statSync(refusedDir, { bigint: true });
        const refusing: ProtectedFolders = {
            ...(await readProtectedFolders()),
            cliFolders: new Set([`${facts.dev}:${facts.ino}`]),
            cliFoldersAndAbove: new Set([`${facts.dev}:${facts.ino}`]),
        };
        const failingPage: SourceRecords = {
            ...records,
            page: () => err({ type: "query_failed", op: "listStagedFiles", cause: new Error("down") }),
        };

        const outcome = await runPass(first.sourceId, "refresh", optsWith({ records: failingPage, protectedFolders: () => Promise.resolve(refusing) }));

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ type: "store_failed" });
        expect(getSourceState(first.sourceId)._unsafeUnwrap()?.blocked).toBe(true);
        expect(listViewSources(first.projectId)._unsafeUnwrap()).toEqual([]);
    });

    test("B3-K4/DB1: after a failed refusal rename, an unreachable item keeps the source blocked until refusal cleanup finishes", async () => {
        const refusedDir = folderWith({ "counts.csv": "a" }, "data");
        const first = add(refusedDir);
        await pass(first.sourceId);
        profiled(first.sourceId);
        const facts = statSync(refusedDir, { bigint: true });
        const refusing: ProtectedFolders = {
            ...(await readProtectedFolders()),
            cliFolders: new Set([`${facts.dev}:${facts.ino}`]),
            cliFoldersAndAbove: new Set([`${facts.dev}:${facts.ino}`]),
        };
        writeFileSync(join(sourcesDir, first.sourceId, ".trash"), "block");
        const failed = await runPass(first.sourceId, "refresh", optsWith({ protectedFolders: () => Promise.resolve(refusing) }));
        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "io_failed" });
        expect(listViewSources(first.projectId)._unsafeUnwrap()).toEqual([]);

        // Unblock `.trash`, then unplug the refused folder so the next pass sees it as unreachable and preserves its staged file.
        rmSync(join(sourcesDir, first.sourceId, ".trash"), { force: true });
        renameSync(refusedDir, `${refusedDir}-gone`);
        passed(await pass(first.sourceId, optsWith({ protectedFolders: () => Promise.resolve(refusing) }), "refresh"));
        expect(staged(first.sourceId)).toEqual(["data/counts.csv"]);
        expect(getSourceState(first.sourceId)._unsafeUnwrap()?.blocked).toBe(true);
        expect(listViewSources(first.projectId)._unsafeUnwrap()).toEqual([]);

        // Once the folder returns, the next pass runs refusal cleanup and restores the source to the view.
        renameSync(`${refusedDir}-gone`, refusedDir);
        passed(await pass(first.sourceId, optsWith({ protectedFolders: () => Promise.resolve(refusing) }), "refresh"));
        expect(staged(first.sourceId)).toEqual([]);
        expect(getSourceState(first.sourceId)._unsafeUnwrap()?.blocked).toBe(false);
        expect(
            listViewSources(first.projectId)
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual([first.sourceId]);
    });

    test("B4-DB5: an unchanged refused item with no staged files or records does not mark profile_pending on chat_open", async () => {
        const refusedDir = folderWith({ "counts.csv": "a" }, "data");
        const first = add(refusedDir);
        const facts = statSync(refusedDir, { bigint: true });
        const refusing: ProtectedFolders = {
            ...(await readProtectedFolders()),
            cliFolders: new Set([`${facts.dev}:${facts.ino}`]),
            cliFoldersAndAbove: new Set([`${facts.dev}:${facts.ino}`]),
        };
        await pass(first.sourceId, optsWith({ protectedFolders: () => Promise.resolve(refusing) }), "add");
        profiled(first.sourceId);

        const again = passed(await pass(first.sourceId, optsWith({ protectedFolders: () => Promise.resolve(refusing) }), "chat_open"));

        expect(again.pending).toBe(false);
        expect(getSourceState(first.sourceId)._unsafeUnwrap()?.state.profilePending).toBe(false);
        expect(getSourceState(first.sourceId)._unsafeUnwrap()?.blocked).toBe(false);
    });

    test("DB3: publishing a batch of new files takes the publish lock once, not once per file", async () => {
        const files: Record<string, string> = {};
        for (let i = 0; i < 20; i++) files[`f${String(i).padStart(2, "0")}.csv`] = `row-${i}`;
        const { sourceId } = add(folderWith(files));
        let publishCalls = 0;
        const counting: PublishLock = (id, fn) => {
            publishCalls += 1;
            return noLock(id, fn);
        };

        const outcome = passed(await pass(sourceId, optsWith({ publish: counting })));

        expect(outcome.report.counts.staged).toBe(20);
        expect(publishCalls).toBe(1);
    });

    test("DB4 + R7/DB8: more than PASS_PAGE_SIZE (1050) items and tombstones spools cleanly and persists all outcomes", async () => {
        const total = 1050;
        const top = tmp("inflexa-pass-db4-");
        const projectId = newProject();
        const refs: { id: string; path: string; isDir: boolean }[] = [];
        for (let i = 0; i < total; i++) {
            const p = join(top, `f${String(i).padStart(4, "0")}.csv`);
            writeFileSync(p, `v${i}`);
            refs.push({ id: randomUUIDv7(), path: p, isDir: false });
        }
        const added = addItems(projectId, refs, randomUUIDv7(), new Set())._unsafeUnwrap();
        if (added.sourceId === null) throw new Error("expected sourceId");
        const sourceId = added.sourceId;

        const first = passed(await pass(sourceId));
        expect(first.report.counts.staged).toBe(total);
        expect(readdirSync(join(sourcesDir, sourceId, ".staging"))).toEqual([]);
        const firstPage = listItems(projectId, { limit: 1, offset: 0 })._unsafeUnwrap();
        const lastPage = listItems(projectId, { limit: 1, offset: total - 1 })._unsafeUnwrap();
        expect(firstPage.total).toBe(total);
        expect(firstPage.items[0]?.outcome).toMatchObject({ state: "staged", stagedFiles: 1 });
        expect(lastPage.items[0]?.outcome).toMatchObject({ state: "staged", stagedFiles: 1 });

        for (const item of added.items) removeItem(projectId, item.id, Date.now())._unsafeUnwrap();
        const second = passed(await pass(sourceId, optsWith(), "refresh"));
        expect(second.report.counts.removed).toBe(total);
        expect(listTombstones(sourceId, TOMBSTONES_FROM_START, 10)._unsafeUnwrap()).toEqual([]);
        expect(readdirSync(join(sourcesDir, sourceId, ".staging"))).toEqual([]);
        expect(staged(sourceId)).toEqual([]);
        // Under C40 the empty mount directory is removed when its last file item leaves.
        expect(readdirSync(join(sourcesDir, sourceId, "files"))).toEqual([]);
        // The test stages and removes 1050 files: about 2.5 s on macOS, and 4.7 s to 5.3 s on the Windows runner.
    }, 30_000);

    test("DB6: consecutive refused items batch into one clear and one remove call", async () => {
        const dir = folderWith(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`r${String(i).padStart(2, "0")}.csv`, `v${i}`])), "refuse-batch");
        const projectId = newProject();
        const refs = Array.from({ length: 10 }, (_, i) => ({
            id: randomUUIDv7(),
            path: join(dir, `r${String(i).padStart(2, "0")}.csv`),
            isDir: false,
        }));
        const added = addItems(projectId, refs, randomUUIDv7(), new Set())._unsafeUnwrap();
        if (added.sourceId === null) throw new Error("expected sourceId");
        const sourceId = added.sourceId;
        await pass(sourceId);
        profiled(sourceId);

        const facts = statSync(dir, { bigint: true });
        const refusing: ProtectedFolders = {
            ...(await readProtectedFolders()),
            cliFolders: new Set([`${facts.dev}:${facts.ino}`]),
            cliFoldersAndAbove: new Set([`${facts.dev}:${facts.ino}`]),
        };
        let clearCalls = 0;
        let removeCalls = 0;
        const counting: SourceRecords = {
            ...records,
            clear: (id, paths) => {
                clearCalls += 1;
                return records.clear(id, paths);
            },
            remove: (id, paths) => {
                removeCalls += 1;
                return records.remove(id, paths);
            },
        };

        const outcome = passed(await pass(sourceId, optsWith({ records: counting, protectedFolders: () => Promise.resolve(refusing) }), "refresh"));

        expect(outcome.report.counts.removed).toBe(10);
        expect(clearCalls).toBe(1);
        expect(removeCalls).toBe(1);
        expect(staged(sourceId)).toEqual([]);
    });

    test.skipIf(noPosixModes || process.getuid?.() === 0)(
        "DB4/S4: kept records under an early item pin its outcome across eviction at PASS_PAGE_SIZE",
        async () => {
            const top = tmp("inflexa-pass-keep-pin-");
            const projectId = newProject();
            const firstDir = join(top, "a0000");
            mkdirSync(firstDir);
            writeFileSync(join(firstDir, "secret.csv"), "keep-me");
            const refs: { id: string; path: string; isDir: boolean }[] = [{ id: randomUUIDv7(), path: firstDir, isDir: true }];
            // 1010 empty folder items push ReportBuilder.items past PASS_PAGE_SIZE (1000) after `a0000`.
            for (let i = 1; i <= 1010; i++) {
                const d = join(top, `z${String(i).padStart(4, "0")}`);
                mkdirSync(d);
                refs.push({ id: randomUUIDv7(), path: d, isDir: true });
            }
            const added = addItems(projectId, refs, randomUUIDv7(), new Set())._unsafeUnwrap();
            if (added.sourceId === null) throw new Error("expected sourceId");
            const sourceId = added.sourceId;
            await pass(sourceId);
            chmodSync(join(firstDir, "secret.csv"), 0o000);

            await pass(sourceId, optsWith(), "refresh");

            const firstItem = added.items.find((i) => i.path === firstDir);
            if (firstItem === undefined) throw new Error("expected firstDir item");
            expect(itemOf(projectId, firstItem.id)?.outcome).toMatchObject({ state: "staged", stagedFiles: 1, stagedBytes: 7 });
        },
    );

    test("T2: a failed rename of a tombstone leaves the source out of the view until a later pass completes revocation", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const { sourceId, itemId, projectId } = add(dir);
        await pass(sourceId);
        expect(
            listViewSources(projectId)
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual([sourceId]);

        removeItem(projectId, itemId, Date.now())._unsafeUnwrap();
        // A regular file at `.trash` causes the tombstone rename to fail; the source stays out of the view.
        writeFileSync(join(sourcesDir, sourceId, ".trash"), "block");
        await pass(sourceId, optsWith(), "refresh");
        expect(listViewSources(projectId)._unsafeUnwrap()).toEqual([]);
        expect(listTombstones(sourceId, TOMBSTONES_FROM_START, 10)._unsafeUnwrap()).toHaveLength(1);

        // Once the blocker is gone, the next pass revokes the entry, deletes the tombstone, and restores the source to the view.
        rmSync(join(sourcesDir, sourceId, ".trash"), { force: true });
        await pass(sourceId, optsWith(), "refresh");
        expect(listTombstones(sourceId, TOMBSTONES_FROM_START, 10)._unsafeUnwrap()).toEqual([]);
        expect(
            listViewSources(projectId)
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual([sourceId]);
    });
});

describe("stageArrived", () => {
    const versionOf = (path: string): string => diskVersionOf(lstatSync(path, { bigint: true }));
    const arrived = (below: string, text: string): ArrivedFile => ({
        below,
        sizeBytes: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex"),
    });

    function item(added: Added, path: string): HoldingItem {
        const holding = getItemOverPath(added.projectId, path)._unsafeUnwrap();
        if (holding === null) throw new Error("no item");
        return holding;
    }

    test("the next pass finds an equal tag, and hashes no byte of the download", async () => {
        const dir = join(tmp("inflexa-arrived-"), "trial");
        mkdirSync(join(dir, "downloads"), { recursive: true });
        writeFileSync(join(dir, "downloads", "a.csv"), "gene");
        const added = add(dir);
        // The hash is not the hash of the bytes: a pass that reads the file would write the real one.
        const file = { ...arrived("downloads/a.csv", "gene"), sha256: "a".repeat(64) };

        expect((await stageArrived(added.sourceId, item(added, dir), [file], optsWith()))._unsafeUnwrap()).toEqual([
            { kind: "staged", rel: "trial/downloads/a.csv", version: versionOf(join(sourcesDir, added.sourceId, "files", "trial/downloads/a.csv")) },
        ]);
        const outcome = (await runPass(added.sourceId, "chat_open", optsWith()))._unsafeUnwrap();

        expect(outcome).toMatchObject({ kind: "passed", report: { counts: { files: 1, unchanged: 1, staged: 0 } } });
        expect(recordOf(added.sourceId, "trial/downloads/a.csv")?.sha256).toBe("a".repeat(64));
    });

    test("an item that is not reachable leaves no staging folder", async () => {
        const dir = join(tmp("inflexa-arrived-"), "trial");
        mkdirSync(dir);
        const added = add(dir);
        const gone = item(added, dir);
        rmSync(dir, { recursive: true });

        const outcomes = (await stageArrived(added.sourceId, gone, [arrived("a.csv", "gene")], optsWith()))._unsafeUnwrap();

        expect(outcomes).toMatchObject([{ kind: "failed" }]);
        expect(readdirSync(arrivedDirOf(sourcesDir, added.sourceId))).toEqual([]);
    });

    test("scenario: a file that the walk leaves out gets a reason, and the other files of the call are staged", async () => {
        const dir = join(tmp("inflexa-arrived-"), "trial");
        mkdirSync(join(dir, "node_modules"), { recursive: true });
        mkdirSync(join(dir, ".inflexa"));
        mkdirSync(join(dir, "cells.zarr"));
        for (const path of ["node_modules/x.js", ".env", ".inflexa/id", "ok.csv", "cells.zarr/.zgroup"]) writeFileSync(join(dir, path), "1");
        const added = add(dir);

        const outcomes = (
            await stageArrived(
                added.sourceId,
                item(added, dir),
                [
                    arrived("node_modules/x.js", "1"),
                    arrived(".env", "1"),
                    arrived(".inflexa/id", "1"),
                    arrived("ok.csv", "1"),
                    arrived("cells.zarr/.zgroup", "1"),
                ],
                optsWith(),
            )
        )._unsafeUnwrap();

        expect(outcomes.map((outcome) => outcome.kind)).toEqual(["left_out", "left_out", "left_out", "staged", "staged"]);
        expect(JSON.stringify(outcomes[0])).toContain("node_modules");
        expect(recordsOf(added.sourceId).map((record) => record.path)).toEqual(["trial/cells.zarr/.zgroup", "trial/ok.csv"]);
    });

    test("a file that needs a copy with no consent is not copied, and the reason names the consent", async () => {
        const dir = join(tmp("inflexa-arrived-"), "trial");
        mkdirSync(dir);
        writeFileSync(join(dir, "a.csv"), "gene");
        const noLink: LinkCall = () => Promise.reject(Object.assign(new Error("other volume"), { code: "EXDEV" }));
        const refused = add(dir);
        const allowed = add(dir, true, newProject(), true);

        const [without] = (await stageArrived(refused.sourceId, item(refused, dir), [arrived("a.csv", "gene")], optsWith({ link: noLink })))._unsafeUnwrap();
        const [copied] = (await stageArrived(allowed.sourceId, item(allowed, dir), [arrived("a.csv", "gene")], optsWith({ link: noLink })))._unsafeUnwrap();

        expect(without?.kind).toBe("failed");
        expect(JSON.stringify(without)).toContain("did not permit a copy");
        expect(existsSync(join(sourcesDir, refused.sourceId, "files", "trial"))).toBe(false);
        const staged = join(sourcesDir, allowed.sourceId, "files", "trial", "a.csv");
        expect(copied).toEqual({ kind: "staged", rel: "trial/a.csv", version: versionOf(staged) });
        expect(readFileSync(staged, "utf8")).toBe("gene");
    });

    test("a file that another write replaced after its rename gives no version, as a link and as a copy", async () => {
        const dir = join(tmp("inflexa-arrived-"), "trial");
        mkdirSync(dir);
        writeFileSync(join(dir, "a.csv"), "gene");
        const noLink: LinkCall = () => Promise.reject(Object.assign(new Error("other volume"), { code: "EXDEV" }));

        for (const over of [{}, { link: noLink }]) {
            const added = add(dir, true, newProject(), true);
            const replacing: PublishLock = async (sourceId, fn) => {
                const result = await fn();
                const path = join(sourcesDir, sourceId, "files", "trial", "a.csv");
                writeFileSync(`${path}.new`, "tamp");
                renameSync(`${path}.new`, path);
                return result;
            };

            const outcomes = (
                await stageArrived(added.sourceId, item(added, dir), [arrived("a.csv", "gene")], optsWith({ ...over, publish: replacing }))
            )._unsafeUnwrap();

            expect(outcomes).toEqual([{ kind: "failed", reason: "the file changed during its stage" }]);
            expect(recordsOf(added.sourceId)).toEqual([]);
        }
    });

    test("a folder that the source rules refuse now gives no file to the project", async () => {
        const base = tmp("inflexa-arrived-");
        const dir = join(base, "trial");
        for (const folder of [dir, join(base, ".hidden")]) {
            mkdirSync(folder);
            writeFileSync(join(folder, "a.csv"), "gene");
        }
        const added = add(dir);
        renameSync(dir, `${dir}-before`);
        symlinkSync(join(base, ".hidden"), dir, process.platform === "win32" ? "junction" : "dir");

        const outcomes = (await stageArrived(added.sourceId, item(added, dir), [arrived("a.csv", "gene")], optsWith()))._unsafeUnwrap();

        expect(outcomes).toEqual([{ kind: "failed", reason: "the file could not be staged" }]);
        expect(recordsOf(added.sourceId)).toEqual([]);
    });

    test("a file whose size is not the size of the transfer, and a file through a link, are not files of the project", async () => {
        const base = tmp("inflexa-arrived-");
        const dir = join(base, "trial");
        mkdirSync(dir);
        mkdirSync(join(base, "outside"));
        writeFileSync(join(base, "outside", "secret.csv"), "1");
        writeFileSync(join(dir, "a.csv"), "longer than the transfer");
        symlinkSync(join(base, "outside"), join(dir, "linked"));
        const added = add(dir);

        const outcomes = (
            await stageArrived(added.sourceId, item(added, dir), [arrived("a.csv", "gene"), arrived("linked/secret.csv", "1")], optsWith())
        )._unsafeUnwrap();

        expect(outcomes.map((outcome) => outcome.kind)).toEqual(["failed", "left_out"]);
        expect(recordsOf(added.sourceId)).toEqual([]);
    });
});
