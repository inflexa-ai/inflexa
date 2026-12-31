/** The host-files and harness-workspace-tools specs: the read tools over each host, and what they do when a file changes under them. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { errAsync, okAsync, ResultAsync } from "neverthrow";

import type { AgentSession } from "../../auth/types.js";
import { errorMessageOf } from "../../lib/thrown.js";
import type { Querier } from "../../state/db.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { readsOfCall } from "../../tools/lib/call-reads.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createFileStatTool } from "../../tools/workspace/file-stat.js";
import { createGrepTool } from "../../tools/workspace/grep.js";
import { createListFilesTool } from "../../tools/workspace/list-files.js";
import { createReadFileTool } from "../../tools/workspace/read-file.js";
import { createStorageFiles, createMergedFiles, startStorage, type Storage } from "../__fixtures__/storage-host.js";
import { memoryHost, NO_KEYS } from "../__fixtures__/read-access.js";
import { createDiskFiles } from "../disk-files.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../filesystem.js";
import type { FileKeyAnswer, FolderPage, HostFiles, RangeOutcome, ReadRoot } from "../host-files.js";
import { scanInputTree } from "../../input-scan/scan.js";

const session: AgentSession = makeSession({ scope: { kind: "analysis", analysisId: "A", projectId: "P" } });
const ctx = { ...makeToolContext().ctx, session };

/** The ledger of the downloads with no row. */
const NO_DOWNLOADS: Querier = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };

const directoryOf = (root: ReadRoot): string => (root.kind === "own" ? "own" : root.kind === "sibling" ? root.analysisId : root.indexRootId);

function over(files: HostFiles): WorkspaceFilesystem {
    return createWorkspaceFilesystem({
        files,
        resolveProjectView: () =>
            Promise.resolve({
                project: { indexRoots: [{ indexRootId: "d1", name: "Drive", root: { hostPath: "/unused" }, protected: false }] },
                output: null,
                outputsProtected: false,
                siblings: [],
            }),
    });
}

/** The host with the answers of its reads replaced: the n-th call of `read` goes through `answer`. */
function answering(host: HostFiles, answer: (outcomes: readonly RangeOutcome[], call: number) => readonly RangeOutcome[]): HostFiles {
    let call = 0;
    return { ...host, read: (...args) => host.read(...args).map((outcomes) => answer(outcomes, call++)) };
}

let base: string;
let storage: Storage;
let disk: HostFiles;
let stored: HostFiles;

beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "host-reads-"));
    storage = startStorage();
    disk = createDiskFiles({ ...NO_KEYS, directoryOf: (_session, root) => Promise.resolve(join(base, directoryOf(root))) });
    stored = createStorageFiles(storage, (_session, root) => directoryOf(root));
});

afterEach(async () => {
    await storage.stop();
    await rm(base, { recursive: true, force: true });
});

