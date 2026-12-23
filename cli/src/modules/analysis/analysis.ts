import { randomUUIDv7 } from "bun";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { err, ok, Result, ResultAsync } from "neverthrow";
import type { Analysis } from "../../types/analysis.ts";
import type { Project, ProjectId } from "../../types/project.ts";
import type { ItemRef } from "../../types/source.ts";
import type { Str256, IdOrName } from "../../lib/types.ts";
import type { DbError } from "../../db/errors.ts";
import {
    findAnalysesByRef,
    findProjectByRef,
    getProjectOfAnchor,
    listAnalysesByAnchor,
    listAnalysesByProject,
    listAnalyses,
    listAnalysisPage,
} from "../../db/primary_query.ts";
import { deleteAnchor, insertAnalysis, NEUTRAL_ANALYSIS_NAME, type AddedItem } from "../../db/primary_mutation.ts";
import { currentUserActor } from "../prov/prov.ts";
import { analysisFarmPath, describeFarmCompositionError, makeEmptyFarm, removeAnalysisFarm } from "../libs/composition.ts";
import { Bus } from "../../lib/bus.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { isDirWritable, mkdirNewAsync, mkdirResultAsync, pathExistsAsync, rmdirIfEmptyAsync, unlinkResultAsync } from "../../lib/fs.ts";
import { displayPath, folderNameOfProject } from "../../lib/project_name.ts";
import { canonicalPathAsync, markerPath } from "../../lib/paths.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, consistsOf } from "../../lib/text.ts";
import { anchorNewFolder, getOrCreateAnchorForCwd, resolveAnchor } from "../anchor/anchor.ts";
import { findMarkerUpwards, readMarker } from "../anchor/marker.ts";
import { DEFAULT_JOIN_CHECK_OPTS, folderOnOtherFileSystem, lockFirstFolder, lockFolder, lockProjects, type JoinCheckOpts } from "../project/project.ts";
import { copyConsented, copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts, type CopyWarning } from "../staging/link.ts";
import { checkSourcePaths, type RefusedSource } from "../staging/rules.ts";
import { defaultOutputSubdir, type WorkspaceError } from "./output.ts";

/** Args for {@link createAnalysis}. `name` is validated to {@link Str256} at the CLI boundary. */
export type CreateAnalysisInput = {
    /** Becomes the analysis's home anchor. Must be writable — the workspace lives under it. Absent: the folder of the named project, which the creation makes when the project has none. */
    cwd?: string;
    /** Human label; drives the slug. Absent: the first free `Untitled analysis` name of the project, until the goal gives a name. */
    name?: Str256;
    /** Absolute paths to add as items of the Local files source of the project. Omitted or empty adds nothing: an item is never a default. */
    sourcePaths?: readonly string[];
    /** The project that the person named. Absent: the project of the folder, else a new project of the folder. */
    projectId?: ProjectId;
    /** The consent of the person to a copy: the paths of the copy warning that the person saw. */
    copyPaths?: readonly string[];
};

/**
 * A new analysis: its project, whether the creation made that project, and the items that it added to the Local files
 * source of the project, which is `null` when the creation added no item to a project with no source.
 */
export type CreatedAnalysis = {
    analysis: Analysis;
    project: Project;
    projectCreated: boolean;
    sourceId: string | null;
    items: AddedItem[];
    /** The copy warning of `sourcePaths`, which the person consented to, or `null`. */
    copyWarning: string | null;
};

/**
 * Why a creation wrote no analysis, beyond {@link WorkspaceError}:
 *
 * - `source_refused` — a source rule refused a path of `sourcePaths`.
 * - `project_gone` — the named project was deleted before the write.
 * - `project_has_folder` — the project got its first folder from another creation, and lost it again before this one read it.
 * - `other_file_system` — `folder` holds an analysis of the project on another file system than the new analysis.
 * - `copy_unconsented` — staging must copy `sourcePaths`, and `copyPaths` does not name each path of the copy warning.
 */
export type CreateAnalysisError =
    | WorkspaceError
    | ({ type: "source_refused" } & RefusedSource)
    | { type: "project_gone" }
    | { type: "project_has_folder" }
    | { type: "other_file_system"; folder: string }
    | { type: "copy_unconsented"; copyWarning: CopyWarning };

const SLUG_CHARS = ASCII_LOWERCASE + ASCII_DIGITS;

