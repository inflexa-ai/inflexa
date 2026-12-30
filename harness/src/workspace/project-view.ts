/**
 * The read view of a session: what a session can read beyond its own tree. The embedder gives it through the port
 * `ResolveProjectView`, and the harness checks it here before any use: the bounds, the ids, and the drops.
 *
 * The view holds the index roots of the project and a short list of the other analyses of the project (the newest
 * first, and each analysis that the call asks for). Each analysis of the project is readable. The list orients an agent
 * and selects the sibling mounts of a sandbox.
 */

import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession, ReadScope } from "../auth/types.js";
import { RESERVED_RESOURCE_ID } from "../auth/scope.js";
import type { Logger } from "../lib/logger.js";
import { cleanFreeText, cutText } from "../lib/text.js";
import { isItemPath } from "../state/file-rows.js";
import { isSafeId } from "./paths.js";

/** A named group of files at one location that a project attaches. The harness owns the layout inside its root. */
export type ProjectIndexRoot = {
    readonly indexRootId: string;
    readonly name: string;
    /** The host root of the index root, the same in each project that attaches it. The harness mounts parts of it, never the root. */
    readonly root: { readonly hostPath: string };
    /**
     * The host permits no extract of the content of these files, thus each reader gets the name and the path of a file only
     * (`state/word-rights.ts`). A profile still writes the notes. The harness keeps the value of each look, because the words
     * of another index root wait for a rewrite after a file of it moved here.
     */
    readonly protected: boolean;
};

/**
 * The place where the host stores the outputs of an analysis: an index root, and a folder in it. `""` is the root of the
 * index root. A file of the analysis is in the folder at its own path.
 */
export type OutputFolder = { readonly indexRootId: string; readonly folder: string };

/** Another analysis of the project of the session. `output` is `null` when no index root holds its outputs. */
export type ProjectSibling = {
    readonly analysisId: string;
    readonly name: string;
    readonly output: OutputFolder | null;
    readonly outputsProtected: boolean;
};

/** An analysis and the place of its outputs. */
export type PlacedAnalysis = Pick<ProjectSibling, "analysisId" | "output">;

export type ProjectView = {
    readonly project: { readonly indexRoots: readonly ProjectIndexRoot[] };
    /** The place of the outputs of the own analysis. `null` when no index root holds them, and for a session of an index root. */
    readonly output: OutputFolder | null;
    /**
     * The outputs of the analysis can be on a drive whose host permits no extract. A search then finds them by name and path
     * only. A host says it also when `output` is `null`: after the drive leaves the project, no place names it any more.
     * `false` for a session with no own analysis.
     */
    readonly outputsProtected: boolean;
    /**
     * Other analyses of the project, the newest change first: at most {@link MAX_LISTED_SIBLINGS} of them, and each
     * analysis of the ask that belongs to the project.
     */
    readonly siblings: readonly ProjectSibling[];
};

/** The analyses that a call asks the port to name, for example the analysis of a path that the list does not name. */
export type ProjectViewAsk = {
    readonly analysisIds: readonly string[];
    /**
     * Name each analysis of the project whose outputs are in one of these folders too. The provenance log asks for them. A host
     * that keeps outputs in an index root and has a log must answer: without the answer, the log names an output as a file of the
     * project, and a name in the log is permanent.
     */
    readonly outputFolders?: readonly OutputFolder[];
};

/**
 * The port of the embedder. It resolves the view with the credential of the session, which the harness forwards
 * untouched. A rejection fails the read or the sandbox creation that asked for it, and the harness never falls back to
 * an empty view. A host that refuses its credential rejects with `CredentialRefused`: work that starts while a pause holds
 * the credential of its run suspended then waits for the resume. A host whose service does not answer rejects with
 * `HostOutage`: work that starts then waits for the host.
 */
export type ResolveProjectView = (session: ReaderSession, ask?: ProjectViewAsk) => Promise<ProjectView>;

