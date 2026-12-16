import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    appendFileSync,
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceFileRecord } from "@inflexa-ai/harness/state/source-files.js";
import { errAsync } from "neverthrow";

import { attachSources, clearProfilePending, createProject, writeSourceRefused } from "../../../db/primary_mutation.ts";
import { getSourceState } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb } from "../../../test_support/db.ts";
import { memorySourceStore, type MemorySourceStore } from "../../../test_support/source_store.ts";
import { DEFAULT_CLONE_OPTS, type CloneOpts } from "../clone.ts";
import { runPass, type PassOpts, type PassOutcome, type SourceRecords } from "../pass.ts";
import { readProtectedFolders, type ProtectedFolders } from "../rules.ts";

// A pass over real folders and a real SQLite. The records of Postgres are a store in memory with the order of
// `COLLATE "C"`, which counts its page reads and its writes.

const created: string[] = [];

function tmp(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    created.push(dir);
    return dir;
}

let sourcesDir = "";
let records: MemorySourceStore;

beforeEach(() => {
    freshDb();
    sourcesDir = join(tmp("inflexa-pass-sources-"), "sources");
    records = memorySourceStore();
});

afterEach(() => {
    for (const dir of created.splice(0)) {
        // A test sets the mode 000 on an entry; the cleanup needs to read it again.
        if (existsSync(dir)) execFileSync("chmod", ["-R", "u+rwx", dir]);
        rmSync(dir, { recursive: true, force: true });
    }
});

function optsWith(overrides: Partial<PassOpts> = {}): PassOpts {
    return { channel: "production", sourcesDir, records, clone: DEFAULT_CLONE_OPTS, protectedFolders: () => readProtectedFolders(), ...overrides };
}