async function putOnDisk(path: string, content: string): Promise<void> {
    const target = join(base, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
}

const readFirst = (fs: WorkspaceFilesystem, path: string) =>
    fs.readFile({ session, path, headLines: 1 }).map((read) => (read.kind === "ok" ? read.content.toString() : read.kind));

describe("the read tools", () => {
    it("give the same results from a disk and from a storage", async () => {
        const files = {
            "d1/raw/a.csv": `gene,padj\n${"x,1\n".repeat(50_000)}last,2\n`,
            "d1/raw/b.csv": "gene,padj\nBRCA1,0.01",
            "d1/raw/deep/c.txt": "BRCA1\n",
            "d1/empty.txt": "",
        };
        for (const [path, content] of Object.entries(files)) {
            await putOnDisk(path, content);
            storage.put(path, content);
        }
        storage.giveEmptyPages(true);

        const resultsOver = async (fs: WorkspaceFilesystem) => {
            const read = createReadFileTool(fs);
            const list = createListFilesTool(fs, NO_DOWNLOADS);
            const stat = createFileStatTool(fs, NO_DOWNLOADS);
            const root = "/project/d1";
            return Promise.all([
                list.execute({ path: "/project" }, ctx),
                list.execute({ path: root }, ctx),
                list.execute({ path: `${root}/raw` }, ctx),
                list.execute({ path: `${root}/nothing` }, ctx),
                read.execute({ path: `${root}/raw/a.csv` }, ctx),
                read.execute({ path: `${root}/raw/a.csv`, headLines: 20_000 }, ctx),
                read.execute({ path: `${root}/raw/a.csv`, tailLines: 2 }, ctx),
                read.execute({ path: `${root}/raw/b.csv`, tailLines: 1 }, ctx),
                read.execute({ path: `${root}/empty.txt` }, ctx),
                read.execute({ path: `${root}/raw` }, ctx),
                stat.execute({ path: `${root}/raw/b.csv` }, ctx),
                stat.execute({ path: `${root}/raw` }, ctx),
                stat.execute({ path: `${root}/gone.csv` }, ctx),
                createGrepTool(fs).execute({ path: root, pattern: "BRCA1" }, ctx),
                createGrepTool(fs).execute({ path: "/project", pattern: "BRCA1" }, ctx),
            ]);
        };
        const fromDisk = await resultsOver(over(disk));
        expect(fromDisk[6]._unsafeUnwrap()).toMatchObject({ content: "x,1\nlast,2" });

        /** What the agent gets, and the reads for the log. Each host has its own versions. */
        const comparable = (results: typeof fromDisk) =>
            results.map((result) => {
                const output = result._unsafeUnwrap();
                const reads = readsOfCall(output).map(({ path, read }) => ({ path, size: read?.size, part: read?.part }));
                return { output: JSON.stringify(output), reads };
            });
        const compared = comparable(await resultsOver(over(stored)));
        expect(compared).toEqual(comparable(fromDisk));
        expect(compared.map(({ reads }) => reads.length)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 2, 2]);
        expect(fromDisk.map((result) => result._unsafeUnwrap().status)).toEqual([
            "ok",
            "ok",
            "ok",
            "not_found",
            "ok",
            "ok",
            "ok",
            "ok",
            "ok",
            "not_found",
            "ok",
            "ok",
            "not_found",
            "ok",
            "ok",
        ]);
    });

    it("read one range of at most 64 KiB for the first lines of a large file", async () => {
        const { host, calls } = memoryHost({ "big.csv": Buffer.alloc(64 * 1024 * 1024, "gene,padj\n") });
        (await createReadFileTool(over(host)).execute({ path: "big.csv", headLines: 20 }, ctx))._unsafeUnwrap();
        expect(calls.ranges).toEqual([{ path: "big.csv", start: 0, length: 64 * 1024 }]);
        expect(calls.lists).toHaveLength(1);
    });

    it("call no port for a path outside the view", async () => {
        const { host, calls } = memoryHost({ "a.csv": "x" });
        const fs = over(host);
        const read = await createReadFileTool(fs).execute({ path: "/project/other/a.csv" }, ctx);
        const listed = await createListFilesTool(fs, NO_DOWNLOADS).execute({ path: "/A/.sandbox" }, ctx);
        const searched = await createGrepTool(fs).execute({ path: "../../etc", pattern: "x" }, ctx);
        expect(read._unsafeUnwrap().status).toBe("out_of_scope");
        expect(listed._unsafeUnwrap().status).toBe("out_of_scope");
        expect(searched._unsafeUnwrap()).toMatchObject({ status: "out_of_scope" });
        expect(calls).toEqual({ lists: [], ranges: [] });
    });
});