/**
 * Kebab/lowercase a name into a URL-safe slug. A symbol-only name (which slugs to empty) falls back
 * to a generated `analysis-<6 hex>` handle (from a randomUUIDv7 slice) so every analysis still has a
 * stable slug.
 */
export function makeBaseSlug(name: string): string {
    const words: string[] = [];
    let word = "";
    for (const char of name.toLowerCase().normalize("NFKD")) {
        if (consistsOf(char, SLUG_CHARS)) word += char;
        else if (word !== "") {
            words.push(word);
            word = "";
        }
    }
    if (word !== "") words.push(word);
    const slug = words.join("-");
    if (slug) return slug;
    return `analysis-${randomUUIDv7().slice(-6).toLowerCase()}`;
}

/**
 * A slug free for `name` within the anchor `anchor.id`, suffixing `-2`, `-3`, … past collisions. The whole
 * workspace lives at `<anchor>/.inflexa/analyses/<slug>/`, so two analyses sharing an anchor must
 * not share a slug.
 *
 * A slug whose workspace folder exists under `anchor.path` is also taken, though no row names it: the database
 * can be deleted or restored while the folders stay, and a new analysis must not inherit the `data/` and `runs/`
 * of an old one. `anchor.path` is `null` for an anchor folder that cannot be located, and then only the rows count.
 */
export function uniqueSlugForAnchor(anchor: { id: string; path: string | null }, name: string): ResultAsync<string, DbError> {
    const base = makeBaseSlug(name);
    return listAnalysesByAnchor(anchor.id).asyncMap(async (existing) => {
        const taken = new Set(existing.map((a) => a.slug));
        const anchorPath = anchor.path;
        // One candidate at a time: each `stat` is a miss except the last, and the count of folders left behind is small.
        for (let i = 1; ; i++) {
            const candidate = i === 1 ? base : `${base}-${i}`;
            if (taken.has(candidate)) continue;
            if (anchorPath === null) return candidate;
            if (!(await pathExistsAsync(join(anchorPath, defaultOutputSubdir(candidate))))) return candidate;
        }
    });
}

/** The folder that holds the folder of each project that a person made by name. */
export const DEFAULT_PROJECTS_DIR = join(homedir(), "Inflexa");

/** The most numbers that {@link makeProjectFolder} tries for one name. */
const MAX_FOLDER_TRIES = 100;

/** The refusal of a folder: the server maps it to the field `folder` of the request. */
function folderRefused(message: string, cause?: unknown): CreateAnalysisError {
    return { type: "workspace_unavailable", message, cause };
}

/**
 * The folder of a new analysis whose creation names none: the home folder of the project, else the folder of its newest
 * analysis, else `null` with the project that has none. It makes no folder.
 */
async function folderOfProject(projectId: ProjectId | undefined): Promise<Result<{ path: string } | { path: null; project: Project }, CreateAnalysisError>> {
    if (projectId === undefined) return err(folderRefused("Name a folder or a project for the analysis."));
    const found = findProjectByRef(projectId);
    if (found.isErr()) return err(found.error);
    const project = found.value;
    if (project === null) return err({ type: "project_gone" });
    let anchorId = project.anchorId;
    if (anchorId === null) {
        const newest = listAnalysisPage({ projectId, sort: "created", limit: 1, offset: 0 });
        if (newest.isErr()) return err(newest.error);
        anchorId = newest.value.items[0]?.analysis.anchorId ?? null;
    }
    if (anchorId === null) return ok({ path: null, project });
    const anchor = await resolveAnchor(anchorId, { touch: false });
    if (anchor.isErr()) return err(anchor.error);
    if (anchor.value?.path == null) {
        return err(folderRefused(`The folder of the project "${displayPath(project.name)}" is not on the disk now. Name a folder for the analysis.`));
    }
    return ok({ path: anchor.value.path });
}

