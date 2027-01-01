import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { diskVersionOf } from "@inflexa-ai/harness/workspace/confined-open.js";
import type { AskDataReader, DataReaderQuestion } from "@inflexa-ai/harness/workspace/data-reader.js";
import type { ViewSession } from "@inflexa-ai/harness/workspace/project-view.js";
import { Hono } from "hono";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { ApiError } from "../../api/common.ts";
import type { ReaderStartingDetails } from "../../api/reader.ts";
import { insertAnchor } from "../../db/primary_mutation.ts";
import { env, isCi } from "../../lib/env.ts";
import { present } from "../../lib/present.ts";
import { asStr256 } from "../../lib/types.ts";
import { workspaceRootForAnalysisId } from "../../modules/analysis/output.ts";
import { writeMarker } from "../../modules/anchor/marker.ts";
import { askReaderOnDisk } from "../../modules/harness/reader_questions.ts";
import { readerRunArgs, type OnReaderStep, type ReaderFault, type RunningReader } from "../../modules/infra/reader_container.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../test_support/db.ts";
import { errorBody } from "../../test_support/response_body.ts";
import { idleAppDeps, idleBoot } from "../../test_support/server.ts";
import { runStackChild, srcPath } from "../../test_support/stack_child.ts";
import { buildApp } from "../app.ts";
import { createDataReader, DEFAULT_DATA_READER_OPTS, type DataReader, type DataReaderOpts } from "../data_reader.ts";
import type { ServerEnv } from "../http.ts";
import { fsRoutes, openTarget, readRootOf } from "../routes/fs.ts";
import { DEFAULT_READER_ROUTE_OPTS, readerRoutes, type ReaderRouteOpts } from "../routes/reader.ts";

const TOKEN = "a".repeat(64);
const CONTENT = "cell,count\na,1\nb,2\n";

const grantSchema = z.object({ readerUrl: z.string(), grant: z.string(), versionTag: z.string(), expiresAt: z.string() });
const grantedFile = z.object({ path: z.string(), url: z.string(), headers: z.record(z.string(), z.string()), size: z.number() });
const claimsSchema = z.object({
    aud: z.literal("data-reader"),
    iat: z.number(),
    exp: z.number(),
    files: z.tuple([grantedFile]).rest(grantedFile),
});
const keysSchema = z.object({ keys: z.array(z.object({ kid: z.string(), kty: z.string(), n: z.string(), e: z.string() })) });

function claimsOf(grant: string): z.infer<typeof claimsSchema> {
    return present(JSON.parseWith(Buffer.from(grant.split(".")[1] ?? "", "base64url").toString(), claimsSchema));
}

/** A stand-in for the container: it checks the grant with the key of the listener, and it answers with the bytes that it read. */
type StandIn = { readonly started: () => number; readonly removed: () => number; end(): void; readonly opts: DataReaderOpts };

let cleanups: (() => unknown)[] = [];

function standIn(over: Partial<DataReaderOpts> = {}): StandIn {
    let started = 0;
    let removed = 0;
    let server: ReturnType<typeof Bun.serve> | null = null;
    const end = (): void => {
        void server?.stop(true);
        server = null;
    };
    cleanups.push(end);
    const start = (storagePort: number): Promise<Result<RunningReader, ReaderFault>> => {
        started += 1;
        const storageOrigin = `http://127.0.0.1:${storagePort}`;
        server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: async (request) => {
                const { grant, read } = z
                    .object({ grant: z.string(), read: z.union([z.string(), z.object({ kind: z.string() })]) })
                    .parse(await request.json());
                if (read === "unsupported") return Response.json({ error: "unsupported" }, { status: 422 });
                const [head = "", claims = "", signature = ""] = grant.split(".");
                const { keys } = keysSchema.parse(await (await fetch(`${storageOrigin}/keys`)).json());
                const kid = JSON.parseWith(Buffer.from(head, "base64url").toString(), z.object({ kid: z.string() }))?.kid;
                const jwk = keys.find((key) => key.kid === kid);
                if (jwk === undefined) return Response.json({ error: "grant_invalid" }, { status: 401 });
                const valid = verify(
                    "RSA-SHA256",
                    Buffer.from(`${head}.${claims}`),
                    createPublicKey({ key: jwk, format: "jwk" }),
                    Buffer.from(signature, "base64url"),
                );
                if (!valid) return Response.json({ error: "grant_invalid" }, { status: 401 });
                const [file, ...others] = claimsOf(grant).files;
                const rangeOf = (one: z.infer<typeof grantedFile>): Promise<Response> =>
                    fetch(one.url, { headers: { ...one.headers, Range: `bytes=2-${one.size - 1}` } });
                const range = await rangeOf(file);
                if (range.status === 404 || range.status === 412) return Response.json({ error: "file_changed" }, { status: 409 });
                expect(range.status).toBe(206);
                expect(range.headers.get("Content-Range")).toBe(`bytes 2-${file.size - 1}/${file.size}`);
                const texts = await Promise.all(others.map(async (one) => [one.path, await (await rangeOf(one)).text()]));
                if (typeof read !== "string") return Response.json({ asked: read, bytes: await range.text(), others: texts.length > 0 ? texts : undefined });
                return new Response(await range.arrayBuffer(), { headers: { "Content-Type": "application/octet-stream", "X-Internal": "1" } });
            },
        });
        return Promise.resolve(ok({ baseUrl: `http://127.0.0.1:${present(server.port)}`, storageOrigin }));
    };
    const remove = (): Promise<void> => {
        removed += 1;
        end();
        return Promise.resolve();
    };
    return { started: () => started, removed: () => removed, end, opts: { ...DEFAULT_DATA_READER_OPTS, start, remove, ...over } };
}

type Client = {
    readonly reader: DataReader;
    grant(body: Record<string, unknown>): Promise<Response>;
    read(grant: string, read?: string): Promise<Response>;
    opened(path: string): Promise<z.infer<typeof grantSchema>>;
};

function client(opts: DataReaderOpts, reader = createDataReader(opts)): Client {
    cleanups.push(() => reader.stop());
    const app = buildApp(idleAppDeps(TOKEN, { reader }));
    const post = async (path: string, body: unknown): Promise<Response> =>
        app.request(path, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const grant = (body: Record<string, unknown>): Promise<Response> => post("/api/v1/reader/grants", body);
    return {
        reader,
        grant,
        read: (token, read = "bytes") => post("/api/v1/reader/read", { grant: token, read }),
        opened: async (path) => {
            const response = await grant({ path });
            const body = await response.text();
            expect({ status: response.status, refusal: response.status === 200 ? "" : body }).toEqual({ status: 200, refusal: "" });
            return present(JSON.parseWith(body, grantSchema));
        },
    };
}

/** The JSON body of an answer of the reader, which an assertion compares whole. */
function jsonOf(response: Response): Promise<unknown> {
    return response.json();
}

/** Wait until `done` holds. The limit of the test ends a wait whose condition never holds. */
async function until(done: () => Promise<boolean>): Promise<void> {
    while (!(await done())) await Promise.sleep(10);
}

let folder = "";
let file = "";

beforeEach(() => {
    freshDb();
    folder = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-reader-")));
    file = join(folder, "study.h5ad");
    writeFileSync(file, CONTENT);
});

afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup();
    cleanups = [];
    rmSync(folder, { recursive: true, force: true });
});