describe("a file that changes under a read", () => {
    it("gives the lines of the new file when a writer replaced it after the listing", async () => {
        storage.keepOldVersions(false);
        storage.put("own/a.csv", "old\n");
        const replaced: HostFiles = {
            ...stored,
            list: (...args) =>
                stored.list(...args).map((page) => {
                    if (storage.counts.list === 1) storage.put("own/a.csv", "new\n");
                    return page;
                }),
        };
        expect((await readFirst(over(replaced), "a.csv"))._unsafeUnwrap()).toBe("new");
    });

    it("never joins the ranges of two versions", async () => {
        storage.keepOldVersions(false);
        const size = 12 * 1024 * 1024;
        storage.put("own/a.bin", Buffer.alloc(size, "a"));
        let reads = 0;
        const replaced: HostFiles = {
            ...stored,
            read: (...args) =>
                stored.read(...args).map((outcomes) => {
                    if (++reads === 1) storage.put("own/a.bin", Buffer.alloc(size, "b"));
                    return outcomes;
                }),
        };
        const read = (await over(replaced).readFile({ session, path: "a.bin" }))._unsafeUnwrap();
        expect(read.kind === "ok" ? new Set(read.content) : read.kind).toEqual(new Set(["b".charCodeAt(0)]));
    });

    it("tells the agent when the file changes at each read, and gives no bytes", async () => {
        const { host } = memoryHost({ "log.txt": "line\n" });
        const fs = over(answering(host, (outcomes) => outcomes.map(() => ({ kind: "changed" }))));
        const read = await createReadFileTool(fs).execute({ path: "log.txt" }, ctx);
        const searched = await createGrepTool(fs).execute({ path: "log.txt", pattern: "line" }, ctx);
        expect(read._unsafeUnwrap()).toMatchObject({ status: "changed", path: "log.txt" });
        expect(searched._unsafeUnwrap()).toMatchObject({ status: "changed", path: "log.txt" });
    });

    it("reads the stored copy when the step folder leaves the disk after the listing", async () => {
        await putOnDisk("own/runs/r1/a/de.csv", "gene\n");
        storage.put("own/runs/r1/a/de.csv", "gene\n");
        const merged = createMergedFiles(disk, stored);
        let moved = false;
        const moving: HostFiles = {
            ...merged,
            list: (...args) =>
                merged.list(...args).andThen((page) => {
                    const left = moved ? Promise.resolve() : rm(join(base, "own/runs/r1/a"), { recursive: true });
                    moved = true;
                    return ResultAsync.fromSafePromise(left).map(() => page);
                }),
        };
        expect((await readFirst(over(moving), "runs/r1/a/de.csv"))._unsafeUnwrap()).toBe("gene");
    });
});

describe("the answers of a host", () => {
    it("fails a read whose answer is shorter than its range", async () => {
        const { host } = memoryHost({ "a.csv": "gene\n" });
        const short = answering(host, (outcomes) =>
            outcomes.map((outcome) => (outcome.kind === "ok" ? { ...outcome, bytes: outcome.bytes.slice(1) } : outcome)),
        );
        expect((await readFirst(over(short), "a.csv"))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "hostFiles.read", path: "a.csv" });
    });

    it("gives out_of_scope for a path that the host refuses", async () => {
        const { host } = memoryHost({ "a.csv": "gene\n" });
        const detached: HostFiles = { ...host, list: () => okAsync({ kind: "refused" }) };
        expect((await readFirst(over(detached), "/project/d1/a.csv"))._unsafeUnwrap()).toBe("out_of_scope");
        const refused = answering(host, (outcomes) => outcomes.map(() => ({ kind: "refused" })));
        expect((await readFirst(over(refused), "/project/d1/a.csv"))._unsafeUnwrap()).toBe("out_of_scope");
    });
});

