/**
 * `ReadAccess`: the one component that decides each host read of a path that an agent or a person names.
 *
 * A sandbox gets its boundary from its mounts. The host process reads for each tenant of the embedder and can reach
 * each tree, thus the host needs its own boundary, and this component is that boundary. It holds the roots of the view
 * of a session, the confinement rule of each root, the hidden `.sandbox/` of each root, and the marker of an output of
 * another analysis:
 *
 * - the own tree: `/{analysisId}/...`, or `/{indexRootId}/...` for the profile of an index root, and each relative path
 * - the staged files of an index root of the view: `/project/{indexRootId}/...`
 * - the tree of another analysis of the project: `/{siblingId}/...`, read-only, with its marker
 *
 * A read of the own tree needs no view. Each other read resolves the view of the session through the port, and asks the
 * port for an analysis that the list does not name. Each refusal is one log record with the user, the ids of the scope,
 * the agent, the root, the path, and the reason, never with the credential.
 */

import { posix } from "node:path";

import { ResultAsync, err, ok, okAsync, type Result } from "neverthrow";
import PQueue from "p-queue";

import type { AgentSession } from "../auth/types.js";
import { RESERVED_RESOURCE_ID } from "../auth/scope.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { FsError } from "../lib/fs-result.js";
import type { Logger } from "../lib/logger.js";
import { presentAt } from "../lib/present.js";
import {
    CONFINEMENT_RULE,
    listBelow,
    openBelow,
    provesDescriptorsOnWin32,
    type ConfinedKind,
    type ConfinedOutcome,
    type ListedEntry,
    type OpenedBelow,
} from "./confined-open.js";
import { HARNESS_PRIVATE_DIR, isSafeId, toRootedPath, type ResolveWorkspaceRoot } from "./paths.js";
import {
    cleanDisplayName,
    MAX_ASKED_ANALYSES,
    resolveProjectViewOf,
    type ProjectIndexRoot,
    type ProjectView,
    type ProjectViewFailure,
    type ResolveProjectView,
    type ViewSession,
} from "./project-view.js";

/** The root of a decided path. */
export type ReadRoot =
    | { readonly kind: "own" }
    | { readonly kind: "index_root"; readonly indexRootId: string }
    | { readonly kind: "sibling"; readonly analysisId: string };

/** The marker of a path of another analysis. */
export type FromAnalysis = { readonly analysisId: string; readonly name: string };

/** A path that a session can read. */
export type ReadTarget = {
    readonly kind: "ok";
    readonly root: ReadRoot;
    /** The host directory of the root. */
    readonly hostRoot: string;
    /** The path below the root, with `/` separators, `""` for the root itself. */
    readonly relative: string;
    /** The host path, lexically: `hostRoot` joined with `relative`. A read opens it only through the confinement rule. */
    readonly absolute: string;
    /** The canonical path that an agent names: `/{id}/...` or `/project/{indexRootId}/...`. */
    readonly canonical: string;
    /** Present for a path under the root of another analysis. */
    readonly fromAnalysis?: FromAnalysis;
};

/** The project directory itself: `/project`, whose entries are the index roots of the view. */
export type ProjectRootTarget = { readonly kind: "project_root" };

export type ReadDecision = ReadTarget | ProjectRootTarget | { readonly kind: "out_of_scope" };

export type ReadOutcome<T> =
    | { readonly kind: "ok"; readonly target: ReadTarget; readonly value: T }
    | { readonly kind: "out_of_scope" }
    /** The path is in the view, and nothing readable of the asked type is there. */
    | { readonly kind: "not_found"; readonly target?: ReadTarget };

export type ListOutcome =
    | { readonly kind: "ok"; readonly target?: ReadTarget; readonly entries: readonly ListedEntry[] }
    | { readonly kind: "out_of_scope" }
    | { readonly kind: "not_found" };

export type StatOutcome =
    | { readonly kind: "ok"; readonly target?: ReadTarget; readonly type: "file" | "directory"; readonly size: number }
    | { readonly kind: "out_of_scope" }
    | { readonly kind: "not_found" };

export type ReadOptions = {
    /** The host directory that a relative path resolves against. Absent: the own root. */
    readonly workingDir?: string;
};