describe("the grant", () => {
    test("a file (scenario: A file)", async () => {
        const app = client(standIn().opts);
        const granted = await app.opened(file);
        const { iat, exp, files } = claimsOf(granted.grant);
        expect(granted.readerUrl).toBe("/api/v1/reader/read");
        expect(exp - iat).toBe(300);
        expect(granted.expiresAt).toBe(new Date(exp * 1000).toISOString());
        expect({ path: files[0].path, size: files[0].size }).toEqual({ path: "study.h5ad", size: CONTENT.length });
        const read = await fsRoutes(idleBoot()).request(`/read?path=${encodeURIComponent(file)}`);
        expect(granted.versionTag).toBe(read.headers.get("ETag") ?? "absent");
        const answer = await app.read(granted.grant);
        expect({ status: answer.status, text: await answer.text() }).toEqual({ status: 200, text: CONTENT.slice(2) });
    });

    test("a name that the contract refuses keeps only its extension", async () => {
        const handle = await open(file);
        const granted = await client(standIn().opts).reader.grant([{ handle, facts: await handle.stat({ bigint: true }), name: "a\\b\n.rds" }]);
        expect(claimsOf(granted._unsafeUnwrap().grant).files[0].path).toBe("a_b_.rds");
    });

    /** The workspace of the analysis `a1`, whose project has one source. */
    async function workspaceOfAnalysis(): Promise<string> {
        const home = join(folder, "home");
        const study = join(folder, "study");
        for (const path of [home, study]) mkdirSync(path);
        (await writeMarker(home, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
        attachTestSource("a1", study, true);
        const workspace = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
        mkdirSync(workspace, { recursive: true });
        return workspace;
    }

    test("a link of an agent out of the project (scenario: A link that leads outside the project)", async () => {
        const workspace = await workspaceOfAnalysis();
        symlinkSync(file, join(workspace, "link.h5ad"));
        const response = await client(standIn().opts).grant({ path: join(workspace, "link.h5ad"), analysisId: "a1" });
        expect(response.status).toBe(403);
        expect(await errorBody(response)).toMatchObject({ error: "forbidden", details: { code: "outside_project" } });
    });

    test("the refusals of a path (scenarios: A path outside of the folder, Another version, A folder)", async () => {
        const app = client(standIn().opts);
        const refusal = async (body: Record<string, unknown>): Promise<unknown> => {
            const response = await app.grant(body);
            return [response.status, (await errorBody(response)).error];
        };
        expect(await refusal({ path: file, within: join(folder, "other") })).toEqual([403, "forbidden"]);
        expect(await refusal({ path: file, within: "" })).toEqual([400, "validation_error"]);
        expect(await refusal({ path: file, versionTag: '"1-2-3"' })).toEqual([409, "conflict"]);
        expect(await refusal({ path: folder })).toEqual([400, "validation_error"]);
        expect(await refusal({ path: "study.h5ad" })).toEqual([400, "validation_error"]);
        expect(await refusal({ path: join(folder, "absent.h5ad") })).toEqual([404, "not_found"]);
        expect(await refusal({ path: file, analysisId: "absent" })).toEqual([404, "not_found"]);
        const same = await app.opened(file);
        expect((await app.grant({ path: file, within: folder, versionTag: same.versionTag })).status).toBe(200);
    });

    const MATRIX_FILES = { "barcodes.tsv.gz": "cells", "genes.tsv": "genes", "matrix.mtx": "%%MatrixMarket" };

    function writeFolder(path: string, files: Readonly<Record<string, string>>): string {
        mkdirSync(path, { recursive: true });
        for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
        return path;
    }

    test("a Zarr store folder grants nested relative paths with root metadata first and detects version changes", async () => {
        const store = join(folder, "study.zarr");
        mkdirSync(join(store, "X", "indptr", "c"), { recursive: true });
        mkdirSync(join(store, "obs", "_index", "c"), { recursive: true });
        writeFileSync(join(store, "zarr.json"), '{"zarr_format":3}');
        writeFileSync(join(store, "X", "indptr", "c", "0"), "indptr");
        writeFileSync(join(store, "obs", "_index", "c", "0"), "cells");

        const app = client(standIn().opts);
        const first = await app.opened(store);
        const { files } = claimsOf(first.grant);
        const texts = await Promise.all(files.map(async (one) => [one.path, await (await fetch(one.url)).text()]));
        expect(texts).toEqual([
            ["zarr.json", '{"zarr_format":3}'],
            ["X/indptr/c/0", "indptr"],
            ["obs/_index/c/0", "cells"],
        ]);

        // Changing a nested chunk produces a version conflict.
        writeFileSync(join(store, "X", "indptr", "c", "0"), "indptr-v2");
        const conflict = await app.grant({ path: store, versionTag: first.versionTag });
        expect({ status: conflict.status, error: (await errorBody(conflict)).error }).toEqual({ status: 409, error: "conflict" });
    });

    test("a Zarr store folder with more than 64 files keeps all of its own handles open and refuses outside symlinks", async () => {
        const workspace = await workspaceOfAnalysis();
        const store = join(workspace, "large.zarr");
        mkdirSync(join(store, "X", "c"), { recursive: true });
        writeFileSync(join(store, ".zgroup"), '{"zarr_format":2}');
        for (let at = 0; at < 70; at += 1) writeFileSync(join(store, "X", "c", String(at)), `chunk-${at}`);

        const app = client(standIn().opts);
        const granted = await app.opened(store);
        const { files } = claimsOf(granted.grant);
        expect(files).toHaveLength(71);
        expect(files[0].path).toBe(".zgroup");
        // Both first and last handles stay open (no self-eviction at 64).
        expect((await fetch(files[0].url)).status).toBe(200);
        expect((await fetch(files[70]?.url ?? "")).status).toBe(200);

        // Replacing a nested member with a symlink outside the project is refused.
        const outside = join(folder, "secret");
        writeFileSync(outside, "secret");
        rmSync(join(store, "X", "c", "0"));
        symlinkSync(outside, join(store, "X", "c", "0"));
        const refused = await app.grant({ path: store, analysisId: "a1", within: store });
        expect({ status: refused.status, error: (await errorBody(refused)).error }).toEqual({ status: 403, error: "forbidden" });
    });

    test("the folder of a 10x matrix gives its three files and no other one (scenario: The folder of a 10x matrix)", async () => {
        const path = writeFolder(join(folder, "matrix"), { ...MATRIX_FILES, "README.md": "secret", "cells.h5ad": "secret" });
        const { files } = claimsOf((await client(standIn().opts).opened(path)).grant);
        const texts = await Promise.all(files.map(async (one) => [one.path, one.size, await (await fetch(one.url)).text()]));
        expect(texts).toEqual([
            ["matrix.mtx", 14, "%%MatrixMarket"],
            ["barcodes.tsv.gz", 5, "cells"],
            ["genes.tsv", 5, "genes"],
        ]);
    });

    test("a change of each file of a 10x matrix is another version (scenario: Another version of a 10x matrix)", async () => {
        const app = client(standIn().opts);
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        for (const name of Object.keys(MATRIX_FILES)) {
            const { versionTag } = await app.opened(path);
            expect((await app.grant({ path, versionTag })).status).toBe(200);
            writeFileSync(join(path, name), "another text");
            const response = await app.grant({ path, versionTag });
            expect({ name, status: response.status, error: (await errorBody(response)).error }).toEqual({ name, status: 409, error: "conflict" });
        }
    });

    test("a matrix that lost a file is another version, and no matrix for a new client (scenario: A 10x matrix that lost a file)", async () => {
        const app = client(standIn().opts);
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        const { versionTag } = await app.opened(path);
        rmSync(join(path, "genes.tsv"));
        expect((await errorBody(await app.grant({ path, versionTag }))).error).toBe("conflict");
        expect((await errorBody(await app.grant({ path }))).error).toBe("validation_error");
    });

    test("a folder with the name of a file does not count as one of the three (scenario: The folder of a 10x matrix)", async () => {
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        mkdirSync(join(path, "features.tsv"));
        const { files } = claimsOf((await client(standIn().opts).opened(path)).grant);
        expect(files.map((one) => one.path)).toEqual(["matrix.mtx", "barcodes.tsv.gz", "genes.tsv"]);
    });

    test("a folder that a link replaces after the first test gives no file of the other folder", async () => {
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        const other = writeFolder(join(folder, "other"), MATRIX_FILES);
        const app = new Hono<ServerEnv>().get("/", async (c) => {
            const root = (await readRootOf(c, path, path))._unsafeUnwrap();
            renameSync(path, join(folder, "moved"));
            symlinkSync(other, path);
            const opened = await openTarget(c, DEFAULT_READER_ROUTE_OPTS, join(path, "matrix.mtx"), { analysisId: undefined, root }, () => c.body(null, 400));
            return opened.match(
                () => c.body("open", 200),
                (refused) => refused,
            );
        });
        expect((await app.request("/")).status).toBe(403);
    });

    test("a folder that is no 10x matrix gives no grant (scenario: A folder)", async () => {
        const app = client(standIn().opts);
        const { "genes.tsv": genes, ...noGenes } = MATRIX_FILES;
        const folders = {
            "no genes": noGenes,
            "two matrices": { ...MATRIX_FILES, "matrix.mtx.gz": "" },
            "two tables of genes": { ...MATRIX_FILES, "features.tsv.gz": genes },
            "names with more in front": Object.fromEntries(Object.entries(MATRIX_FILES).map(([name, text]) => [`GSM1_${name}`, text])),
        };
        for (const [name, files] of Object.entries(folders)) {
            const response = await app.grant({ path: writeFolder(join(folder, name), files) });
            expect({ name, status: response.status, error: (await errorBody(response)).error }).toEqual({ name, status: 400, error: "validation_error" });
        }
    });

    test("each file of a 10x matrix needs its own right (scenario: A file of a 10x matrix that leads outside)", async () => {
        const workspace = await workspaceOfAnalysis();
        const app = client(standIn().opts);
        const outside = join(folder, "secret");
        writeFileSync(outside, "secret");
        for (const name of Object.keys(MATRIX_FILES)) {
            const path = writeFolder(join(workspace, `with ${name}`), MATRIX_FILES);
            expect((await app.grant({ path, analysisId: "a1", within: path })).status).toBe(200);
            rmSync(join(path, name));
            symlinkSync(outside, join(path, name));
            const inProject = await app.grant({ path, analysisId: "a1" });
            expect({ name, status: inProject.status, body: await errorBody(inProject) }).toMatchObject({
                name,
                status: 403,
                body: { error: "forbidden", details: { code: "outside_project" } },
            });
            const inFolder = await app.grant({ path, within: path });
            expect({ name, status: inFolder.status, error: (await errorBody(inFolder)).error }).toEqual({ name, status: 403, error: "forbidden" });
        }
    });

    test("a link of an agent to the folder gives no file that leads outside", async () => {
        const workspace = await workspaceOfAnalysis();
        const app = client(standIn().opts);
        // The person made this link in their own folder, thus the path of the folder itself is good.
        const path = writeFolder(join(folder, "study", "matrix"), MATRIX_FILES);
        const outside = join(folder, "secret");
        writeFileSync(outside, "secret");
        const link = join(workspace, "link");
        symlinkSync(path, link);
        expect((await app.grant({ path: link, analysisId: "a1" })).status).toBe(200);
        rmSync(join(path, "genes.tsv"));
        symlinkSync(outside, join(path, "genes.tsv"));
        expect((await app.grant({ path, analysisId: "a1" })).status).toBe(200);

        for (const asked of [join(link, "genes.tsv"), link]) {
            const response = await app.grant({ path: asked, analysisId: "a1" });
            expect({ asked, status: response.status, body: await errorBody(response) }).toMatchObject({
                status: 403,
                body: { error: "forbidden", details: { code: "outside_project" } },
            });
        }
    });

    /** The answer to a grant for `path`, with the count of the opens and of the handles that stay open. `onOpen` runs before each open. */
    async function countedGrant(path: string, onOpen: (real: string) => void | Promise<void> = () => undefined, onOpened: () => void = () => undefined) {
        let opens = 0;
        let held = 0;
        const counted: ReaderRouteOpts = {
            ...DEFAULT_READER_ROUTE_OPTS,
            open: async (real, flags) => {
                await onOpen(real);
                const handle = await open(real, flags);
                opens += 1;
                held += 1;
                onOpened();
                return {
                    stat: (options) => handle.stat(options),
                    read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
                    close: async () => {
                        held -= 1;
                        await handle.close();
                    },
                };
            },
        };
        const { reader } = client(standIn().opts);
        const response = await readerRoutes(reader, counted).request("/grants", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path }),
        });
        return { status: response.status, opens, held };
    }

    test("a refused file closes the other files of its matrix", async () => {
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        const inner = writeFolder(join(folder, "inner"), {});
        rmSync(join(path, "genes.tsv"));
        symlinkSync(inner, join(path, "genes.tsv"));
        // The folder, the matrix, the cells, and the folder in the place of the features.
        expect(await countedGrant(path)).toEqual({ status: 400, opens: 4, held: 0 });
    });

    /**
     * Runs `change` one time, when each of the three files of a matrix waits for its open. The grant looks for the three files at the
     * same time, thus a look that falls between two renames of a change finds no file.
     */
    function whenTheFilesOpen(change: () => void): (real: string) => Promise<void> {
        const changed = Promise.withResolvers<true>();
        let waiting = 0;
        return async (real) => {
            if (!Object.keys(MATRIX_FILES).some((name) => real.endsWith(`/${name}`))) return;
            waiting += 1;
            if (waiting === Object.keys(MATRIX_FILES).length) {
                change();
                changed.resolve(true);
            }
            await changed.promise;
        };
    }

    test("a folder that another one replaces during the grant gives no mix of both", async () => {
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        const other = writeFolder(join(folder, "other"), MATRIX_FILES);
        const replace = whenTheFilesOpen(() => {
            renameSync(path, join(folder, "moved"));
            renameSync(other, path);
        });
        const answer = await countedGrant(path, replace);
        expect(answer).toEqual({ status: 403, opens: 4, held: 0 });
    });

    test("a folder that comes back after the open of another one gives no mix of both", async () => {
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        const other = writeFolder(join(folder, "other"), MATRIX_FILES);
        const moved = join(folder, "moved");
        let opens = 0;
        const replace = whenTheFilesOpen(() => {
            renameSync(path, moved);
            renameSync(other, path);
        });
        const answer = await countedGrant(path, replace, () => {
            opens += 1;
            if (opens < 4) return;
            renameSync(path, other);
            renameSync(moved, path);
        });
        expect(answer).toEqual({ status: 409, opens: 4, held: 0 });
    });

    test("a file of a matrix that goes away during the grant is no missing path (scenario: A 10x matrix that lost a file)", async () => {
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        const answer = await countedGrant(path, (real) => {
            if (real.endsWith("genes.tsv")) rmSync(real);
        });
        expect(answer).toEqual({ status: 400, opens: 3, held: 0 });
    });

    test.skipIf(process.platform === "win32")("a pipe with the name of a file does not count as one of the three", async () => {
        const path = writeFolder(join(folder, "matrix"), MATRIX_FILES);
        expect(Bun.spawnSync(["mkfifo", join(path, "features.tsv")]).exitCode).toBe(0);
        expect(await countedGrant(path)).toEqual({ status: 200, opens: 4, held: 3 });
    });
});

