import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, onTestFinished, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { errAsync, okAsync, type Result, ResultAsync } from "neverthrow";
import type { Pool } from "pg";
import { z } from "zod";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { asKept, keepingRecorder, keptFacts } from "../../../__tests__/setup/prov-facts.js";
import type { CuratedDataset } from "../../../downloads/datasets.js";
import type { CompletedFile, CompletedPlace, ProjectDownloads } from "../../../downloads/port.js";
import type { NetworkOpts, ResolvedAddress } from "../../../downloads/request.js";
import type { DownloadSource } from "../../../downloads/source.js";
import type { ProvFact } from "../../../provenance/event-map.js";
import { fileOf } from "../../../provenance/file-name.js";
import type { ActSession, SessionProvenanceEvent } from "../../../provenance/seam.js";
import type { HostFiles } from "../../../workspace/host-files.js";
import type { ResolveProjectView } from "../../../workspace/project-view.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { createReadAccess } from "../../../workspace/read-access.js";
import { memoryHost } from "../../../workspace/__fixtures__/read-access.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import type { AskRequest } from "../../approval/contract.js";
import type { Tool, ToolContext, ToolError } from "../../define-tool.js";
import { createFileStatTool } from "../../workspace/file-stat.js";
import { createDownloadTool, publishFile, type DownloadedItem, type DownloadOutput, type DownloadToolDeps, type PublishFile } from "../download.js";

type Route = (req: IncomingMessage, res: ServerResponse) => void;
type Source = Parameters<ReturnType<typeof createDownloadTool>["execute"]>[0]["source"];

const ROOT = "s1";
const REASON = "Align the reads of the study to this genome";
const COMMIT = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";

const routes = new Map<string, Route>();
/** Each request in order: its host with its path, its range, and its credential. */
let requests: { key: string; range?: string; authorization?: string }[] = [];
let server: Server;
let port = 0;
let pool: Pool;
let drop: () => Promise<void>;
let folder = "";
let events: SessionProvenanceEvent[] = [];
let sessions: ActSession[] = [];
let completed: CompletedFile[] = [];
let calls = 0;
/** The project files of the host, and the versions of those that changed. */
const hosted = new Map<string, Buffer>();
const versions = new Map<string, string>();
/** The paths below the index root that the host gives no key. */
const keyless = new Set<string>();

beforeAll(async () => {
    ({ pool, drop } = await withSchema("download_tool"));
    server = createServer((req, res) => {
        const key = `${String(req.headers["x-host"])}${req.url ?? ""}`;
        requests.push({ key, range: req.headers.range, authorization: req.headers.authorization });
        const route = routes.get(key);
        if (typeof route === "function") route(req, res);
        else res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the server listens on no port");
    port = address.port;
});

afterAll(async () => {
    server.close();
    await drop();
});

beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "download-"));
    routes.clear();
    requests = [];
    events = [];
    completed = [];
});

afterEach(async () => {
    hosted.clear();
    versions.clear();
    keyless.clear();
    await pool.query("DELETE FROM cortex_downloads");
    await rm(folder, { recursive: true, force: true });
});

function networkWith(addresses: Record<string, string> = {}): NetworkOpts {
    return {
        resolveHost: (hostname): Promise<ResolvedAddress[]> => Promise.resolve([{ address: addresses[hostname] ?? "93.184.216.34", family: 4 }]),
        request: (url, options) =>
            new Promise((resolve, reject) => {
                const local = new URL(`${url.pathname}${url.search}`, `http://127.0.0.1:${port}`);
                const req = httpRequest(local, { headers: { ...options.headers, "x-host": url.hostname }, signal: options.signal, agent: false });
                req.on("response", (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }));
                req.on("error", reject);
                req.end();
            }),
        pause: () => Promise.resolve(),
    };
}

function serve(key: string, body: Buffer | string, headers: Record<string, string> = {}): void {
    routes.set(key, (_req, res) => {
        res.writeHead(200, { "content-length": String(Buffer.byteLength(body)), ...headers }).end(body);
    });
}

function sha256(body: Buffer | string): string {
    return createHash("sha256").update(body).digest("hex");
}

const hostFiles: HostFiles = {
    list: (session, query) => memoryHost(Object.fromEntries(hosted), Object.fromEntries(versions)).host.list(session, query),
    read: () => errAsync({ type: "read_failed", op: "test", cause: new Error("the tool reads no byte") }),
    fileKeysOf: (_session, _root, paths) =>
        okAsync({ kind: "ok", files: paths.map((path) => (keyless.has(path) ? { status: "none" } : { status: "key", fileKey: `key of ${path}` })) }),
};

const resolveProjectView: ResolveProjectView = () =>
    Promise.resolve({
        project: { indexRoots: [{ indexRootId: ROOT, name: "Local files", root: { hostPath: "/x" }, protected: false }] },
        output: null,
        outputsProtected: false,
        siblings: [],
    });

/** A host that stages each file under the entry `downloads` of one index root, as a real one does. */
function portWith(over: Partial<ProjectDownloads> = {}, limits: { maxFileBytes?: number; maxCallBytes?: number } = {}): ProjectDownloads {
    return {
        folderOf: () => okAsync({ hostPath: folder, ...limits }),
        filesComplete: (_session, _folder, files) => {
            completed.push(...files);
            const placed = files.map((file): CompletedPlace => {
                const path = `downloads/${file.path}`;
                hosted.set(path, Buffer.alloc(file.sizeBytes));
                return { kind: "placed", indexRootId: ROOT, path, version: versions.get(path) ?? "1" };
            });
            return okAsync(placed);
        },
        ...over,
    };
}

function toolWith(over: Partial<DownloadToolDeps> = {}): ReturnType<typeof createDownloadTool> {
    return createDownloadTool({
        options: { port: portWith() },
        pool,
        resolveProjectView,
        readAccess: createReadAccess({ files: hostFiles, resolveProjectView }),
        githubToken: () => Promise.resolve("secret"),
        provenance: {
            emitSessionEvent: (event, session) => {
                events.push(event);
                sessions.push(session);
            },
        },
        network: networkWith(),
        ...over,
    });
}

function contextOf(signal?: AbortSignal): { ctx: ToolContext; emitted: unknown[] } {
    const { ctx, emitted } = makeToolContext(signal);
    calls += 1;
    return { ctx: { ...ctx, invocationId: `call-${calls}` }, emitted };
}

type Ran = { readonly ask: AskRequest | undefined; readonly result: Result<DownloadOutput, ToolError> };

/** Run a call as the loop does: the approval hook, and then the body. */
async function run(
    source: Source,
    tool: Tool<{ source: Source; reason: string }, DownloadOutput> = toolWith(),
    beforeBody?: () => void,
    reason = REASON,
): Promise<Ran> {
    const { ctx } = contextOf();
    const input = tool.inputSchema.parse({ source, reason });
    const ask = await tool.approval?.(input, ctx);
    beforeBody?.();
    return { ask, result: await tool.execute(input, ctx) };
}

async function itemOf(source: Source, tool?: ReturnType<typeof createDownloadTool>): Promise<DownloadedItem> {
    const { result } = await run(source, tool);
    const [item] = result._unsafeUnwrap().downloads;
    if (item === undefined) throw new Error("the call gave no download");
    return item;
}

function urls(...list: string[]): Source {
    return { kind: "urls", urls: list };
}

async function tree(dir = folder): Promise<string[]> {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries
        .filter((entry) => !entry.isDirectory())
        .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
        .sort();
}

