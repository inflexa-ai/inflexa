/**
 * clone_github_repo — copy a GitHub repository, or one directory of it, at one commit into `imports/` of the analysis.
 *
 * The tool runs in the harness process, because the sandbox has no egress. It resolves the ref to a commit SHA and
 * reads the tree of that commit before the copy, thus the ask shows the exact size and a broken limit writes nothing.
 * It reads the tarball of the commit as a stream and keeps only the entries under the directory. It runs no `git`.
 * The files land in a temporary directory, which a rename moves into place, thus a stopped copy leaves no partial tree.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { scopeResource } from "../../auth/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import type { Logger } from "../../lib/logger.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { bindSessionEmit, type ProvenanceSeam } from "../../provenance/seam.js";
import { syncWrittenFile, type SyncSessionFile } from "../../workspace/session-files.js";
import type { ResolveWorkspaceRoot } from "../../workspace/paths.js";
import type { AskRequest } from "../approval/contract.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

export const CLONE_GITHUB_REPO_TOOL_ID = "clone_github_repo";

const GITHUB_HOST = "github.com";

/** The limits of one clone. A host can set lower values. */
export type GithubCloneLimits = {
    readonly maxBytes: number;
    readonly maxFiles: number;
    readonly maxFileBytes: number;
};

export const DEFAULT_GITHUB_CLONE_LIMITS: GithubCloneLimits = { maxBytes: 64 * 1024 * 1024, maxFiles: 5_000, maxFileBytes: 16 * 1024 * 1024 };

/** What the clone needs from the composition. */
export type GithubCloneBase = {
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly syncSessionFile?: SyncSessionFile;
    readonly provenance?: ProvenanceSeam;
    readonly limits?: Partial<GithubCloneLimits>;
    /** The origin of the API. Absent: `https://api.github.com`. A test points it at a fixture server. */
    readonly apiBase?: string;
    readonly fetch?: typeof globalThis.fetch;
    readonly logger?: Logger;
};

export type CloneGithubRepoDeps = GithubCloneBase & {
    /** The `github` credential of the owner, read at the call. A public repository needs none. */
    readonly token: () => Promise<string | undefined>;
};

const inputSchema = z.object({
    repository: z.string().min(3).describe("The repository as owner/repo, for example nf-core/rnaseq."),
    ref: z.string().min(1).optional().describe("A branch, a tag, or a commit SHA. Absent: the default branch."),
    directory: z.string().optional().describe("The directory of the repository to copy. Absent: the whole repository."),
});

type Input = z.infer<typeof inputSchema>;

export type CloneGithubRepoOutput = {
    readonly repository: string;
    readonly commit: string;
    /** The analysis-relative directory of the copy. */
    readonly path: string;
    readonly files: number;
    readonly bytes: number;
};

const CommitSchema = z.object({ sha: z.string() });
const TreeSchema = z.object({
    truncated: z.boolean(),
    tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), size: z.number().optional() })),
});

/** The selection of a commit: each file under the directory, with its size. */
type Selection = {
    readonly owner: string;
    readonly repo: string;
    readonly commit: string;
    readonly directory: string;
    readonly files: ReadonlyMap<string, number>;
    readonly bytes: number;
};

const NAME_CHARS = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.");

function isRepoSegment(segment: string): boolean {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    for (let index = 0; index < segment.length; index += 1) if (!NAME_CHARS.has(segment.charAt(index))) return false;
    return true;
}

function parseRepository(repository: string): Result<{ owner: string; repo: string }, ToolError> {
    const parts = repository.trim().split("/");
    const [owner, repo] = parts;
    if (parts.length !== 2 || owner === undefined || repo === undefined || !isRepoSegment(owner) || !isRepoSegment(repo))
        return err({ error: `The repository "${repository}" is not owner/repo.`, retryable: false });
    return ok({ owner, repo });
}

function normalizeDirectory(directory: string | undefined): Result<string, ToolError> {
    const segments = (directory ?? "").split("/").filter((segment) => segment.length > 0 && segment !== ".");
    if (segments.includes("..")) return err({ error: `The directory "${directory ?? ""}" leaves the repository.`, retryable: false });
    return ok(segments.join("/"));
}

function isUnder(path: string, directory: string): boolean {
    return directory === "" || path === directory || path.startsWith(`${directory}/`);
}