describe("a question of an agent", () => {
    const session: ViewSession = { identity: { user: "u1", org: "local" }, scope: { kind: "analysis", analysisId: "a1", projectId: "p1" }, auth: {} };
    const signal = new AbortController().signal;

    async function askerOver(app: Client): Promise<{ readonly ask: AskDataReader; readonly version: string }> {
        const roots = { resolveWorkspaceRoot: () => Promise.resolve(folder), resolveProjectView: () => Promise.reject(new Error("no view")) };
        return { ask: askReaderOnDisk(roots, app.reader.ask), version: await versionNow() };
    }

    async function versionNow(name = "study.h5ad"): Promise<string> {
        const handle = await open(join(folder, name));
        const facts = await handle.stat({ bigint: true });
        await handle.close();
        return diskVersionOf(facts);
    }

    const questionOf = (path: string, version: string): DataReaderQuestion => ({
        files: [{ root: { kind: "own" }, path, version, size: CONTENT.length }],
        read: { kind: "facts" },
        signal,
    });

    test("the reader answers about the file at the asked version (scenario: A question about a file)", async () => {
        const { ask, version } = await askerOver(client(standIn().opts));
        const answer = await ask(session, questionOf("study.h5ad", version));
        expect(answer._unsafeUnwrap()).toEqual({ asked: { kind: "facts" }, bytes: CONTENT.slice(2) });
    });

    test("another version, and a link that leaves the folder, give no answer (scenarios: A file that changed, A link out of the folder)", async () => {
        const reader = standIn();
        const { ask, version } = await askerOver(client(reader.opts));
        writeFileSync(file, `${CONTENT}c,3\n`);
        expect((await ask(session, questionOf("study.h5ad", version)))._unsafeUnwrapErr()).toEqual({ type: "changed" });
        symlinkSync(join(homedir(), ".profile"), join(folder, "link.h5ad"));
        expect((await ask(session, questionOf("link.h5ad", version)))._unsafeUnwrapErr()).toEqual({ type: "out_of_scope" });
        expect((await ask(session, questionOf("absent.h5ad", version)))._unsafeUnwrapErr()).toEqual({ type: "not_found" });
        expect(reader.started()).toBe(0);
    });

    test("askReaderOnDisk preserves nested relative paths for Zarr store agent questions", async () => {
        const app = client(standIn().opts);
        const { ask } = await askerOver(app);
        const store = join(folder, "study.zarr");
        mkdirSync(join(store, "X", "c"), { recursive: true });
        writeFileSync(join(store, "zarr.json"), "--root");
        writeFileSync(join(store, "X", "c", "0"), "--chunk0");
        const firstPath = "study.zarr/zarr.json";
        const chunkPath = "study.zarr/X/c/0";
        const q = questionOf(firstPath, await versionNow(firstPath));
        const answer = await ask(session, {
            ...q,
            files: [q.files[0], { root: { kind: "own" }, path: chunkPath, version: await versionNow(chunkPath), size: 8 }],
        });
        expect(answer._unsafeUnwrap()).toEqual({ asked: { kind: "facts" }, bytes: "root", others: [["X/c/0", "chunk0"]] });
    });

    test("the reader gets each file of a question in its order (scenario: A question about more files)", async () => {
        const app = client(standIn().opts);
        const { ask, version } = await askerOver(app);
        // More files than the pages can have open.
        const names = Array.from({ length: 70 }, (_, at) => `slice-${at}.dcm`);
        for (const name of names) writeFileSync(join(folder, name), `--${name}`);
        const question = questionOf("study.h5ad", version);
        const others = await Promise.all(
            names.map(async (path) => ({ root: { kind: "own" } as const, path, version: await versionNow(path), size: path.length + 2 })),
        );
        const answer = await ask(session, { ...question, files: [question.files[0], ...others] });
        expect(answer._unsafeUnwrap()).toEqual({ asked: { kind: "facts" }, bytes: CONTENT.slice(2), others: names.map((name) => [name, name]) });

        writeFileSync(join(folder, "slice-7.dcm"), "--changed");
        const changed = await ask(session, { ...question, files: [question.files[0], ...others] });
        expect(changed._unsafeUnwrapErr()).toEqual({ type: "changed" });
    });

    test("one question with many files runs at a time, and the others go on (scenario: Two questions about a series)", async () => {
        const roots = { resolveWorkspaceRoot: () => Promise.resolve(folder), resolveProjectView: () => Promise.reject(new Error("no view")) };
        const running: number[] = [];
        const most: number[] = [];
        const ask = askReaderOnDisk(roots, async (files) => {
            running.push(files.length);
            most.push(running.filter((count) => count > 1).length);
            await Bun.sleep(20);
            running.splice(running.indexOf(files.length), 1);
            return ok(files.length);
        });
        const version = await versionNow();
        const one = questionOf("study.h5ad", version);
        const series: DataReaderQuestion = { ...one, files: [one.files[0], ...Array.from({ length: 19 }, () => one.files[0])] };
        const answers = await Promise.all([series, series, one].map((question) => ask(session, question).unwrapOr(null)));
        expect(answers).toEqual([20, 20, 1]);
        expect(Math.max(...most)).toBe(1);
        expect(most).toHaveLength(3);

        // A question that nobody waits for opens nothing after its wait.
        const ended = new AbortController();
        const late = [series, { ...series, signal: ended.signal }].map((question) => ask(session, question).unwrapOr(null));
        ended.abort();
        expect(await Promise.all(late)).toEqual([20, null]);
        expect(most).toHaveLength(4);
    });

    test("a write during the answer gives no answer (scenario: A file that changed)", async () => {
        const roots = { resolveWorkspaceRoot: () => Promise.resolve(folder), resolveProjectView: () => Promise.reject(new Error("no view")) };
        const ask = askReaderOnDisk(roots, () => {
            writeFileSync(file, CONTENT.replace("a,1", "a,7"));
            return Promise.resolve(ok({ matching: 2 }));
        });
        expect((await ask(session, questionOf("study.h5ad", await versionNow())))._unsafeUnwrapErr()).toEqual({ type: "changed" });
    });

    test("a fault of the disk names no path of this machine (scenario: A file that cannot be read)", async () => {
        const roots = {
            resolveWorkspaceRoot: () => Promise.reject(new Error(`ENOENT: ${folder}`)),
            resolveProjectView: () => Promise.reject(new Error("no view")),
        };
        const ask = askReaderOnDisk(roots, () => Promise.resolve(ok({})));
        expect((await ask(session, questionOf("study.h5ad", "v")))._unsafeUnwrapErr()).toEqual({ type: "unavailable", message: "The file could not be read." });
    });

    test("many questions close no file of a page (scenario: Many questions beside the files of a page)", async () => {
        const app = client(standIn().opts);
        const first = await app.opened(file);
        for (let i = 1; i < 64; i += 1) await app.opened(file);
        const { ask, version } = await askerOver(app);
        for (let i = 0; i < 10; i += 1) (await ask(session, questionOf("study.h5ad", version)))._unsafeUnwrap();
        expect((await app.read(first.grant)).status).toBe(200);
    });

    test("a machine with no engine tells the person why (scenario: No reader)", async () => {
        const fault: ReaderFault = { reason: "no_engine", message: "Install Docker." };
        const { ask, version } = await askerOver(client(standIn({ start: () => Promise.resolve(err(fault)) }).opts));
        expect((await ask(session, questionOf("study.h5ad", version)))._unsafeUnwrapErr()).toEqual({ type: "unavailable", message: "Install Docker." });
    });
});