function tarOf(files: Record<string, string>): Buffer {
    const blocks: Buffer[] = [];
    for (const [name, text] of Object.entries(files)) {
        const data = Buffer.from(text);
        const header = Buffer.alloc(512);
        header.write(name, 0, "utf8");
        header.write(data.length.toString(8).padStart(11, "0"), 124, "ascii");
        header.write("0", 156, "ascii");
        header.write("ustar", 257, "ascii");
        blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
    return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

describe("a file by URL", () => {
    const url = "https://ftp.ensembl.org/pub/x.fa.gz";

    test("lands at its host and path, the host gets its hash, and the lineage names the version of the host and the source", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        versions.set("downloads/ftp.ensembl.org/pub/x.fa.gz", '"etag-7"');
        const { ask, result } = await run(urls(url));

        expect(ask).toBeUndefined();
        expect(result._unsafeUnwrap().downloads).toMatchObject([
            { source: url, status: "downloaded", path: "/project/s1/downloads/ftp.ensembl.org/pub/x.fa.gz", files: 1, bytes: 4 },
        ]);
        expect(await readFile(join(folder, "ftp.ensembl.org/pub/x.fa.gz"), "utf8")).toBe("ACGT");
        expect(completed).toEqual([{ path: "ftp.ensembl.org/pub/x.fa.gz", sizeBytes: 4, sha256: sha256("ACGT") }]);
        expect(events).toMatchObject([
            {
                type: "download",
                files: [
                    {
                        path: "/project/s1/downloads/ftp.ensembl.org/pub/x.fa.gz",
                        hash: 'version:"etag-7"',
                        size: 4,
                        source: { kind: "url", url },
                    },
                ],
            },
        ]);
    });

    test("a download of a step names its step and its session, and a download of a chat names no step", async () => {
        sessions = [];
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        serve("ftp.ensembl.org/pub/y.fa.gz", "ACGT");
        const tool = toolWith();
        await itemOf(urls(url), tool);
        const { ctx } = contextOf();
        const session = { ...ctx.session, runFrame: { runId: "r1", stepId: "s1" } };

        (await tool.execute({ source: urls("https://ftp.ensembl.org/pub/y.fa.gz"), reason: REASON }, { ...ctx, session }))._unsafeUnwrap();

        expect(events.map((event) => (event.type === "download" ? event.step : "another event"))).toEqual([undefined, { runId: "r1", stepId: "s1" }]);
        expect(sessions).toEqual([ctx.session, session]);
    });

    test("a second call gives the existing path, sends no request, and emits nothing", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        await itemOf(urls(url));
        requests = [];
        events = [];

        expect(await itemOf(urls(url))).toMatchObject({ status: "reused", path: "/project/s1/downloads/ftp.ensembl.org/pub/x.fa.gz", files: 1, bytes: 4 });
        expect(requests).toEqual([]);
        expect(events).toEqual([]);
    });

    test("a file that changed after the download is not given as the download", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        await itemOf(urls(url));
        versions.set("downloads/ftp.ensembl.org/pub/x.fa.gz", "2");

        expect((await itemOf(urls(url))).status).toBe("downloaded");
    });

    test("two calls at the same time make one transfer", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        const tool = toolWith();
        const items = await Promise.all([itemOf(urls(url), tool), itemOf(urls(url), tool)]);

        expect(items.map((item) => item.status).sort()).toEqual(["downloaded", "reused"]);
        expect(requests).toHaveLength(1);
    });

    test("the name of the header replaces the last segment, and the query is not in the path", async () => {
        serve("zenodo.org/records/1/files/get?download=1", "x", { "content-disposition": 'attachment; filename="ref.txt"' });
        await itemOf(urls("https://zenodo.org/records/1/files/get?download=1"));
        expect(await tree()).toEqual(["zenodo.org/records/1/files/ref.txt"]);
    });

    test("two hosts in one call are refused before any request", async () => {
        const { ask, result } = await run(urls("https://ftp.ebi.ac.uk/a", "https://ftp.ensembl.org/b"));
        expect(ask).toBeUndefined();
        expect(result._unsafeUnwrapErr().error).toContain("ftp.ebi.ac.uk and ftp.ensembl.org");
        expect(requests).toEqual([]);
    });

    test("a 404 names the files of the folder", async () => {
        serve("ftp.ensembl.org/pub/", '<a href="../">up</a><a href="right.fa.gz">right.fa.gz</a>');
        const item = await itemOf(urls("https://ftp.ensembl.org/pub/wrong.fa.gz"));
        expect(item.status).toBe("failed");
        expect(item.error).toContain("https://ftp.ensembl.org/pub/ holds: right.fa.gz");
    });
});

describe("the reason of a call", () => {
    const url = "https://ftp.ensembl.org/pub/x.fa.gz";
    const path = "/project/s1/downloads/ftp.ensembl.org/pub/x.fa.gz";

    /** The answer of `file_stat` to an agent of another analysis of the project. */
    async function statOf(file: string): Promise<unknown> {
        const stat = createFileStatTool(createWorkspaceFilesystem({ files: hostFiles, resolveProjectView }), pool);
        const session = makeSession({ scope: { kind: "analysis", analysisId: "another-analysis", projectId: "P" } });
        return (await stat.execute({ path: file }, { ...contextOf().ctx, session }))._unsafeUnwrap();
    }

    async function keptReason(reason: string): Promise<unknown> {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        await run(urls(url), undefined, undefined, reason);
        return z.looseObject({ reason: z.string() }).parse(await statOf(path)).reason;
    }

    test("an agent of another analysis that asks for a file later gets the reason beside the source", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        await run(urls(url));

        expect(await statOf(path)).toMatchObject({ status: "ok", source: url, reason: REASON });
    });

    test("a download without a file key has no source record and transfers again on request", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        keyless.add("downloads/ftp.ensembl.org/pub/x.fa.gz");

        expect(await itemOf(urls(url))).toMatchObject({ status: "downloaded", path });
        expect(await statOf(path)).toMatchObject({ status: "ok", source: undefined, reason: undefined });

        requests = [];
        expect(await itemOf(urls(url))).toMatchObject({ status: "downloaded", path });
        expect(requests.map((request) => request.key)).toEqual(["ftp.ensembl.org/pub/x.fa.gz"]);
    });

    test("a second call for a source that the project has keeps the first reason", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        await run(urls(url));
        const { result } = await run(urls(url), undefined, undefined, "Another question");

        expect(result._unsafeUnwrap().downloads).toMatchObject([{ status: "reused" }]);
        expect(await statOf(path)).toMatchObject({ reason: REASON });
    });

    test("a file that changed after the download has no source and no reason", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        await run(urls(url));
        versions.set("downloads/ftp.ensembl.org/pub/x.fa.gz", "2");

        expect(await statOf(path)).toMatchObject({ status: "ok", source: undefined, reason: undefined });
    });

    test("a row of an earlier release has its source and no reason", async () => {
        await keptReason(REASON);
        await pool.query("UPDATE cortex_downloads SET reason = NULL");

        expect(await statOf(path)).toMatchObject({ source: url, reason: undefined });
    });

    const KEY = ["AKIA", "Q3EGR7ZT5LWN2XKD"].join("");

    test.each([
        ["line breaks and a tab", "Align\tthe reads\r\n  of the study", "Align the reads of the study"],
        ["letters of other alphabets and an emoji", "Compare \u03b2-catenin in \u65e5\u672c \u{1F9EC}", "Compare \u03b2-catenin in \u65e5\u672c \u{1F9EC}"],
        ["a key", `Align with ${KEY} the reads`, "Align with [REDACTED: AWS Access Key] the reads"],
        ["a connection string", "Read postgres://user:pass@host/db first", "Read [REDACTED: Connection String] first"],
    ])("the kept reason has one line and only what a person can see and may read: %s", async (_name, reason, kept) => {
        expect(await keptReason(reason)).toBe(kept);
    });

    test.each([
        ["a key split by a space", `Align with ${KEY.slice(0, 10)} ${KEY.slice(10)}`, "Align with [REDACTED: AWS Access Key]"],
        ["the password of a URL", "Get https://user:s3cr3t@example.org/a.fa", "Get https://user:[REDACTED: URL Password]@example.org/a.fa"],
        ["the value of a named secret", "Use API_KEY=hunter2hunter2 here", "Use API_KEY=[REDACTED: Secret Assignment] here"],
        ["the value below its name", "Use the token:\nhunter2hunter2", "Use the token: [REDACTED: Secret Pair]"],
        ["a name with the Kelvin sign for its K", "Use API_\u212aEY=hunter2hunter2 here", "Use API_KEY=[REDACTED: Secret Assignment] here"],
    ])("the kept reason has a marker in place of %s", async (_name, reason, kept) => {
        expect(await keptReason(reason)).toBe(kept);
    });

    function problemsOf(reason: string): string[] {
        const { error } = toolWith().inputSchema.safeParse({ source: urls(url), reason });
        return error?.issues.map(({ path: at, code, message }) => (code === "custom" ? message : `${at.join()} ${code}`)) ?? [];
    }

    test.each([
        ["a control character", "\u0000"],
        ["a vertical tab", "\v"],
        ["a soft hyphen", "\u00ad"],
        ["a combining joiner", "\u034f"],
        ["a zero-width space", "\u200b"],
        ["a bidi override", "\u202e"],
        ["a word joiner", "\u2060"],
        ["a blank Braille symbol", "\u2800"],
        ["a Hangul filler", "\u3164"],
        ["a variation selector", "\ufe0f"],
        ["a byte order mark", "\ufeff"],
        ["a tag character", "\u{e0041}"],
        ["a lone high surrogate", "\ud800"],
        ["a lone low surrogate", "\udc00"],
        ["a zero-width joiner", "\u200d"],
        ["a blank musical symbol", "\u{1D159}"],
        ["a private use character", "\ue000"],
        ["a noncharacter", "\ufdd0"],
        ["an object placeholder", "\ufffc"],
        ["a blank hieroglyph", "\u{13441}"],
        ["a half blank hieroglyph", "\u{13442}"],
        ["a filler of the Khitan script", "\u{16FE4}"],
    ])("the check of the input refuses a reason with %s, and says what to do", (_name, hidden) => {
        const refused = ["The reason holds a character that a person does not see. Write the sentence again in plain text."];
        for (const reason of [hidden, `${hidden}Align the reads`, `Use AP${hidden}I_KEY=hunter2`, `Align the reads${hidden}`]) {
            expect(problemsOf(reason)).toEqual(refused);
        }
    });

    test("the check of the input refuses a reason with nothing to read, and one past its limit", () => {
        expect([REASON, "x".repeat(300)].flatMap(problemsOf)).toEqual([]);
        for (const reason of ["", "  \n\t"]) expect(problemsOf(reason)).toEqual(["reason too_small"]);
        for (const reason of ["x".repeat(301), " ".repeat(301), "\u200b".repeat(301)]) expect(problemsOf(reason)).toEqual(["reason too_big"]);
    });
});