/** Attach `path` to a new project, and give the id of its source. */
function attach(path: string, isDir = true): string {
    const project = createProject({ name: asStr256(`p-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap();
    const outcome = attachSources(project.id, [{ id: randomUUIDv7(), path, isDir }])._unsafeUnwrap();
    const source = outcome.type === "attached" ? outcome.sources[0] : undefined;
    if (source === undefined) throw new Error(`no attach of ${path}`);
    return source.id;
}

async function pass(sourceId: string, opts: PassOpts = optsWith(), cause: "attach" | "refresh" | "chat_open" = "attach"): Promise<PassOutcome> {
    return (await runPass(sourceId, cause, opts))._unsafeUnwrap();
}

function passed(outcome: PassOutcome): Extract<PassOutcome, { kind: "passed" }> {
    if (outcome.kind !== "passed") throw new Error(`the pass gave ${JSON.stringify(outcome)}`);
    return outcome;
}

/** The paths under `files/` of a source, in sorted order. */
function staged(sourceId: string, root = sourcesDir): string[] {
    const files = join(root, sourceId, "files");
    if (!existsSync(files)) return [];
    return readdirSync(files, { recursive: true, encoding: "utf8" })
        .filter((path) => statSync(join(files, path)).isFile())
        .sort();
}

function recordOf(sourceId: string, path: string): SourceFileRecord | undefined {
    return records.rows.get(`${sourceId}\0${path}`);
}

function sha256(bytes: string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** A folder source with `files`, each a path below it and its text. */
function folderWith(files: Record<string, string>): string {
    const dir = tmp("inflexa-pass-src-");
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), text);
    }
    return dir;
}

describe("the walk of a folder source", () => {
    test("dot entries and links stay out, and a skipped link names its target", async () => {
        const dir = folderWith({ "counts.csv": "a", ".env": "SECRET=1", ".git/config": "x" });
        const target = folderWith({ "other.csv": "o" });
        symlinkSync(join(target, "other.csv"), join(dir, "ref.csv"));
        const id = attach(dir);

        const outcome = passed(await pass(id));

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(outcome.report.paths.link).toEqual([`ref.csv -> ${join(target, "other.csv")}`]);
        expect(outcome.report.counts.dot).toBe(2);
    });

    test("a folder that is a link to the home folder stages no file of it", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        symlinkSync(homedir(), join(dir, "raw"));
        const id = attach(dir);

        const outcome = passed(await pass(id));

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(outcome.report.paths.link).toEqual([`raw -> ${homedir()}`]);
    });

    test("the walk gives the paths in the order of COLLATE C: data-1.csv, data.csv, then data/x.csv", async () => {
        const id = attach(folderWith({ "data/x.csv": "x", "data.csv": "d", "data-1.csv": "1" }));

        await pass(id);

        expect(records.writes.map((page) => page.map((file) => file.path))).toEqual([["data-1.csv", "data.csv", "data/x.csv"]]);
    });

    test("a noise folder is counted in the report, and its files stay out", async () => {
        const id = attach(folderWith({ "counts.csv": "a", "node_modules/pkg/index.js": "x" }));

        const outcome = passed(await pass(id));

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(outcome.report.counts.noise).toBe(1);
        expect(outcome.report.paths.noise).toEqual(["node_modules"]);
    });

    test("quarantined names and the trees of the engines are not staged", async () => {
        const id = attach(folderWith({ "counts.csv": "a", "._counts.csv": "x", "reads.bam.part": "x", "work/ab/cd/out.txt": "x", "__MACOSX/counts.csv": "x" }));

        const outcome = passed(await pass(id));

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(outcome.report.paths.quarantined).toEqual(["reads.bam.part"]);
        expect(outcome.report.paths.noise).toEqual(["__MACOSX", "work"]);
    });

    test.skipIf(process.platform === "win32")("a named pipe does not block a pass, and the report counts it", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        execFileSync("mkfifo", [join(dir, "pipe")]);
        const id = attach(dir);

        const outcome = passed(await pass(id));

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(outcome.report.paths.special).toEqual(["pipe"]);
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable file keeps its staged copy and its record", async () => {
        const dir = folderWith({ "a.csv": "first", "b.csv": "b" });
        const id = attach(dir);
        await pass(id);
        const before = recordOf(id, "a.csv");
        chmodSync(join(dir, "a.csv"), 0o000);

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(staged(id)).toEqual(["a.csv", "b.csv"]);
        expect(recordOf(id, "a.csv")).toEqual(before);
        expect(outcome.report.paths.unreadable).toEqual(["a.csv"]);
        expect(outcome.report.counts.kept).toBe(1);
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable folder keeps the staged copies and the records under it", async () => {
        const dir = folderWith({ "raw/a.csv": "a", "raw/b.csv": "b", "raw.csv": "r", "z.csv": "z" });
        const id = attach(dir);
        await pass(id);
        chmodSync(join(dir, "raw"), 0o000);

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(staged(id)).toEqual(["raw.csv", "raw/a.csv", "raw/b.csv", "z.csv"]);
        expect(recordOf(id, "raw/a.csv")?.sha256).toBe(sha256("a"));
        expect(outcome.report.paths.unreadable).toEqual(["raw"]);
        expect(outcome.report.counts.kept).toBe(2);
        expect(outcome.report.counts.removed).toBe(0);
    });

    test("a folder whose identity is a protected folder is skipped, and the report names it", async () => {
        const dir = folderWith({ "counts.csv": "a", "view/credentials.json": "secret" });
        const view = statSync(join(dir, "view"));
        const real = await readProtectedFolders();
        // The identity of `view` stands for a bind mount of the data root inside the source.
        const folders: ProtectedFolders = {
            ...real,
            cliFolders: new Set([`${view.dev}:${view.ino}`]),
            cliFoldersAndAbove: new Set([`${view.dev}:${view.ino}`]),
        };
        const id = attach(dir);

        const outcome = passed(await pass(id, optsWith({ protectedFolders: () => Promise.resolve(folders) })));

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(outcome.report.paths.protected).toEqual(["view"]);
    });

    test("a file source stages its file at files/{base name}", async () => {
        const dir = folderWith({ "counts.csv": "gene,count\n" });
        const id = attach(join(dir, "counts.csv"), false);

        await pass(id);

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(recordOf(id, "counts.csv")?.sha256).toBe(sha256("gene,count\n"));
    });
});

describe("the root of a source", () => {
    test.skipIf(process.platform === "win32")("the sources dir and the root are private, and the staged tree is read-only for each user", async () => {
        const id = attach(folderWith({ "raw/counts.csv": "a" }));

        await pass(id);

        const root = join(sourcesDir, id);
        expect(statSync(sourcesDir).mode & 0o777).toBe(0o700);
        expect(statSync(root).mode & 0o777).toBe(0o700);
        expect(statSync(join(root, "files")).mode & 0o777).toBe(0o755);
        expect(statSync(join(root, "files", "raw")).mode & 0o777).toBe(0o755);
        expect(statSync(join(root, "files", "raw", "counts.csv")).mode & 0o777).toBe(0o444);
    });

    test.skipIf(process.platform === "win32")("a sources dir and a root that exist with a wider mode are private again after a pass", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));
        mkdirSync(join(sourcesDir, id), { recursive: true });
        chmodSync(sourcesDir, 0o755);
        chmodSync(join(sourcesDir, id), 0o777);

        await pass(id);

        expect(statSync(sourcesDir).mode & 0o777).toBe(0o700);
        expect(statSync(join(sourcesDir, id)).mode & 0o777).toBe(0o700);
    });

    test("two channels stage apart: each pass writes its own sources dir, its own records, and its own state", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(dir);
        const devDir = join(tmp("inflexa-pass-dev-"), "sources-dev");
        const devRecords = memorySourceStore("development");

        await pass(id);
        await pass(id, optsWith({ channel: "development", sourcesDir: devDir, records: devRecords }));

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(staged(id, devDir)).toEqual(["counts.csv"]);
        expect(records.writes).toHaveLength(1);
        expect(devRecords.writes).toHaveLength(1);
        expect(getSourceState(id, "production")._unsafeUnwrap()).not.toBeNull();
        expect(getSourceState(id, "development")._unsafeUnwrap()).not.toBeNull();
    });

    test("a partial copy of an earlier stop goes at the start of a pass", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));
        mkdirSync(join(sourcesDir, id, ".staging"), { recursive: true });
        writeFileSync(join(sourcesDir, id, ".staging", "partial"), "half");

        await pass(id);

        expect(readdirSync(join(sourcesDir, id, ".staging"))).toEqual([]);
    });
});

describe("the stage of one file", () => {
    for (const [name, clone] of [
        ["a clone", DEFAULT_CLONE_OPTS],
        ["a copy", { clone: null }],
    ] as const) {
        test(`an edit in place leaves the staged bytes and the hash until the next pass (${name})`, async () => {
            const dir = folderWith({ "counts.csv": "first" });
            const id = attach(dir);
            await pass(id, optsWith({ clone }));
            writeFileSync(join(dir, "counts.csv"), "other");

            expect(readFileSync(join(sourcesDir, id, "files", "counts.csv"), "utf8")).toBe("first");
            expect(recordOf(id, "counts.csv")?.sha256).toBe(sha256("first"));

            await pass(id, optsWith({ clone }), "refresh");

            expect(readFileSync(join(sourcesDir, id, "files", "counts.csv"), "utf8")).toBe("other");
            expect(recordOf(id, "counts.csv")?.sha256).toBe(sha256("other"));
        });
    }

    test("an equal version tag copies no byte, and the tag holds the size, the modification time, and the change time", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(dir);
        await pass(id);
        const facts = statSync(join(dir, "counts.csv"), { bigint: true });
        const first = recordOf(id, "counts.csv");
        let clones = 0;
        const counting: CloneOpts = {
            clone: () => {
                clones += 1;
                return Promise.resolve(false);
            },
        };

        const outcome = passed(await pass(id, optsWith({ clone: counting }), "chat_open"));

        expect(first?.versionTag).toBe(`${facts.size}:${facts.mtimeNs}:${facts.ctimeNs}`);
        expect(clones).toBe(0);
        expect(records.writes).toHaveLength(1);
        expect(recordOf(id, "counts.csv")).toEqual(first);
        expect(outcome.report.counts.unchanged).toBe(1);
    });

    test("a staged file that a person deleted under the root is staged again", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));
        await pass(id);
        chmodSync(join(sourcesDir, id, "files", "counts.csv"), 0o644);
        rmSync(join(sourcesDir, id, "files", "counts.csv"));

        await pass(id, optsWith(), "refresh");

        expect(staged(id)).toEqual(["counts.csv"]);
        expect(recordOf(id, "counts.csv")?.sha256).toBe(sha256("a"));
    });

    test("an edit with the same size is staged again", async () => {
        const dir = folderWith({ "counts.csv": "aaaa" });
        const id = attach(dir);
        await pass(id);
        writeFileSync(join(dir, "counts.csv"), "bbbb");

        await pass(id, optsWith(), "refresh");

        expect(recordOf(id, "counts.csv")?.sha256).toBe(sha256("bbbb"));
    });

    test("a file that a program writes during each copy keeps no hash, and the source reports it", async () => {
        const dir = folderWith({ "busy.log": "start", "counts.csv": "a" });
        const id = attach(dir);
        // The write of the program comes during the clone call, thus after the first `fstat` of each try.
        const writing: CloneOpts = {
            clone: () => {
                appendFileSync(join(dir, "busy.log"), "x");
                return Promise.resolve(false);
            },
        };

        const outcome = passed(await pass(id, optsWith({ clone: writing })));

        expect(recordOf(id, "busy.log")).toBeUndefined();
        expect(staged(id)).toEqual(["counts.csv"]);
        expect(outcome.report.paths.unstable).toEqual(["busy.log"]);
        expect(readdirSync(join(sourcesDir, id, ".staging"))).toEqual([]);
    });
});

describe("the merge of the walk and the records", () => {
    test("an unchanged pass of 5000 files reads its 5 pages and writes no record", async () => {
        const dir = tmp("inflexa-pass-src-");
        for (let i = 0; i < 5000; i += 1) writeFileSync(join(dir, `f${String(i).padStart(5, "0")}.csv`), `${i}`);
        const id = attach(dir);
        await pass(id);
        records.pageReads = 0;
        records.writes = [];

        const outcome = passed(await pass(id, optsWith(), "chat_open"));

        // The 5 pages hold the 5000 records. A page of exactly 1000 records is not known to be the last, thus one
        // more read finds no record.
        expect(records.pageReads).toBe(6);
        expect(records.writes).toEqual([]);
        expect(records.clears).toHaveLength(0);
        expect(outcome.report.counts).toMatchObject({ files: 5000, unchanged: 5000, staged: 0 });
    }, 60_000);

    test("a deleted file and its record go", async () => {
        const dir = folderWith({ "counts.csv": "a", "other.csv": "b" });
        const id = attach(dir);
        await pass(id);
        rmSync(join(dir, "counts.csv"));

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(staged(id)).toEqual(["other.csv"]);
        expect(recordOf(id, "counts.csv")).toBeUndefined();
        expect(outcome.report.counts.removed).toBe(1);
    });

    test("a deleted folder leaves no empty folder under files/", async () => {
        const dir = folderWith({ "raw/a/b.csv": "b", "other.csv": "o" });
        const id = attach(dir);
        await pass(id);
        rmSync(join(dir, "raw"), { recursive: true });

        await pass(id, optsWith(), "refresh");

        expect(readdirSync(join(sourcesDir, id, "files"))).toEqual(["other.csv"]);
    });

    test("a file that became a folder of the same name is staged in its place", async () => {
        const dir = folderWith({ data: "a file", "z.csv": "z" });
        const id = attach(dir);
        await pass(id);
        rmSync(join(dir, "data"));
        mkdirSync(join(dir, "data"));
        writeFileSync(join(dir, "data", "x.csv"), "x");

        await pass(id, optsWith(), "refresh");

        expect(staged(id)).toEqual(["data/x.csv", "z.csv"]);
        expect(recordOf(id, "data")).toBeUndefined();
        expect(recordOf(id, "data/x.csv")?.sha256).toBe(sha256("x"));
    });

    test("a folder that became a file of the same name is staged in its place", async () => {
        const dir = folderWith({ "data/x.csv": "x", "z.csv": "z" });
        const id = attach(dir);
        await pass(id);
        rmSync(join(dir, "data"), { recursive: true });
        writeFileSync(join(dir, "data"), "a file");

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(staged(id)).toEqual(["data", "z.csv"]);
        expect(recordOf(id, "data/x.csv")).toBeUndefined();
        expect(recordOf(id, "data")?.sha256).toBe(sha256("a file"));
        expect(outcome.report.paths.copy_failed).toBeUndefined();
    });

    test("an absent source keeps its staged files and shows unreachable", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(dir);
        await pass(id);
        renameSync(dir, `${dir}-moved`);
        created.push(`${dir}-moved`);

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(outcome.report.unreachable).toBe("absent");
        expect(staged(id)).toEqual(["counts.csv"]);
        expect(recordOf(id, "counts.csv")?.sha256).toBe(sha256("a"));
        expect(getSourceState(id, "production")._unsafeUnwrap()?.state.stagedBytes).toBe(1);
    });

    test("an empty mount point keeps its staged files and shows unreachable", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(dir);
        await pass(id);
        rmSync(join(dir, "counts.csv"));

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(outcome.report.unreachable).toBe("empty");
        expect(staged(id)).toEqual(["counts.csv"]);
        expect(recordOf(id, "counts.csv")).not.toBeUndefined();
    });

    test("an empty folder with no record is ready, with files/ and a pending profile", async () => {
        const id = attach(tmp("inflexa-pass-empty-"));

        const outcome = passed(await pass(id));

        expect(outcome.report.unreachable).toBeNull();
        expect(existsSync(join(sourcesDir, id, "files"))).toBe(true);
        expect(outcome.pending).toBe(true);
    });

    test("a folder source whose path is now a file shows unreachable, and keeps its files", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(dir);
        await pass(id);
        rmSync(dir, { recursive: true });
        writeFileSync(dir, "a file now");

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(outcome.report.unreachable).toBe("kind_changed");
        expect(staged(id)).toEqual(["counts.csv"]);
    });

    test("a file source whose file went from a folder with other entries loses its staged file", async () => {
        const dir = folderWith({ "counts.csv": "a", "other.csv": "b" });
        const id = attach(join(dir, "counts.csv"), false);
        await pass(id);
        rmSync(join(dir, "counts.csv"));

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(outcome.report.unreachable).toBeNull();
        expect(staged(id)).toEqual([]);
        expect(recordOf(id, "counts.csv")).toBeUndefined();
    });

    test("a file source whose folder is empty keeps its staged file", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(join(dir, "counts.csv"), false);
        await pass(id);
        rmSync(join(dir, "counts.csv"));

        const outcome = passed(await pass(id, optsWith(), "refresh"));

        expect(outcome.report.unreachable).toBe("empty");
        expect(staged(id)).toEqual(["counts.csv"]);
    });

    test("the staged bytes of a source past 500 GB are in its state", async () => {
        const dir = folderWith({ "big.bam": "x" });
        const id = attach(dir);
        await pass(id);
        const record = recordOf(id, "big.bam");
        if (record === undefined) throw new Error("no record");
        // A record of 600 GB with the version tag of the file stands for a staged file of that size.
        records.rows.set(`${id}\0big.bam`, { ...record, sizeBytes: 600 * 1000 ** 3 });

        await pass(id, optsWith(), "chat_open");

        expect(getSourceState(id, "production")._unsafeUnwrap()?.state.stagedBytes).toBe(600 * 1000 ** 3);
    });

    test("a failed read of the records stops the pass with no state", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));
        const failing: SourceRecords = { ...records, page: () => errAsync({ type: "query_failed", op: "sourceFiles.readPage", cause: new Error("down") }) };

        const outcome = await runPass(id, "attach", optsWith({ records: failing }));

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ type: "store_failed" });
        expect(getSourceState(id, "production")._unsafeUnwrap()?.reportJson ?? null).toBeNull();
    });
});

describe("the pending profile of a source", () => {
    test("the first pass marks the profile before its first record", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));

        const outcome = passed(await pass(id));

        expect(records.markedAtWrite).toEqual([true]);
        expect(outcome.pending).toBe(true);
    });

    test("an open with no change and a completed profile marks nothing", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));
        await pass(id);
        records.profiles.set(id, "completed");
        // The trigger cleared the mark after the harness started the profile.
        clearProfilePending(id, "production")._unsafeUnwrap();

        const outcome = passed(await pass(id, optsWith(), "chat_open"));

        expect(outcome.pending).toBe(false);
    });

    test("a changed file marks the profile before the clear of its hash", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(dir);
        await pass(id);
        records.profiles.set(id, "completed");
        clearProfilePending(id, "production")._unsafeUnwrap();
        writeFileSync(join(dir, "counts.csv"), "changed");
        const markedAtClear: boolean[] = [];
        const watching: SourceRecords = {
            ...records,
            clearHashes: (sourceId, paths) => {
                markedAtClear.push(getSourceState(sourceId, "production")._unsafeUnwrap()?.state.profilePending ?? false);
                return records.clearHashes(sourceId, paths);
            },
        };

        const outcome = passed(await pass(id, optsWith({ records: watching }), "chat_open"));

        expect(markedAtClear).toEqual([true]);
        expect(outcome.pending).toBe(true);
    });

    test("a failed profile is marked again by a refresh, and not by a chat open", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));
        await pass(id);
        records.profiles.set(id, "failed");
        clearProfilePending(id, "production")._unsafeUnwrap();

        expect(passed(await pass(id, optsWith(), "chat_open")).pending).toBe(false);
        expect(passed(await pass(id, optsWith(), "refresh")).pending).toBe(true);
    });

    test("a refused source stages nothing, clears the mark, and keeps the staged files of an earlier pass", async () => {
        const dir = folderWith({ "counts.csv": "a" });
        const id = attach(dir);
        await pass(id);
        const folders = await readProtectedFolders();
        const facts = statSync(dir);
        // The source is now the data root: the rules refuse it.
        const refusing: ProtectedFolders = {
            ...folders,
            cliFolders: new Set([`${facts.dev}:${facts.ino}`]),
            cliFoldersAndAbove: new Set([`${facts.dev}:${facts.ino}`]),
        };

        const outcome = await pass(id, optsWith({ protectedFolders: () => Promise.resolve(refusing) }), "refresh");

        expect(outcome).toEqual({ kind: "refused", rule: "protected_folder" });
        expect(staged(id)).toEqual(["counts.csv"]);
        expect(getSourceState(id, "production")._unsafeUnwrap()?.state).toMatchObject({ profilePending: false, refusedRule: "protected_folder" });
    });

    test("the pass of a refused source marks the profile again when the rules let it in", async () => {
        const id = attach(folderWith({ "counts.csv": "a" }));
        writeSourceRefused(id, "production", "protected_folder")._unsafeUnwrap();
        records.profiles.set(id, "completed");

        const outcome = passed(await pass(id, optsWith(), "chat_open"));

        expect(outcome.pending).toBe(true);
    });

    test("a pass of a source whose row is gone writes nothing", async () => {
        const id = randomUUIDv7();

        expect(await pass(id)).toEqual({ kind: "gone" });
        expect(existsSync(join(sourcesDir, id))).toBe(false);
    });
});
