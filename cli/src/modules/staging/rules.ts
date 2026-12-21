import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, normalize, win32 } from "node:path";
import { randomUUIDv7 } from "bun";
import { err, ok, type Result } from "neverthrow";
import PQueue from "p-queue";

import { dataRoot, env } from "../../lib/env.ts";
import { canonicalPath, isRootPath, pathFormOf, pathSeparator } from "../../lib/paths.ts";
import { isRemovedCodePoint } from "../../lib/project_name.ts";
import { foldEntry, RECORD_KEY_MAX_BYTES } from "../../lib/source_entry.ts";
import type { ItemRef, SourceRule } from "../../types/source.ts";
import { fileIdentityOf } from "./staging.ts";

/** A path that the rules let in: its canonical real path, and whether it is a folder. */
export type CheckedSource = { realPath: string; isFolder: boolean };

/**
 * The `(st_dev, st_ino)` of a folder, as one string, thus a second path to one folder compares equal. The stat is
 * `bigint`, because a 64-bit inode number of NTFS, XFS, or Btrfs loses bits in a double, and two folders compare equal.
 */
type Identity = string;

/** The folders that the rules protect, read from the disk at each check, thus a moved data root counts. */
export type ProtectedFolders = {
    /** The home folder and each folder above it, with the root folder. */
    readonly homeAndAbove: ReadonlySet<Identity>;
    /** The data root, the default data root, and the config folder. */
    readonly cliFolders: ReadonlySet<Identity>;
    /** The folders of {@link cliFolders}, and each folder above them. */
    readonly cliFoldersAndAbove: ReadonlySet<Identity>;
    /** The real paths of the home folder and of each folder above it, for the rules that read no disk. */
    readonly homeRealPaths: ReadonlySet<string>;
    /** The real paths of the folders of the CLI and of each folder above them, for the rules that read no disk. */
    readonly cliRealPaths: ReadonlySet<string>;
};

/** The protected folders of the CLI: the home folder, the data root, the default data root, and the config folder. */
const DEFAULT_PROTECTED_PATHS = { home: homedir(), cli: [dataRoot.path, dataRoot.defaultPath, dirname(env.configPath)] } as const;

async function identityOf(path: string): Promise<Identity | null> {
    return stat(path, { bigint: true }).then(
        (facts) => fileIdentityOf(facts),
        () => null,
    );
}

/** Each folder from `path` up to the root folder, `path` first. */
function selfAndAbove(path: string): string[] {
    const chain = [path];
    for (let parent = dirname(path); parent !== chain.at(-1); parent = dirname(parent)) chain.push(parent);
    return chain;
}

async function identitiesOf(paths: readonly string[]): Promise<Set<Identity>> {
    const found = await Promise.all(paths.map(identityOf));
    return new Set(found.flatMap((identity) => (identity === null ? [] : [identity])));
}

/**
 * Read the identities of the protected folders. A protected folder that does not exist protects nothing, because
 * no source can be at, under, or above a folder that is not there.
 */
export async function readProtectedFolders(paths: { home: string; cli: readonly string[] } = DEFAULT_PROTECTED_PATHS): Promise<ProtectedFolders> {
    const cliReal = (await Promise.all(paths.cli.map((path) => realpath(path).catch(() => null)))).flatMap((path) => (path === null ? [] : [path]));
    const homeReal = await realpath(paths.home).catch(() => paths.home);
    const homeChain = selfAndAbove(homeReal);
    const cliChains = cliReal.flatMap(selfAndAbove);
    return {
        homeAndAbove: await identitiesOf(homeChain),
        cliFolders: await identitiesOf(cliReal),
        cliFoldersAndAbove: await identitiesOf(cliChains),
        homeRealPaths: new Set(homeChain),
        cliRealPaths: new Set(cliChains),
    };
}

/**
 * True when the records of the harness refuse `path`: more than 1024 bytes, or a code point of the name rule, a byte
 * order mark, or a backslash (the check of `cortex_source_files.path`). A source whose path breaks it would stage a
 * file that no record can name, and a write of a page with such a path fails as a whole.
 */
export function breaksPathRule(path: string): boolean {
    if (Buffer.byteLength(path) > RECORD_KEY_MAX_BYTES) return true;
    for (const char of path) {
        const code = char.codePointAt(0) ?? 0;
        if (isRemovedCodePoint(code) || code === 0xfeff || char === "\\") return true;
    }
    return false;
}

/** The segments of a host path, split with the separator of its form, thus a win32 path splits on each platform. */
function hostSegments(path: string): string[] {
    return path.split(pathSeparator(pathFormOf(path) ?? "posix"));
}

/** The path rule on a host path: the length of the whole path, and the characters of each segment. */
function breaksHostPathRule(path: string): boolean {
    return Buffer.byteLength(path) > RECORD_KEY_MAX_BYTES || hostSegments(path).some(breaksPathRule);
}