describe("the approval", () => {
    test("an unknown host asks with each URL, and an always covers the host for the person", async () => {
        serve("zenodo.org/a.csv", "a");
        const { ask } = await run(urls("https://zenodo.org/a.csv"));
        expect(ask).toMatchObject({ command: "https://zenodo.org/a.csv", grantKey: "download:zenodo.org", grantScope: "user" });
    });

    test("a source that the project has asks nothing", async () => {
        serve("zenodo.org/a.csv", "a");
        await run(urls("https://zenodo.org/a.csv"));
        expect((await run(urls("https://zenodo.org/a.csv"))).ask).toBeUndefined();
    });

    test("a host that the embedder adds asks nothing", async () => {
        serve("data.example.org/a.csv", "a");
        const tool = toolWith({ options: { port: portWith(), knownHosts: ["example.org"] } });
        expect((await run(urls("https://data.example.org/a.csv"), tool)).ask).toBeUndefined();
    });

    test("a source that the project loses between the ask and the call is not transferred with no question", async () => {
        serve("zenodo.org/a.csv", "a");
        await run(urls("https://zenodo.org/a.csv"));
        requests = [];
        const tool = toolWith();
        const { ctx } = contextOf();
        expect(await tool.approval?.({ source: urls("https://zenodo.org/a.csv"), reason: REASON }, ctx)).toBeUndefined();
        hosted.clear();

        const [item] = (await tool.execute({ source: urls("https://zenodo.org/a.csv"), reason: REASON }, ctx))._unsafeUnwrap().downloads;

        expect(item).toMatchObject({ status: "failed" });
        expect(item?.error).toContain("needs the approval of the user");
        expect(requests).toEqual([]);
    });
});