describe("the keys of some paths", () => {
    type Question = { readonly paths: readonly string[]; readonly make: boolean };
    /** A host that gives `answerOf` for each path, and the questions that it got. */
    const asking = (answerOf: (path: string) => FileKeyAnswer): { readonly fs: WorkspaceFilesystem; readonly questions: Question[] } => {
        const questions: Question[] = [];
        const host: HostFiles = {
            ...memoryHost({}).host,
            fileKeysOf: (_session, _root, paths, { make }) => {
                questions.push({ paths, make });
                return okAsync({ kind: "ok", files: paths.map(answerOf) });
            },
        };
        return { fs: over(host), questions };
    };
    const keyed = (path: string): FileKeyAnswer => ({ status: "key", fileKey: `k:${path}` });

    it("asks in parts of 100, and keeps the order of the paths", async () => {
        const { fs, questions } = asking(keyed);
        const paths = Array.from({ length: 250 }, (_, at) => `raw/${at}.csv`);
        const keys = (await fs.readAccess.fileKeysOf(session, paths, { make: true }))._unsafeUnwrap();
        expect(keys).toEqual(paths.map(keyed));
        expect(questions.map((question) => [question.paths.length, question.make])).toEqual([
            [100, true],
            [100, true],
            [50, true],
        ]);
    });

    it("asks again for a busy path alone, and at most three times", async () => {
        const { fs, questions } = asking((path) => (path === "b.csv" ? { status: "busy" } : keyed(path)));
        const keys = (await fs.readAccess.fileKeysOf(session, ["a.csv", "b.csv", "c.csv"], { make: true }))._unsafeUnwrap();
        expect(keys).toEqual([keyed("a.csv"), { status: "busy" }, keyed("c.csv")]);
        expect(questions.map(({ paths }) => paths)).toEqual([["a.csv", "b.csv", "c.csv"], ["b.csv"], ["b.csv"], ["b.csv"]]);
    });

    it("asks only for the paths that the session can read, one root at a time", async () => {
        const { fs, questions } = asking(keyed);
        const paths = ["/project/d1/a.csv", "/project/gone/b.csv", ".sandbox/c.csv", "own.csv"];
        const keys = (await fs.readAccess.fileKeysOf(session, paths, { make: false }))._unsafeUnwrap();
        expect(keys).toEqual([keyed("a.csv"), { status: "out_of_scope" }, { status: "out_of_scope" }, keyed("own.csv")]);
        expect(questions.map((question) => question.paths)).toEqual([["a.csv"], ["own.csv"]]);
    });

    it("gives out_of_scope for each path of a root that the host refuses", async () => {
        const detached: HostFiles = { ...memoryHost({}).host, fileKeysOf: () => okAsync({ kind: "refused" }) };
        const keys = (await over(detached).readAccess.fileKeysOf(session, ["/project/d1/a.csv", "/project/d1/b.csv"], { make: true }))._unsafeUnwrap();
        expect(keys).toEqual([{ status: "out_of_scope" }, { status: "out_of_scope" }]);
    });

    it("fails for a text that is no key, and for a wrong count of answers", async () => {
        const wrong = asking(() => ({ status: "key", fileKey: "k".repeat(201) })).fs;
        const short = over({ ...memoryHost({}).host, fileKeysOf: () => okAsync({ kind: "ok", files: [] }) });
        for (const [fs, message] of [
            [wrong, "no key"],
            [short, "0 answers for 1 paths"],
        ] as const) {
            const failed = (await fs.readAccess.fileKeysOf(session, ["raw/a.csv"], { make: false }))._unsafeUnwrapErr();
            expect(failed.op).toBe("hostFiles.fileKeysOf");
            expect(errorMessageOf(failed.cause)).toContain(message);
        }
    });
});