/** True when a segment of the absolute `path` starts with a dot. */
function hasDotSegment(path: string): boolean {
    return hostSegments(path).some((segment) => segment.startsWith("."));
}

/**
 * True when an agent path on win32 is not relative: absolute, a share, or with a drive (`C:x`). Such a path can name a
 * network server, whose SMB sign-in can send a response of the NTLM sign-in of the person, thus the rules refuse it
 * before any call on the disk.
 */
function isWin32AgentEscape(given: string): boolean {
    return win32.parse(given).root !== "";
}

/** How a path reaches the rules: a person gives an absolute path, and the agent can give a path relative to the folder of its analysis. */
export type SourceRequest = { given: string; agentBase: string | null };

/**
 * Apply the source rules of the project-sources spec to a given path. The path is normalized first (a relative
 * path of the agent joined to the real path of the folder of the analysis), the dot rule reads the normalized path,
 * `realpath(3)` resolves it with no open of a file, and the rules of an identity read the real path and each folder
 * above it. Thus one location gets one answer, whatever the form of its path, and a bind mount or a second path of
 * a protected folder is refused too.
 */
export async function checkSourcePath(request: SourceRequest, folders: ProtectedFolders): Promise<Result<CheckedSource, SourceRule>> {
    const base = request.agentBase;
    if (base === null && !isAbsolute(request.given)) return err("unresolved");
    const win32Agent = base !== null && pathFormOf(base) === "win32";
    if (win32Agent && isWin32AgentEscape(request.given)) return err("not_real_path");
    const normalized = base === null ? normalize(request.given) : (canonicalPath(request.given, base) ?? "");
    if (normalized === "") return err("unresolved");
    if (hasDotSegment(normalized)) return err("dot_segment");
    if (breaksHostPathRule(normalized)) return err("path_rule");
    const realPath = await realpath(normalized).catch(() => null);
    if (realPath === null) return err("unresolved");
    // `realpath` gives the case of the disk on win32, thus only a difference other than the case is a link.
    if (base !== null && (win32Agent ? foldEntry(realPath) !== foldEntry(normalized) : realPath !== normalized)) return err("not_real_path");
    if (isRootPath(realPath)) return err("root_or_home");
    if (hasDotSegment(realPath)) return err("dot_segment");
    if (breaksHostPathRule(realPath)) return err("path_rule");
    const facts = await stat(realPath, { bigint: true }).catch(() => null);
    if (facts === null) return err("unresolved");
    const own = fileIdentityOf(facts);
    if (folders.homeAndAbove.has(own)) return err("root_or_home");
    if (folders.cliFoldersAndAbove.has(own)) return err("protected_folder");
    const above = await identitiesOf(selfAndAbove(dirname(realPath)));
    for (const identity of above) if (folders.cliFolders.has(identity)) return err("protected_folder");
    return ok({ realPath, isFolder: facts.isDirectory() });
}

/**
 * The rules that read no disk, for a source with no pass in the channel: the dot rule, the path rule, and a compare of
 * the stored path with the real paths of the protected folders and of each folder above them. The other rules need the
 * disk, and the first pass applies them.
 */
export function stringRuleOf(storedPath: string, folders: Pick<ProtectedFolders, "homeRealPaths" | "cliRealPaths">): SourceRule | null {
    if (isRootPath(storedPath)) return "root_or_home";
    if (hasDotSegment(storedPath)) return "dot_segment";
    if (breaksHostPathRule(storedPath)) return "path_rule";
    if (folders.homeRealPaths.has(storedPath)) return "root_or_home";
    if (folders.cliRealPaths.has(storedPath)) return "protected_folder";
    return null;
}

/** A path that a source rule refused, and the rule. */
export type RefusedSource = { path: string; rule: SourceRule };

/** How many paths of one request the rules check at one time. */
const CHECK_WIDTH = 8;

/**
 * Apply the source rules to each path of a request, at most {@link CHECK_WIDTH} at one time, and give an item
 * reference with a new id for each path, in the order of `paths`. The first refused path refuses the request. The
 * add keeps the id of a path that the source holds already.
 */
export async function checkSourcePaths(paths: readonly string[], agentBase: string | null): Promise<Result<ItemRef[], RefusedSource>> {
    if (paths.length === 0) return ok([]);
    const folders = await readProtectedFolders();
    const queue = new PQueue({ concurrency: CHECK_WIDTH });
    const checked = await Promise.all(paths.map((given) => queue.add(() => checkSourcePath({ given, agentBase }, folders))));
    const refs: ItemRef[] = [];
    for (const [index, result] of checked.entries()) {
        // `checked` has one result for each path, in the order of `paths`.
        if (result.isErr()) return err({ path: paths[index] ?? "", rule: result.error });
        refs.push({ id: randomUUIDv7(), path: result.value.realPath, isDir: result.value.isFolder });
    }
    return ok(refs);
}