describe("the transfer", () => {
    const url = "https://ftp.ensembl.org/big.bin";
    const body = Buffer.from("0123456789".repeat(1000));

    /** Settles when the partial file has `bytes` bytes. A connection that closes before the client reads its body drops the bytes that the client did not read. */
    async function partialHolds(bytes: number): Promise<void> {
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
            const partial = (await readdir(folder).catch((): string[] => [])).find((name) => name.startsWith(".download-"));
            const size =
                partial === undefined
                    ? 0
                    : await stat(join(folder, partial, "file")).then(
                          (facts) => facts.size,
                          () => 0,
                      );
            if (size === bytes) return;
            await sleep(1);
        }
    }

    /** A server that closes the connection after half of the file, one time. */
    function serveBroken(validator: string, second: Route): void {
        let first = true;
        routes.set("ftp.ensembl.org/big.bin", (req, res) => {
            if (!first) return second(req, res);
            first = false;
            res.writeHead(200, { "content-length": String(body.length), etag: validator });
            res.write(body.subarray(0, 5000));
            void partialHolds(5000).then(() => res.destroy());
        });
    }

    test("a broken transfer continues with the second half only", async () => {
        serveBroken('"v1"', (req, res) => {
            const from = Number(req.headers.range?.slice("bytes=".length, -1));
            expect(req.headers["if-range"]).toBe('"v1"');
            res.writeHead(206, { "content-range": `bytes ${from}-${body.length - 1}/${body.length}`, "content-length": String(body.length - from) });
            res.end(body.subarray(from));
        });
        expect((await itemOf(urls(url))).status).toBe("downloaded");
        expect(requests[1]?.range).toBe("bytes=5000-");
        expect(completed[0]?.sha256).toBe(sha256(body));
    });

    test("a file that changed between two tries holds the new bytes only", async () => {
        serveBroken('"v1"', (_req, res) => res.writeHead(200, { "content-length": "3" }).end("new"));
        await itemOf(urls(url));
        expect(await readFile(join(folder, "ftp.ensembl.org/big.bin"), "utf8")).toBe("new");
        expect(completed[0]?.sha256).toBe(sha256("new"));
    });

    test("a transfer with no strong validator starts again", async () => {
        serveBroken('W/"v1"', (_req, res) => res.writeHead(200, { "content-length": String(body.length) }).end(body));
        await itemOf(urls(url));
        expect(requests[1]?.range).toBeUndefined();
        expect(completed[0]?.sha256).toBe(sha256(body));
    });

    test("a part that no request asked for is never the file", async () => {
        routes.set("ftp.ensembl.org/big.bin", (_req, res) => {
            res.writeHead(206, { "content-range": `bytes 0-99/${body.length}`, "content-length": "100" }).end(body.subarray(0, 100));
        });
        expect((await itemOf(urls(url))).status).toBe("failed");
        expect(await tree()).toEqual([]);
    });

    test("a part of another version, or from another place, starts the file again", async () => {
        for (const answer of [
            { "content-range": `bytes 5000-9999/${body.length}`, etag: '"v2"' },
            { "content-range": `bytes 4000-8999/${body.length}`, etag: '"v1"' },
        ]) {
            let tries = 0;
            serveBroken('"v1"', (_req, res) => {
                tries += 1;
                if (tries === 1) return res.writeHead(206, { ...answer, "content-length": "5000" }).end(Buffer.alloc(5000));
                return res.writeHead(200, { "content-length": String(body.length) }).end(body);
            });
            completed = [];
            hosted.clear();
            await rm(join(folder, "ftp.ensembl.org"), { recursive: true, force: true });
            expect((await itemOf(urls(url))).status).toBe("downloaded");
            expect(completed[0]?.sha256).toBe(sha256(body));
        }
    });

    test("a redirect with a user name is refused", async () => {
        routes.set("ftp.ensembl.org/big.bin", (_req, res) => res.writeHead(302, { location: "https://bob:pw@ftp.ebi.ac.uk/x" }).end());
        const item = await itemOf(urls(url));
        expect(item.status).toBe("failed");
        expect(item.error).toContain("carries credentials");
        expect(item.error).not.toContain("pw");
    });

    test("the credential of a signed URL is in no result, no record, and no event", async () => {
        const signed = "https://zenodo.org/a.csv?file=a&X-Amz-Signature=s3cr3t&token=s3cr3t&jwt=s3cr3t&sas=s3cr3t";
        serve("zenodo.org/a.csv?file=a&X-Amz-Signature=s3cr3t&token=s3cr3t&jwt=s3cr3t&sas=s3cr3t", "a");
        const { ask, result } = await run(urls(signed));
        const { rows } = await pool.query("SELECT request_key, source FROM cortex_downloads");
        expect(rows).toHaveLength(1);
        for (const shown of [ask, result._unsafeUnwrap(), rows, events]) {
            const text = JSON.stringify(shown);
            expect(text).not.toContain("s3cr3t");
            expect(text).toContain("file=a");
        }
    });

    test("the credential of a redirect is not in the text of a missing file", async () => {
        routes.set("ftp.ensembl.org/", (_req, res) => res.writeHead(302, { location: "https://ftp.ensembl.org/list?token=s3cr3t" }).end());
        serve("ftp.ensembl.org/list?token=s3cr3t", '<a href="right.bin">right.bin</a>');
        const { error } = await itemOf(urls(url));
        expect(error).toContain("holds: right.bin");
        expect(error).not.toContain("s3cr3t");
    });

    test("a part with no total does not complete a file whose size no response gave", async () => {
        let tries = 0;
        routes.set("ftp.ensembl.org/big.bin", (_req, res) => {
            tries += 1;
            if (tries === 1) {
                res.writeHead(200, { etag: '"v1"' });
                res.write(body.subarray(0, 5000));
                void partialHolds(5000).then(() => res.destroy());
            } else if (tries === 2) res.writeHead(206, { "content-range": "bytes 5000-7499/*", "content-length": "2500" }).end(body.subarray(5000, 7500));
            else res.writeHead(200, { "content-length": String(body.length) }).end(body);
        });
        expect((await itemOf(urls(url))).status).toBe("downloaded");
        expect(completed[0]?.sha256).toBe(sha256(body));
    });

    test("two URLs that differ only in a credential parameter are two sources", async () => {
        serve("zenodo.org/get/file?key=a.csv", "a", { "content-disposition": "attachment; filename=a.csv" });
        serve("zenodo.org/get/file?key=b.csv", "b", { "content-disposition": "attachment; filename=b.csv" });
        await itemOf(urls("https://zenodo.org/get/file?key=a.csv"));
        await itemOf(urls("https://zenodo.org/get/file?key=b.csv"));
        expect(await tree()).toEqual(["zenodo.org/get/a.csv", "zenodo.org/get/b.csv"]);
    });

    test("a transfer that breaks on each try leaves no file and no partial folder", async () => {
        routes.set("ftp.ensembl.org/big.bin", (_req, res) => {
            res.writeHead(200, { "content-length": "100" });
            res.write("x", () => res.destroy());
        });
        const item = await itemOf(urls(url));
        expect(item).toMatchObject({ source: url, status: "failed" });
        expect(requests).toHaveLength(4);
        expect(await readdir(folder)).toEqual([]);
    });

    test("a redirect to a private address fails, and sends no request there", async () => {
        routes.set("ftp.ensembl.org/big.bin", (_req, res) => res.writeHead(302, { location: "https://inside.example.org/x" }).end());
        const item = await itemOf(urls(url), toolWith({ network: networkWith({ "inside.example.org": "10.0.0.5" }) }));
        expect(item.error).toContain("internal address");
        expect(requests.map((request) => request.key)).toEqual(["ftp.ensembl.org/big.bin"]);
    });

    test("a file with no declared size stops at the limit of one file", async () => {
        routes.set("ftp.ensembl.org/big.bin", (_req, res) => {
            res.writeHead(200);
            res.end(Buffer.alloc(200));
        });
        const item = await itemOf(urls(url), toolWith({ options: { port: portWith({}, { maxFileBytes: 100 }) } }));
        expect(item.error).toContain("over the limit of one file, 100 B");
        expect(await readdir(folder)).toEqual([]);
    });

    test("the files of one call share the limit of the call", async () => {
        serve("ftp.ensembl.org/a", Buffer.alloc(60));
        serve("ftp.ensembl.org/b", Buffer.alloc(60));
        const tool = toolWith({ options: { port: portWith({}, { maxCallBytes: 100 }) } });
        const { result } = await run(urls("https://ftp.ensembl.org/a", "https://ftp.ensembl.org/b"), tool);
        expect(result._unsafeUnwrap().downloads.map((item) => item.status)).toEqual(["downloaded", "failed"]);
    });
});

describe("the download folder", () => {
    const url = "https://ftp.ensembl.org/notes.txt";

    test("a file of the person at the target keeps its bytes, and the call names it", async () => {
        serve("ftp.ensembl.org/notes.txt", "theirs");
        await mkdir(join(folder, "ftp.ensembl.org"));
        await writeFile(join(folder, "ftp.ensembl.org/notes.txt"), "mine");
        const item = await itemOf(urls(url));
        expect(item.error).toContain("another file at ftp.ensembl.org/notes.txt");
        expect(await readFile(join(folder, "ftp.ensembl.org/notes.txt"), "utf8")).toBe("mine");
    });

    test("a link in the folder does not take the file outside", async () => {
        const outside = await mkdtemp(join(tmpdir(), "outside-"));
        try {
            await symlink(outside, join(folder, "ftp.ensembl.org"));
            serve("ftp.ensembl.org/notes.txt", "x");
            expect((await itemOf(urls(url))).error).toContain("leaves the download folder");
            expect(await readdir(outside)).toEqual([]);
        } finally {
            await rm(outside, { recursive: true, force: true });
        }
    });

    test("a partial folder of an earlier stop goes after one day", async () => {
        serve("ftp.ensembl.org/notes.txt", "x");
        const [stale, fresh] = [`.download-${randomUUID()}`, `.download-${randomUUID()}`];
        await mkdir(join(folder, stale));
        await mkdir(join(folder, fresh));
        const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
        await utimes(join(folder, stale), old, old);
        await itemOf(urls(url));
        expect((await readdir(folder)).sort()).toEqual([fresh, "ftp.ensembl.org"]);
    });

    test("a host with no folder gives its reason, and no request goes out", async () => {
        const port_ = portWith({ folderOf: () => errAsync({ reason: "set a download folder first", suspend: false }) });
        const { result } = await run(urls(url), toolWith({ options: { port: port_ } }));
        expect(result._unsafeUnwrapErr().error).toBe("set a download folder first");
        expect(requests).toEqual([]);
    });

    test("a file that the host fails to publish stays, and the next call publishes it", async () => {
        serve("ftp.ensembl.org/notes.txt", "x");
        const failing = portWith({ filesComplete: () => okAsync([{ kind: "failed", reason: "the disk is busy" }]) });
        const item = await itemOf(urls(url), toolWith({ options: { port: failing } }));
        expect(item.error).toContain("the disk is busy");
        const { mtimeMs } = await stat(join(folder, "ftp.ensembl.org/notes.txt"));

        expect((await itemOf(urls(url))).status).toBe("downloaded");
        expect((await stat(join(folder, "ftp.ensembl.org/notes.txt"))).mtimeMs).toBe(mtimeMs);
    });
});