describe("a page of a host that breaks the port", () => {
    const pageOver = (page: Partial<FolderPage>): WorkspaceFilesystem => {
        const { host } = memoryHost({});
        let pages = 0;
        return over({
            ...host,
            // The end after some pages: a loop with no end blocks the timeout of the test too.
            list: () =>
                pages++ < 5
                    ? okAsync({ kind: "ok", files: [], folders: [], nextCursor: null, ...page })
                    : errAsync({ type: "read_failed", op: "test.pages", cause: new Error("too many pages") }),
        });
    };
    const fileAt = (path: string) => ({ path, version: "1", size: 5, modifiedAt: "2026-01-01T00:00:00.000Z", fileKey: null });

    it.each(["other/a.csv", "raw", "raw/", "raw/../.sandbox/a", "raw//a.csv", "/raw/a.csv", "raw/a\0.csv", "rawer/a.csv"])(
        "fails for the entry %j",
        async (path) => {
            for (const fs of [pageOver({ files: [fileAt(path)] }), pageOver({ folders: [path] })]) {
                expect((await fs.list({ session, path: "raw" }))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "hostFiles.list" });
            }
        },
    );

    it("fails for more entries than the page asks for", async () => {
        const fs = pageOver({ files: ["raw/a", "raw/b", "raw/c"].map(fileAt) });
        expect((await fs.list({ session, path: "raw", limit: 2 }))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "hostFiles.list" });
    });

    it("drops a text of a listing that is no key", async () => {
        const { host } = memoryHost({ "raw/a.csv": "x", "raw/b.csv": "x" }, {}, { "raw/a.csv": "k".repeat(201), "raw/b.csv": "k1" });
        const listed = (await over(host).readAccess.list(session, "raw"))._unsafeUnwrap();
        const entries = listed.kind === "ok" ? listed.entries : [];
        expect(entries.map((entry) => entry.type === "file" && entry.file.fileKey)).toEqual([null, "k1"]);
    });

    it("fails for a cursor that does not move", async () => {
        const fs = pageOver({ nextCursor: "same" });
        expect((await fs.list({ session, path: "raw" }))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "hostFiles.list" });
        expect((await fs.stat({ session, path: "raw/a.csv" }))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "hostFiles.list" });
    });

    it("stops after a bounded count of empty pages with advancing cursors and keeps the cursor", async () => {
        const { host } = memoryHost({});
        let pages = 0;
        const fs = over({
            ...host,
            list: () => {
                pages += 1;
                if (pages > 20) return errAsync({ type: "read_failed", op: "test.pages", cause: new Error("unbounded empty page loop") });
                return okAsync({ kind: "ok", files: [], folders: [], nextCursor: `page-${pages}` });
            },
        });
        const listed = (await fs.list({ session, path: "raw" }))._unsafeUnwrap();
        expect(pages).toBe(10);
        expect(listed).toMatchObject({ kind: "ok", entries: [], nextCursor: "page-10" });
    });

    it("fails lookup with read_failed when empty pages exceed the page bound", async () => {
        const { host } = memoryHost({});
        let pages = 0;
        const fs = over({
            ...host,
            list: () => {
                pages += 1;
                if (pages > 250) return errAsync({ type: "read_failed", op: "test.pages", cause: new Error("unbounded findIn loop") });
                return okAsync({ kind: "ok", files: [], folders: [], nextCursor: `page-${pages}` });
            },
        });
        expect((await fs.stat({ session, path: "raw/missing.csv" }))._unsafeUnwrapErr()).toMatchObject({
            type: "read_failed",
            op: "hostFiles.find",
        });
        expect(pages).toBe(200);
    });
});

describe("a search of a folder", () => {
    const search = async (host: HostFiles, path: string) => (await createGrepTool(over(host)).execute({ path, pattern: "BRCA1" }, ctx))._unsafeUnwrap();

    it("names the files that change while it reads them, and does not say that there is no match", async () => {
        const { host } = memoryHost({ "raw/a.txt": "BRCA1", "raw/b.txt": "BRCA1", "raw/c.txt": "none" });
        const writing: HostFiles = {
            ...host,
            read: (asked, root, ranges) =>
                host
                    .read(asked, root, ranges)
                    .map((outcomes) => outcomes.map((outcome, index) => (ranges[index]?.file.path === "raw/b.txt" ? { kind: "changed" } : outcome))),
        };

        const searched = await search(writing, "raw");

        expect(searched).toMatchObject({ status: "incomplete", matches: [{ file: "raw/a.txt" }], searchedFiles: 2 });
        expect(searched.status === "incomplete" ? searched.reason : "").toContain("raw/b.txt");
    });

    it("gives out_of_scope when the host refuses the folder after it found it", async () => {
        const { host } = memoryHost({ "raw/a.txt": "BRCA1" });
        const detached: HostFiles = { ...host, list: (asked, query) => (query.recursive ? okAsync({ kind: "refused" }) : host.list(asked, query)) };
        expect(await search(detached, "raw")).toEqual({ status: "out_of_scope", path: "raw" });
    });

    it("names a drive that the host refuses during a search of /project", async () => {
        const { host } = memoryHost({ "raw/a.txt": "text" });
        const detached: HostFiles = { ...host, list: () => okAsync({ kind: "refused" }) };
        const searched = await search(detached, "/project");
        expect(searched).toMatchObject({ status: "incomplete", searchedFiles: 0 });
        expect(searched.status === "incomplete" ? searched.reason : "").toContain("/project/d1");
    });

    it("lists no more index roots after the last match that it can give", async () => {
        const { host, calls } = memoryHost({ "a.txt": "BRCA1\n".repeat(50) });
        const fs = createWorkspaceFilesystem({
            files: host,
            resolveProjectView: () =>
                Promise.resolve({
                    project: { indexRoots: ["d1", "d2", "d3"].map((id) => ({ indexRootId: id, name: id, root: { hostPath: "/unused" }, protected: false })) },
                    output: null,
                    outputsProtected: false,
                    siblings: [],
                }),
        });
        const searched = (await createGrepTool(fs).execute({ path: "/project", pattern: "BRCA1" }, ctx))._unsafeUnwrap();
        expect(searched.status).toBe("truncated");
        expect(calls.lists).toHaveLength(1);
    });
});

