import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { okAsync } from "neverthrow";

import { computeSha256 } from "../../../lib/fs-helpers.js";
import type { SessionProvenanceEvent } from "../../../provenance/seam.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { refuseEmbedding } from "../../../runtime/__fixtures__/construction-core.js";
import { withSessionLedger, type SessionFileWrite } from "../../../workspace/session-files.js";
import { createCapturingLogger } from "../../../__tests__/setup/logger.js";
import { withSchema } from "../../../__tests__/setup/postgres.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createCloneGithubRepoTool, type GithubCloneLimits } from "../clone-github-repo.js";

const SHA = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";

type Entry = { readonly path: string; readonly content?: string; readonly mode?: string };

/** A ustar tar of the entries under the top directory that GitHub gives a tarball. */
function tarball(entries: readonly Entry[]): Buffer {
    const blocks: Buffer[] = [];
    for (const entry of entries) {
        const name = `acme-pipelines-0a1b2c3/${entry.path}`;
        const content = Buffer.from(entry.content ?? "");
        const header = Buffer.alloc(512);
        header.write(name, 0, "utf8");
        header.write("0000644\0", 100);
        header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
        header.write(entry.mode === "120000" ? "2" : "0", 156);
        header.write("ustar", 257);
        header.fill(" ", 148, 156);
        let sum = 0;
        for (const byte of header) sum += byte;
        header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
        blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
}

/** A fixture of the API of GitHub for the repository acme/pipelines, with the token it saw on each request. */
function fixture(entries: readonly Entry[], opts: { readonly privateRepo?: boolean } = {}) {
    const seen: Array<{ readonly path: string; readonly authorization: string | null }> = [];
    const server = Bun.serve({
        port: 0,
        fetch(request) {
            const url = new URL(request.url);
            seen.push({ path: url.pathname, authorization: request.headers.get("authorization") });
            if (opts.privateRepo === true && request.headers.get("authorization") === null) return new Response("{}", { status: 404 });
            if (url.pathname.startsWith("/repos/acme/pipelines/commits/")) return Response.json({ sha: SHA });
            if (url.pathname === `/repos/acme/pipelines/git/trees/${SHA}`) {
                return Response.json({
                    truncated: false,
                    tree: entries.map((entry) => ({
                        path: entry.path,
                        mode: entry.mode ?? "100644",
                        type: "blob",
                        size: Buffer.byteLength(entry.content ?? ""),
                    })),
                });
            }
            if (url.pathname === `/repos/acme/pipelines/tarball/${SHA}`) return new Response(new Uint8Array(tarball(entries)));
            return new Response("{}", { status: 404 });
        },
    });
    return { url: server.url.origin, seen, stop: () => void server.stop(true) };
}

const ENTRIES: readonly Entry[] = [
    { path: "README.md", content: "# Pipelines\n" },
    { path: "rnaseq/de.R", content: "library(DESeq2)\n" },
    { path: "rnaseq/lib/helpers.R", content: "helper <- function() 1\n" },
];

const roots: string[] = [];
const stops: Array<() => void> = [];
afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(
    entries: readonly Entry[] = ENTRIES,
    opts: { readonly token?: string; readonly limits?: Partial<GithubCloneLimits>; readonly privateRepo?: boolean } = {},
) {
    const root = await mkdtemp(join(tmpdir(), "clone-"));
    roots.push(root);
    const api = fixture(entries, opts);
    stops.push(api.stop);
    const synced: SessionFileWrite[] = [];
    const events: SessionProvenanceEvent[] = [];
    const tool = createCloneGithubRepoTool({
        token: () => Promise.resolve(opts.token),
        apiBase: api.url,
        resolveWorkspaceRoot: () => Promise.resolve(root),
        syncSessionFile: (write) => {
            synced.push(write);
            return okAsync(undefined);
        },
        provenance: { emitSessionEvent: (event) => events.push(event) },
        limits: opts.limits,
    });
    const session = makeSession({ scope: { kind: "analysis", analysisId: "a1", projectId: "p1", threadId: "t1" } });
    return {
        root,
        api,
        tool,
        synced,
        events,
        ctx: { ...makeToolContext().ctx, session, invocationId: "call-clone" },
        approvalCtx: { invocationId: "call-clone", session },
    };
}

describe("clone_github_repo", () => {
    it("asks with the repository, the commit, the count, and the size, and a grant for the repository in each analysis", async () => {
        const { tool, approvalCtx } = await setup();
        const ask = await tool.approval?.({ repository: "acme/pipelines", directory: "rnaseq" }, approvalCtx);
        expect(ask).toMatchObject({
            command: `clone acme/pipelines@${SHA} rnaseq`,
            grantKey: "github-clone:acme/pipelines",
            grantScope: "user",
        });
        expect(ask?.detail).toStartWith("2 files, 39 bytes.");
    });

    it("copies one directory at its commit under imports, syncs each file, and emits one clone event", async () => {
        const { tool, root, ctx, synced, events } = await setup();
        const result = (await tool.execute({ repository: "acme/pipelines", directory: "rnaseq" }, ctx))._unsafeUnwrap();

        const dir = `imports/github/acme/pipelines@${SHA}`;
        expect(result).toEqual({ repository: "acme/pipelines", commit: SHA, path: `${dir}/rnaseq`, files: 2, bytes: 39 });
        expect(await readFile(join(root, dir, "rnaseq/de.R"), "utf8")).toBe("library(DESeq2)\n");
        expect(existsSync(join(root, dir, "README.md"))).toBe(false);
        expect(synced.map((write) => [write.path, write.owner])).toEqual([
            [`${dir}/rnaseq/de.R`, { kind: "analysis" }],
            [`${dir}/rnaseq/lib/helpers.R`, { kind: "analysis" }],
        ]);
        expect(events).toEqual([
            {
                type: "clone-repository",
                analysisId: "a1",
                threadId: "t1",
                invocationId: "call-clone",
                host: "github.com",
                repository: "acme/pipelines",
                commit: SHA,
                directory: "rnaseq",
                files: [
                    { path: `${dir}/rnaseq/de.R`, hash: computeSha256(Buffer.from("library(DESeq2)\n")), size: 16 },
                    { path: `${dir}/rnaseq/lib/helpers.R`, hash: computeSha256(Buffer.from("helper <- function() 1\n")), size: 23 },
                ],
            },
        ]);
    });

    it("gives the same files again for a second clone of the same commit, with no download", async () => {
        const { tool, ctx, api, events } = await setup();
        (await tool.execute({ repository: "acme/pipelines", directory: "rnaseq" }, ctx))._unsafeUnwrap();
        (await tool.execute({ repository: "acme/pipelines", directory: "rnaseq" }, ctx))._unsafeUnwrap();

        expect(api.seen.filter((request) => request.path.includes("/tarball/"))).toHaveLength(1);
        expect(events[1]).toEqual(events[0]);
    });

    it("refuses a selection over its byte limit, and writes no file", async () => {
        const { tool, root, ctx } = await setup(ENTRIES, { limits: { maxBytes: 20 } });
        const result = await tool.execute({ repository: "acme/pipelines", directory: "rnaseq" }, ctx);
        expect(result._unsafeUnwrapErr().error).toBe("The selection holds 39 bytes, and the limit is 20 bytes.");
        expect(existsSync(join(root, "imports"))).toBe(false);
    });

    it("refuses a symlink in the selection, and writes no file", async () => {
        const { tool, root, ctx } = await setup([...ENTRIES, { path: "rnaseq/link", content: "../README.md", mode: "120000" }]);
        const result = await tool.execute({ repository: "acme/pipelines", directory: "rnaseq" }, ctx);
        expect(result._unsafeUnwrapErr().error).toBe("The selection holds the symlink rnaseq/link, and a clone refuses a symlink.");
        expect(existsSync(join(root, "imports"))).toBe(false);
    });

    it("reads a private repository with the github credential, and names it absent or private with none", async () => {
        const anonymous = await setup(ENTRIES, { privateRepo: true });
        const refused = await anonymous.tool.execute({ repository: "acme/pipelines" }, anonymous.ctx);
        expect(refused._unsafeUnwrapErr().error).toBe("The repository acme/pipelines is absent or private, and the github credential cannot read it.");

        const keyed = await setup(ENTRIES, { privateRepo: true, token: "gh-token" });
        expect((await keyed.tool.execute({ repository: "acme/pipelines" }, keyed.ctx)).isOk()).toBe(true);
        expect(keyed.api.seen.every((request) => request.authorization === "Bearer gh-token")).toBe(true);
    });

    it("refuses a repository that is not owner/repo and a directory that leaves the repository", async () => {
        const { tool, ctx } = await setup();
        expect((await tool.execute({ repository: "acme" }, ctx))._unsafeUnwrapErr().error).toBe('The repository "acme" is not owner/repo.');
        expect((await tool.execute({ repository: "acme/pipelines", directory: "../x" }, ctx))._unsafeUnwrapErr().error).toBe(
            'The directory "../x" leaves the repository.',
        );
    });
});

describe("the ledger of a clone copy", () => {
    it("gives each copied file to the host notice and writes no ledger row", async () => {
        const { pool, drop } = await withSchema("clone-ledger");
        const root = await mkdtemp(join(tmpdir(), "clone-ledger-"));
        roots.push(root);
        const api = fixture(ENTRIES);
        stops.push(api.stop);
        const synced: string[] = [];
        try {
            const tool = createCloneGithubRepoTool({
                token: () => Promise.resolve(undefined),
                apiBase: api.url,
                resolveWorkspaceRoot: () => Promise.resolve(root),
                syncSessionFile: withSessionLedger({ pool, embedding: refuseEmbedding(), logger: createCapturingLogger() }, (write) => {
                    synced.push(write.path);
                    return okAsync(undefined);
                }),
            });
            const session = makeSession({ scope: { kind: "analysis", analysisId: "a1", projectId: "p1", threadId: "t1" } });

            const result = await tool.execute(
                { repository: "acme/pipelines", directory: "rnaseq" },
                { ...makeToolContext().ctx, session, invocationId: "call-clone" },
            );

            expect(result.isOk()).toBe(true);
            expect(synced.sort()).toEqual([`imports/github/acme/pipelines@${SHA}/rnaseq/de.R`, `imports/github/acme/pipelines@${SHA}/rnaseq/lib/helpers.R`]);
            const { rows } = await pool.query("SELECT path FROM cortex_artifacts");
            expect(rows).toEqual([]);
        } finally {
            await drop();
        }
    });
});