describe("an archive", () => {
    const url = "https://ftp.ensembl.org/set/unite.tgz";
    const extract = (): Source => ({ kind: "urls", urls: [url], extract: true });

    test("extracts beside its place with no hidden entry, and keeps no archive", async () => {
        serve("ftp.ensembl.org/set/unite.tgz", gzipSync(tarOf({ "data.csv": "a,b\n", ".git/config": "[core]", "sub/x.txt": "x" })));
        const item = await itemOf(extract());
        expect(item).toMatchObject({
            status: "downloaded",
            path: "/project/s1/downloads/ftp.ensembl.org/set/unite",
            files: 2,
            paths: ["/project/s1/downloads/ftp.ensembl.org/set/unite/data.csv", "/project/s1/downloads/ftp.ensembl.org/set/unite/sub/x.txt"],
            notes: ["1 hidden entry was not written"],
        });
        expect(await tree()).toEqual(["ftp.ensembl.org/set/unite/data.csv", "ftp.ensembl.org/set/unite/sub/x.txt"]);
        expect(completed.map((file) => file.sha256)).toEqual([sha256("a,b\n"), sha256("x")]);
        expect(await itemOf(extract())).toMatchObject({ status: "reused", path: "/project/s1/downloads/ftp.ensembl.org/set/unite", files: 2 });
    });

    test("an entry that leaves the folder fails, and no file stays", async () => {
        serve("ftp.ensembl.org/set/unite.tgz", gzipSync(tarOf({ "ok.txt": "x", "../../etc/x": "x" })));
        expect((await itemOf(extract())).error).toContain("../../etc/x");
        expect(await tree()).toEqual([]);
    });

    test("an archive that grows past the limit stops, and no file stays", async () => {
        serve("ftp.ensembl.org/set/unite.tgz", gzipSync(tarOf({ "zeros.bin": "0".repeat(200_000) })));
        const tool = toolWith({ options: { port: portWith({}, { maxCallBytes: 10_000 }) } });
        expect((await itemOf(extract(), tool)).error).toContain("can still take");
        expect(await tree()).toEqual([]);
    });
});

describe("a GEO Series", () => {
    const base = "ftp.ncbi.nlm.nih.gov/geo/series/GSE12nnn/GSE12345";
    const page = (...names: string[]): string =>
        names.map((name) => `<a href="${name}">${name}</a>`).join("") + '<a href="/geo/">Parent</a><a href="?C=N">N</a>';

    beforeEach(() => {
        serve(`${base}/soft/`, page("GSE12345_family.soft.gz"));
        serve(`${base}/matrix/`, page("a_series_matrix.txt.gz", "b_series_matrix.txt.gz", "%2e%2e%2fx"));
        routes.set(`${base}/suppl/`, (_req, res) => res.writeHead(403).end());
        serve(`${base}/soft/GSE12345_family.soft.gz`, "soft");
        serve(`${base}/matrix/a_series_matrix.txt.gz`, "a");
        serve(`${base}/matrix/b_series_matrix.txt.gz`, "b");
    });

    test("gives each processed file with its accession, and names a file that cannot land", async () => {
        const { ask, result } = await run({ kind: "geo", accession: "gse12345" });
        expect(ask).toBeUndefined();
        expect(result._unsafeUnwrap().downloads).toMatchObject([
            { source: "GSE12345", status: "downloaded", path: "/project/s1/downloads/GSE12345", files: 3, notes: [expect.stringContaining("../x")] },
        ]);
        expect(await tree()).toEqual(["GSE12345/GSE12345_family.soft.gz", "GSE12345/a_series_matrix.txt.gz", "GSE12345/b_series_matrix.txt.gz"]);
        expect(events[0]).toMatchObject({ files: [{ source: { kind: "geo", accession: "GSE12345" } }, {}, {}] });
    });

    test("one failed file leaves no file of the Series", async () => {
        routes.set(`${base}/matrix/b_series_matrix.txt.gz`, (_req, res) => res.writeHead(500).end());
        const { result } = await run({ kind: "geo", accession: "GSE12345" });
        expect(result._unsafeUnwrapErr().error).toContain("b_series_matrix.txt.gz");
        expect(await readdir(folder)).toEqual([]);
    });

    test("a large Series asks with its size before a transfer, and no standing grant covers it", async () => {
        routes.set(`${base}/soft/GSE12345_family.soft.gz`, (_req, res) => {
            res.writeHead(200, { "content-length": String(40 * 1024 ** 3) });
            res.write("x");
        });
        const tool = toolWith();
        const first = await tool.approval?.({ source: { kind: "geo", accession: "GSE12345" }, reason: REASON }, contextOf().ctx);
        const second = await tool.approval?.({ source: { kind: "geo", accession: "GSE12345" }, reason: REASON }, contextOf().ctx);
        expect(first?.title).toContain("40");
        expect(first?.grantKey).not.toBe(second?.grantKey);
        expect(await readdir(folder)).toEqual([]);
    });

    test("a Series with no file fails with a clear reason", async () => {
        const { result } = await run({ kind: "geo", accession: "GSE999" });
        expect(result._unsafeUnwrapErr().error).toContain("GSE999 publishes no processed file");
    });
});

describe("a GitHub repository", () => {
    const api = "api.github.com/repos/acme/tools";
    const files: Record<string, string> = {
        ".claude/skills/qc/SKILL.md": "# QC",
        ".claude/skills/qc/.env": "SECRET",
        "rnaseq/de.R": "library(DESeq2)",
    };

    function serveRepository(commit = COMMIT, links: string[] = []): void {
        serve(`${api}/commits/main`, commit);
        const tree_ = [
            ...Object.entries(files).map(([path, text]) => ({ path, mode: "100644", type: "blob", size: text.length })),
            ...links.map((path) => ({ path, mode: "120000", type: "blob", size: 1 })),
        ];
        serve(`${api}/git/trees/${commit}?recursive=1`, JSON.stringify({ truncated: false, tree: tree_ }));
        routes.set(`${api}/tarball/${commit}`, (_req, res) => res.writeHead(302, { location: "https://codeload.github.com/t" }).end());
        serve("codeload.github.com/t", gzipSync(tarOf(Object.fromEntries(Object.entries(files).map(([path, text]) => [`acme-tools-0a1b/${path}`, text])))));
    }

    test("copies one directory at the commit, and the credential stays with the API", async () => {
        serveRepository();
        const { ask, result } = await run({ kind: "github", repository: "acme/tools", ref: "main", directory: "rnaseq" });
        expect(ask).toMatchObject({ command: `copy github.com/acme/tools@${COMMIT} rnaseq`, grantKey: "download:github.com/acme/tools", grantScope: "user" });
        expect(result._unsafeUnwrap().downloads[0]).toMatchObject({ path: `/project/s1/downloads/github.com/acme/tools@${COMMIT}/rnaseq`, files: 1 });
        expect(await tree()).toEqual([`github.com/acme/tools@${COMMIT}/rnaseq/de.R`]);
        expect(events[0]).toMatchObject({
            files: [{ source: { kind: "repository", host: "github.com", repository: "acme/tools", commit: COMMIT, path: "rnaseq/de.R" } }],
        });
        expect(requests.find((request) => request.key === `${api}/tarball/${COMMIT}`)?.authorization).toBe("Bearer secret");
        expect(requests.find((request) => request.key === "codeload.github.com/t")?.authorization).toBeUndefined();
    });

    test("a hidden directory that the caller names lands with no leading dot, and a hidden file in it does not land", async () => {
        serveRepository();
        const item = await itemOf({ kind: "github", repository: "acme/tools", ref: "main", directory: ".claude/skills/qc" });
        expect(await tree()).toEqual([`github.com/acme/tools@${COMMIT}/claude/skills/qc/SKILL.md`]);
        expect(item.notes).toEqual(["1 hidden file was not written"]);
    });

    test("the call copies the commit that the ask showed", async () => {
        serveRepository();
        const other = COMMIT.replace("0a", "ff");
        const { result } = await run({ kind: "github", repository: "acme/tools", ref: "main", directory: "rnaseq" }, toolWith(), () => serveRepository(other));
        expect(result._unsafeUnwrap().downloads[0]?.path).toContain(COMMIT);
    });

    test("a symbolic link in the selection is refused by its name", async () => {
        serveRepository(COMMIT, ["rnaseq/link"]);
        const { ask, result } = await run({ kind: "github", repository: "acme/tools", ref: "main", directory: "rnaseq" });
        expect(ask).toBeUndefined();
        expect(result._unsafeUnwrapErr().error).toContain("symlink rnaseq/link");
    });

    test("a repository that GitHub does not show is absent or private", async () => {
        const { result } = await run({ kind: "github", repository: "acme/none" });
        expect(result._unsafeUnwrapErr().error).toContain("absent or private");
    });

    test("a repository that did not resolve for the ask is not copied with no question", async () => {
        const tool = toolWith();
        const { ctx } = contextOf();
        const source: Source = { kind: "github", repository: "acme/tools", ref: "main" };
        expect(await tool.approval?.({ source, reason: REASON }, ctx)).toBeUndefined();
        serveRepository();

        expect((await tool.execute({ source, reason: REASON }, ctx))._unsafeUnwrapErr().error).toContain("needs the approval of the user");
        expect(await tree()).toEqual([]);
    });

    test("a file that is larger in the archive than in the tree obeys the limit of the host", async () => {
        serveRepository();
        serve("codeload.github.com/t", gzipSync(tarOf({ "acme-tools-0a1b/rnaseq/de.R": "x".repeat(200) })));
        const tool = toolWith({ options: { port: portWith({}, { maxFileBytes: 100 }) } });
        const { result } = await run({ kind: "github", repository: "acme/tools", ref: "main", directory: "rnaseq" }, tool);
        expect(result._unsafeUnwrapErr().error).toContain("the file is over the limit of one file, 100 B");
        expect(await tree()).toEqual([]);
    });

    test("a file over the limit of one file of the host fails before the transfer", async () => {
        serveRepository();
        const tool = toolWith({ options: { port: portWith({}, { maxFileBytes: 10 }) } });
        const { result } = await run({ kind: "github", repository: "acme/tools", ref: "main", directory: "rnaseq" }, tool);
        expect(result._unsafeUnwrapErr().error).toContain("rnaseq/de.R: the file is over the limit of one file, 10 B");
        expect(requests.some((request) => request.key.includes("/tarball/"))).toBe(false);
    });
});

