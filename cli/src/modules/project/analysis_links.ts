import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

import { err, ok, ResultAsync, type Result } from "neverthrow";

import type { DbError } from "../../db/errors.ts";
import { getAnalysis, getProjectDownloads } from "../../db/primary_query.ts";
import { errnoCode, type FsError } from "../../lib/fs.ts";
import { foldEntry } from "../../lib/source_entry.ts";
import type { Analysis } from "../../types/analysis.ts";
import { ABSENT_CODES, contains, locateWorkspaceReadRoot } from "../analysis/boundary.ts";
import { downloadFolderOf } from "./folders.ts";
import { sourcePlacesOf } from "./project.ts";

// The links of an analysis. An agent can write into the workspace of the analysis and into the download folder of the
// project, thus a link there can be the work of a script. A link in each other folder is the work of the person.

/** The most links that one path can go through, the limit of Linux. */
const MAX_LINKS = 40;

/** The disk reads of the walk. A test replaces one to swap a file for a link between two reads. */
export type LinkReads = {
    readonly lstat: (path: string) => Promise<{ isSymbolicLink(): boolean; isFile(): boolean }>;
    readonly readlink: (path: string) => Promise<string>;
    readonly realpath: (path: string) => Promise<string>;
};

/** The production {@link LinkReads}. */
export const DEFAULT_LINK_READS: LinkReads = { lstat, readlink, realpath };

/** The folders that an agent can write. `complete` is false when the disk does not show one of them now. */
type AgentFolders = { readonly paths: readonly string[]; readonly complete: boolean };

async function agentFoldersOf(analysis: Analysis): Promise<Result<AgentFolders, DbError>> {
    const paths: string[] = [];
    let complete = true;
    const workspace = await locateWorkspaceReadRoot(analysis.id);
    if (workspace.isErr()) return err(workspace.error);
    if (workspace.value === null) complete = false;
    else paths.push(workspace.value.canonical);
    const settings = getProjectDownloads(analysis.projectId);
    if (settings.isErr()) return err(settings.error);
    if (settings.value === null) return ok({ paths, complete });
    const downloads = await downloadFolderOf(settings.value, analysis.anchorId);
    if (downloads.isOk()) {
        const { path } = downloads.value;
        const canonical = await realpath(path).catch((cause: unknown) => (ABSENT_CODES.has(errnoCode(cause) ?? "") ? path : null));
        if (canonical === null) complete = false;
        else paths.push(canonical);
    } else if (downloads.error.type !== "folder_unusable") return err(downloads.error);
    else if (downloads.error.offDisk) complete = false;
    return ok({ paths, complete });
}

/** `path` in the spelling of the disk, or `null` when a link in it leads to a different place now. */
async function spellingOf(path: string, reads: LinkReads): Promise<string | null> {
    const real = await reads.realpath(path);
    return foldEntry(real) === foldEntry(path) ? real : null;
}

/**
 * The path that `absPath` leads to, and whether it goes through a link that an agent can write. It walks the path by hand,
 * because `realpath` does not tell where a link was. The result is the walked path and not its `realpath`: a script can
 * put a link into the path at each moment, and `realpath` would obey that link with no test of it.
 */
async function followLinks(absPath: string, folders: AgentFolders, reads: LinkReads): Promise<{ path: string; isFile: boolean; throughAgentLink: boolean }> {
    let current = parse(absPath).root;
    const rest = absPath.slice(current.length).split(sep).reverse();
    let links = 0;
    let isFile = false;
    let throughAgentLink = false;
    for (let name = rest.pop(); name !== undefined; name = rest.pop()) {
        if (name === "" || name === ".") continue;
        if (name === "..") {
            current = dirname(current);
            isFile = false;
            continue;
        }
        const next = join(current, name);
        const facts = await reads.lstat(next);
        if (!facts.isSymbolicLink()) {
            current = next;
            isFile = facts.isFile();
            continue;
        }
        links += 1;
        if (links > MAX_LINKS) throw Object.assign(new Error(`too many links in ${absPath}`), { code: "ELOOP" });
        // Two spellings of one folder count as one folder here. On a disk that tells them apart, this only tests more links.
        const holders = [current, await reads.realpath(current)].map(foldEntry);
        throughAgentLink ||= !folders.complete || folders.paths.some((folder) => holders.some((holder) => contains(foldEntry(folder), holder)));
        // The parts of the target stay as they are: a `..` after a link starts from the target of that link.
        const target = (await reads.readlink(next)).replaceAll("/", sep);
        const { root } = parse(target);
        // `D:name` of Windows starts from the current folder of that drive, which only its process knows.
        if (root !== "" && !isAbsolute(target)) throw Object.assign(new Error(`the link ${next} names no fixed place`), { code: "ENOENT" });
        if (isAbsolute(target)) current = resolve(parse(current).root, root);
        rest.push(...target.slice(root.length).split(sep).reverse());
    }
    return { path: current, isFile, throughAgentLink };
}

/** Where a path of an analysis leads: a path with no link, or outside the project through a link that an agent can write. */
export type AnalysisPath = { type: "at"; path: string } | { type: "outside_project" };

/**
 * Where `absPath` leads for a read of an analysis. A link in the workspace or in the download folder must end in the
 * workspace, in the download folder, or in the Local files of the project. Each other link, and a path with no link, can
 * lead to each place. When the disk does not show one of these folders now, the rule applies to each link, because the
 * link can be in that folder. The error of an absent path is an `io_failed` with the code of the operating system.
 */
export async function analysisPathOf(
    analysisId: string,
    absPath: string,
    reads: LinkReads = DEFAULT_LINK_READS,
): Promise<Result<AnalysisPath | null, DbError | FsError>> {
    const analysis = getAnalysis(analysisId);
    if (analysis.isErr()) return err(analysis.error);
    if (analysis.value === null) return ok(null);
    const { projectId } = analysis.value;
    const folders = await agentFoldersOf(analysis.value);
    if (folders.isErr()) return err(folders.error);
    return ResultAsync.fromPromise(
        followLinks(absPath, folders.value, reads).then(async (end) => ({
            ...end,
            spelling: end.throughAgentLink ? await spellingOf(end.path, reads) : null,
        })),
        (cause): FsError => ({ type: "io_failed", op: "analysisPathOf", cause }),
    ).andThen(({ path, throughAgentLink, spelling, isFile }): Result<AnalysisPath, DbError> => {
        if (!throughAgentLink) return ok({ type: "at", path });
        if (spelling === null) return ok({ type: "outside_project" });
        if (folders.value.paths.some((folder) => contains(folder, spelling))) return ok({ type: "at", path });
        return sourcePlacesOf(projectId, [{ path: spelling, isFile }]).map((places) =>
            places.has(spelling) ? { type: "at", path } : { type: "outside_project" },
        );
    });
}
