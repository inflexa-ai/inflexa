import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
    EMPTY_PROJECT_VIEW,
    MAX_LISTED_SIBLINGS,
    MAX_READABLE_IDS,
    type AnalysisScope,
    type ProjectSource,
    type ProjectView,
    type ProjectViewAsk,
    type ReadableSet,
    type ResolveProjectView,
} from "@inflexa-ai/harness";
import type { ViewSession } from "@inflexa-ai/harness/workspace/project-view.js";
import { err, ok, type Result } from "neverthrow";

import type { DbError } from "../../db/errors.ts";
import {
    findProjectByRef,
    getAnalysis,
    getViewSource,
    listAnchorPathsOfProject,
    listAskedSiblings,
    listMarkedAnalysisIds,
    listProjectSiblings,
    listUnmarkedSiblingIds,
    listLiveItemPaths,
    listViewSources,
    type ViewSource,
} from "../../db/primary_query.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { withinDeadline } from "../../lib/timer.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { Project } from "../../types/project.ts";

/**
 * Resolve an analysis's linked project. A pure read — writes no anchor marker, so it is safe in
 * passive flows (the no-litter rule). `null` when the lookup fails.
 */
export function projectForAnalysis(analysis: Analysis | null): Project | null {
    if (analysis === null) return null;
    return findProjectByRef(analysis.projectId).match(
        (p) => p,
        () => null,
    );
}

// The lock of each project (project-view, "The project of an analysis is stable while it has work"): the tail of
// the queue of the holders, by project id. A holder waits for the tail that it found, and the last holder removes
// its tail, thus an idle project holds no entry.
const lockTails = new Map<string, Promise<void>>();

async function lockOne(projectId: string): Promise<() => void> {
    const previous = lockTails.get(projectId) ?? Promise.resolve();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = previous.then(() => held);
    lockTails.set(projectId, tail);
    await previous;
    return () => {
        release();
        if (lockTails.get(projectId) === tail) lockTails.delete(projectId);
    };
}

/**
 * Take the lock of each project of `projectIds` in the order of the ids, thus two holders of the same two locks
 * cannot wait for each other. The release frees each lock, and a second call of it does nothing.
 */
export async function lockProjects(projectIds: readonly string[]): Promise<() => void> {
    const releases: (() => void)[] = [];
    for (const id of [...new Set(projectIds)].sort()) releases.push(await lockOne(id));
    let released = false;
    return () => {
        if (released) return;
        released = true;
        for (const release of releases.reverse()) release();
    };
}

/** The project of an analysis that a lock holds, and the release of the lock. */
export type HeldProject = { projectId: string; release: () => void };

/**
 * Take the lock of the project of an analysis, and of `with` when it is given (the target of a move). The project
 * of the analysis is read before the lock and again under it: when a move changed it in between, the locks go and
 * the read starts again. `null` when the analysis is gone.
 */
export async function lockProjectOfAnalysis(analysisId: string, with_?: string): Promise<Result<HeldProject | null, DbError>> {
    for (;;) {
        const before = getAnalysis(analysisId);
        if (before.isErr()) return err(before.error);
        if (before.value === null) return ok(null);
        const projectId = before.value.projectId;
        const release = await lockProjects(with_ === undefined ? [projectId] : [projectId, with_]);
        const after = getAnalysis(analysisId);
        if (after.isErr()) {
            release();
            return err(after.error);
        }
        if (after.value?.projectId === projectId) return ok({ projectId, release });
        release();
        if (after.value === null) return ok(null);
    }
}

/** The reads of {@link folderOnOtherFileSystem}. Tests replace each one. */
export type JoinCheckOpts = {
    /** The device of a folder, or `null` when it is absent or cannot be read. */
    readonly deviceOf: (path: string) => Promise<number | null>;
    /** How long the whole check waits for the folders of the project. */
    readonly deadlineMs: number;
};

// The `stat`s that have not settled, by folder. A `stat` on a hung mount keeps its thread until the mount answers,
// thus a check of a folder with a `stat` here joins it and starts no second one (the rule of `probeMarker`).
const pendingStats = new Map<string, Promise<number | null>>();