describe("a curated dataset", () => {
    const datasets: CuratedDataset[] = [
        {
            name: "hallmark-human",
            version: "2024.1",
            title: "MSigDB hallmark gene sets",
            license: "CC-BY-4.0",
            files: [{ path: "h.gmt", url: "https://data.example.org/h.gmt", contents: "One gene set for each line." }],
        },
        { name: "string-human", version: "12.0", title: "STRING interactions", license: "CC-BY-4.0", files: [] },
    ];

    test("lands under its name with no ask, and gives the contents of each file", async () => {
        serve("data.example.org/h.gmt", "HALLMARK_X\tna\tTP53\n");
        const { ask, result } = await run({ kind: "dataset", name: "hallmark-human" }, toolWith({ datasets }));
        expect(ask).toBeUndefined();
        expect(result._unsafeUnwrap().downloads[0]).toMatchObject({
            path: "/project/s1/downloads/hallmark-human",
            notes: ["license: CC-BY-4.0", "h.gmt: One gene set for each line."],
        });
    });

    test("a word gives the title of each dataset that matches it, and still names each other dataset", async () => {
        const { result } = await run({ kind: "dataset", name: "hallmark" }, toolWith({ datasets }));
        const { error } = result._unsafeUnwrapErr();
        expect(error).toContain("hallmark-human (MSigDB hallmark gene sets)");
        expect(error).toContain("The other datasets: string-human");
    });
});

test("a call with two files reports each one with its place, under one id", async () => {
    serve("ftp.ensembl.org/a.txt", "a");
    serve("ftp.ensembl.org/b.txt", "bb");
    const { ctx, emitted } = contextOf();
    (await toolWith().execute({ source: urls("https://ftp.ensembl.org/a.txt", "https://ftp.ensembl.org/b.txt"), reason: REASON }, ctx))._unsafeUnwrap();
    const text = JSON.stringify(emitted);
    expect(text).toContain("a.txt: 0 B of 1 B, file 1 of 2");
    expect(text).toContain("b.txt: 0 B of 2 B, file 2 of 2");
    const lines = z.array(z.object({ data: z.object({ id: z.string() }) })).parse(emitted);
    expect(new Set(lines.map((line) => line.data.id)).size).toBe(1);
});

test("a file that comes to the target during the call stays as it is", async () => {
    serve("ftp.ensembl.org/a.txt", "download");
    const target = join(folder, "ftp.ensembl.org/a.txt");
    // The person writes the file after the check of the target and before the publish of the download.
    let checked = false;
    const publish: PublishFile = async (from, to) => {
        if (!checked) await writeFile(to, "mine");
        checked = true;
        return publishFile(from, to);
    };
    const item = await itemOf(urls("https://ftp.ensembl.org/a.txt"), toolWith({ publish }));
    expect(item.status).toBe("failed");
    expect(item.error).toContain("never replaces a file");
    expect(await readFile(target, "utf8")).toBe("mine");
});

// Only Linux gives a path through an open folder.
test.if(process.platform === "linux")("a download lands in the folder of its check, also when another folder takes the place", async () => {
    serve("ftp.ensembl.org/a.txt", "download");
    const [target, other] = [join(folder, "ftp.ensembl.org"), await mkdtemp(join(tmpdir(), "other-"))];
    onTestFinished(() => rm(other, { recursive: true, force: true }));
    const publish: PublishFile = async (from, to) => {
        await rename(target, join(folder, "before"));
        await symlink(other, target);
        return publishFile(from, to);
    };
    await itemOf(urls("https://ftp.ensembl.org/a.txt"), toolWith({ publish }));
    expect(await readdir(other)).toEqual([]);
    expect(await readFile(join(folder, "before", "a.txt"), "utf8")).toBe("download");
});

test("on a disk with no links, a file moves to its target in one step, and never over another file", async () => {
    const noLink = (): Promise<never> => Promise.reject(Object.assign(new Error("no links"), { code: "ENOTSUP" }));
    const [from, to] = [join(folder, "from"), join(folder, "to")];
    await writeFile(from, "download");
    const { ino } = await stat(from);

    await publishFile(from, to, noLink);

    // The same inode shows that no reader sees a file with a part of the bytes.
    expect((await stat(to)).ino).toBe(ino);
    expect(await readdir(folder)).toEqual(["to"]);
    await writeFile(from, "another");
    const refused: unknown = await publishFile(from, to, noLink).catch((cause: unknown) => cause);
    expect(refused).toMatchObject({ code: "EEXIST" });
    expect(await readFile(to, "utf8")).toBe("download");
});

test("the cleanup removes only an old partial folder of the tool", async () => {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const [mine, stale] = [join(folder, ".download-notes"), join(folder, `.download-${randomUUID()}`)];
    for (const dir of [mine, stale]) {
        await mkdir(dir);
        await writeFile(join(dir, "x"), "x");
        await utimes(dir, old, old);
    }
    serve("ftp.ensembl.org/a.txt", "a");
    await itemOf(urls("https://ftp.ensembl.org/a.txt"));
    expect((await readdir(folder)).sort()).toEqual([".download-notes", "ftp.ensembl.org"]);
});