describe("the bytes of a granted file", () => {
    test("a path that a link replaces gives the granted file (scenario: A file that is replaced after the grant)", async () => {
        const app = client(standIn().opts);
        const { grant } = await app.opened(file);
        const secret = join(folder, "secret");
        writeFileSync(secret, "x".repeat(CONTENT.length));
        renameSync(file, join(folder, "moved.h5ad"));
        symlinkSync(secret, file);
        expect(await (await app.read(grant)).text()).toBe(CONTENT.slice(2));
    });

    test("a changed file (scenario: A file that changed)", async () => {
        const app = client(standIn().opts);
        const { grant } = await app.opened(file);
        writeFileSync(file, `${CONTENT}c,3\n`);
        const answer = await app.read(grant);
        expect({ status: answer.status, body: await jsonOf(answer) }).toEqual({ status: 409, body: { error: "file_changed" } });
    });

    test("the end of a grant closes its file (scenario: The end of a grant)", async () => {
        const app = client(standIn({ grantSeconds: 0, fileGraceSeconds: 0.2 }).opts);
        const { url } = claimsOf((await app.opened(file)).grant).files[0];
        expect((await fetch(url)).status).toBe(200);
        await until(async () => (await fetch(url)).status === 404);
    });

    test("the 65th grant closes the oldest file (scenario: More than 64 open files)", async () => {
        const app = client(standIn().opts);
        const grants: string[] = [];
        for (let i = 0; i < 65; i += 1) grants.push((await app.opened(file)).grant);
        const statuses = await Promise.all([0, 1, 64].map(async (i) => (await app.read(grants[i] ?? "")).status));
        expect(statuses).toEqual([409, 200, 200]);
    });

    test("a matrix after 63 files closes only the two oldest ones (scenario: More than 64 open files)", async () => {
        const app = client(standIn().opts);
        const grants: string[] = [];
        for (let i = 0; i < 63; i += 1) grants.push((await app.opened(file)).grant);
        const matrix = join(folder, "matrix");
        mkdirSync(matrix);
        for (const name of ["matrix.mtx", "barcodes.tsv", "features.tsv"]) writeFileSync(join(matrix, name), name);
        const opened = claimsOf((await app.opened(matrix)).grant).files;
        const statuses = await Promise.all([0, 1, 2].map(async (i) => (await app.read(grants[i] ?? "")).status));
        expect(statuses).toEqual([409, 409, 200]);
        expect(await Promise.all(opened.map(async ({ url }) => (await fetch(url)).status))).toEqual([200, 200, 200]);
    });

    test("one stat gives the check and the version of a range", async () => {
        const app = client(standIn().opts);
        const handle = await open(file);
        cleanups.push(() => handle.close());
        const facts = await handle.stat({ bigint: true });
        writeFileSync(file, `${CONTENT}c,3\n`);
        const later = await handle.stat({ bigint: true });
        const stats = [facts, later];
        const changing = { stat: () => Promise.resolve(stats.shift() ?? later), read: handle.read.bind(handle), close: () => Promise.resolve() };
        const { grant, versionTag } = (await app.reader.grant([{ handle: changing, facts, name: "study.h5ad" }]))._unsafeUnwrap();
        expect((await fetch(claimsOf(grant).files[0].url)).headers.get("ETag")).toBe(versionTag);
    });

    test("the listener serves no other path (scenario: Another path of the listener)", async () => {
        const app = client(standIn().opts);
        const { origin } = new URL(claimsOf((await app.opened(file)).grant).files[0].url);
        for (const path of ["/", "/files/", "/files/absent", "/api/v1/server", `/api/v1/fs/read?path=${encodeURIComponent(file)}`]) {
            const response = await fetch(`${origin}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
            expect({ path, status: response.status }).toEqual({ path, status: 404 });
        }
    });
});

describe("the read of the page", () => {
    test("a refusal of the reader passes, and no other header does (scenarios: A read, A refusal of the reader)", async () => {
        const app = client(standIn().opts);
        const { grant } = await app.opened(file);
        const refused = await app.read(grant, "unsupported");
        expect({ status: refused.status, body: await jsonOf(refused) }).toEqual({ status: 422, body: { error: "unsupported" } });
        const answer = await app.read(grant);
        expect(answer.headers.get("Content-Length")).toBe(String(CONTENT.length - 2));
        expect(answer.headers.get("X-Internal")).toBeNull();
    });

    test("an answer that ends early ends early for the client", async () => {
        const cut = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: { data: (socket) => void socket.end("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n0123456789") },
        });
        cleanups.push(() => cut.stop(true));
        const app = client(
            standIn({ start: () => Promise.resolve(ok({ baseUrl: `http://127.0.0.1:${cut.port}`, storageOrigin: "http://127.0.0.1:1" })) }).opts,
        );
        const answer = await app.read("grant");
        expect([answer.status, answer.headers.get("Content-Length")]).toEqual([200, "1000"]);
        expect(
            await answer.arrayBuffer().then(
                () => "whole",
                () => "cut",
            ),
        ).toBe("cut");
    });

    test("the end of the request of the client ends the read", async () => {
        const reached = Promise.withResolvers<null>();
        const ended = Promise.withResolvers<null>();
        const slow = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                request.signal.addEventListener("abort", () => ended.resolve(null));
                reached.resolve(null);
                return ended.promise.then(() => new Response());
            },
        });
        cleanups.push(() => slow.stop(true));
        const container = standIn({
            start: () => Promise.resolve(ok({ baseUrl: `http://127.0.0.1:${present(slow.port)}`, storageOrigin: "http://127.0.0.1:1" })),
        });
        const app = client(container.opts);
        const gone = new AbortController();
        const read = app.reader.read(new Request("http://127.0.0.1/", { method: "POST", body: "{}", signal: gone.signal }));
        await reached.promise;
        gone.abort();
        expect((await read)._unsafeUnwrapErr()).toEqual({ type: "gone" });
        await ended.promise;
    });

    test("no credential (scenario: No credential)", async () => {
        const app = buildApp(idleAppDeps(TOKEN));
        for (const path of ["/api/v1/reader/grants", "/api/v1/reader/read"]) expect((await app.request(path, { method: "POST", body: "{}" })).status).toBe(401);
    });
});