/** Make the folder of a project in `projectsDir`. A path that exists is never taken, because it can hold files of the person. */
async function makeProjectFolder(projectsDir: string, project: Project): Promise<Result<string, CreateAnalysisError>> {
    const refused = (cause?: unknown): Result<string, CreateAnalysisError> =>
        err(
            folderRefused(
                `The folder of the project "${displayPath(project.name)}" could not be made in ${displayPath(projectsDir)}. Name a folder for the analysis.`,
                cause,
            ),
        );
    const parent = await mkdirResultAsync(projectsDir, "make the folder of the projects");
    if (parent.isErr()) return refused(parent.error);
    const root = await ResultAsync.fromPromise(realpath(projectsDir), (cause) => cause);
    if (root.isErr()) return refused(root.error);
    const name = folderNameOfProject(project.name);
    for (let n = 1; n <= MAX_FOLDER_TRIES; n += 1) {
        const path = join(root.value, n === 1 ? name : `${name} ${n}`);
        const made = await mkdirNewAsync(path, "make the folder of a project");
        if (made.isErr()) return refused(made.error);
        if (!made.value) continue;
        // A link that took the place of the new folder would send the marker and the workspace to its target.
        const facts = await ResultAsync.fromPromise(lstat(path), (cause) => cause);
        return facts.isOk() && facts.value.isDirectory() ? ok(path) : refused(facts.isErr() ? facts.error : undefined);
    }
    return refused();
}

/**
 * Remove what a failed creation left in the folder that it made: its anchor, its marker, and the folder. It removes no
 * file of a person and no marker of another anchor. The caller holds the lock of the folder.
 */
async function removeNewFolder(path: string, anchorId: string): Promise<void> {
    const warn = (e: unknown): void => getLogger("anchor").warn({ err: e, path }, "could not remove the folder of an analysis that was not made");
    // The row goes first: its foreign key refuses the delete when an analysis uses the anchor, and the marker then stays.
    const marker = await deleteAnchor(anchorId).asyncAndThen(() => readMarker(path));
    if (marker.isErr()) {
        warn(marker.error);
        return;
    }
    if (marker.value?.anchorId === anchorId) (await unlinkResultAsync(markerPath(path), "remove the marker of a new folder")).match(() => undefined, warn);
    for (const folder of [dirname(markerPath(path)), path]) (await rmdirIfEmptyAsync(folder, "remove a new folder")).match(() => undefined, warn);
}

/** The refusal of a folder that cannot hold a workspace. */
function notWritable(path: string): CreateAnalysisError {
    return folderRefused(
        `${displayPath(path)} is not writable, so the analysis workspace cannot live there. ` +
            `Create the analysis in a writable folder (the added files can be anywhere).`,
    );
}

/**
 * Orchestrate analysis creation: writability precondition → source rules → folder lock → anchor → unique slug → project lock →
 * file-system check → one transaction of the project, the analysis, and the items. The workspace root is always
 * derived (anchor + slug), never persisted; its *creation* is deferred to first chat / `inflexa open`.
 * Writability is checked BEFORE any row or marker write: the workspace at `<cwd>/.inflexa/analyses/<slug>/` is
 * where everything the analysis touches will live, so a folder that cannot host it must fail creation — there is
 * no fallback. The source rules run before the anchor, thus a refused path leaves no marker, no project, and no
 * analysis.
 *
 * The project is the named project, else the project of the folder, else a new project of the folder
 * (projects, "The project of a folder"). A join of a project that exists holds the lock of that project around the
 * check of the file system and the transaction, thus two joins from two volumes cannot both pass the check.
 */