describe("the provenance log", () => {
    const ANALYSIS = "aaaaaaaa-0000-4000-8000-000000000001";
    const RUN = "11111111-0000-4000-8000-000000000001";
    const x = "https://ftp.ensembl.org/pub/x.fa.gz";
    const y = "https://ftp.ensembl.org/pub/y.fa.gz";
    const chat = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: "t-1" } });
    const step = { ...chat, runFrame: { runId: RUN, stepId: "qc" } };
    const call = { callId: "c1", model: "test-model", atMs: 7 };
    const inChat = { analysisId: ANALYSIS, threadId: "t-1", turnId: "turn-1", runId: null, userId: chat.identity.user, ...call };
    const inStep = { analysisId: ANALYSIS, runId: RUN, stepId: "qc", ...call };

    beforeEach(() => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        serve("ftp.ensembl.org/pub/y.fa.gz", "TT");
    });
    afterEach(async () => {
        await pool.query("DROP TRIGGER IF EXISTS refuse_source ON cortex_downloads");
        await pool.query("DELETE FROM cortex_prov_events");
    });

    async function download(source: Source, session: ToolContext["session"] = chat, over: Partial<DownloadToolDeps> = {}): Promise<readonly DownloadedItem[]> {
        const tool = toolWith({ provRecorder: keepingRecorder(pool), ...over });
        const ctx: ToolContext = { ...makeToolContext().ctx, invocationId: "c1", session, turn: { turnId: "turn-1", atMs: 7 } };
        return (await tool.execute(tool.inputSchema.parse({ source, reason: REASON }), ctx))._unsafeUnwrap().downloads;
    }

    function placed(name: string, size: number, url: string) {
        const source: DownloadSource = { kind: "url", url };
        return fileOf({ path: `/project/${ROOT}/downloads/ftp.ensembl.org/pub/${name}` }, { kind: "downloaded", version: "1", size, source });
    }

    async function sourceRows(): Promise<number> {
        return (await pool.query("SELECT 1 FROM cortex_downloads")).rows.length;
    }

    /** The ledger refuses each row, as a fault of the server does. */
    async function refuseSources(): Promise<void> {
        await pool.query("CREATE OR REPLACE FUNCTION refuse_source() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no source'; END $$");
        await pool.query("CREATE TRIGGER refuse_source BEFORE INSERT ON cortex_downloads FOR EACH ROW EXECUTE FUNCTION refuse_source()");
    }

    /** The name of the gap of the call, from the name of a fact of the same call. */
    function gapOf(fact: ProvFact): ReturnType<typeof asKept>[number] {
        const [kept] = asKept([fact]);
        return { eventId: `${kept?.eventId.split("/download:")[0] ?? ""}/interrupted`, gap: "interrupted", delta: null };
    }

    test("has one entry for each request, with the person, the model, and the source of each file", async () => {
        const items = await download(urls(x, y));

        expect(items.map(({ status }) => status)).toEqual(["downloaded", "downloaded"]);
        const expected: ProvFact[] = [
            { type: "files_downloaded", ...inChat, request: 0, files: [placed("x.fa.gz", 4, x)] },
            { type: "files_downloaded", ...inChat, request: 1, files: [placed("y.fa.gz", 2, y)] },
        ];
        expect(await keptFacts(pool, ANALYSIS)).toEqual(asKept(expected));
    });

    test("has an entry for each request that places the same version of one file", async () => {
        const onePlace: ProjectDownloads["filesComplete"] = (_session, _folder, files) => {
            hosted.set("downloads/one.fa.gz", Buffer.alloc(4));
            return okAsync(files.map((): CompletedPlace => ({ kind: "placed", indexRootId: ROOT, path: "downloads/one.fa.gz", version: "1" })));
        };
        serve("ftp.ensembl.org/pub/y.fa.gz", "ACGT");

        await download(urls(x, y), chat, { options: { port: portWith({ filesComplete: onePlace }) } });

        const kept = await keptFacts(pool, ANALYSIS);
        expect(new Set(kept.map(({ eventId }) => eventId)).size).toBe(2);
        expect([x, y].map((url) => JSON.stringify(kept.map(({ delta }) => delta)).includes(url))).toEqual([true, true]);
    });

    test.each([
        ["one of two files", ["b.txt"], 1],
        ["none of them", ["a.csv", "b.txt"], 0],
    ])("has each placed file when the host gives a key for %s", async (_name, without, rows) => {
        const url = "https://ftp.ensembl.org/pub/set.tgz";
        serve("ftp.ensembl.org/pub/set.tgz", gzipSync(tarOf({ "a.csv": "a,b\n", "b.txt": "bb" })));
        for (const name of without) keyless.add(`downloads/ftp.ensembl.org/pub/set/${name}`);

        const [item] = await download({ kind: "urls", urls: [url], extract: true });

        expect(item).toMatchObject({ status: "downloaded", files: 2 });
        expect(await sourceRows()).toBe(rows);
        const files = [placed("set/a.csv", 4, url), placed("set/b.txt", 2, url)];
        expect(await keptFacts(pool, ANALYSIS)).toEqual(asKept([{ type: "files_downloaded", ...inChat, request: 0, files }]));
    });

    test("has more than one entry for a large archive, thus one entry never holds the process for long", async () => {
        const names = Array.from({ length: 1_001 }, (_, index) => `set/f${String(index)}.txt`);
        serve("ftp.ensembl.org/pub/set.tgz", gzipSync(tarOf(Object.fromEntries(names.map((name) => [name.slice("set/".length), "x"])))));

        await download({ kind: "urls", urls: ["https://ftp.ensembl.org/pub/set.tgz"], extract: true });

        const texts = (await keptFacts(pool, ANALYSIS)).map(({ delta }) => JSON.stringify(delta));
        const inEach = texts.map((text) => names.filter((name) => text.includes(name)));
        expect(inEach.map((some) => some.length)).toEqual([1_000, 1]);
        expect(new Set(inEach.flat())).toEqual(new Set(names));
        // The archive has more than 1,000 files, and a machine with other work can take longer than the 5 s of the runner.
    }, 30_000);

    test("has the scope of the run and the step for a download in a step", async () => {
        await download(urls(x), step);

        const expected: ProvFact = { type: "files_downloaded", ...inStep, request: 0, files: [placed("x.fa.gz", 4, x)] };
        expect(await keptFacts(pool, ANALYSIS)).toEqual(asKept([expected]));
    });

    test.each([
        ["a chat", chat, inChat],
        ["a step", step, inStep],
    ])("has a gap and no entry in %s when the ledger refuses the source", async (_name, session, by) => {
        await refuseSources();

        const [item] = await download(urls(x), session);

        expect(item).toMatchObject({ status: "failed" });
        expect(await sourceRows()).toBe(0);
        const fact: ProvFact = { type: "files_downloaded", ...by, request: 0, files: [placed("x.fa.gz", 4, x)] };
        expect(await keptFacts(pool, ANALYSIS)).toEqual([gapOf(fact)]);
    });

    test("has a gap when the host cannot give the keys of the placed files", async () => {
        const fileKeysOf: HostFiles["fileKeysOf"] = () => errAsync({ type: "read_failed", op: "test.keys", cause: new Error("the host is away") });
        const readAccess = createReadAccess({ files: { ...hostFiles, fileKeysOf }, resolveProjectView });

        const [item] = await download(urls(x), chat, { readAccess });

        expect(item).toMatchObject({ status: "failed" });
        const fact: ProvFact = { type: "files_downloaded", ...inChat, request: 0, files: [placed("x.fa.gz", 4, x)] };
        expect(await keptFacts(pool, ANALYSIS)).toEqual([gapOf(fact)]);
    });

    const twoFiles: Source = { kind: "urls", urls: ["https://ftp.ensembl.org/pub/set.tgz"], extract: true };
    const serveTwoFiles = (): void => serve("ftp.ensembl.org/pub/set.tgz", gzipSync(tarOf({ "a.csv": "a", "b.txt": "b" })));
    /** The first file of a download lands, and then another file takes the place of the second one. `atSecond` gets the path of the second one. */
    function publishOne(atSecond: (from: string) => Promise<void> = () => Promise.resolve()): typeof publishFile {
        let moves = 0;
        return async (from, to) => {
            moves += 1;
            if (moves === 1) return publishFile(from, to);
            await atSecond(from);
            throw Object.assign(new Error("another file came"), { code: "EEXIST" });
        };
    }

    test("has a gap when a file came into the folder and the move of the next one fails", async () => {
        serveTwoFiles();

        const [item] = await download(twoFiles, chat, { publish: publishOne() });

        expect(item).toMatchObject({ status: "failed" });
        expect(await tree()).toHaveLength(1);
        expect(await keptFacts(pool, ANALYSIS)).toMatchObject([{ gap: "interrupted" }]);
    });

    test("has the gap also when nothing can remove the partial folder", async () => {
        serveTwoFiles();
        let locked = "";
        const publish = publishOne(async (from) => {
            locked = dirname(from);
            await chmod(locked, 0o500);
        });

        try {
            await expect(download(twoFiles, chat, { publish })).rejects.toMatchObject({ syscall: "rm" });
        } finally {
            await chmod(locked, 0o700);
        }

        expect(await keptFacts(pool, ANALYSIS)).toMatchObject([{ gap: "interrupted" }]);
    });

    test("removes the partial folder also when the log does not keep the gap", async () => {
        serveTwoFiles();
        const record = (): ReturnType<ReturnType<typeof keepingRecorder>["record"]> =>
            errAsync({ type: "mutation_failed", op: "test.record", cause: new Error("no gap") });

        await expect(download(twoFiles, chat, { publish: publishOne(), provRecorder: { ...keepingRecorder(pool), record } })).rejects.toThrow(
            "mutation_failed",
        );

        expect((await readdir(folder)).filter((name) => name.startsWith(".download-"))).toEqual([]);
    });

    test("has nothing of a download that can make no folder for its first file", async () => {
        const locked = join(folder, "ftp.ensembl.org");
        await mkdir(locked);
        await chmod(locked, 0o500);

        const [item] = await download(urls(x));

        expect(item).toMatchObject({ status: "failed" });
        expect(await keptFacts(pool, ANALYSIS)).toEqual([]);
    });

    test.each([
        ["first", "second", { "a.csv": "a", "b.txt": "another file" }],
        ["second", "first", { "a.csv": "another file", "b.txt": "b" }],
    ])("has a gap when an earlier run moved the %s file and the %s one has a conflict", async (_moved, _other, files) => {
        serveTwoFiles();
        const set = join(folder, "ftp.ensembl.org/pub/set");
        await mkdir(set, { recursive: true });
        for (const [name, content] of Object.entries(files)) await writeFile(join(set, name), content);

        const [item] = await download(twoFiles);

        expect(item).toMatchObject({ status: "failed" });
        expect(await keptFacts(pool, ANALYSIS)).toMatchObject([{ gap: "interrupted" }]);
    });

    test.each([
        ["an error of the disk at the first file and the second one from an earlier run", { "a.csv": "x", "b.txt": "b" }, "a.csv", "EACCES", 1],
        ["an error of the disk at the second file and the first one from an earlier run", { "a.csv": "a", "b.txt": "x" }, "b.txt", "EACCES", 1],
        ["an error of the disk at the first file and no second one", { "a.csv": "a" }, "a.csv", "EACCES", 1],
        ["an error of the disk at the second file and no first one", { "b.txt": "b" }, "b.txt", "EACCES", 1],
        ["an error of the disk and then a conflict", { "a.csv": "a", "b.txt": "another file" }, "a.csv", "EACCES", 1],
        ["a conflict and then an error of the disk", { "a.csv": "another file", "b.txt": "b" }, "b.txt", "EACCES", 1],
        ["two conflicts", { "a.csv": "another file", "b.txt": "another file" }, undefined, "another file at ftp.ensembl.org/pub/set/a.csv", 0],
    ])("gives the first failure, and has a gap when a file from an earlier run can be in the project: %s", async (_name, files, unreadable, error, gaps) => {
        serveTwoFiles();
        const set = join(folder, "ftp.ensembl.org/pub/set");
        await mkdir(set, { recursive: true });
        for (const [name, content] of Object.entries(files)) await writeFile(join(set, name), content);
        if (unreadable !== undefined) await chmod(join(set, unreadable), 0o000);

        const [item] = await download(twoFiles);

        expect(item?.status).toBe("failed");
        expect(item?.error).toContain(error);
        expect((await keptFacts(pool, ANALYSIS)).map(({ gap }) => gap)).toEqual(Array.from({ length: gaps }, () => "interrupted"));
    });

    test("has a gap when nobody can look into the download folder, because a file of an earlier run can be in it", async () => {
        const closed = join(folder, "closed");
        const hostPath = join(closed, "downloads");
        await mkdir(hostPath, { recursive: true });
        const hasBytes = async (): Promise<boolean> => {
            const [partial] = await readdir(hostPath);
            return partial !== undefined && (await stat(join(hostPath, partial, "file")).catch(() => null))?.size === 2;
        };
        // The folder closes while the bytes arrive, thus the transfer ends and the look at the folder fails.
        routes.set("ftp.ensembl.org/pub/x.fa.gz", (_req, res) => {
            res.writeHead(200, { "content-length": "4" }).write("AC");
            void (async () => {
                while (!(await hasBytes())) await sleep(1);
                await chmod(closed, 0o000);
                res.end("GT");
            })();
        });
        const port = portWith({ folderOf: () => okAsync({ hostPath }) });

        await expect(download(urls(x), chat, { options: { port } })).rejects.toThrow("EACCES");
        await chmod(closed, 0o700);

        expect(await keptFacts(pool, ANALYSIS)).toMatchObject([{ gap: "interrupted" }]);
    });

    test("has the gap of a file with no answer before the entry of the other one, thus a stop between them loses nothing", async () => {
        serveTwoFiles();
        const port = portWith();
        const filesComplete: ProjectDownloads["filesComplete"] = (...args) => port.filesComplete(...args).map((places) => places.slice(0, 1));
        const recorder = keepingRecorder(pool);
        const before: unknown[] = [];
        const recordIn: typeof recorder.recordIn = (client, facts) =>
            ResultAsync.fromSafePromise(keptFacts(pool, ANALYSIS))
                .map((kept) => before.push(...kept.map(({ gap }) => gap)))
                .andThen(() => recorder.recordIn(client, facts));

        await download(twoFiles, chat, { options: { port: { ...port, filesComplete } }, provRecorder: { ...recorder, recordIn } });

        expect(before).toEqual(["interrupted"]);
    });

    test("has a gap when the host gives no answer for the files in the folder", async () => {
        const filesComplete: ProjectDownloads["filesComplete"] = () => errAsync({ reason: "the project cannot show them now", suspend: false });

        const [item] = await download(urls(x), chat, { options: { port: portWith({ filesComplete }) } });

        expect(item).toMatchObject({ status: "failed" });
        expect(await keptFacts(pool, ANALYSIS)).toMatchObject([{ gap: "interrupted" }]);
    });

    test.each([
        ["one of its files", 1, ["interrupted", null]],
        ["none of its files", 0, ["interrupted"]],
    ])("has a gap when the host gives a place for %s and says nothing of the others", async (_name, answers, gaps) => {
        serveTwoFiles();
        const port = portWith();
        const filesComplete: ProjectDownloads["filesComplete"] = (...args) => port.filesComplete(...args).map((places) => places.slice(0, answers));

        await download(twoFiles, chat, { options: { port: { ...port, filesComplete } } });

        expect(new Set((await keptFacts(pool, ANALYSIS)).map(({ gap }) => gap))).toEqual(new Set(gaps));
    });

    test("a call with no turn gives the project no file, because the log could not name it", async () => {
        const tool = toolWith({ provRecorder: keepingRecorder(pool) });

        await expect(tool.execute(tool.inputSchema.parse({ source: urls(x), reason: REASON }), { ...makeToolContext().ctx, session: chat })).rejects.toThrow(
            "needs the turn of its loop",
        );

        expect(await tree()).toEqual([]);
    });

    test("has nothing of a download that stops before its first move", async () => {
        await mkdir(join(folder, "ftp.ensembl.org/pub"), { recursive: true });
        await writeFile(join(folder, "ftp.ensembl.org/pub/x.fa.gz"), "another file");

        const [item] = await download(urls(x));

        expect(item).toMatchObject({ status: "failed" });
        expect(await keptFacts(pool, ANALYSIS)).toEqual([]);
    });

    test("keeps no source without its entry", async () => {
        const recorder = keepingRecorder(pool);
        const recordIn = (): ReturnType<typeof recorder.recordIn> => errAsync({ type: "mutation_failed", op: "test.recordIn", cause: new Error("no entry") });

        const [item] = await download(urls(x), chat, { provRecorder: { ...recorder, recordIn } });

        expect(item).toMatchObject({ status: "failed" });
        expect(await sourceRows()).toBe(0);
        expect(await keptFacts(pool, ANALYSIS)).toMatchObject([{ gap: "interrupted" }]);
    });

    test("has nothing of a download that the project did not take", async () => {
        const filesComplete: ProjectDownloads["filesComplete"] = (_session, _folder, files) =>
            okAsync(files.map((): CompletedPlace => ({ kind: "failed", reason: "no room" })));

        const [item] = await download(urls(x), chat, { options: { port: portWith({ filesComplete }) } });

        expect(item).toMatchObject({ status: "failed" });
        expect(await keptFacts(pool, ANALYSIS)).toEqual([]);
    });
});