describe("the life of the container", () => {
    test("no use starts and removes nothing (scenario: No use)", async () => {
        const container = standIn();
        await client(container.opts).reader.stop();
        expect([container.started(), container.removed()]).toEqual([0, 0]);
    });

    test("two grants share one start (scenario: Two grants at the same time)", async () => {
        const container = standIn();
        const app = client(container.opts);
        await Promise.all([app.opened(file), app.opened(file)]);
        expect(container.started()).toBe(1);
    });

    test("a container that ended starts again, and the grant stays valid (scenario: A container that ended)", async () => {
        const container = standIn();
        const app = client(container.opts);
        const { grant } = await app.opened(file);
        container.end();
        const first = await app.read(grant);
        expect([first.status, first.headers.get("Retry-After"), await first.json()]).toEqual([503, "1", { error: "busy" }]);
        expect(await (await app.read(grant)).text()).toBe(CONTENT.slice(2));
        expect(container.started()).toBe(2);
    });

    test("a stop removes the container and closes the files (scenario: A stop)", async () => {
        const container = standIn();
        const app = client(container.opts);
        const { url } = claimsOf((await app.opened(file)).grant).files[0];
        await app.reader.stop();
        expect(container.removed()).toBe(1);
        expect(
            await fetch(url).then(
                () => "answers",
                () => "closed",
            ),
        ).toBe("closed");
        expect((await app.grant({ path: file })).status).toBe(404);
        expect(container.started()).toBe(1);
    });

    test("a grant that a stop overtakes is refused, and its file is closed", async () => {
        const app = client(standIn().opts);
        await app.opened(file);
        const handle = await open(file);
        const facts = await handle.stat({ bigint: true });
        const grant = app.reader.grant([{ handle, facts, name: "study.h5ad" }]);
        await app.reader.stop();
        expect((await grant)._unsafeUnwrapErr()).toMatchObject({ type: "unavailable", fault: { reason: "start_failed" } });
        expect(handle.fd).toBe(-1);
    });

    test("a stop during a start removes the container after the start (scenario: A stop during a start)", async () => {
        const order: string[] = [];
        const begun = Promise.withResolvers<null>();
        const container = standIn({
            startWaitMs: 0,
            start: async (_port, signal) => {
                begun.resolve(null);
                await new Promise((resolve) => signal.addEventListener("abort", resolve));
                order.push("start ended");
                return err({ reason: "start_failed", message: "The server stops." });
            },
            remove: () => {
                order.push("removed");
                return Promise.resolve();
            },
        });
        const app = client(container.opts);
        const response = await app.grant({ path: file });
        expect([response.status, response.headers.get("Retry-After"), (await errorBody(response)).error]).toEqual([503, "1", "reader_starting"]);
        await begun.promise;
        await app.reader.stop();
        expect(order).toEqual(["start ended", "removed"]);
    });

    test("a stop before the start begins starts no container", async () => {
        const container = standIn({ startWaitMs: 0 });
        const app = client(container.opts);
        expect((await app.grant({ path: file })).status).toBe(503);
        await app.reader.stop();
        expect(container.started()).toBe(0);
    });

    test("a start waits for the removal of an old container", async () => {
        const removal = Promise.withResolvers<null>();
        const container = standIn({ startWaitMs: 20, remove: () => removal.promise.then(() => undefined) });
        const app = client(container.opts);
        app.reader.removeLeftover();
        expect((await app.grant({ path: file })).status).toBe(503);
        expect(container.started()).toBe(0);
        removal.resolve(null);
        await until(async () => (await app.grant({ path: file })).status === 200);
        expect(container.started()).toBe(1);
    });

    test("a slow start goes on after the first answer (scenarios: A slow start, A read while the reader starts)", async () => {
        const slow = standIn();
        const release = Promise.withResolvers<null>();
        const app = client({ ...slow.opts, startWaitMs: 20, start: (...args) => release.promise.then(() => slow.opts.start(...args)) });
        expect((await errorBody(await app.grant({ path: file }))).error).toBe("reader_starting");
        const read = await app.read("grant");
        expect([read.status, await read.json()]).toEqual([503, { error: "busy" }]);
        release.resolve(null);
        await until(async () => (await app.grant({ path: file })).status === 200);
        expect(slow.started()).toBe(1);
    });
});