export async function createAnalysis(
    input: CreateAnalysisInput,
    opts: JoinCheckOpts = DEFAULT_JOIN_CHECK_OPTS,
    copyProbe: CopyProbeOpts = DEFAULT_COPY_PROBE_OPTS,
    projectsDir: string = DEFAULT_PROJECTS_DIR,
): Promise<Result<CreatedAnalysis, CreateAnalysisError>> {
    const folder = input.cwd === undefined ? await folderOfProject(input.projectId) : ok({ path: input.cwd });
    if (folder.isErr()) return err(folder.error);
    const target = folder.value;
    if (target.path !== null && !(await isDirWritable(target.path))) return err(notWritable(target.path));
    const sources = await checkSourcePaths(input.sourcePaths ?? [], null);
    if (sources.isErr()) return err({ type: "source_refused", ...sources.error });
    const copyWarning = await copyWarningOf(
        sources.value.map((ref) => ref.path),
        copyProbe,
    );
    if (copyWarning !== null && !copyConsented(copyWarning, input.copyPaths)) return err({ type: "copy_unconsented", copyWarning });

    const createAt = async (path: string, isNew: boolean): Promise<Result<CreatedAnalysis, CreateAnalysisError>> => {
        // Two creations in one folder must not mint two identities for it, or pick one slug.
        // The path of a new folder is real already, and a second look could go through a link that took its place.
        const folderPath = isNew ? path : await canonicalPathAsync(path);
        const newAnchorId = isNew ? randomUUIDv7() : null;
        const releaseFolder = await lockFolder(folderPath);
        try {
            const created = await createInFolder(input, { path: folderPath, newAnchorId }, sources.value, copyWarning, opts);
            if (created.isErr() && newAnchorId !== null) await removeNewFolder(folderPath, newAnchorId);
            return created;
        } finally {
            releaseFolder();
        }
    };
    if (target.path !== null) return await createAt(target.path, false);

    const first = target.project;
    // The first of two first analyses of a project makes the folder, and the second waits here and finds it.
    const releaseFirst = await lockFirstFolder(first.id);
    try {
        let known = await folderOfProject(first.id);
        if (known.isErr()) return err(known.error);
        if (known.value.path === null) {
            const made = await makeProjectFolder(projectsDir, known.value.project);
            if (made.isErr()) return err(made.error);
            const created = await createAt(made.value, true);
            // A creation that names a folder takes no lock of the project here, thus it can write the first folder in between.
            if (created.isOk() || created.error.type !== "project_has_folder") return created;
            known = await folderOfProject(first.id);
            if (known.isErr()) return err(known.error);
            if (known.value.path === null) return created;
        }
        const path = known.value.path;
        return (await isDirWritable(path)) ? await createAt(path, false) : err(notWritable(path));
    } finally {
        releaseFirst();
    }
}

/** The steps of {@link createAnalysis} under the lock of the folder, from the anchor to the transaction. */
async function createInFolder(
    input: CreateAnalysisInput,
    folder: { path: string; newAnchorId: string | null },
    refs: ItemRef[],
    copyWarning: CopyWarning | null,
    opts: JoinCheckOpts,
): Promise<Result<CreatedAnalysis, CreateAnalysisError>> {
    const anchor = folder.newAnchorId === null ? await getOrCreateAnchorForCwd(folder.path) : await anchorNewFolder(folder.path, folder.newAnchorId);
    if (anchor.isErr()) {
        const e = anchor.error;
        switch (e.type) {
            case "folder_unusable":
                return err(folderRefused(`The new folder ${displayPath(folder.path)} cannot hold an analysis. Name a folder for the analysis.`, e.cause));
            case "folder_is_copy":
                return err({
                    type: "workspace_unavailable",
                    message: `${e.dir} is a copy of ${e.original}. Run \`inflexa\` in ${e.dir} to give the copy its own identity, then create the analysis.`,
                });
            case "original_unverified":
                return err({
                    type: "workspace_unavailable",
                    message: `${e.dir} holds the marker of ${e.original}, which does not answer, thus it can be a copy or a move. Try again when ${e.original} answers.`,
                });
            case "marker_unreadable":
                return err({
                    type: "workspace_unavailable",
                    message: `Cannot read the anchor marker ${e.path}. Fix its permissions, or start Inflexa from a different folder.`,
                    cause: e.cause,
                });
            default:
                return err(e);
        }
    }
    const slug = await uniqueSlugForAnchor({ id: anchor.value.id, path: anchor.value.cachedPath }, input.name ?? NEUTRAL_ANALYSIS_NAME);
    if (slug.isErr()) return err(slug.error);

    // The project to join, read before its lock. The transaction reads it again, thus a folder project that a delete
    // removed in between gives a new folder project, and a named project that a delete removed gives `project_gone`.
    const joined = input.projectId === undefined ? getProjectOfAnchor(anchor.value.id).map((project) => project?.id ?? null) : ok(input.projectId);
    if (joined.isErr()) return err(joined.error);
    const release = joined.value === null ? (): void => undefined : await lockProjects([joined.value]);
    try {
        // The insert into a new folder needs a project with no analysis, and else tells that the project has a folder. A check
        // here would refuse the folder of that other analysis first.
        if (joined.value !== null && folder.newAnchorId === null) {
            const other = await folderOnOtherFileSystem(joined.value, anchor.value.cachedPath, opts);
            if (other.isErr()) return err(other.error);
            if (other.value !== null) return err({ type: "other_file_system", folder: other.value });
        }
        return await insertWithFarm(input, { id: anchor.value.id, becomesHome: folder.newAnchorId !== null }, slug.value, refs, copyWarning);
    } finally {
        release();
    }
}

