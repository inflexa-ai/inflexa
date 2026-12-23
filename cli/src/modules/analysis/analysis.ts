import { randomUUIDv7 } from "bun";
import { join } from "node:path";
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
import { insertAnalysis, NEUTRAL_ANALYSIS_NAME, type AddedItem } from "../../db/primary_mutation.ts";
import { currentUserActor } from "../prov/prov.ts";
import { analysisFarmPath, describeFarmCompositionError, makeEmptyFarm, removeAnalysisFarm } from "../libs/composition.ts";
import { Bus } from "../../lib/bus.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { isDirWritable, pathExistsAsync } from "../../lib/fs.ts";
import { canonicalPathAsync } from "../../lib/paths.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, consistsOf } from "../../lib/text.ts";
import { getOrCreateAnchorForCwd, resolveAnchor } from "../anchor/anchor.ts";
import { findMarkerUpwards } from "../anchor/marker.ts";
import { DEFAULT_JOIN_CHECK_OPTS, folderOnOtherFileSystem, lockFolder, lockProjects, type JoinCheckOpts } from "../project/project.ts";
import { copyConsented, copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts, type CopyWarning } from "../staging/link.ts";
import { checkSourcePaths, type RefusedSource } from "../staging/rules.ts";
import { defaultOutputSubdir, type WorkspaceError } from "./output.ts";

/** Args for {@link createAnalysis}. `name` is validated to {@link Str256} at the CLI boundary. */
export type CreateAnalysisInput = {
    /** Becomes the analysis's home anchor. Must be writable — the workspace lives under it. Absent: the folder of the named project ({@link folderOfProject}). */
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
 * - `other_file_system` — `folder` holds an analysis of the project on another file system than the new analysis.
 * - `copy_unconsented` — staging must copy `sourcePaths`, and `copyPaths` does not name each path of the copy warning.
 */
export type CreateAnalysisError =
    | WorkspaceError
    | ({ type: "source_refused" } & RefusedSource)
    | { type: "project_gone" }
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

/**
 * The folder of a new analysis whose creation names none: the home folder of the project, else the folder of its newest
 * analysis. It makes no folder.
 */
async function folderOfProject(projectId: ProjectId | undefined): Promise<Result<string, CreateAnalysisError>> {
    const missing = (message: string): Result<string, CreateAnalysisError> => err({ type: "workspace_unavailable", message });
    if (projectId === undefined) return missing("Name a folder or a project for the analysis.");
    const project = findProjectByRef(projectId);
    if (project.isErr()) return err(project.error);
    if (project.value === null) return err({ type: "project_gone" });
    let anchorId = project.value.anchorId;
    if (anchorId === null) {
        const newest = listAnalysisPage({ projectId, sort: "created", limit: 1, offset: 0 });
        if (newest.isErr()) return err(newest.error);
        anchorId = newest.value.items[0]?.analysis.anchorId ?? null;
    }
    if (anchorId === null) return missing(`The project "${project.value.name}" has no folder yet. Name a folder for the analysis.`);
    const anchor = await resolveAnchor(anchorId, { touch: false });
    if (anchor.isErr()) return err(anchor.error);
    if (anchor.value?.path == null) return missing(`The folder of the project "${project.value.name}" is not on the disk now. Name a folder for the analysis.`);
    return ok(anchor.value.path);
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
): Promise<Result<CreatedAnalysis, CreateAnalysisError>> {
    const folder = input.cwd === undefined ? await folderOfProject(input.projectId) : ok(input.cwd);
    if (folder.isErr()) return err(folder.error);
    const cwd = folder.value;
    if (!(await isDirWritable(cwd))) {
        return err({
            type: "workspace_unavailable",
            message:
                `${cwd} is not writable, so the analysis workspace cannot live there. ` +
                `Create the analysis in a writable folder (the added files can be anywhere).`,
        });
    }
    const sources = await checkSourcePaths(input.sourcePaths ?? [], null);
    if (sources.isErr()) return err({ type: "source_refused", ...sources.error });
    const copyWarning = await copyWarningOf(
        sources.value.map((ref) => ref.path),
        copyProbe,
    );
    if (copyWarning !== null && !copyConsented(copyWarning, input.copyPaths)) return err({ type: "copy_unconsented", copyWarning });

    // Two creations in one folder must not mint two identities for it, or pick one slug.
    const folderPath = await canonicalPathAsync(cwd);
    const releaseFolder = await lockFolder(folderPath);
    try {
        return await createInFolder(input, folderPath, sources.value, copyWarning, opts);
    } finally {
        releaseFolder();
    }
}

/** The steps of {@link createAnalysis} under the lock of the folder, from the anchor to the transaction. */
async function createInFolder(
    input: CreateAnalysisInput,
    folderPath: string,
    refs: ItemRef[],
    copyWarning: CopyWarning | null,
    opts: JoinCheckOpts,
): Promise<Result<CreatedAnalysis, CreateAnalysisError>> {
    const anchor = await getOrCreateAnchorForCwd(folderPath);
    if (anchor.isErr()) {
        const e = anchor.error;
        switch (e.type) {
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
        if (joined.value !== null) {
            const other = await folderOnOtherFileSystem(joined.value, anchor.value.cachedPath, opts);
            if (other.isErr()) return err(other.error);
            if (other.value !== null) return err({ type: "other_file_system", folder: other.value });
        }
        return await insertWithFarm(input, anchor.value.id, slug.value, refs, copyWarning);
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
    anchorId: string,
    slug: string,
    refs: ItemRef[],
    copyWarning: CopyWarning | null,
): Promise<Result<CreatedAnalysis, CreateAnalysisError>> {
    const now = Date.now();
    const analysis = { id: randomUUIDv7(), anchorId, name: input.name ?? null, slug, createdAt: now, updatedAt: now };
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
        input.projectId === undefined ? { type: "folder", newProjectId: randomUUIDv7() } : { type: "named", projectId: input.projectId },
        { refs, newSourceId: randomUUIDv7(), copyPaths: new Set(copyWarning?.paths) },
    ).andThen((outcome): Result<CreatedAnalysis, CreateAnalysisError> => {
        if (outcome === null) return err({ type: "project_gone" });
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