describe("the requests to a storage", () => {
    it("are five listings for a folder of 5,000 files", async () => {
        for (let i = 0; i < 5000; i++) storage.put(`own/raw/f_${String(i).padStart(4, "0")}.txt`, "x");
        const tool = createListFilesTool(over(stored), NO_DOWNLOADS);
        let cursor: string | undefined;
        let entries = 0;
        do {
            const listed = (await tool.execute({ path: "raw", cursor }, ctx))._unsafeUnwrap();
            if (listed.status !== "ok") throw new Error(listed.status);
            entries += listed.entries.length;
            cursor = listed.more?.cursor;
        } while (cursor !== undefined);
        expect(entries).toBe(5000);
        expect(storage.counts).toEqual({ list: 5, sign: 0, ranges: 0, bytes: 0 });
    });

    it("are one listing and one range of 64 KiB for the first lines of a file of 1 GB", async () => {
        // Only the head has text: the system gives no memory for the zeros after it, because nothing reads them.
        const bytes = Buffer.alloc(1024 ** 3);
        bytes.fill("gene,padj\n", 0, 1024 * 1024);
        storage.put("own/big.csv", bytes);
        const read = (await createReadFileTool(over(stored)).execute({ path: "big.csv", headLines: 20 }, ctx))._unsafeUnwrap();
        expect(read.status).toBe("ok");
        expect(storage.counts).toEqual({ list: 1, sign: 1, ranges: 1, bytes: 64 * 1024 });
    });

    it("read the first bytes of two files for the scan of a drive with 3,000 files of one pattern", async () => {
        for (let i = 0; i < 3000; i++) storage.put(`d1/vcf/PATIENT_${String(i).padStart(4, "0")}.vcf.gz`, Buffer.alloc(2048, 1));
        storage.put("d1/samples.csv", "patient,arm\n".repeat(1000));
        const scan = await scanInputTree({ session, fs: over(stored), root: "/project/d1" });
        expect(scan.files).toHaveLength(3001);
        expect(storage.counts).toEqual({ list: 4, sign: 1, ranges: 2, bytes: 1024 });
    });
});