/** An open path: the handle and the `fstat` of the confinement rule, and the decided target. */
export type OpenedTarget = OpenedBelow & { readonly target: ReadTarget };

export type ReadAccess = {
    /** Decide a path, with no byte read. */
    resolve(session: AgentSession, path: string, options?: ReadOptions): ResultAsync<ReadDecision, FsError>;
    /**
     * Decide some paths for which no byte is read (the hits of a search, the entries of a file reference), with one
     * view. A byte read after a decision never goes through this, only through `open` or `list`.
     */
    allows(session: AgentSession, paths: readonly string[]): ResultAsync<readonly ReadDecision[], FsError>;
    /** Open a path by the confinement rule, and give the open handle to `use`. The handle closes when `use` settles. */
    open<T>(
        session: AgentSession,
        path: string,
        options: ReadOptions & { readonly kind: ConfinedKind },
        use: (opened: OpenedTarget) => Promise<T>,
    ): ResultAsync<ReadOutcome<T>, FsError>;
    /**
     * Open some paths by the confinement rule under one view, {@link OPEN_EACH_WIDTH} at one time, and give each open
     * handle to `use`. Each handle closes when its `use` settles. The outcomes are in the order of the paths.
     */
    openEach<T>(
        session: AgentSession,
        paths: readonly string[],
        options: { readonly kind: ConfinedKind },
        use: (opened: OpenedTarget) => Promise<T>,
    ): ResultAsync<readonly ReadOutcome<T>[], FsError>;
    list(session: AgentSession, path: string, options?: ReadOptions): ResultAsync<ListOutcome, FsError>;
    stat(session: AgentSession, path: string, options?: ReadOptions): ResultAsync<StatOutcome, FsError>;
    /** The checked view of a session, from the port: what the session reads beyond its own tree. */
    view(session: ViewSession): ResultAsync<ProjectView, ProjectViewFailure>;
};

export type ReadAccessDeps = {
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly resolveProjectView: ResolveProjectView;
    readonly logger?: Logger;
};

/** The project files of each index root of a view are below this name in the root of the index root. */
export const INDEX_ROOT_FILES_DIR = "files";
/** The tree of the profile of an index root is below this name in the root of the index root. */
export const INDEX_ROOT_PROFILE_DIR = "profile";
/** The container path of the project files. */
export const PROJECT_ROOT = "/project";

/** A path of the profile of an index root in the canonical `/project/{indexRootId}/...` form, which each reader whose view holds the index root opens. */
export function toIndexRootFilePath(indexRootId: string, path: string): string {
    return toRootedPath(`${PROJECT_ROOT}/${indexRootId}`, path);
}

const OUT_OF_SCOPE = { kind: "out_of_scope" } as const;

type Parsed =
    | { readonly kind: "relative"; readonly path: string }
    | { readonly kind: "project_root" }
    | { readonly kind: "index_root"; readonly indexRootId: string; readonly rest: string }
    | { readonly kind: "tree"; readonly id: string; readonly rest: string }
    | { readonly kind: "refused"; readonly reason: string };

function parse(path: string): Parsed {
    if (path.length === 0 || path.includes("\0")) return { kind: "refused", reason: "malformed" };
    if (!path.startsWith("/")) return { kind: "relative", path };
    const [first = "", ...rest] = path.slice(1).split("/");
    if (first === RESERVED_RESOURCE_ID) {
        const [indexRootId = "", ...below] = rest;
        if (indexRootId === "") return { kind: "project_root" };
        if (!isSafeId(indexRootId)) return { kind: "refused", reason: "unsafe_id" };
        return { kind: "index_root", indexRootId, rest: below.join("/") };
    }
    if (!isSafeId(first)) return { kind: "refused", reason: "unsafe_id" };
    return { kind: "tree", id: first, rest: rest.join("/") };
}

/** The path below a root, normalized, or `undefined` for a `..` escape. */
function below(rest: string): string | undefined {
    if (rest === "") return "";
    // Relative, thus `..` stays in the result instead of a clamp at `/`.
    const normalized = posix.normalize(rest);
    if (normalized === "." || normalized === "./") return "";
    const trimmed = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
    return trimmed === ".." || trimmed.startsWith("../") ? undefined : trimmed;
}