test("the answer during a start tells the step and the size of the download (scenarios: A download of the image, A download with no known size)", async () => {
    const container = standIn();
    const steps = Promise.withResolvers<(step: ReaderStartingDetails) => void>();
    const release = Promise.withResolvers<null>();
    let fail = true;
    let begun = 0;
    const app = client({
        ...container.opts,
        startWaitMs: 0,
        start: async (_port, signal, onStep) => {
            begun += 1;
            if (fail) {
                steps.resolve(onStep);
                await release.promise;
            } else await new Promise((resolve) => signal.addEventListener("abort", resolve));
            return err({ reason: "start_failed", message: "No." });
        },
    });
    const details = async (): Promise<unknown> => {
        const response = await app.grant({ path: file });
        const body = await errorBody(response);
        expect([response.status, response.headers.get("Retry-After"), body.error]).toEqual([503, "1", "reader_starting"]);
        return body.details;
    };

    expect(await details()).toEqual({ reason: "start" });
    const onStep = await steps.promise;
    onStep({ reason: "download" });
    expect(await details()).toEqual({ reason: "download" });
    onStep({ reason: "download", bytes: 412_000_000 });
    expect(await details()).toEqual({ reason: "download", bytes: 412_000_000 });
    onStep({ reason: "start" });
    expect(await details()).toEqual({ reason: "start" });

    // The failed start ends, and the next one has a step of its own, also when the old one reports late.
    fail = false;
    release.resolve(null);
    await until(async () => {
        const response = await app.grant({ path: file });
        return response.status === 503 && begun === 2;
    });
    onStep({ reason: "download", bytes: 1 });
    expect(await details()).toEqual({ reason: "start" });
});

describe("a reader that cannot run", () => {
    test("the answer has the reason, and the next grant tries again (scenarios: A stopped engine, A read when the reader cannot run)", async () => {
        const container = standIn();
        let engineRuns = false;
        const app = client({
            ...container.opts,
            start: (...args) => (engineRuns ? container.opts.start(...args) : Promise.resolve(err({ reason: "engine_stopped", message: "Start Docker." }))),
        });
        const unavailable: ApiError = { error: "reader_unavailable", message: "Start Docker.", details: { reason: "engine_stopped" } };
        for (const response of [await app.grant({ path: file }), await app.read("grant")]) {
            expect([response.status, await errorBody(response)]).toEqual([404, unavailable]);
        }
        expect((await app.grant({ path: join(folder, "absent") })).status).toBe(404);
        expect((await errorBody(await app.grant({ path: join(folder, "absent") }))).error).toBe("not_found");
        engineRuns = true;
        expect((await app.grant({ path: file })).status).toBe(200);
    });
});

describe("a download that no page waits for", () => {
    /** A start whose download never ends by itself, and the signals of its starts. */
    function endlessDownload(idleMs: number): { signals: AbortSignal[]; steps: OnReaderStep[]; app: Client } {
        const signals: AbortSignal[] = [];
        const steps: OnReaderStep[] = [];
        const container = standIn({
            startWaitMs: 0,
            downloadIdleMs: idleMs,
            start: (_port, signal, onStep) => {
                signals.push(signal);
                steps.push(onStep);
                onStep({ reason: "download" });
                return new Promise((resolve) => {
                    signal.addEventListener("abort", () => resolve(err({ reason: "start_failed", message: "The download ended." })), { once: true });
                });
            },
        });
        return { signals, steps, app: client(container.opts) };
    }

    test("ends, and the next request starts a new one (scenario: A page that closed)", async () => {
        const { signals, app } = endlessDownload(40);
        expect((await errorBody(await app.grant({ path: file }))).error).toBe("reader_starting");
        await until(() => Promise.resolve(signals[0]?.aborted === true));

        await until(async () => {
            const next = await errorBody(await app.grant({ path: file }));
            return next.error === "reader_starting" && Bun.deepEquals(next.details, { reason: "download" });
        });
        expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    });

    test("ends before the server removes the container", async () => {
        const events: string[] = [];
        const gone = Promise.withResolvers<null>();
        const container = standIn({
            startWaitMs: 0,
            downloadIdleMs: 20,
            start: async (_port, signal, onStep) => {
                events.push("start");
                onStep({ reason: "download" });
                await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
                events.push("abort");
                await gone.promise;
                events.push("end");
                return err({ reason: "start_failed", message: "The download ended." });
            },
            remove: () => {
                events.push("remove");
                return Promise.resolve();
            },
        });
        const reader = createDataReader(container.opts);
        const app = client(container.opts, reader);
        await app.grant({ path: file });
        await until(() => Promise.resolve(events.includes("abort")));
        await app.grant({ path: file });
        const stopped = reader.stop();
        await Promise.sleep(30);
        expect(events).toEqual(["start", "abort"]);

        gone.resolve(null);
        await stopped;
        expect(events).toEqual(["start", "abort", "end", "remove"]);
    });

    test("the limit is above the one minute of the timers of a hidden page (scenario: A hidden page)", () => {
        expect(DEFAULT_DATA_READER_OPTS.downloadIdleMs).toBe(90_000);
    });

    test("the size of the download does not count as a request of a page", async () => {
        const aborted: number[] = [];
        const container = standIn({
            startWaitMs: 0,
            downloadIdleMs: 200,
            start: async (_port, signal, onStep) => {
                const from = performance.now();
                onStep({ reason: "download" });
                signal.addEventListener("abort", () => aborted.push(performance.now() - from), { once: true });
                while (!signal.aborted && performance.now() - from < 2_000) {
                    await Promise.sleep(20);
                    onStep({ reason: "download", bytes: 1 });
                }
                return err({ reason: "start_failed", message: "The download ended." });
            },
        });
        await client(container.opts).grant({ path: file });
        await until(() => Promise.resolve(aborted.length === 1));
        // The reports of the size go on for 2 s, thus a later end means that they moved the limit.
        expect(aborted[0]).toBeLessThan(1_500);
    });

    test("that does not end holds back the next start only for a limited time", async () => {
        let starts = 0;
        let aborts = 0;
        const container = standIn({
            startWaitMs: 0,
            downloadIdleMs: 20,
            downloadEndMs: 100,
            start: (_port, signal, onStep) => {
                starts += 1;
                signal.addEventListener("abort", () => (aborts += 1));
                onStep({ reason: "download" });
                return starts === 1 ? new Promise(() => undefined) : Promise.resolve(err({ reason: "start_failed", message: "No." }));
            },
        });
        const app = client(container.opts);
        await app.grant({ path: file });
        await until(() => Promise.resolve(aborts === 1));
        const from = performance.now();
        await app.grant({ path: file });
        await until(() => Promise.resolve(starts === 2));
        expect(performance.now() - from).toBeGreaterThan(50);
    });

    test("ends before the next start begins", async () => {
        const events: string[] = [];
        let aborts = 0;
        const container = standIn({
            startWaitMs: 0,
            downloadIdleMs: 20,
            start: async (_port, signal, onStep) => {
                events.push("start");
                onStep({ reason: "download" });
                await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
                aborts += 1;
                await Promise.sleep(50);
                events.push("end");
                return err({ reason: "start_failed", message: "The download ended." });
            },
        });
        const app = client(container.opts);
        await app.grant({ path: file });
        await until(() => Promise.resolve(aborts === 1));
        await app.grant({ path: file });
        await until(() => Promise.resolve(events.length === 3));
        expect(events).toEqual(["start", "end", "start"]);
    });

    test("goes on while one of two pages asks (scenario: Two pages)", async () => {
        const { signals, app } = endlessDownload(1_000);
        await app.grant({ path: file });
        await app.grant({ path: file });
        // The second page asks for longer than the limit, and the first page is closed.
        for (let asked = 0; asked < 12; asked += 1) {
            await Promise.sleep(100);
            await app.grant({ path: file });
        }
        expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    });

    test("does not end the start of the container after the download", async () => {
        const { signals, steps, app } = endlessDownload(200);
        await app.grant({ path: file });
        await until(() => Promise.resolve(signals.length === 1));
        steps[0]?.({ reason: "start" });
        await app.grant({ path: file });
        await Promise.sleep(300);
        expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    });
});