export function createCloneGithubRepoTool(deps: CloneGithubRepoDeps): Tool<Input, CloneGithubRepoOutput> {
    const limits: GithubCloneLimits = { ...DEFAULT_GITHUB_CLONE_LIMITS, ...deps.limits };
    const apiBase = deps.apiBase ?? "https://api.github.com";
    const fetchFn = deps.fetch ?? globalThis.fetch;
    const logger = (deps.logger ?? createNoopLogger()).named("clone-github-repo");

    const request = async (path: string, signal?: AbortSignal): Promise<Response> => {
        const token = await deps.token();
        const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
        if (token !== undefined && token.length > 0) headers["Authorization"] = `Bearer ${token}`;
        return fetchFn(`${apiBase}${path}`, { headers, signal, redirect: "follow" });
    };

    const absentOrPrivate = (repository: string): ToolError => ({
        error: `The repository ${repository} is absent or private, and the github credential cannot read it.`,
        retryable: false,
    });

    /** The commit of the ref, and each file under the directory, checked against the limits. */
    const select = async (input: Input, signal?: AbortSignal): Promise<Result<Selection, ToolError>> => {
        const parsed = parseRepository(input.repository);
        if (parsed.isErr()) return err(parsed.error);
        const directory = normalizeDirectory(input.directory);
        if (directory.isErr()) return err(directory.error);
        const { owner, repo } = parsed.value;
        const name = `${owner}/${repo}`;
        let commit: string;
        try {
            const commitResponse = await request(`/repos/${owner}/${repo}/commits/${encodeURIComponent(input.ref ?? "HEAD")}`, signal);
            if (commitResponse.status === 404 || commitResponse.status === 401 || commitResponse.status === 403) return err(absentOrPrivate(name));
            if (!commitResponse.ok) return err({ error: `GitHub answered ${commitResponse.status} for the commit of ${name}.`, retryable: true });
            commit = CommitSchema.parse(await commitResponse.json()).sha;
            const treeResponse = await request(`/repos/${owner}/${repo}/git/trees/${commit}?recursive=1`, signal);
            if (!treeResponse.ok) return err({ error: `GitHub answered ${treeResponse.status} for the tree of ${name}.`, retryable: true });
            const tree = TreeSchema.parse(await treeResponse.json());
            if (tree.truncated) return err({ error: `The tree of ${name} is too large for GitHub to list. Select a smaller directory.`, retryable: false });
            const files = new Map<string, number>();
            let bytes = 0;
            for (const entry of tree.tree) {
                if (!isUnder(entry.path, directory.value)) continue;
                if (entry.mode === "120000")
                    return err({ error: `The selection holds the symlink ${entry.path}, and a clone refuses a symlink.`, retryable: false });
                if (entry.mode === "160000")
                    return err({ error: `The selection holds the submodule ${entry.path}, and a clone refuses a submodule.`, retryable: false });
                if (entry.type !== "blob") continue;
                const size = entry.size ?? 0;
                if (size > limits.maxFileBytes)
                    return err({
                        error: `The file ${entry.path} holds ${size} bytes, and the limit of one file is ${limits.maxFileBytes} bytes.`,
                        retryable: false,
                    });
                files.set(entry.path, size);
                bytes += size;
            }
            if (files.size === 0) return err({ error: `The directory "${directory.value}" of ${name} holds no file.`, retryable: false });
            if (files.size > limits.maxFiles)
                return err({ error: `The selection holds ${files.size} files, and the limit is ${limits.maxFiles}.`, retryable: false });
            if (bytes > limits.maxBytes)
                return err({ error: `The selection holds ${bytes} bytes, and the limit is ${limits.maxBytes} bytes.`, retryable: false });
            return ok({ owner, repo, commit, directory: directory.value, files, bytes });
        } catch (failure) {
            return err({ error: `GitHub did not answer: ${errorMessageOf(failure) ?? "unknown error"}`, retryable: true, cause: failure });
        }
    };

    return defineTool({
        id: CLONE_GITHUB_REPO_TOOL_ID,
        inline: true,
        description:
            "Copy a GitHub repository, or one directory of it, at one commit into imports/github/<owner>/<repo>@<sha>/ of this analysis. " +
            "The user approves each repository. Then read the files there, or import a skill or a template from that path. " +
            "Each read of a copied file links the result to the commit.",
        inputSchema,
        view: { input: (input) => input, result: (_input, result) => result },
        describeCall: (input) =>
            `${input.repository}${input.ref === undefined ? "" : `@${input.ref}`}${input.directory === undefined ? "" : ` ${input.directory}`}`,
        approval: async (input): Promise<AskRequest | undefined> => {
            const selection = await select(input);
            // A call that the check refuses writes nothing, thus `execute` gives the refusal with no question.
            if (selection.isErr()) return undefined;
            const { owner, repo, commit, directory, files, bytes } = selection.value;
            return {
                title: `Copy ${owner}/${repo}${directory === "" ? "" : `/${directory}`} into this analysis`,
                command: `clone ${owner}/${repo}@${commit}${directory === "" ? "" : ` ${directory}`}`,
                detail: `${files.size} files, ${bytes} bytes. An "always" answer lets each later copy of ${owner}/${repo} run with no question, in each analysis.`,
                grantKey: `github-clone:${owner}/${repo}`,
                grantScope: "user",
            };
        },
        execute: async (input, ctx): Promise<Result<CloneGithubRepoOutput, ToolError>> => {
            const selection = await select(input, ctx.signal);
            if (selection.isErr()) return err(selection.error);
            const { owner, repo, commit, directory, files } = selection.value;
            const analysisId = scopeResource(ctx.session.scope).resourceId;
            const root = await deps.resolveWorkspaceRoot(analysisId);
            const cloneDir = `imports/github/${owner}/${repo}@${commit}`;
            const finalDir = join(root, cloneDir);
            const written = (await exists(join(finalDir, directory)))
                ? await readCopied(finalDir, cloneDir, directory)
                : await download({ request, owner, repo, commit, directory, files, limits, finalDir, cloneDir, signal: ctx.signal });
            if (written.isErr()) return err(written.error);
            for (const file of written.value) {
                await syncWrittenFile(deps.syncSessionFile, logger, {
                    session: ctx.session,
                    owner: { kind: "analysis" },
                    path: file.path,
                    hash: file.hash,
                    size: file.content.byteLength,
                    content: file.content,
                });
            }
            bindSessionEmit(
                deps.provenance,
                logger,
            )({
                type: "clone-repository",
                analysisId,
                threadId: ctx.session.scope.threadId,
                invocationId: ctx.invocationId,
                host: GITHUB_HOST,
                repository: `${owner}/${repo}`,
                commit,
                directory,
                files: written.value.map((file) => ({ path: file.path, hash: file.hash, size: file.content.byteLength })),
            });
            return ok({
                repository: `${owner}/${repo}`,
                commit,
                path: directory === "" ? cloneDir : `${cloneDir}/${directory}`,
                files: written.value.length,
                bytes: written.value.reduce((sum, file) => sum + file.content.byteLength, 0),
            });
        },
    });
}