function isPrivate(relative: string): boolean {
    return relative === HARNESS_PRIVATE_DIR || relative.startsWith(`${HARNESS_PRIVATE_DIR}/`);
}

function joinHost(root: string, relative: string): string {
    return relative === "" ? root : posix.join(root, relative);
}

/** The host directory of the staged files of an index root: the root of its reads and of its mount. */
export function indexRootFilesRoot(indexRoot: ProjectIndexRoot): string {
    return joinHost(indexRoot.root.hostPath, INDEX_ROOT_FILES_DIR);
}

/** The id of the own tree of a session: the analysis, or the index root of a profile. */
function ownIdOf(session: AgentSession): string {
    return session.scope.kind === "analysis" ? session.scope.analysisId : session.scope.indexRootId;
}

/** The host root of the profile of an index root, from the project part of a view of its index root scope. */
function indexRootProfileRootOf(view: ProjectView, indexRootId: string): string | undefined {
    const indexRoot = view.project.indexRoots.find((entry) => entry.indexRootId === indexRootId);
    return indexRoot === undefined ? undefined : joinHost(indexRoot.root.hostPath, INDEX_ROOT_PROFILE_DIR);
}

/**
 * The host root of the own tree of a session: `resolveWorkspaceRoot` of the analysis, or the tree of the profile of the
 * index root of an index root scope, from the view. The harness never gives an index root id to `resolveWorkspaceRoot`.
 */
export async function resolveSessionRoot(
    deps: Pick<ReadAccessDeps, "resolveWorkspaceRoot" | "resolveProjectView" | "logger">,
    session: AgentSession,
): Promise<string> {
    if (session.scope.kind === "analysis") return deps.resolveWorkspaceRoot(session.scope.analysisId);
    const view = await resolveProjectViewOf(deps.resolveProjectView, session, undefined, deps.logger ?? createNoopLogger());
    if (view.isErr()) throw new Error(`the view of the index root ${session.scope.indexRootId} could not be resolved`, { cause: view.error });
    const root = indexRootProfileRootOf(view.value, session.scope.indexRootId);
    if (root === undefined) throw new Error(`the view of the index root scope does not hold the index root ${session.scope.indexRootId}`);
    return root;
}

/**
 * Open a file of another analysis by its canonical path `/{analysisId}/{path}`, under a view that the caller resolved
 * before, with no call of the port. The view must list the analysis: only the port tells that an unlisted id is an
 * analysis of the project. The path must be below its tree and outside its private directory. Only the attestation of
 * the reads of a step uses it: each such read passed the access of the step already, and the view of the start of the
 * step bounds the reads that it attests.
 */
export function openOtherAnalysisFile<T>(
    resolveWorkspaceRoot: ResolveWorkspaceRoot,
    view: ProjectView,
    path: string,
    use: (opened: OpenedBelow) => Promise<T>,
): ResultAsync<ConfinedOutcome<T>, FsError> {
    const parsed = parse(path);
    if (parsed.kind !== "tree") return okAsync(OUT_OF_SCOPE);
    const { id } = parsed;
    if (!view.siblings.some((sibling) => sibling.analysisId === id)) return okAsync(OUT_OF_SCOPE);
    const relative = below(parsed.rest);
    if (relative === undefined || relative === "" || isPrivate(relative)) return okAsync(OUT_OF_SCOPE);
    return ResultAsync.fromPromise(resolveWorkspaceRoot(parsed.id), (cause): FsError => ({
        type: "read_failed",
        op: "workspace.resolveWorkspaceRoot",
        path: parsed.id,
        cause,
    })).andThen((root) => openBelow(root, relative, "file", use));
}

/** How many files {@link ReadAccess.openEach} holds open at one time. */
export const OPEN_EACH_WIDTH = 8;

/** The lazy view and the lazy own root of one call. */
type Frame = {
    readonly viewOf: (ask?: readonly string[]) => ResultAsync<ProjectView, FsError>;
    readonly ownRootOf: () => ResultAsync<string, FsError>;
};

function viewFailure(cause: unknown): FsError {
    return { type: "read_failed", op: "readAccess.view", cause };
}

