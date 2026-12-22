/**
 * The copy of a GitHub repository, or of one directory of it, at one commit. It reads the tree of the commit before the
 * copy, thus the ask shows the exact size and a broken limit transfers nothing. It reads the tarball of the commit as a
 * stream, and it runs no `git`.
 */

import { createGunzip } from "node:zlib";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { formatBytes } from "../input-scan/scan.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import { errorMessageOf } from "../lib/thrown.js";
import { describeExtractRefusal, extractTarStream, type ExtractedFile } from "../tools/script/archive.js";
import { openStream, readText, type NetworkOpts, type RequestFailure, type RequestHeaders } from "./request.js";

export const GITHUB_HOST = "github.com";
const API_HOST = "api.github.com";
const API = `https://${API_HOST}`;
const TREE_MAX_BYTES = 64 * 1024 * 1024;

/** The limits of one copy. A host can set lower values. */
export type GithubLimits = { readonly maxBytes: number; readonly maxFiles: number; readonly maxFileBytes: number };

export const DEFAULT_GITHUB_LIMITS: GithubLimits = { maxBytes: 64 * 1024 * 1024, maxFiles: 5_000, maxFileBytes: 16 * 1024 * 1024 };

/** The `github` credential of the owner, read when a call runs. A public repository needs none. */
export type GithubToken = () => Promise<string | undefined>;

export type RepositoryRequest = { readonly repository: string; readonly ref?: string; readonly directory?: string };

/** The files of a repository that a copy takes, by their path in the repository. */
export type RepositorySelection = {
    /** `<owner>/<repo>`. */
    readonly repository: string;
    readonly commit: string;
    /** The directory, or empty for the whole repository. */
    readonly directory: string;
    readonly files: ReadonlyMap<string, number>;
    readonly bytes: number;
    /** The files that a segment with a leading dot below the directory leaves out. */
    readonly hidden: number;
};

const TreeSchema = z.object({
    truncated: z.boolean(),
    tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), size: z.number().optional() })),
});

const NAME_CHARS = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.");

function isRepoSegment(segment: string): boolean {
    return segment !== "" && segment !== "." && segment !== ".." && Array.from(segment).every((char) => NAME_CHARS.has(char));
}

/** The request with a checked repository and a normalized directory, or the reason that it is refused before any request. */
export function checkRepository(request: RepositoryRequest): Result<Required<Omit<RepositoryRequest, "ref">> & { readonly ref: string }, string> {
    const parts = request.repository.trim().split("/");
    if (parts.length !== 2 || !parts.every(isRepoSegment)) return err(`The repository "${request.repository}" is not owner/repo.`);
    const segments = (request.directory ?? "").split("/").filter((segment) => segment !== "" && segment !== ".");
    if (segments.includes("..")) return err(`The directory "${request.directory ?? ""}" leaves the repository.`);
    return ok({ repository: parts.join("/"), directory: segments.join("/"), ref: request.ref ?? "HEAD" });
}

/** The path below the directory of the copy, or `undefined` for a path outside it. A directory that names a file gives the name of the file. */
export function pathInDirectory(path: string, directory: string): string | undefined {
    if (directory === "") return path;
    if (path === directory) return path.slice(path.lastIndexOf("/") + 1);
    return path.startsWith(`${directory}/`) ? path.slice(directory.length + 1) : undefined;
}

export function isHiddenPath(path: string): boolean {
    return path.split("/").some((segment) => segment.startsWith("."));
}

function apiHeaders(token: string | undefined, accept: string): (host: string) => RequestHeaders {
    const api: Record<string, string> = { accept, "x-github-api-version": "2022-11-28" };
    if (token !== undefined && token !== "") api["authorization"] = `Bearer ${token}`;
    return (host) => (host === API_HOST ? api : {});
}

function apiFailure(repository: string, what: string, failure: RequestFailure): string {
    if (failure.status === 404 || failure.status === 401 || failure.status === 403) {
        return `The repository ${repository} or its ref is absent or private, and the github credential cannot read it (HTTP ${failure.status}).`;
    }
    return `GitHub gave no ${what} of ${repository}: ${failure.reason}.`;
}

/** The commit that the ref of a request names now. */
export async function commitOf(request: RepositoryRequest, token: GithubToken, network: NetworkOpts, signal: AbortSignal): Promise<Result<string, string>> {
    const checked = checkRepository(request);
    if (checked.isErr()) return err(checked.error);
    const { repository, ref } = checked.value;
    const url = new URL(`${API}/repos/${repository}/commits/${encodeURIComponent(ref)}`);
    const commit = await readText(url, 1024, network, signal, apiHeaders(await token(), "application/vnd.github.sha"));
    if (commit.isErr()) return err(apiFailure(repository, "commit", commit.error));
    const sha = commit.value.text.trim();
    return isRepoSegment(sha) ? ok(sha) : err(`GitHub gave no commit of ${repository} for "${ref}".`);
}