describe("the start with a fake engine", () => {
    // The fake names itself Docker Desktop, thus each platform takes the bridge network, whose port the engine tells.
    // Each wait of the fake has a limit: the end of a test kills its child and not the fake, which would then wait for ever.
    const engine = `#!/bin/sh
await() { n=0; while [ ! -e "$1" ] && [ "$n" -lt 40 ]; do sleep 0.2; n=$((n + 1)); done; [ -e "$1" ] || exit 1; }
echo "$*" >> "$FAKE_CALLS"
case "$FAKE_CASE:$1" in
    stopped:info) echo "no daemon" >&2; exit 1 ;;
    denied:info) echo "permission denied" >&2; exit 1 ;;
    *:info) echo "Docker Desktop" ;;
    stuck:image | download:image | unsized:image | late:image | broken:image) exit 1 ;;
    # The size and the download each wait for the other one, thus a start that does one after the other fails.
    download:manifest) await "$FAKE_CALLS.pulls"; echo '{"layers":[{"size":300},{"size":112}]}' ;;
    download:pull) touch "$FAKE_CALLS.pulls"; await "$FAKE_CALLS.sized" ;;
    stuck:pull) trap '' TERM; n=0; while [ "$n" -lt 50 ]; do sleep 0.2; n=$((n + 1)); done; echo "pull ended by itself" >> "$FAKE_CALLS" ;;
    unsized:manifest) echo '{"layers":[{"size":-1}]}' ;;
    late:manifest | broken:manifest) await "$FAKE_CALLS.ended"; echo '{"layers":[{"size":412}]}' ;;
    broken:pull) echo "no network" >&2; exit 1 ;;
    refused:run) echo "no such option" >&2; exit 1 ;;
    unpublished:port) echo "0.0.0.0:1" ;;
    *:port) echo "127.0.0.1:$FAKE_PORT" ;;
    *:container) echo false ;;
esac
`;

    async function startWith(name: string, vars: Record<string, string> = {}, configText = JSON.stringify({ telemetry: false, runtime: "docker" })) {
        const bin = join(folder, name);
        mkdirSync(bin);
        writeFileSync(join(bin, "docker"), engine, { mode: 0o755 });
        const calls = join(bin, "calls");
        writeFileSync(calls, "");
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { READER_CONTAINER_NAME, startReaderContainer } = await import(${JSON.stringify(srcPath("modules/infra/reader_container.ts"))});
            const steps = [];
            const ended = new AbortController();
            const started = await startReaderContainer(1, ended.signal, (step) => {
                steps.push(step);
                if (process.env.FAKE_CASE === "stuck") setTimeout(() => ended.abort(), 500);
                // The pull of the fake ends only after this file is there, thus the size comes before its end.
                if (step.bytes !== undefined) require("node:fs").writeFileSync(process.env.FAKE_CALLS + ".sized", "");
            });
            require("node:fs").writeFileSync(process.env.FAKE_CALLS + ".ended", "");
            await Bun.sleep(Number(process.env.FAKE_LATE_MS ?? 0));
            console.log(JSON.stringify({ reason: started.isErr() ? started.error.reason : "started", name: READER_CONTAINER_NAME, steps }));
            process.exit(0);
        `;
        const child = await runStackChild(script, {
            vars: { PATH: `${bin}${delimiter}/bin${delimiter}/usr/bin`, FAKE_CASE: name, FAKE_CALLS: calls, INFLEXA_DATA_READER_IMAGE: "image", ...vars },
            configText,
            killAfterMs: 20_000,
        });
        const printed = z.object({ reason: z.string(), name: z.string(), steps: z.array(z.json()) });
        const { reason, name: container, steps } = present(JSON.parseWith(child.stdout, printed), child.stderr);
        return { reason, container, steps, calls: readFileSync(calls, "utf8").trim().split("\n") };
    }

    test("each reason (scenarios: No container engine, A stopped engine)", async () => {
        const [unselected, stopped, denied] = await Promise.all([
            startWith("unselected", {}, JSON.stringify({ telemetry: false })),
            startWith("stopped"),
            startWith("denied"),
        ]);
        expect([unselected.reason, stopped.reason, denied.reason]).toEqual(["no_engine", "engine_stopped", "start_failed"]);
        expect(unselected.calls).toEqual([""]);
    }, 30_000);

    function imageOfRun(calls: readonly string[]): string {
        const run = present(
            calls.find((call) => call.startsWith("run ")),
            "the start of the container",
        );
        return present(run.split(" ").at(-1), "the image of the run");
    }

    test("a build with no variable takes the public image by its digest (scenario: The image of a release build)", async () => {
        const { calls } = await startWith("pinned", { INFLEXA_DATA_READER_IMAGE: "" });
        const image = imageOfRun(calls);
        const [name, digest = ""] = image.split("@sha256:");
        expect([name?.startsWith("ghcr.io/inflexa-ai/data-reader:"), digest.length]).toEqual([true, 64]);
        expect(calls).toContain(`image inspect ${image}`);
    }, 30_000);

    test("a start tells its download with the size, and then the start of the container (scenarios: A download of the image, A download with no known size)", async () => {
        const [download, unsized, held] = await Promise.all([startWith("download"), startWith("unsized"), startWith("held")]);
        expect(download.steps).toEqual([{ reason: "download" }, { reason: "download", bytes: 412 }, { reason: "start" }]);
        expect(unsized.steps).toEqual([{ reason: "download" }, { reason: "start" }]);
        expect(held.steps).toEqual([]);
        expect(download.calls).toContain("pull image");
    }, 30_000);

    test("a size that comes after the end of the download changes nothing, and a failed download starts nothing", async () => {
        const [late, broken] = await Promise.all([startWith("late", { FAKE_LATE_MS: "500" }), startWith("broken", { FAKE_LATE_MS: "500" })]);
        expect(late.steps).toEqual([{ reason: "download" }, { reason: "start" }]);
        expect([broken.reason, broken.steps]).toEqual(["start_failed", [{ reason: "download" }]]);
        expect(broken.calls.some((call) => call.startsWith("run "))).toBe(false);
    }, 30_000);

    test("an ended download whose process ignores its stop is killed, and starts nothing", async () => {
        const { reason, calls } = await startWith("stuck");
        expect(reason).toBe("start_failed");
        expect(calls).toContain("pull image");
        expect(calls).not.toContain("pull ended by itself");
        expect(calls.some((call) => call.startsWith("run ") || call.startsWith("rm "))).toBe(false);
    }, 30_000);

    test("a start that fails leaves no container, also when another process answers on the port", async () => {
        const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "bad_request" }, { status: 400 }) });
        cleanups.push(() => other.stop(true));
        const failed = await Promise.all([startWith("refused"), startWith("unpublished"), startWith("foreign", { FAKE_PORT: String(other.port) })]);
        expect(failed.map(({ reason }) => reason)).toEqual(["start_failed", "start_failed", "start_failed"]);
        for (const { calls, container } of failed) {
            expect(calls.some((call) => call.startsWith("run "))).toBe(true);
            expect(calls.at(-1)).toBe(`rm --force ${container}`);
        }
    }, 30_000);
});

test("the container has no right on the machine, and its port is on loopback only", () => {
    const common = [
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,nodev",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "4g",
        "--memory-swap",
        "4g",
        "--pids-limit",
        "4096",
    ];
    const bridge = readerRunArgs("image", { kind: "bridge" }, 1234, 4);
    const host = readerRunArgs("image", { kind: "host", port: 5678 }, 1234, 4);
    for (const args of [bridge, host]) {
        expect(args.join(" ")).toContain(common.join(" "));
        for (const flag of ["--volume", "-v", "--mount", "--privileged"]) expect(args).not.toContain(flag);
    }
    expect(bridge.join(" ")).toContain("--publish 127.0.0.1::8080 --env LOCK=required --env GRANT_KEYS_URL=http://host.docker.internal:1234/keys");
    expect(host.join(" ")).toContain("--network host --env HOST=127.0.0.1 --env PORT=5678 --env LOCK=required --env GRANT_KEYS_URL=http://127.0.0.1:1234/keys");
});

/**
 * Run a script with a real container of the reader, and give its result. The child has a stack of its own, because `down` and each start
 * remove containers by the name of the stack. A child at its time limit cannot remove its container, thus this does it.
 */
async function withRealReader(image: string, killAfterMs: number, body: string): Promise<{ stderr: string; result: unknown }> {
    const stack = `inflexa-proof-${randomBytes(4).toString("hex")}`;
    const script = `
        const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
        if (env.stackName !== ${JSON.stringify(stack)}) throw new Error("the child runs on the stack " + env.stackName);
        const { open } = await import("node:fs/promises");
        const config = await import(${JSON.stringify(srcPath("lib/config.ts"))});
        const container = await import(${JSON.stringify(srcPath("modules/infra/reader_container.ts"))});
        const { createDataReader, DEFAULT_DATA_READER_OPTS } = await import(${JSON.stringify(srcPath("server/data_reader.ts"))});
        await import(${JSON.stringify(srcPath("extensions/index.ts"))});
        config.writeConfig({ ...config.readConfig(), runtime: "docker" })._unsafeUnwrap();
        const opened = async (path, name) => {
            const handle = await open(path);
            return { handle, facts: await handle.stat({ bigint: true }), name };
        };
        const ask = async (reader, grant, read) => {
            const body = JSON.stringify({ grant, limit: 1, read });
            const request = new Request("http://127.0.0.1/", { method: "POST", headers: { "Content-Type": "application/json" }, body });
            const answer = (await reader.read(request))._unsafeUnwrap();
            return [answer.status, answer.headers.get("Content-Type")?.startsWith("application/json") ? await answer.json() : null];
        };
        const tell = (result) => console.log("RESULT " + JSON.stringify(result));
        ${body}
        process.exit(0);
    `;
    try {
        const child = await runStackChild(script, {
            // The home of the child is empty, and the engine of a laptop can be a context of the real one.
            vars: { INFLEXA_STACK_NAME: stack, INFLEXA_DATA_READER_IMAGE: image, DOCKER_CONFIG: join(homedir(), ".docker") },
            killAfterMs,
        });
        const result = child.stdout.split("\n").find((line) => line.startsWith("RESULT "));
        return { stderr: child.stderr, result: JSON.parseWith(result?.slice("RESULT ".length) ?? "null", z.json()) };
    } finally {
        await Bun.spawn(["docker", "rm", "--force", `${stack}-reader`], { stdout: "ignore", stderr: "ignore" }).exited;
    }
}

// A person runs this with `INFLEXA_DATA_READER_IMAGE=<local image> bun run test <this file>`.
test.skipIf(env.dataReaderImage === undefined)(
    "the real reader reads a file, answers on loopback only, and ends with the server and with `inflexa down` (scenarios: An address of the local network, A stop, A reader of a killed server)",
    async () => {
        const told = await withRealReader(
            env.dataReaderImage ?? "",
            55_000,
            `
            const { networkInterfaces } = await import("node:os");
            const { capture, runtimes } = await import(${JSON.stringify(srcPath("lib/container.ts"))});
            const { writeComposeFile } = await import(${JSON.stringify(srcPath("modules/infra/compose.ts"))});
            const { down } = await import(${JSON.stringify(srcPath("modules/infra/lifecycle.ts"))});
            const exists = async () => (await capture(runtimes.docker, ["container", "inspect", container.READER_CONTAINER_NAME])).code === 0;

            let baseUrl = "";
            const reader = createDataReader({ ...DEFAULT_DATA_READER_OPTS, startWaitMs: 40_000, start: async (port, signal, onStep) => {
                const started = await container.startReaderContainer(port, signal, onStep);
                baseUrl = started._unsafeUnwrap().baseUrl;
                return started;
            } });
            const { grant } = (await reader.grant([await opened(${JSON.stringify(file)}, "study.h5ad")]))._unsafeUnwrap();
            const read = await ask(reader, grant, { kind: "facts" });
            const { port } = new URL(baseUrl);
            const addresses = Object.values(networkInterfaces()).flat().filter((address) => !address.internal && address.family === "IPv4").map((address) => address.address);
            const reached = await Promise.all(addresses.map((address) =>
                fetch("http://" + address + ":" + port + "/read", { method: "POST", signal: AbortSignal.timeout(2000) }).then(() => address, () => null)));
            const runs = await exists();
            await reader.stop();
            const afterStop = await exists();

            writeComposeFile({ ...config.resolvePostgresAddress(), password: "test-password" }, "direct")._unsafeUnwrap();
            await capture(runtimes.docker, ["run", "--detach", "--name", container.READER_CONTAINER_NAME, "--entrypoint", "sleep", env.dataReaderImage, "60"]);
            const left = await exists();
            await down({ deleteData: false });
            const afterDown = await exists();
            tell({ read, addresses: addresses.length > 0, reached: reached.filter(Boolean), runs, afterStop, left, afterDown });
            `,
        );
        expect(told).toMatchObject({
            result: {
                // The file is no H5AD: the reader read its bytes with the grant, and refused its format.
                read: [422, { error: "unsupported" }],
                addresses: true,
                reached: [],
                runs: true,
                afterStop: false,
                left: true,
                afterDown: false,
            },
        });
    },
    60_000,
);

// A label can have the name of a patient, and earlier images of the reader gave it. Thus CI downloads the pinned image and asks it, and no
// variable gives CI another image. The slide is invented. It has the image `scan`, a photo with the name `label image`, a photo with no
// name and a plane for each color, and the image `stain`, where the smaller level of the second channel has the mark of a photo.
test.skipIf(env.dataReaderImage === undefined && !isCi())(
    "the pinned reader answers a question about rows, and gives no photo of the label of a slide",
    async () => {
        const rows = join(folder, "rows.csv");
        writeFileSync(rows, "sex,age\nF,40\nF,50\nM,60\n");
        const told = await withRealReader(
            isCi() ? "" : (env.dataReaderImage ?? ""),
            280_000,
            `
            const reader = createDataReader({ ...DEFAULT_DATA_READER_OPTS, startWaitMs: 240_000, downloadIdleMs: 240_000 });
            const slide = await opened(${JSON.stringify(join(import.meta.dir, "__fixtures__/slide-with-label.ome.tiff"))}, "slide.ome.tiff");
            const { grant } = (await reader.grant([slide]))._unsafeUnwrap();
            const [, facts] = await ask(reader, grant, { kind: "facts" });
            const tile = (image, more) => ask(reader, grant, { kind: "tiles", image, level: 0, plane: 0, time: 0, channels: [], tiles: [[0, 0]], ...more });
            const scan = await tile("scan");
            const label = await tile("label image");
            const marked = await tile("stain", { level: 1, channels: [1] });
            const question = { kind: "aggregate", table: "", by: "sex", measures: ["age"], filters: [], part: 0 };
            const answer = (await reader.ask([await opened(${JSON.stringify(rows)}, "rows.csv")], question, AbortSignal.timeout(20_000))).unwrapOr(null);
            await reader.stop();
            tell({ images: facts.images?.map(({ name }) => name), scan, label, marked, sums: answer?.groups.map(({ name, measures }) => [name, measures[0].sum]) });
            `,
        );
        expect(told).toMatchObject({
            result: {
                images: ["scan", "stain"],
                scan: [200, null],
                label: [404, { error: "not_found" }],
                marked: [422, { error: "unsupported" }],
                sums: [
                    ["F", 90],
                    ["M", 60],
                ],
            },
        });
    },
    300_000,
);