function sharedDeviceOf(path: string, read: JoinCheckOpts["deviceOf"]): Promise<number | null> {
    const pending = pendingStats.get(path);
    if (pending !== undefined) return pending;
    const started = read(path);
    pendingStats.set(path, started);
    void started.finally(() => {
        if (pendingStats.get(path) === started) pendingStats.delete(path);
    });
    return started;
}

/** The production {@link JoinCheckOpts}. */
export const DEFAULT_JOIN_CHECK_OPTS: JoinCheckOpts = {
    deviceOf: (path) =>
        stat(path).then(
            (facts) => facts.dev,
            () => null,
        ),
    deadlineMs: 2_000,
};

/** How many folders of a project the check of a join reads at one time. */
const JOIN_CHECK_WIDTH = 4;

/**
 * The folder of an analysis of the project that is on another device than `folder`, or `null` when there is none
 * (project-view, "The analyses of a project are on one file system"). The sibling rule of the harness compares the
 * change time of a sibling file with a time of the own tree, which holds only on one file system. A folder that is
 * absent or does not answer within the deadline does not count, and the check stops at the first mismatch. Call it
 * under the lock of the project, thus no join of another volume passes between the check and the write.
 */
export async function folderOnOtherFileSystem(
    projectId: string,
    folder: string,
    opts: JoinCheckOpts = DEFAULT_JOIN_CHECK_OPTS,
): Promise<Result<string | null, DbError>> {
    const paths = listAnchorPathsOfProject(projectId);
    if (paths.isErr()) return err(paths.error);
    const others = paths.value.filter((path) => path !== folder);
    if (others.length === 0) return ok(null);

    // The check answers at the first mismatch, and a `stat` that does not answer holds only its own worker.
    const check = new Promise<string | null>((resolve) => {
        void sharedDeviceOf(folder, opts.deviceOf).then(async (own) => {
            if (own === null) {
                resolve(null);
                return;
            }
            const state = { next: 0, done: false };
            const worker = async (): Promise<void> => {
                for (let path = others[state.next++]; path !== undefined && !state.done; path = others[state.next++]) {
                    const device = await sharedDeviceOf(path, opts.deviceOf);
                    if (device !== null && device !== own) {
                        state.done = true;
                        resolve(path);
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(JOIN_CHECK_WIDTH, others.length) }, worker));
            resolve(null);
        });
    });
    const answer = await withinDeadline(check, opts.deadlineMs, { unref: true });
    return ok(answer.kind === "settled" ? answer.value : null);
}

/** What the view reads beyond SQLite: the sources dir that holds each root. */
export type ProjectViewOpts = { readonly sourcesDir: string };

/** The production {@link ProjectViewOpts}. */
export const DEFAULT_PROJECT_VIEW_OPTS: ProjectViewOpts = { sourcesDir: env.sourcesDir };

/** Why the view port rejects a session. A rejection fails the read or the sandbox that asked, and never widens it. */
export type ViewRefusal =
    /** The analysis of the session is in another project now: the session started before a move. */
    | { type: "project_replaced"; analysisId: string; sessionProjectId: string; projectId: string }
    /** The source of a source scope is gone, or has no pass. */
    | { type: "source_not_viewable"; sourceId: string };

/**
 * The view port of the harness over {@link projectViewOf}. It rejects for each refusal, because the harness fails the
 * read or the sandbox that asked, and never falls back to a wider view. A sanctioned boundary throw, the same as the
 * workspace-root port.
 */
export const resolveProjectViewPort: ResolveProjectView = (session, ask) =>
    Promise.resolve(
        projectViewOf(session, ask).match(
            (view) => view,
            (e) => {
                throw new Error(describeViewRefusal(e));
            },
        ),
    );

/** The text of the rejection of the port. */
function describeViewRefusal(e: ViewRefusal | DbError): string {
    switch (e.type) {
        case "project_replaced":
            return `the session of analysis ${e.analysisId} names project ${e.sessionProjectId}, and the analysis is in project ${e.projectId}`;
        case "source_not_viewable":
            return `source ${e.sourceId} is gone, or has no pass`;
        default:
            return `the view could not be read: ${e.type}`;
    }
}

/**
 * The view of a session for the port `ResolveProjectView` of the harness (project-view, "The CLI realizes
 * ResolveProjectView from SQLite"). It reads SQLite only, because the harness resolves the view at each host read of
 * a root that is not its own, and each read is bounded: at most {@link MAX_LISTED_SIBLINGS} listed siblings, the
 * asked ids, and a readable set of at most {@link MAX_READABLE_IDS} ids.
 */