/** Each file under the directory at the commit, checked against the limits. */
export async function selectRepository(
    request: RepositoryRequest,
    commit: string,
    token: GithubToken,
    limits: GithubLimits,
    network: NetworkOpts,
    signal: AbortSignal,
): Promise<Result<RepositorySelection, string>> {
    const checked = checkRepository(request);
    if (checked.isErr()) return err(checked.error);
    const { repository, directory } = checked.value;
    const secret = await token();
    const treeUrl = new URL(`${API}/repos/${repository}/git/trees/${commit}?recursive=1`);
    const page = await readText(treeUrl, TREE_MAX_BYTES, network, signal, apiHeaders(secret, "application/vnd.github+json"));
    if (page.isErr()) return err(apiFailure(repository, "tree", page.error));
    const tree = safeParseJsonAs(page.value.text, TreeSchema);
    if (!tree.success || tree.data.truncated) return err(`The tree of ${repository} is too large to list. Select a smaller directory.`);

    const files = new Map<string, number>();
    let bytes = 0;
    let hidden = 0;
    for (const entry of tree.data.tree) {
        const below = pathInDirectory(entry.path, directory);
        if (below === undefined) continue;
        if (entry.mode === "120000") return err(`The selection holds the symlink ${entry.path}, and a download refuses a symlink.`);
        if (entry.mode === "160000") return err(`The selection holds the submodule ${entry.path}, and a download refuses a submodule.`);
        if (entry.type !== "blob") continue;
        if (isHiddenPath(below) && entry.path !== directory) {
            hidden += 1;
            continue;
        }
        const size = entry.size ?? 0;
        if (size > limits.maxFileBytes) {
            return err(`The file ${entry.path} holds ${formatBytes(size)}, and the limit of one file is ${formatBytes(limits.maxFileBytes)}.`);
        }
        files.set(entry.path, size);
        bytes += size;
    }
    if (files.size === 0) return err(`The directory "${directory}" of ${repository} holds no file.`);
    if (files.size > limits.maxFiles) return err(`The selection holds ${files.size} files, and the limit is ${limits.maxFiles}.`);
    if (bytes > limits.maxBytes) return err(`The selection holds ${formatBytes(bytes)}, and the limit is ${formatBytes(limits.maxBytes)}.`);
    return ok({ repository, commit, directory, files, bytes, hidden });
}

/** Copy each file of the selection into `dest`, at its path in the repository. Gives also the count of the files whose name clashes on this disk. */
export async function copyRepository(
    selection: RepositorySelection,
    dest: string,
    token: GithubToken,
    limits: GithubLimits,
    network: NetworkOpts,
    signal: AbortSignal,
    /** The reason that a file of `fileBytes`, after `bytes` of this copy, breaks a limit of the host, or `undefined`. */
    hostRefusal: (fileBytes: number, bytes: number) => string | undefined,
): Promise<Result<{ readonly files: readonly ExtractedFile[]; readonly clashes: number }, string>> {
    const url = new URL(`${API}/repos/${selection.repository}/tarball/${selection.commit}`);
    const body = await openStream(url, apiHeaders(await token(), "application/vnd.github+json"), network, signal);
    if (body.isErr()) return err(apiFailure(selection.repository, "tarball", body.error));
    const gunzip = createGunzip();
    body.value.on("error", (cause) => gunzip.destroy(cause));
    try {
        const extracted = await extractTarStream(body.value.pipe(gunzip), dest, {
            // The tarball of GitHub puts each entry under one top directory, `<owner>-<repo>-<sha>/`.
            place: ([, ...segments]) => (selection.files.has(segments.join("/")) ? segments : null),
            maxFiles: limits.maxFiles,
            byteRefusal: (bytes, fileBytes) =>
                bytes + fileBytes > limits.maxBytes || fileBytes > limits.maxFileBytes
                    ? "The tarball is larger than the tree of the commit."
                    : hostRefusal(fileBytes, bytes),
        });
        if (extracted.isErr()) return err(`The copy of ${selection.repository} failed: ${describeExtractRefusal(extracted.error)}.`);
        const { files, clashes } = extracted.value;
        if (files.length + clashes !== selection.files.size) return err("The tarball does not hold each file of the tree of the commit.");
        return ok({ files, clashes });
    } catch (cause) {
        if (signal.aborted) throw cause;
        return err(`The copy of ${selection.repository} broke: ${errorMessageOf(cause) ?? "unknown error"}.`);
    } finally {
        body.value.destroy();
    }
}