/** What a port reads of a session: the person, the scope, and the credential. */
export type ViewSession = Pick<AgentSession, "identity" | "scope" | "auth">;

/**
 * A {@link ViewSession} that can also have the scope of a project, whose view has no own analysis, thus its `output` is
 * `null`. Only the view and the decision of a path take one.
 */
export type ReaderSession = Omit<ViewSession, "scope"> & { readonly scope: ReadScope };

export const MAX_LISTED_SIBLINGS = 50;
/** Also the most output folders of one ask. */
export const MAX_ASKED_ANALYSES = 50;

/** The empty view: a project with no index roots and no other analyses. */
export const EMPTY_PROJECT_VIEW: ProjectView = { project: { indexRoots: [] }, output: null, outputsProtected: false, siblings: [] };

export type ProjectViewFailure =
    | { readonly kind: "port_failed"; readonly cause: unknown }
    /** The view breaks a bound or names an id that is not safe. The harness refuses it whole, because a cut list can widen the set. */
    | { readonly kind: "invalid"; readonly reason: string };

function checkId(id: string, label: string): string | undefined {
    return isSafeId(id) ? undefined : `the ${label} ${JSON.stringify(id)} is not a safe id`;
}

/**
 * Check a view of the port for a session, and give the view that the harness uses.
 *
 * The bounds and the safety of each id refuse the view whole. The harness drops with a warning each sibling that is the
 * own analysis or the reserved id, each duplicate, and each duplicate index root. A session of an index root scope
 * keeps the index root of its scope only, and no sibling.
 */
const ProjectIndexRootSchema = z.object({
    indexRootId: z.string(),
    name: z.string(),
    root: z.object({ hostPath: z.string() }),
    protected: z.boolean(),
});

const OutputFolderSchema = z.object({ indexRootId: z.string(), folder: z.string() }).nullable();

const ProjectSiblingSchema = z.object({
    analysisId: z.string(),
    name: z.string(),
    output: OutputFolderSchema,
    outputsProtected: z.boolean(),
});

const ProjectViewSchema = z.object({
    project: z.object({ indexRoots: z.array(ProjectIndexRootSchema) }),
    output: OutputFolderSchema,
    outputsProtected: z.boolean(),
    siblings: z.array(ProjectSiblingSchema),
});