export function projectViewOf(
    session: ViewSession,
    ask: ProjectViewAsk | undefined,
    opts: ProjectViewOpts = DEFAULT_PROJECT_VIEW_OPTS,
): Result<ProjectView, ViewRefusal | DbError> {
    const scope = session.scope;
    switch (scope.kind) {
        case "analysis":
            return analysisView(scope, ask?.analysisIds ?? [], opts);
        case "source":
            return getViewSource(scope.sourceId).andThen((source): Result<ProjectView, ViewRefusal | DbError> =>
                source === null
                    ? err({ type: "source_not_viewable", sourceId: scope.sourceId })
                    : ok({ project: { sources: [viewSourceOf(source, opts.sourcesDir)] }, siblings: [], readable: EMPTY_PROJECT_VIEW.readable }),
            );
        default: {
            const exhaustive: never = scope;
            throw new Error(`unhandled scope: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function analysisView(scope: AnalysisScope, asked: readonly string[], opts: ProjectViewOpts): Result<ProjectView, ViewRefusal | DbError> {
    return getAnalysis(scope.analysisId).andThen((analysis): Result<ProjectView, ViewRefusal | DbError> => {
        if (analysis === null) return ok(EMPTY_PROJECT_VIEW);
        const { id, projectId } = analysis;
        if (projectId !== scope.projectId) return err({ type: "project_replaced", analysisId: id, sessionProjectId: scope.projectId, projectId });
        return listViewSources(projectId).andThen((sources) =>
            listProjectSiblings(projectId, id, MAX_LISTED_SIBLINGS).andThen((listed) =>
                (asked.length === 0 ? ok([]) : listAskedSiblings(projectId, id, asked)).andThen((askedSiblings) =>
                    readableOf(projectId, id).map((readable): ProjectView => ({
                        project: { sources: sources.map((source) => viewSourceOf(source, opts.sourcesDir)) },
                        siblings: [
                            ...new Map([...listed, ...askedSiblings].map((sibling) => [sibling.id, { analysisId: sibling.id, name: sibling.name }])).values(),
                        ],
                        readable,
                    })),
                ),
            ),
        );
    });
}

/**
 * The readable set: each other analysis of the project but the marked ones, whose old input tree can still be in
 * their workspace. Past the bound of the harness, the set names the newest unmarked analyses instead.
 */
function readableOf(projectId: string, analysisId: string): Result<ReadableSet, DbError> {
    return listMarkedAnalysisIds(projectId, MAX_READABLE_IDS + 1).andThen((marked): Result<ReadableSet, DbError> => {
        if (marked.length === 0) return ok({ kind: "all" });
        if (marked.length <= MAX_READABLE_IDS) return ok({ kind: "allExcept", analysisIds: marked });
        return listUnmarkedSiblingIds(projectId, analysisId, MAX_READABLE_IDS).map((ids): ReadableSet => {
            getLogger("project").warn(
                { projectId, readableIds: ids.length, bound: MAX_READABLE_IDS },
                "the readable set of the project names only its newest unmarked analyses, because more analyses than the bound wait for the move of their old inputs",
            );
            return { kind: "only", analysisIds: ids };
        });
    });
}

function viewSourceOf(source: ViewSource, sourcesDir: string): ProjectSource {
    return { sourceId: source.id, name: source.name, root: { hostPath: join(sourcesDir, source.id) } };
}

/**
 * The paths of `paths` that are a live item of the Local files of the project, or inside a folder item: one read of the
 * paths and of each folder above them, thus no item count bounds the marks.
 */
export function itemMarksOf(projectId: string, paths: readonly string[]): Result<Set<string>, DbError> {
    const candidates = new Set<string>();
    for (const path of paths) for (let current = path; !candidates.has(current); current = dirname(current)) candidates.add(current);
    return listLiveItemPaths(projectId, [...candidates]).map((items) => {
        const marked = new Set<string>();
        for (const path of paths) {
            for (let current = path; ; current = dirname(current)) {
                // The path itself counts as an item of either kind, and a folder above it only as a folder item.
                if (current === path ? items.has(current) : items.get(current) === true) {
                    marked.add(path);
                    break;
                }
                if (dirname(current) === current) break;
            }
        }
        return marked;
    });
}