describe("the first bytes of a batch", () => {
    const paths = Array.from({ length: 250 }, (_, i) => `f_${String(i).padStart(3, "0")}.txt`);
    const contents = Object.fromEntries(paths.map((path) => [path, `text of ${path}`]));

    it("keep the order of the files over more than one call, with one listing", async () => {
        const { host, calls } = memoryHost(contents);
        const sizes: number[] = [];
        const counting: HostFiles = {
            ...host,
            read: (asked, root, ranges) => {
                sizes.push(ranges.length);
                return host.read(asked, root, ranges);
            },
        };
        const mixed = [...paths, "gone.txt", "/project/other/x.txt"];
        const read = await over(counting).readAccess.firstBytes(session, mixed, 1024, (bytes) => bytes.toString());

        expect(read.map((outcome) => (outcome.kind === "ok" ? outcome.value : outcome.kind))).toEqual([
            ...paths.map((path) => `text of ${path}`),
            "not_found",
            "out_of_scope",
        ]);
        expect(sizes).toEqual([100, 100, 50]);
        expect(calls.lists).toEqual([""]);
    });

    it("give the new text of each changed file from one listing and one batch", async () => {
        storage.keepOldVersions(false);
        const names = Array.from({ length: 120 }, (_, i) => `f_${String(i).padStart(3, "0")}`);
        for (const name of names) storage.put(`own/${name}`, "old");
        const access = over(stored).readAccess;
        const files = (await access.findEach(session, names))._unsafeUnwrap().flatMap((found) => (found.kind === "file" ? [found.file] : []));
        for (const name of names) storage.put(`own/${name}`, `new ${name}`);
        const before = { ...storage.counts };

        const read = await access.firstBytes(session, files, 10, (bytes) => bytes.toString());

        expect(read.map((outcome) => (outcome.kind === "ok" ? outcome.value : outcome.kind))).toEqual(names.map((name) => `new ${name}`));
        expect(storage.counts.list - before.list).toBe(1);
        expect(storage.counts.sign - before.sign).toBe(4);
    });

    it("read each changed file one more time in one batch, and ask nothing more for an absent and a refused one", async () => {
        const { host, calls } = memoryHost(Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [name, name])));
        const asked: string[][] = [];
        const first: Record<string, RangeOutcome> = {
            b: { kind: "changed" },
            c: { kind: "absent" },
            d: { kind: "refused" },
            e: { kind: "changed" },
            f: { kind: "changed" },
        };
        const moving: HostFiles = {
            ...host,
            read: (who, root, ranges) => {
                asked.push(ranges.map(({ file }) => file.path));
                return host.read(who, root, ranges).map((outcomes) =>
                    outcomes.map((outcome, index) => {
                        const path = ranges[index]?.file.path ?? "";
                        return asked.length === 1 || path === "f" ? (first[path] ?? outcome) : outcome;
                    }),
                );
            },
        };

        const read = await over(moving).readAccess.firstBytes(session, ["a", "b", "c", "d", "e", "f"], 10, (bytes) => bytes.toString());

        expect(read.map((outcome) => (outcome.kind === "ok" ? outcome.value : outcome.kind))).toEqual(["a", "b", "not_found", "out_of_scope", "e", "changed"]);
        expect(asked).toEqual([
            ["a", "b", "c", "d", "e", "f"],
            ["b", "e", "f"],
        ]);
        expect(calls.lists).toHaveLength(2);
    });

    it("fail for a length outside the bounds of the port, and ask the host for nothing", async () => {
        const { host, calls } = memoryHost({ a: "1", empty: "" });
        const failed = { kind: "failed", error: { type: "read_failed", op: "hostFiles.read" } };
        expect(await over(host).readAccess.firstBytes(session, ["a", "empty"], 0, (bytes) => bytes.toString())).toMatchObject([failed, failed]);
        expect(calls).toEqual({ lists: [], ranges: [] });
    });

    it("give the error of one file, and the bytes of each other file of the batch", async () => {
        const { host } = memoryHost({ a: "1", b: "2", c: "3" });
        const failing = answering(host, (outcomes) =>
            outcomes.map((outcome, index) =>
                index === 1 ? { kind: "failed", error: { type: "fetch_failed", op: "test", cause: new Error("503") } } : outcome,
            ),
        );
        const read = await over(failing).readAccess.firstBytes(session, ["a", "b", "c"], 10, (bytes) => bytes.toString());
        expect(read).toMatchObject([
            { kind: "ok", value: "1" },
            { kind: "failed", error: { type: "fetch_failed" } },
            { kind: "ok", value: "3" },
        ]);
    });
});