export function createReadAccess(deps: ReadAccessDeps): ReadAccess {
    const logger = (deps.logger ?? createNoopLogger()).named("read-access");
    if (CONFINEMENT_RULE === "win32") {
        void provesDescriptorsOnWin32().then((proves) => {
            if (!proves) logger.warn("the confinement of a read cannot prove the final path of a descriptor, and keeps only the check before the open");
        });
    }

    /** The decisions of one call: the view is resolved at most once, and only when a path needs it. */
    function frameOf(session: AgentSession): Frame {
        // One view for each ask of the call, thus a batch that asks for the same analyses resolves one view.
        const views = new Map<string, ResultAsync<ProjectView, FsError>>();
        const viewOf = (ask?: readonly string[]): ResultAsync<ProjectView, FsError> => {
            const key = ask === undefined ? "" : ask.join("/");
            let view = views.get(key);
            if (view === undefined) {
                view = resolveProjectViewOf(deps.resolveProjectView, session, ask === undefined ? undefined : { analysisIds: ask }, logger).mapErr((failure) =>
                    viewFailure(failure),
                );
                views.set(key, view);
            }
            return view;
        };
        let ownRoot: ResultAsync<string, FsError> | undefined;
        const ownRootOf = (): ResultAsync<string, FsError> => {
            if (ownRoot === undefined) {
                ownRoot = ResultAsync.fromPromise(resolveSessionRoot({ ...deps, logger }, session), (cause): FsError => ({
                    type: "read_failed",
                    op: "workspace.resolveWorkspaceRoot",
                    path: ownIdOf(session),
                    cause,
                }));
            }
            return ownRoot;
        };
        return { viewOf, ownRootOf };
    }

    function refuse(session: AgentSession, path: string, root: string, reason: string): typeof OUT_OF_SCOPE {
        const scope = session.scope;
        const ids = scope.kind === "analysis" ? { analysisId: scope.analysisId, projectId: scope.projectId } : { indexRootId: scope.indexRootId };
        logger.warn("a read is refused", { user: session.identity.user, ...ids, agentId: session.provenance.agentId, root, path, reason });
        return OUT_OF_SCOPE;
    }

    /** Decide one path in one frame. `ask` names the analyses that a batch asks for in one view. */
    async function decide(
        session: AgentSession,
        frame: Frame,
        path: string,
        options: ReadOptions,
        ask?: readonly string[],
    ): Promise<Result<ReadDecision, FsError>> {
        const parsed = parse(path);
        const ownId = ownIdOf(session);
        switch (parsed.kind) {
            case "refused":
                return ok(refuse(session, path, "none", parsed.reason));
            case "project_root": {
                const view = await frame.viewOf(ask);
                if (view.isErr()) return err(view.error);
                return ok({ kind: "project_root" });
            }
            case "relative": {
                const root = await frame.ownRootOf();
                if (root.isErr()) return err(root.error);
                const base = options.workingDir ?? root.value;
                const absolute = posix.resolve(base, parsed.path);
                const relative = posix.relative(root.value, absolute);
                if (relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)) return ok(refuse(session, path, "own", "escape"));
                return ok(targetOf(session, path, { kind: "own" }, root.value, relative, `/${ownId}`));
            }
            case "index_root": {
                const relative = below(parsed.rest);
                if (relative === undefined) return ok(refuse(session, path, `index_root:${parsed.indexRootId}`, "escape"));
                const view = await frame.viewOf(ask);
                if (view.isErr()) return err(view.error);
                const indexRoot = view.value.project.indexRoots.find((entry) => entry.indexRootId === parsed.indexRootId);
                if (indexRoot === undefined) return ok(refuse(session, path, `index_root:${parsed.indexRootId}`, "not_in_view"));
                const hostRoot = indexRootFilesRoot(indexRoot);
                return ok(
                    targetOf(
                        session,
                        path,
                        { kind: "index_root", indexRootId: parsed.indexRootId },
                        hostRoot,
                        relative,
                        `${PROJECT_ROOT}/${parsed.indexRootId}`,
                    ),
                );
            }
            case "tree": {
                const relative = below(parsed.rest);
                if (relative === undefined) return ok(refuse(session, path, parsed.id, "escape"));
                if (parsed.id === ownId) {
                    const root = await frame.ownRootOf();
                    if (root.isErr()) return err(root.error);
                    return ok(targetOf(session, path, { kind: "own" }, root.value, relative, `/${ownId}`));
                }
                if (session.scope.kind !== "analysis") return ok(refuse(session, path, parsed.id, "not_in_view"));
                const view = await frame.viewOf(ask);
                if (view.isErr()) return err(view.error);
                let sibling = view.value.siblings.find((entry) => entry.analysisId === parsed.id);
                if (sibling === undefined && ask === undefined) {
                    const asked = await frame.viewOf([parsed.id]);
                    if (asked.isErr()) return err(asked.error);
                    sibling = asked.value.siblings.find((entry) => entry.analysisId === parsed.id);
                }
                if (sibling === undefined) return ok(refuse(session, path, parsed.id, "not_in_view"));
                let hostRoot: string;
                try {
                    hostRoot = await deps.resolveWorkspaceRoot(sibling.analysisId);
                } catch (cause) {
                    return err({ type: "read_failed", op: "workspace.resolveWorkspaceRoot", path: sibling.analysisId, cause });
                }
                const marker = { analysisId: sibling.analysisId, name: cleanDisplayName(sibling.name) };
                return ok(targetOf(session, path, { kind: "sibling", analysisId: sibling.analysisId }, hostRoot, relative, `/${sibling.analysisId}`, marker));
            }
            default: {
                const exhaustive: never = parsed;
                throw new Error(`unknown path form: ${String(exhaustive)}`);
            }
        }
    }

    function targetOf(
        session: AgentSession,
        path: string,
        root: ReadRoot,
        hostRoot: string,
        relative: string,
        canonicalRoot: string,
        fromAnalysis?: FromAnalysis,
    ): ReadTarget | typeof OUT_OF_SCOPE {
        if (isPrivate(relative)) return refuse(session, path, canonicalRoot, "private");
        const canonical = relative === "" ? canonicalRoot : `${canonicalRoot}/${relative}`;
        const target: ReadTarget = { kind: "ok", root, hostRoot, relative, absolute: joinHost(hostRoot, relative), canonical };
        return fromAnalysis === undefined ? target : { ...target, fromAnalysis };
    }

    /** Decide some paths with one view for each page of the analyses that they name. */
    async function decideAll(session: AgentSession, paths: readonly string[]): Promise<Result<readonly ReadDecision[], FsError>> {
        const frame = frameOf(session);
        const ownId = ownIdOf(session);
        // One view for each page of the analyses that the paths name, thus no hit costs a call of its own. The port
        // takes at most MAX_ASKED_ANALYSES ids in one ask.
        const ask = [
            ...new Set(
                paths.flatMap((path) => {
                    const parsed = parse(path);
                    return parsed.kind === "tree" && parsed.id !== ownId ? [parsed.id] : [];
                }),
            ),
        ];
        const pageOf = new Map<string, readonly string[]>();
        for (let start = 0; start < ask.length; start += MAX_ASKED_ANALYSES) {
            const page = ask.slice(start, start + MAX_ASKED_ANALYSES);
            for (const id of page) pageOf.set(id, page);
        }
        const firstPage = ask.length === 0 ? undefined : ask.slice(0, MAX_ASKED_ANALYSES);
        const decisions: ReadDecision[] = [];
        for (const path of paths) {
            const parsed = parse(path);
            const page = parsed.kind === "tree" ? pageOf.get(parsed.id) : undefined;
            const decided = await decide(session, frame, path, {}, page ?? firstPage);
            if (decided.isErr()) return err(decided.error);
            decisions.push(decided.value);
        }
        return ok(decisions);
    }

    /** Open a decided path below its root, the same for one open and for each open of a batch. */
    function openDecided<T>(
        session: AgentSession,
        path: string,
        decided: ReadDecision,
        kind: ConfinedKind,
        use: (opened: OpenedTarget) => Promise<T>,
    ): ResultAsync<ReadOutcome<T>, FsError> {
        if (decided.kind === "out_of_scope") return okAsync(OUT_OF_SCOPE);
        if (decided.kind === "project_root") return okAsync({ kind: "not_found" });
        return openBelow(decided.hostRoot, decided.relative, kind, (opened) => use({ ...opened, target: decided })).map((outcome): ReadOutcome<T> => {
            if (outcome.kind === "ok") return { kind: "ok", target: decided, value: outcome.value };
            if (outcome.kind === "out_of_scope") return refuse(session, path, decided.canonical, "confinement");
            return { kind: "not_found", target: decided };
        });
    }

    function decideOne(session: AgentSession, path: string, options: ReadOptions = {}): ResultAsync<ReadDecision, FsError> {
        return new ResultAsync(decide(session, frameOf(session), path, options));
    }

    /** The entries of `/project`: the index roots of the view whose staged files exist. */
    function projectEntries(session: AgentSession): ResultAsync<ListOutcome, FsError> {
        return new ResultAsync(
            (async (): Promise<Result<ListOutcome, FsError>> => {
                const view = await frameOf(session).viewOf();
                if (view.isErr()) return err(view.error);
                const entries: ListedEntry[] = [];
                for (const indexRoot of view.value.project.indexRoots) {
                    const files = await openBelow(indexRoot.root.hostPath, INDEX_ROOT_FILES_DIR, "directory", () => Promise.resolve(true));
                    if (files.isErr()) return err(files.error);
                    if (files.value.kind === "ok") entries.push({ name: indexRoot.indexRootId, type: "directory" });
                }
                return ok({ kind: "ok", entries });
            })(),
        );
    }

    return {
        resolve: decideOne,

        allows(session, paths) {
            return new ResultAsync(decideAll(session, paths));
        },

        openEach<T>(session: AgentSession, paths: readonly string[], options: { readonly kind: ConfinedKind }, use: (opened: OpenedTarget) => Promise<T>) {
            return new ResultAsync(decideAll(session, paths)).andThen((decisions) => {
                const queue = new PQueue({ concurrency: OPEN_EACH_WIDTH });
                const opens = decisions.map((decided, index) =>
                    ResultAsync.fromSafePromise(
                        queue.add(() => openDecided(session, presentAt(paths, index, "a path of the batch"), decided, options.kind, use)),
                    ).andThen((outcome) => outcome),
                );
                return ResultAsync.combine(opens);
            });
        },

        open<T>(session: AgentSession, path: string, options: ReadOptions & { readonly kind: ConfinedKind }, use: (opened: OpenedTarget) => Promise<T>) {
            return decideOne(session, path, options).andThen((decided) => openDecided(session, path, decided, options.kind, use));
        },

        list(session, path, options = {}) {
            return decideOne(session, path, options).andThen((decided): ResultAsync<ListOutcome, FsError> => {
                if (decided.kind === "out_of_scope") return okAsync(OUT_OF_SCOPE);
                if (decided.kind === "project_root") return projectEntries(session);
                return listBelow(decided.hostRoot, decided.relative).map((outcome): ListOutcome => {
                    if (outcome.kind === "out_of_scope") return refuse(session, path, decided.canonical, "confinement");
                    if (outcome.kind === "not_found") return outcome;
                    const entries = decided.relative === "" ? outcome.value.filter((entry) => entry.name !== HARNESS_PRIVATE_DIR) : outcome.value;
                    return { kind: "ok", target: decided, entries };
                });
            });
        },

        stat(session, path, options = {}) {
            return decideOne(session, path, options).andThen((decided): ResultAsync<StatOutcome, FsError> => {
                if (decided.kind === "out_of_scope") return okAsync(OUT_OF_SCOPE);
                if (decided.kind === "project_root") {
                    return projectEntries(session).map((listed): StatOutcome => (listed.kind === "ok" ? { kind: "ok", type: "directory", size: 0 } : listed));
                }
                return openBelow(decided.hostRoot, decided.relative, "any", ({ stats }) => Promise.resolve(stats)).map((outcome): StatOutcome => {
                    if (outcome.kind === "out_of_scope") return refuse(session, path, decided.canonical, "confinement");
                    if (outcome.kind === "not_found") return outcome;
                    return { kind: "ok", target: decided, type: outcome.value.isDirectory() ? "directory" : "file", size: outcome.value.size };
                });
            });
        },

        view: (session) => resolveProjectViewOf(deps.resolveProjectView, session, undefined, logger),
    };
}