type CopiedFile = { readonly path: string; readonly hash: string; readonly content: Uint8Array };

async function exists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

/** The files of a copy that a clone of the same commit made before. The commit fixes the content, thus nothing downloads. */
async function readCopied(finalDir: string, cloneDir: string, directory: string): Promise<Result<CopiedFile[], ToolError>> {
    const entries = await readdir(join(finalDir, directory), { recursive: true, withFileTypes: true });
    const files: CopiedFile[] = [];
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const relative = join(entry.parentPath, entry.name).slice(finalDir.length + 1);
        const content = await readFile(join(finalDir, relative));
        files.push({ path: `${cloneDir}/${relative}`, hash: computeSha256(content), content });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return ok(files);
}

const TAR_BLOCK = 512;

function tarText(block: Uint8Array, start: number, length: number): string {
    const field = Buffer.from(block.subarray(start, start + length));
    const end = field.indexOf(0);
    return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

function paxPath(data: Buffer): string | undefined {
    for (const line of data.toString("utf8").split("\n")) {
        const record = line.slice(line.indexOf(" ") + 1);
        if (record.startsWith("path=")) return record.slice("path=".length);
    }
    return undefined;
}

/** A reader of exact byte counts over a stream of chunks. It holds one chunk of the stream at a time. */
class ByteReader {
    private buffered = Buffer.alloc(0);
    private readonly iterator: AsyncIterator<Uint8Array>;

    constructor(source: AsyncIterable<Uint8Array>) {
        this.iterator = source[Symbol.asyncIterator]();
    }

    async take(count: number): Promise<Buffer | undefined> {
        while (this.buffered.length < count) {
            const next = await this.iterator.next();
            if (next.done === true) return undefined;
            this.buffered = Buffer.concat([this.buffered, Buffer.from(next.value)]);
        }
        const taken = this.buffered.subarray(0, count);
        this.buffered = this.buffered.subarray(count);
        return taken;
    }
}

/** Download the tarball of the commit, and keep each selected file. The bytes of each file must match the tree. */
async function download(args: {
    readonly request: (path: string, signal?: AbortSignal) => Promise<Response>;
    readonly owner: string;
    readonly repo: string;
    readonly commit: string;
    readonly directory: string;
    readonly files: ReadonlyMap<string, number>;
    readonly limits: GithubCloneLimits;
    readonly finalDir: string;
    readonly cloneDir: string;
    readonly signal?: AbortSignal;
}): Promise<Result<CopiedFile[], ToolError>> {
    const temp = join(dirname(args.finalDir), `.clone-${randomUUID()}`);
    try {
        const response = await args.request(`/repos/${args.owner}/${args.repo}/tarball/${args.commit}`, args.signal);
        if (!response.ok || response.body === null) return err({ error: `GitHub answered ${response.status} for the tarball.`, retryable: true });
        const reader = new ByteReader(Readable.from(chunksOf(response.body)).pipe(createGunzip()));
        const copied: CopiedFile[] = [];
        let total = 0;
        let longName: string | undefined;
        for (;;) {
            const header = await reader.take(TAR_BLOCK);
            if (header === undefined || header.every((byte) => byte === 0)) break;
            const size = Number.parseInt(tarText(header, 124, 12).trim() || "0", 8);
            if (!Number.isSafeInteger(size) || size < 0) return err({ error: "The tarball has a header with no valid size.", retryable: false });
            const padding = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK - size;
            const type = String.fromCharCode(header[156] ?? 0);
            const prefix = tarText(header, 257, 6) === "ustar" ? tarText(header, 345, 155) : "";
            const name = longName ?? (prefix === "" ? tarText(header, 0, 100) : `${prefix}/${tarText(header, 0, 100)}`);
            const keepData = type === "L" || type === "x" || type === "g";
            const isFile = type === "0" || type === "\0" || type === "7";
            // The tarball of GitHub puts each entry under one top directory, `<owner>-<repo>-<sha>/`.
            const path = name.slice(name.indexOf("/") + 1);
            const selected = isFile && args.files.has(path);
            if (selected && size > args.limits.maxFileBytes) return err({ error: `The file ${path} is over the limit of one file.`, retryable: false });
            const data = keepData || selected ? await reader.take(size + padding) : await skip(reader, size + padding);
            if (data === undefined) return err({ error: "The tarball ends inside an entry.", retryable: true });
            if (type === "L") {
                longName = tarText(data, 0, size);
                continue;
            }
            if (type === "x") {
                longName = paxPath(data.subarray(0, size)) ?? longName;
                continue;
            }
            longName = undefined;
            if (!selected) continue;
            const content = data.subarray(0, size);
            total += size;
            if (total > args.limits.maxBytes) return err({ error: "The copy is over its byte limit.", retryable: false });
            await mkdir(dirname(join(temp, path)), { recursive: true });
            await writeFile(join(temp, path), content);
            copied.push({ path: `${args.cloneDir}/${path}`, hash: computeSha256(content), content: new Uint8Array(content) });
        }
        if (copied.length !== args.files.size) return err({ error: "The tarball does not hold each file of the tree of the commit.", retryable: true });
        await mkdir(dirname(args.finalDir), { recursive: true });
        if (await exists(args.finalDir)) {
            // A copy of a different directory of the same commit exists: the new directory joins it.
            await mkdir(dirname(join(args.finalDir, args.directory)), { recursive: true });
            await rename(join(temp, args.directory), join(args.finalDir, args.directory));
        } else {
            await rename(temp, args.finalDir);
        }
        copied.sort((a, b) => a.path.localeCompare(b.path));
        return ok(copied);
    } catch (failure) {
        return err({ error: `The copy failed: ${errorMessageOf(failure) ?? "unknown error"}`, retryable: true, cause: failure });
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}

/** The chunks of a body, one at a time. */
async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
    }
}

/** Read past `count` bytes in bounded chunks. Gives `undefined` when the stream ends first. */
async function skip(reader: ByteReader, count: number): Promise<Buffer | undefined> {
    let left = count;
    while (left > 0) {
        const part = await reader.take(Math.min(left, 64 * 1024));
        if (part === undefined) return undefined;
        left -= part.length;
    }
    return Buffer.alloc(0);
}