export function checkProjectView(rawView: unknown, scope: ReadScope, ask: ProjectViewAsk | undefined, logger: Logger): Result<ProjectView, ProjectViewFailure> {
    const parsed = ProjectViewSchema.safeParse(rawView);
    if (!parsed.success) {
        return err({ kind: "invalid", reason: `the view has the wrong form: ${z.prettifyError(parsed.error)}` });
    }
    const view: ProjectView = parsed.data;
    const askCount = (ask?.analysisIds.length ?? 0) + (ask?.outputFolders?.length ?? 0);
    if (askCount > MAX_ASKED_ANALYSES) return err({ kind: "invalid", reason: `an ask names more than ${MAX_ASKED_ANALYSES} analyses` });
    if (view.siblings.length > MAX_LISTED_SIBLINGS + askCount) {
        return err({ kind: "invalid", reason: `the view lists ${view.siblings.length} siblings, past ${MAX_LISTED_SIBLINGS} and the ask` });
    }

    for (const sibling of view.siblings) {
        const unsafe = checkId(sibling.analysisId, "sibling id");
        if (unsafe !== undefined) return err({ kind: "invalid", reason: unsafe });
    }
    for (const indexRoot of view.project.indexRoots) {
        const unsafe = checkId(indexRoot.indexRootId, "index root id");
        if (unsafe !== undefined) return err({ kind: "invalid", reason: unsafe });
    }
    for (const output of [view.output, ...view.siblings.map((sibling) => sibling.output)]) {
        if (output === null) continue;
        const unsafe = checkId(output.indexRootId, "index root id of an output place");
        if (unsafe !== undefined) return err({ kind: "invalid", reason: unsafe });
        if (output.folder !== "" && !isItemPath(output.folder))
            return err({ kind: "invalid", reason: `the output folder ${JSON.stringify(output.folder)} is not a safe path` });
    }

    const rootFlags = view.project.indexRoots.map((indexRoot) => [indexRoot.indexRootId, indexRoot.protected] as const);
    const analyses = [...(scope.kind === "analysis" ? [{ analysisId: scope.analysisId, ...view }] : []), ...view.siblings];
    const contradicted = contradictedId(rootFlags) ?? contradictedId(analyses.map((entry) => [entry.analysisId, entry.outputsProtected]));
    if (contradicted !== undefined) {
        return err({ kind: "invalid", reason: `the view names ${JSON.stringify(contradicted)} as protected and as not protected` });
    }
    const moved = contradictedId(analyses.map(({ analysisId, output }) => [analysisId, JSON.stringify(output && [output.indexRootId, output.folder])]));
    if (moved !== undefined) return err({ kind: "invalid", reason: `the view names ${JSON.stringify(moved)} with two output places` });

    const log = logger.named("project-view");
    const indexRoots: ProjectIndexRoot[] = [];
    const seenIndexRoots = new Set<string>();
    for (const indexRoot of view.project.indexRoots) {
        if (indexRoot.indexRootId === RESERVED_RESOURCE_ID || seenIndexRoots.has(indexRoot.indexRootId)) {
            log.warn("an index root of the view is dropped", { indexRootId: indexRoot.indexRootId });
            continue;
        }
        if (scope.kind === "index_root" && indexRoot.indexRootId !== scope.indexRootId) continue;
        seenIndexRoots.add(indexRoot.indexRootId);
        indexRoots.push(indexRoot);
    }
    const project = { indexRoots };
    if (scope.kind === "index_root") return ok({ project, output: null, outputsProtected: false, siblings: [] });

    const ownId = scope.kind === "analysis" ? scope.analysisId : undefined;
    const siblings: ProjectSibling[] = [];
    const seenSiblings = new Set<string>();
    for (const sibling of view.siblings) {
        const id = sibling.analysisId;
        if (id === ownId || id === RESERVED_RESOURCE_ID || seenSiblings.has(id)) {
            log.warn("a sibling of the view is dropped", { siblingId: id, analysisId: ownId, projectId: scope.projectId });
            continue;
        }
        seenSiblings.add(id);
        siblings.push(sibling);
    }
    const own = ownId === undefined ? EMPTY_PROJECT_VIEW : view;
    return ok({ project, output: own.output, outputsProtected: own.outputsProtected, siblings });
}

/** The first id whose entries disagree. The harness cannot know which one is right. */
function contradictedId(entries: readonly (readonly [id: string, value: string | boolean])[]): string | undefined {
    const first = new Map<string, string | boolean>();
    for (const [id, value] of entries) {
        if ((first.get(id) ?? value) !== value) return id;
        first.set(id, value);
    }
    return undefined;
}

/** Resolve the view of a session through the port, and check it. A rejection of the port is a failure value. */
export function resolveProjectViewOf(
    resolve: ResolveProjectView,
    session: ReaderSession,
    ask: ProjectViewAsk | undefined,
    logger: Logger,
): ResultAsync<ProjectView, ProjectViewFailure> {
    return ResultAsync.fromPromise(
        Promise.resolve().then(() => resolve(session, ask)),
        (cause): ProjectViewFailure => ({ kind: "port_failed", cause }),
    ).andThen((view) => checkProjectView(view, session.scope, ask, logger));
}

/** The cut of a display name in the project map and in the marker of another analysis. */
export const MAX_DISPLAY_NAME_CHARS = 128;

/** A name of a person as the harness gives it to an agent: free text of at most {@link MAX_DISPLAY_NAME_CHARS} characters. */
export function cleanDisplayName(name: string): string {
    return cutText(cleanFreeText(name, name.length), MAX_DISPLAY_NAME_CHARS);
}