/**
 * Make the empty farm of a new analysis, then insert the analysis, its project, and its items. The farm comes
 * BEFORE the row: the missing farm is the pre-release discriminator of the heal, thus every created analysis must
 * carry one, and an analysis whose farm could not be made would be a broken shell. An insert that writes nothing
 * removes the farm again.
 */
async function insertWithFarm(
    input: CreateAnalysisInput,
    anchor: { id: string; becomesHome: boolean },
    slug: string,
    refs: ItemRef[],
    copyWarning: CopyWarning | null,
): Promise<Result<CreatedAnalysis, CreateAnalysisError>> {
    const now = Date.now();
    const analysis = { id: randomUUIDv7(), anchorId: anchor.id, name: input.name ?? null, slug, createdAt: now, updatedAt: now };
    const farm = await makeEmptyFarm({ storeRoot: env.packageStoreDir, analysisId: analysis.id });
    if (farm.isErr()) {
        return err({
            type: "workspace_unavailable",
            message:
                `The package farm at ${analysisFarmPath(env.packageStoreDir, analysis.id)} could not be made: ` +
                `${describeFarmCompositionError(farm.error)}. Fix the cause, then create the analysis again.`,
            cause: farm.error,
        });
    }
    const inserted = insertAnalysis(
        analysis,
        input.projectId === undefined
            ? { type: "folder", newProjectId: randomUUIDv7() }
            : { type: "named", projectId: input.projectId, becomesHome: anchor.becomesHome },
        { refs, newSourceId: randomUUIDv7(), copyPaths: new Set(copyWarning?.paths) },
    ).andThen((outcome): Result<CreatedAnalysis, CreateAnalysisError> => {
        if (outcome === null) return err({ type: "project_gone" });
        if (outcome.type === "project_has_folder") return err(outcome);
        return ok({
            analysis: outcome.analysis,
            project: outcome.project,
            projectCreated: outcome.projectCreated,
            sourceId: outcome.sourceId,
            items: outcome.items,
            copyWarning: copyWarning?.text ?? null,
        });
    });
    if (inserted.isErr()) {
        (await removeAnalysisFarm({ storeRoot: env.packageStoreDir, analysisId: analysis.id })).match(
            () => undefined,
            (e) => getLogger("farm").warn({ err: e, analysisId: analysis.id }, "could not remove the farm of an analysis that was not made"),
        );
        return inserted;
    }
    Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: analysis.id, actor: currentUserActor() });
    return inserted;
}

/** Analyses anchored at the nearest marker for `dir`; empty when there is no marker. */
export function listAnalysesForAnchorAt(dir: string): ResultAsync<Analysis[], DbError> {
    return findMarkerUpwards(dir).andThen((found): Result<Analysis[], DbError> => (found ? listAnalysesByAnchor(found.marker.anchorId) : ok([])));
}

/** All analyses, or those for `opts.projectId` when given — most-recent-first. */
export function listRecentAnalyses(opts?: { projectId?: string }): Result<Analysis[], DbError> {
    if (opts?.projectId) return listAnalysesByProject(opts.projectId);
    return listAnalyses();
}

/** The resolution of an id-or-name ref: the best match, plus any other analyses sharing the matched name/slug. */
export type AnalysisMatch = {
    /** The resolved analysis — an exact id hit if any, else the most-recent name/slug hit. */
    analysis: Analysis;
    /** Other analyses sharing the matched name/slug (empty when the match was by id, or the name was unique). */
    others: Analysis[];
};

/**
 * Resolve an id-or-name ref in a single query: exact id wins, else the most-recent slug/name
 * hit, with any same-name siblings surfaced as `others` so the caller can flag ambiguity.
 * `null` when nothing matches.
 */
export function matchAnalysis(ref: IdOrName): Result<AnalysisMatch | null, DbError> {
    return findAnalysesByRef(ref).map((rows): AnalysisMatch | null => {
        const [best, ...rest] = rows;
        if (!best) return null;
        // An exact-id hit is unique; only a slug/name hit can have collisions.
        return { analysis: best, others: best.id === ref ? [] : rest };
    });
}

/** Resolve an id-or-name ref to one analysis (exact id first, else most-recent slug/name); `null` when none match. Ambiguity is the caller's to surface via {@link matchAnalysis}. */
export function findAnalysis(ref: IdOrName): Result<Analysis | null, DbError> {
    return matchAnalysis(ref).map((m) => m?.analysis ?? null);
}
