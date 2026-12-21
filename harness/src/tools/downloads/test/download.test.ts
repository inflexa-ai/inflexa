import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { errAsync, okAsync, type Result } from "neverthrow";
import type { Pool } from "pg";
import { z } from "zod";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import type { CuratedDataset } from "../../../downloads/datasets.js";
import type { CompletedFile, CompletedPlace, ProjectDownloads } from "../../../downloads/port.js";
import type { NetworkOpts, ResolvedAddress } from "../../../downloads/request.js";
import type { SessionProvenanceEvent } from "../../../provenance/seam.js";
import { clearIndexRootFileHashes, writeIndexRootFiles } from "../../../state/index-root-files.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import type { AskRequest } from "../../approval/contract.js";
import type { Tool, ToolContext, ToolError } from "../../define-tool.js";
import { createDownloadTool, type DownloadedItem, type DownloadOutput, type DownloadToolDeps } from "../download.js";

type Route = (req: IncomingMessage, res: ServerResponse) => void;
type Source = Parameters<ReturnType<typeof createDownloadTool>["execute"]>[0]["source"];

const ROOT = "s1";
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
let completed: CompletedFile[] = [];
let calls = 0;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("download_tool"));
    server = createServer((req, res) => {
        const key = `${String(req.headers["x-host"])}${req.url ?? ""}`;
        requests.push({ key, range: req.headers.range, authorization: req.headers.authorization });
        const route = routes.get(key);
        if (route === undefined) res.writeHead(404).end();
        else route(req, res);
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
    await pool.query("DELETE FROM cortex_index_root_files");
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

/** A host that stages each file under the entry `downloads` of one index root, as a real one does. */
function portWith(over: Partial<ProjectDownloads> = {}, limits: { maxFileBytes?: number; maxCallBytes?: number } = {}): ProjectDownloads {
    return {
        folderOf: () => okAsync({ hostPath: folder, ...limits }),
        filesComplete: (_session, files) => {
            completed.push(...files);
            const staged = files.map((file) => ({ path: `downloads/${file.path}`, versionTag: "v1", sizeBytes: file.sizeBytes, sha256: file.sha256 }));
            return writeIndexRootFiles(pool, ROOT, staged)
                .map(() => staged.map(({ path }): CompletedPlace => ({ kind: "placed", indexRootId: ROOT, path })))
                .mapErr((cause) => ({ reason: cause.type, suspend: false }));
        },
        ...over,
    };
}

function toolWith(over: Partial<DownloadToolDeps> = {}): ReturnType<typeof createDownloadTool> {
    return createDownloadTool({
        options: { port: portWith() },
        pool,
        resolveProjectView: () =>
            Promise.resolve({ project: { indexRoots: [{ indexRootId: ROOT, name: "Local files", root: { hostPath: "/x" } }] }, siblings: [] }),
        githubToken: () => Promise.resolve("secret"),
        provenance: { emitSessionEvent: (event) => events.push(event) },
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
async function run(source: Source, tool: Tool<{ source: Source }, DownloadOutput> = toolWith(), beforeBody?: () => void): Promise<Ran> {
    const { ctx } = contextOf();
    const ask = await tool.approval?.({ source }, ctx);
    beforeBody?.();
    return { ask, result: await tool.execute({ source }, ctx) };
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

    test("lands at its host and path, and the host, the ledger, and the lineage get its hash and its source", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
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
                        hash: `sha256:${sha256("ACGT")}`,
                        size: 4,
                        source: { kind: "url", url },
                    },
                ],
            },
        ]);
    });

    test("a download of a step names its step, and a download of a chat names none", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        serve("ftp.ensembl.org/pub/y.fa.gz", "ACGT");
        const tool = toolWith();
        await itemOf(urls(url), tool);
        const { ctx } = contextOf();
        const session = { ...ctx.session, runFrame: { runId: "r1", stepId: "s1" } };

        (await tool.execute({ source: urls("https://ftp.ensembl.org/pub/y.fa.gz") }, { ...ctx, session }))._unsafeUnwrap();

        expect(events.map((event) => (event.type === "download" ? event.step : "another event"))).toEqual([undefined, { runId: "r1", stepId: "s1" }]);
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

    test("a file whose staged bytes changed is not given as the download", async () => {
        serve("ftp.ensembl.org/pub/x.fa.gz", "ACGT");
        await itemOf(urls(url));
        (await clearIndexRootFileHashes(pool, ROOT, ["downloads/ftp.ensembl.org/pub/x.fa.gz"]))._unsafeUnwrap();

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
});

describe("the transfer", () => {
    const url = "https://ftp.ensembl.org/big.bin";
    const body = Buffer.from("0123456789".repeat(1000));

    /** A server that closes the connection after half of the file, one time. */
    function serveBroken(validator: string, second: Route): void {
        let first = true;
        routes.set("ftp.ensembl.org/big.bin", (req, res) => {
            if (!first) return second(req, res);
            first = false;
            res.writeHead(200, { "content-length": String(body.length), etag: validator });
            res.write(body.subarray(0, 5000), () => res.destroy());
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
        await mkdir(join(folder, ".download-old"));
        await mkdir(join(folder, ".download-new"));
        const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
        await utimes(join(folder, ".download-old"), old, old);
        await itemOf(urls(url));
        expect((await readdir(folder)).sort()).toEqual([".download-new", "ftp.ensembl.org"]);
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
        const first = await tool.approval?.({ source: { kind: "geo", accession: "GSE12345" } }, contextOf().ctx);
        const second = await tool.approval?.({ source: { kind: "geo", accession: "GSE12345" } }, contextOf().ctx);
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
    await toolWith().execute({ source: urls("https://ftp.ensembl.org/a.txt", "https://ftp.ensembl.org/b.txt") }, ctx);
    const text = JSON.stringify(emitted);
    expect(text).toContain("a.txt: 0 B of 1 B, file 1 of 2");
    expect(text).toContain("b.txt: 0 B of 2 B, file 2 of 2");
    const lines = z.array(z.object({ data: z.object({ id: z.string() }) })).parse(emitted);
    expect(new Set(lines.map((line) => line.data.id)).size).toBe(1);
});
