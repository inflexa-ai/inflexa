/**
 * `ReadAccess`: the one component that decides each host read of a path that an agent or a person names.
 *
 * A sandbox gets its boundary from its mounts. The host process reads for each tenant of the embedder and can reach
 * each tree, thus the host needs its own boundary, and this component is that boundary. It holds the roots of the view
 * of a session, the hidden `.sandbox/` of each root, and the marker of an output of another analysis. It decides a path
 * first, and only then it asks the port of the host (`host-files.ts`) for a listing or for bytes:
 *
 * - the own tree: `/{analysisId}/...`, or `/{indexRootId}/...` for the profile of an index root
 * - the staged files of an index root of the view: `/project/{indexRootId}/...`
 * - the tree of another analysis of the project: `/{siblingId}/...`, read-only, with its marker
 *
 * A relative path resolves against the working directory of the caller, thus it is one of these paths. A read of the own
 * tree needs no view. Each other read resolves the view of the session through the port, and asks the
 * port for an analysis that the list does not name. Each refusal is one log record with the user, the ids of the scope,
 * the agent, the root, the path, and the reason, never with the credential.
 */

import { posix } from "node:path";

import { ResultAsync, err, ok, okAsync, type Result } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { RESERVED_RESOURCE_ID } from "../auth/scope.js";
import { allWithConcurrency, sleep } from "../lib/async-utils.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { FsError } from "../lib/fs-result.js";
import type { Logger } from "../lib/logger.js";
import { presentAt } from "../lib/present.js";
import {
    MAX_KEY_PATHS,
    MAX_LIST_PAGE,
    MAX_RANGES,
    MAX_READ_BYTES,
    queryFault,
    rangesFault,
    type FileKeyAnswer,
    type FileRange,
    type FolderPage,
    type FolderQuery,
    type HostFiles,
    type ListedFile,
    type RangeOutcome,
    type ReadRoot,
    type Refused,
} from "./host-files.js";
import { isFileKey } from "../state/file-rows.js";
import { isPrivate, isSafeId, toRootedPath } from "./paths.js";
import {
    cleanDisplayName,
    MAX_ASKED_ANALYSES,
    resolveProjectViewOf,
    type OutputFolder,
    type PlacedAnalysis,
    type ProjectView,
    type ProjectViewAsk,
    type ProjectViewFailure,
    type ResolveProjectView,
    type ReaderSession,
} from "./project-view.js";

/** The marker of a path of another analysis. */
export type FromAnalysis = { readonly analysisId: string; readonly name: string };

/** A value with its marker cut to the id, for the shown result of a tool. The model reads the marker with the name. */
export function withAnalysisId<T extends { readonly fromAnalysis?: FromAnalysis }>(
    value: T,
): Omit<T, "fromAnalysis"> & { fromAnalysis?: { analysisId: string } } {
    const { fromAnalysis, ...rest } = value;
    return { ...rest, fromAnalysis: fromAnalysis && { analysisId: fromAnalysis.analysisId } };
}

/** A path that a session can read. */
export type ReadTarget = {
    readonly kind: "ok";
    readonly root: ReadRoot;
    /** The path below the root, with `/` separators, `""` for the root itself. */
    readonly relative: string;
    /** The canonical path that an agent names: `/{id}/...` or `/project/{indexRootId}/...`. */
    readonly canonical: string;
    /** Present for a path under the root of another analysis. */
    readonly fromAnalysis?: FromAnalysis;
    /** The place of the outputs of that other analysis. Absent when no index root holds them. */
    readonly output?: OutputFolder;
};

/** Only this module can make a value with this key, thus each readable file went through a decision. */
const DECIDED: unique symbol = Symbol("decided");

/** A file that this component decided and that the host listed. Its bytes are read at this version. */
export type ReadableFile = Omit<ListedFile, "path"> & { readonly target: ReadTarget; readonly [DECIDED]: true };

/** The project directory itself: `/project`, whose entries are the index roots of the view. */
export type ProjectRootTarget = { readonly kind: "project_root" };

export type ReadDecision = ReadTarget | ProjectRootTarget | { readonly kind: "out_of_scope" };

const OUT_OF_SCOPE = { kind: "out_of_scope" } as const;
/** The file changed again after a new listing. */
const CHANGED = { kind: "changed" } as const;

export type FindOutcome =
    | { readonly kind: "file"; readonly file: ReadableFile }
    /** `target` is absent for `/project`. */
    | { readonly kind: "directory"; readonly target?: ReadTarget }
    | typeof OUT_OF_SCOPE
    /** The path is in the view, and no file or folder is there. */
    | { readonly kind: "not_found" };

/** `name` is the path below the listed folder. */
export type AccessEntry = { readonly type: "file"; readonly name: string; readonly file: ReadableFile } | { readonly type: "directory"; readonly name: string };

export type ListOutcome =
    | {
          readonly kind: "ok";
          readonly target?: ReadTarget;
          /** Sorted by name. */
          readonly entries: readonly AccessEntry[];
          /** The start of the next part of the listing, `null` at its end. */
          readonly nextCursor: string | null;
      }
    | typeof OUT_OF_SCOPE
    | { readonly kind: "not_found" };

export type ReadOutcome<T> =
    | { readonly kind: "ok"; readonly file: ReadableFile; readonly value: T }
    | typeof OUT_OF_SCOPE
    | { readonly kind: "not_found" }
    | typeof CHANGED;

/** The key of a file. Never show one to an agent. `busy`: another operation held the path at each question. */
export type FileKeyOutcome = FileKeyAnswer | { readonly status: "out_of_scope" };

/** The outcome of one file of a batch, whose failure costs no other file. */
export type BatchOutcome<T> = ReadOutcome<T> | { readonly kind: "failed"; readonly error: FsError };

export type ReadOptions = {
    /** The canonical path that a relative path resolves against, for example `/{analysisId}/runs/{runId}/{stepId}`. Absent: the own root. */
    readonly workingDir?: string;
};

export type ListOptions = ReadOptions & {
    /** Each file below the folder, and no folder. */
    readonly recursive?: boolean;
    readonly cursor?: string | null;
    /** The most entries of the answer. Absent: {@link MAX_LIST_PAGE}. */
    readonly limit?: number;
};

/** A file whose ranges a caller reads, all at one version. */
export type OpenFile = {
    readonly file: ReadableFile;
    /** The bytes from `start`, up to the end of the file. */
    readonly bytes: (start: number, length: number) => Promise<Buffer>;
};

/** What the decision of a path reads of a session. The log record of a refusal names the agent, when an agent reads. */
export type DecisionSession = ReaderSession & Partial<Pick<AgentSession, "provenance">>;

/** What a session reads at one moment: the port answers one time for each analysis, and no later answer changes it. */
export type SessionReader = {
    /** The checked view, with each analysis of the ask that the port named among its `siblings`. */
    readonly view: ProjectView;
    /** Decide some paths under `view`, with no call of the port. A path of an analysis that `view` does not name is out of scope. */
    decide(paths: readonly string[]): ResultAsync<readonly ReadDecision[], FsError>;
};

export type ReadAccess = {
    /** Decide a path, with no call of the host. */
    resolve(session: AgentSession, path: string, options?: ReadOptions): ResultAsync<ReadDecision, FsError>;
    /** Decide some paths for which no byte is read (the entries of a file reference), with one view. */
    allows(session: DecisionSession, paths: readonly string[]): ResultAsync<readonly ReadDecision[], FsError>;
    /** The state of a path, from the listing of its folder. */
    find(session: AgentSession, path: string, options?: ReadOptions): ResultAsync<FindOutcome, FsError>;
    /** {@link find} for some paths, with one view and one listing for each folder that they are in. */
    findEach(session: AgentSession, paths: readonly string[]): ResultAsync<readonly FindOutcome[], FsError>;
    /** The entries of a folder, over as many pages of the host as `limit` needs. */
    list(session: AgentSession, path: string, options?: ListOptions): ResultAsync<ListOutcome, FsError>;
    /**
     * Read ranges of a file. When the file changes under `use`, the harness finds it again and runs `use` one more time
     * from its start, thus `use` never joins the bytes of two versions.
     */
    open<T>(
        session: AgentSession,
        path: string | ReadableFile,
        options: ReadOptions,
        use: (file: OpenFile) => Promise<T>,
    ): ResultAsync<ReadOutcome<T>, FsError>;
    /**
     * Give `use` the first `length` bytes of each file, and give its values in the order of the files. The bytes come in
     * batches of the port, and no batch loads before `use` took the one before, thus the bytes in memory have a bound.
     */
    firstBytes<T>(
        session: AgentSession,
        files: readonly (string | ReadableFile)[],
        length: number,
        use: (bytes: Buffer, file: ReadableFile, index: number) => T | Promise<T>,
    ): Promise<readonly BatchOutcome<T>[]>;
    /**
     * The keys of some files now, from the host, in the order of the paths. `make` asks for a new key for a file that has
     * none (`HostFiles.fileKeysOf`).
     */
    fileKeysOf(session: AgentSession, paths: readonly string[], options: { readonly make: boolean }): ResultAsync<readonly FileKeyOutcome[], FsError>;
    /** The checked view of a session, from the port: what the session reads beyond its own tree. */
    view(session: ReaderSession): ResultAsync<ProjectView, ProjectViewFailure>;
    /** The reader of a session over its view and over those of `analysisIds` that the list of the view does not name. */
    reader(session: DecisionSession, analysisIds: readonly string[]): ResultAsync<SessionReader, ProjectViewFailure>;
    /** The analyses of the project whose outputs the host keeps in one of these folders, also the own analysis. After an abort of `signal` no further question goes to the port. */
    outputsIn(session: ReaderSession, folders: readonly OutputFolder[], signal?: AbortSignal): ResultAsync<readonly PlacedAnalysis[], ProjectViewFailure>;
};

export type ReadAccessDeps = {
    readonly files: HostFiles;
    readonly resolveProjectView: ResolveProjectView;
    readonly logger?: Logger;
};

/** The container path of the project files. */
export const PROJECT_ROOT = "/project";

/** A path of the profile of an index root in the canonical `/project/{indexRootId}/...` form, which each reader whose view holds the index root opens. */
export function toIndexRootFilePath(indexRootId: string, path: string): string {
    return toRootedPath(`${PROJECT_ROOT}/${indexRootId}`, path);
}

export type ParsedPath =
    | { readonly kind: "relative"; readonly path: string }
    | { readonly kind: "project_root" }
    | { readonly kind: "index_root"; readonly indexRootId: string; readonly rest: string }
    | { readonly kind: "tree"; readonly id: string; readonly rest: string }
    | { readonly kind: "refused"; readonly reason: string };

/** The root that a path names, and the path below it, before any decision. */
export function parseReadPath(path: string): ParsedPath {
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
export function below(rest: string): string | undefined {
    if (rest === "") return "";
    // Relative, thus `..` stays in the result instead of a clamp at `/`, and an empty first segment goes as each other one.
    const normalized = posix.normalize(`./${rest}`);
    if (normalized === "." || normalized === "./") return "";
    const trimmed = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
    return trimmed === ".." || trimmed.startsWith("../") ? undefined : trimmed;
}

/** The id of the own tree of a session: the analysis, or the index root of a profile. A project has no own tree. */
function ownIdOf({ scope }: ReaderSession): string | undefined {
    switch (scope.kind) {
        case "analysis":
            return scope.analysisId;
        case "index_root":
            return scope.indexRootId;
        case "project":
            return undefined;
        default: {
            const exhaustive: never = scope;
            return exhaustive;
        }
    }
}

/** How many bytes one window of {@link ReadAccess.open} asks for at most: a longer read is more than one call of the port. */
const WINDOW_BYTES = 8 * 1024 * 1024;

/** The asks for the analyses of a project that run at one time. */
const ASK_WIDTH = 4;

/** The folders that one call lists at one time. */
const LIST_WIDTH = 8;

/** The waits before each new question for the paths that another operation holds. */
const BUSY_WAITS_MS = [100, 300, 900] as const;

/** The view of one call: it is resolved at most once for each ask, and only when a path needs it. */
type ViewOf = (ask?: readonly string[]) => ResultAsync<ProjectView, FsError>;

/** Ends a `use` of {@link ReadAccess.open} whose file is not the listed one any more. It never leaves this module. */
class NotThisVersion extends Error {
    constructor(readonly outcome: Exclude<RangeOutcome, { kind: "ok" }>) {
        super(`the host gave ${outcome.kind}`);
    }
}

function viewFailure(cause: unknown): FsError {
    return { type: "read_failed", op: "readAccess.view", cause };
}

/** The folder of a path below a root, and its name. */
function splitPath(relative: string): { readonly folder: string; readonly name: string } {
    const slash = relative.lastIndexOf("/");
    return slash < 0 ? { folder: "", name: relative } : { folder: relative.slice(0, slash), name: relative.slice(slash + 1) };
}

/** The ranges in batches inside the bounds of one call of the port. */
function batchesOf(ranges: readonly FileRange[]): FileRange[][] {
    const batches: FileRange[][] = [];
    let bytes = Number.POSITIVE_INFINITY;
    for (const range of ranges) {
        const last = batches.at(-1);
        if (last === undefined || last.length >= MAX_RANGES || bytes + range.length > MAX_READ_BYTES) {
            batches.push([range]);
            bytes = range.length;
        } else {
            last.push(range);
            bytes += range.length;
        }
    }
    return batches;
}

function bufferOf(bytes: Uint8Array): Buffer {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function createReadAccess(deps: ReadAccessDeps): ReadAccess {
    const logger = (deps.logger ?? createNoopLogger()).named("read-access");
    const { files: host } = deps;

    function viewsOf(session: ReaderSession): ViewOf {
        // One view for each ask of the call, thus a batch that asks for the same analyses resolves one view.
        const views = new Map<string, ResultAsync<ProjectView, FsError>>();
        return (ask) => {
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
    }

    function refuse(session: DecisionSession, path: string, root: string, reason: string): typeof OUT_OF_SCOPE {
        const scope = session.scope;
        const ids =
            scope.kind === "index_root"
                ? { indexRootId: scope.indexRootId }
                : { analysisId: scope.kind === "analysis" ? scope.analysisId : undefined, projectId: scope.projectId };
        logger.warn("a read is refused", { user: session.identity.user, ...ids, agentId: session.provenance?.agentId, root, path, reason });
        return OUT_OF_SCOPE;
    }

    /** Decide one path under one view. `ask` names the analyses that a batch asks for in one view. */
    async function decide(
        session: DecisionSession,
        viewOf: ViewOf,
        path: string,
        options: ReadOptions,
        ask?: readonly string[],
    ): Promise<Result<ReadDecision, FsError>> {
        const parsed = parseReadPath(path);
        const ownId = ownIdOf(session);
        switch (parsed.kind) {
            case "refused":
                return ok(refuse(session, path, "none", parsed.reason));
            case "project_root": {
                const view = await viewOf(ask);
                if (view.isErr()) return err(view.error);
                return ok({ kind: "project_root" });
            }
            case "relative": {
                const workingDir = options.workingDir ?? (ownId === undefined ? undefined : `/${ownId}`);
                if (workingDir === undefined) return ok(refuse(session, path, "none", "no_own_tree"));
                return decide(session, viewOf, posix.join(workingDir, parsed.path), {}, ask);
            }
            case "index_root": {
                const relative = below(parsed.rest);
                if (relative === undefined) return ok(refuse(session, path, `index_root:${parsed.indexRootId}`, "escape"));
                const view = await viewOf(ask);
                if (view.isErr()) return err(view.error);
                const { indexRootId } = parsed;
                if (!view.value.project.indexRoots.some((entry) => entry.indexRootId === indexRootId))
                    return ok(refuse(session, path, `index_root:${indexRootId}`, "not_in_view"));
                return ok(targetOf(session, path, { kind: "index_root", indexRootId }, relative, `${PROJECT_ROOT}/${indexRootId}`));
            }
            case "tree": {
                const relative = below(parsed.rest);
                if (relative === undefined) return ok(refuse(session, path, parsed.id, "escape"));
                if (parsed.id === ownId) return ok(targetOf(session, path, { kind: "own" }, relative, `/${ownId}`));
                if (session.scope.kind === "index_root") return ok(refuse(session, path, parsed.id, "not_in_view"));
                const view = await viewOf(ask);
                if (view.isErr()) return err(view.error);
                let sibling = view.value.siblings.find((entry) => entry.analysisId === parsed.id);
                if (sibling === undefined && ask === undefined) {
                    const asked = await viewOf([parsed.id]);
                    if (asked.isErr()) return err(asked.error);
                    sibling = asked.value.siblings.find((entry) => entry.analysisId === parsed.id);
                }
                if (sibling === undefined) return ok(refuse(session, path, parsed.id, "not_in_view"));
                const marker = { analysisId: sibling.analysisId, name: cleanDisplayName(sibling.name) };
                const target = targetOf(session, path, { kind: "sibling", analysisId: sibling.analysisId }, relative, `/${sibling.analysisId}`);
                return ok(target.kind === "ok" ? { ...target, fromAnalysis: marker, output: sibling.output ?? undefined } : target);
            }
            default: {
                const exhaustive: never = parsed;
                throw new Error(`unknown path form: ${String(exhaustive)}`);
            }
        }
    }

    function targetOf(session: DecisionSession, path: string, root: ReadRoot, relative: string, canonicalRoot: string): ReadTarget | typeof OUT_OF_SCOPE {
        if (isPrivate(relative)) return refuse(session, path, canonicalRoot, "private");
        const canonical = relative === "" ? canonicalRoot : `${canonicalRoot}/${relative}`;
        return { kind: "ok", root, relative, canonical };
    }

    /** Decide some paths with one view for each page of the analyses that they name. */
    async function decideAll(session: DecisionSession, paths: readonly string[]): Promise<Result<readonly ReadDecision[], FsError>> {
        const viewOf = viewsOf(session);
        const ownId = ownIdOf(session);
        // One view for each page of the analyses that the paths name, thus no hit costs a call of its own. The port
        // takes at most MAX_ASKED_ANALYSES ids in one ask.
        const ask = [
            ...new Set(
                paths.flatMap((path) => {
                    const parsed = parseReadPath(path);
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
            const parsed = parseReadPath(path);
            const page = parsed.kind === "tree" ? pageOf.get(parsed.id) : undefined;
            const decided = await decide(session, viewOf, path, {}, page ?? firstPage);
            if (decided.isErr()) return err(decided.error);
            decisions.push(decided.value);
        }
        return ok(decisions);
    }

    function viewFor(session: ReaderSession, ask?: ProjectViewAsk): ResultAsync<ProjectView, ProjectViewFailure> {
        return resolveProjectViewOf(deps.resolveProjectView, session, ask, logger);
    }

    /** What `namedIn` takes from the views that the port gives when it is asked for `asked`, in pages. After the first failure or an abort no more ask starts. */
    async function askInPages<T, A>(
        session: ReaderSession,
        asked: readonly T[],
        askOf: (page: readonly T[]) => ProjectViewAsk,
        namedIn: (view: ProjectView, page: readonly T[]) => A[],
        signal?: AbortSignal,
    ): Promise<Result<A[], ProjectViewFailure>> {
        const pages: T[][] = [];
        for (let start = 0; start < asked.length; start += MAX_ASKED_ANALYSES) pages.push(asked.slice(start, start + MAX_ASKED_ANALYSES));
        const failures: ProjectViewFailure[] = [];
        const answers = await allWithConcurrency(
            pages.map((page) => async () => {
                if (signal?.aborted === true) failures.push({ kind: "port_failed", cause: signal.reason });
                if (failures.length > 0) return [];
                const view = await viewFor(session, askOf(page));
                if (view.isOk()) return namedIn(view.value, page);
                failures.push(view.error);
                return [];
            }),
            ASK_WIDTH,
        );
        const [failure] = failures;
        return failure === undefined ? ok(answers.flat()) : err(failure);
    }

    async function readerOf(session: DecisionSession, analysisIds: readonly string[]): Promise<Result<SessionReader, ProjectViewFailure>> {
        const listed = await viewFor(session);
        if (listed.isErr()) return err(listed.error);
        const known = new Set([ownIdOf(session), ...listed.value.siblings.map((sibling) => sibling.analysisId)]);
        const asked = await askInPages(
            session,
            analysisIds.filter((id) => !known.has(id)),
            (page) => ({ analysisIds: page }),
            ({ siblings }, page) => siblings.filter(({ analysisId }) => page.includes(analysisId)),
        );
        if (asked.isErr()) return err(asked.error);
        const view: ProjectView = { ...listed.value, siblings: [...listed.value.siblings, ...asked.value] };
        const viewOf: ViewOf = () => okAsync(view);
        return ok({
            view,
            // The empty ask tells `decide` that the view is complete, thus it asks for no analysis that is not there.
            decide: (paths) => ResultAsync.combine(paths.map((path) => new ResultAsync(decide(session, viewOf, path, {}, [])))),
        });
    }

    function decideOne(session: AgentSession, path: string, options: ReadOptions = {}): ResultAsync<ReadDecision, FsError> {
        return new ResultAsync(decide(session, viewsOf(session), path, options));
    }

    /** The target of an entry below a decided folder, or `undefined` for a record of the harness. */
    function entryTarget(folder: ReadTarget, relative: string): ReadTarget | undefined {
        if (isPrivate(relative)) return undefined;
        const root = folder.relative === "" ? folder.canonical : folder.canonical.slice(0, -(folder.relative.length + 1));
        return { ...folder, relative, canonical: `${root}/${relative}` };
    }

    function fileOf(folder: ReadTarget, { path, size, version, modifiedAt, fileKey }: ListedFile): ReadableFile | undefined {
        const target = entryTarget(folder, path);
        const key = fileKey !== null && isFileKey(fileKey) ? fileKey : null;
        return target === undefined ? undefined : { target, size, version, modifiedAt, fileKey: key, [DECIDED]: true };
    }

    /**
     * One page of a folder. Each path of a page becomes readable, thus a page that names something outside the folder,
     * and a cursor that does not move, are failures of the host.
     */
    async function pageOf(session: AgentSession, query: FolderQuery): Promise<Result<FolderPage | Refused, FsError>> {
        const failed = (cause: Error): Result<never, FsError> => err({ type: "read_failed", op: "hostFiles.list", path: query.path, cause });
        const fault = queryFault(query);
        if (fault !== undefined) return failed(fault);
        const listed = await host.list(session, query);
        if (listed.isErr() || listed.value.kind === "refused") return listed;
        const { files, folders, nextCursor } = listed.value;
        const prefix = query.path === "" ? "" : `${query.path}/`;
        const isEntry = (path: string): boolean =>
            path.startsWith(prefix) && path !== prefix && path !== "" && !path.startsWith("/") && !path.includes("\0") && below(path) === path;
        if (!files.every(({ path }) => isEntry(path)) || !folders.every(isEntry)) return failed(new Error("a page names a path that is not below its folder"));
        if (files.length + folders.length > query.pageSize) return failed(new Error(`a page holds more than ${query.pageSize} entries`));
        if (nextCursor !== null && nextCursor === query.cursor) return failed(new Error("the cursor of a page did not move"));
        return listed;
    }

    /**
     * The state of some decided paths, each from the listing of its folder. One folder costs one listing, and the listing
     * ends when each path of the folder has its answer.
     */
    async function findDecided(session: AgentSession, paths: readonly string[], decisions: readonly ReadDecision[]): Promise<Result<FindOutcome[], FsError>> {
        const outcomes: FindOutcome[] = decisions.map((decided) =>
            decided.kind === "ok"
                ? decided.relative === ""
                    ? { kind: "directory", target: decided }
                    : { kind: "not_found" }
                : decided.kind === "project_root"
                  ? { kind: "directory" }
                  : OUT_OF_SCOPE,
        );
        const folders = new Map<string, { readonly folder: ReadTarget; readonly wanted: Map<string, number[]> }>();
        for (const [index, decided] of decisions.entries()) {
            if (decided.kind !== "ok" || decided.relative === "") continue;
            const { folder } = splitPath(decided.relative);
            const canonical = splitPath(decided.canonical).folder;
            const held = folders.get(canonical) ?? { folder: { ...decided, relative: folder, canonical }, wanted: new Map<string, number[]>() };
            held.wanted.set(decided.relative, [...(held.wanted.get(decided.relative) ?? []), index]);
            folders.set(canonical, held);
        }
        const MAX_FIND_PAGES = 200;
        const findIn = async (folder: ReadTarget, wanted: Map<string, number[]>): Promise<Result<void, FsError>> => {
            let cursor: string | null = null;
            let pages = 0;
            do {
                pages += 1;
                const listed: Result<FolderPage | Refused, FsError> = await pageOf(session, {
                    root: folder.root,
                    path: folder.relative,
                    recursive: false,
                    cursor,
                    pageSize: MAX_LIST_PAGE,
                });
                if (listed.isErr()) return err(listed.error);
                const page = listed.value;
                if (page.kind === "refused") {
                    for (const index of [...wanted.values()].flat())
                        outcomes[index] = refuse(session, presentAt(paths, index, "a path of the call"), folder.canonical, "host");
                    return ok(undefined);
                }
                for (const listedFile of page.files) {
                    const file = fileOf(folder, listedFile);
                    if (file === undefined) continue;
                    for (const index of wanted.get(listedFile.path) ?? []) outcomes[index] = { kind: "file", file };
                    wanted.delete(listedFile.path);
                }
                for (const path of page.folders) {
                    const target = entryTarget(folder, path);
                    for (const index of wanted.get(path) ?? []) if (target !== undefined) outcomes[index] = { kind: "directory", target };
                    wanted.delete(path);
                }
                cursor = page.nextCursor;
            } while (cursor !== null && wanted.size > 0 && pages < MAX_FIND_PAGES);
            if (cursor !== null && wanted.size > 0) {
                return err({ type: "read_failed", op: "hostFiles.find", cause: new Error(`too many listing pages in ${folder.canonical}`) });
            }
            return ok(undefined);
        };
        const found = await allWithConcurrency(
            [...folders.values()].map(
                ({ folder, wanted }) =>
                    () =>
                        findIn(folder, wanted),
            ),
            LIST_WIDTH,
        );
        for (const result of found) if (result.isErr()) return err(result.error);
        return ok(outcomes);
    }

    function findEach(session: AgentSession, paths: readonly string[]): ResultAsync<readonly FindOutcome[], FsError> {
        return new ResultAsync(decideAll(session, paths)).andThen((decisions) => new ResultAsync(findDecided(session, paths, decisions)));
    }

    function findOne(session: AgentSession, path: string, options: ReadOptions = {}): ResultAsync<FindOutcome, FsError> {
        return decideOne(session, path, options)
            .andThen((decided) => new ResultAsync(findDecided(session, [path], [decided])))
            .map((outcomes) => presentAt(outcomes, 0, "the outcome of the path"));
    }

    /** Read ranges of files of one root in one call of the port, and check that each answer holds the asked bytes. */
    async function readBatch(session: AgentSession, root: ReadRoot, ranges: readonly FileRange[]): Promise<Result<readonly RangeOutcome[], FsError>> {
        const fault = rangesFault(ranges);
        if (fault !== undefined) return err({ type: "read_failed", op: "hostFiles.read", cause: fault });
        const read = await host.read(session, root, ranges);
        if (read.isErr()) return read;
        const outcomes = read.value;
        if (outcomes.length !== ranges.length)
            return err({ type: "read_failed", op: "hostFiles.read", cause: new Error(`${outcomes.length} answers for ${ranges.length} ranges`) });
        return ok(
            outcomes.map((outcome, index): RangeOutcome => {
                const { file, length } = presentAt(ranges, index, "a range of the batch");
                if (outcome.kind !== "ok" || outcome.bytes.length === length) return outcome;
                const cause = new Error(`${outcome.bytes.length} bytes for a range of ${length}`);
                return { kind: "failed", error: { type: "read_failed", op: "hostFiles.read", path: file.path, cause } };
            }),
        );
    }

    function openFile(session: AgentSession, file: ReadableFile): OpenFile {
        const { target, size, version } = file;
        return {
            file,
            bytes: async (start, length) => {
                const end = Math.min(size, start + Math.max(0, length));
                const parts: Uint8Array[] = [];
                for (let at = start; at < end; at += WINDOW_BYTES) {
                    const range = { file: { path: target.relative, size, version }, start: at, length: Math.min(WINDOW_BYTES, end - at) };
                    const read = await readBatch(session, target.root, [range]);
                    if (read.isErr()) throw new NotThisVersion({ kind: "failed", error: read.error });
                    const outcome = presentAt(read.value, 0, "the answer of the range");
                    if (outcome.kind !== "ok") throw new NotThisVersion(outcome);
                    parts.push(outcome.bytes);
                }
                const [only] = parts;
                return parts.length === 1 && only !== undefined ? bufferOf(only) : Buffer.concat(parts);
            },
        };
    }

    async function useOnce<T>(session: AgentSession, file: ReadableFile, use: (file: OpenFile) => Promise<T>): Promise<Result<ReadOutcome<T>, FsError>> {
        try {
            return ok({ kind: "ok", file, value: await use(openFile(session, file)) });
        } catch (cause) {
            if (!(cause instanceof NotThisVersion)) return err({ type: "read_failed", op: "readAccess.use", path: file.target.canonical, cause });
            const { outcome } = cause;
            switch (outcome.kind) {
                case "changed":
                    return ok(CHANGED);
                case "absent":
                    return ok({ kind: "not_found" });
                case "refused":
                    return ok(refuse(session, file.target.canonical, file.target.canonical, "host"));
                case "failed":
                    return err(outcome.error);
                default: {
                    const unhandled: never = outcome;
                    throw new Error(`unhandled outcome: ${JSON.stringify(unhandled)}`, { cause });
                }
            }
        }
    }

    async function openFound<T>(session: AgentSession, found: FindOutcome, use: (file: OpenFile) => Promise<T>): Promise<Result<ReadOutcome<T>, FsError>> {
        if (found.kind === "out_of_scope") return ok(found);
        if (found.kind !== "file") return ok({ kind: "not_found" });
        const first = await useOnce(session, found.file, use);
        if (first.isErr() || first.value.kind !== "changed") return first;
        const again = await findOne(session, found.file.target.canonical);
        if (again.isErr()) return err(again.error);
        return again.value.kind === "file" ? useOnce(session, again.value.file, use) : openFound(session, again.value, use);
    }

    async function firstBytes<T>(
        session: AgentSession,
        files: readonly (string | ReadableFile)[],
        length: number,
        use: (bytes: Buffer, file: ReadableFile, index: number) => T | Promise<T>,
    ): Promise<readonly BatchOutcome<T>[]> {
        if (!Number.isSafeInteger(length) || length < 1) {
            const error: FsError = { type: "read_failed", op: "hostFiles.read", cause: new Error(`a range of ${length} bytes`) };
            return files.map(() => ({ kind: "failed", error }));
        }
        type Entry = { readonly index: number; readonly file: ReadableFile };
        const outcomes: BatchOutcome<T>[] = files.map(() => ({ kind: "not_found" }));

        const findEntries = async (named: readonly { readonly index: number; readonly path: string }[]): Promise<Entry[]> => {
            if (named.length === 0) return [];
            const found = await findEach(
                session,
                named.map(({ path }) => path),
            );
            return named.flatMap(({ index }, at): Entry[] => {
                if (found.isErr()) {
                    outcomes[index] = { kind: "failed", error: found.error };
                    return [];
                }
                const outcome = presentAt(found.value, at, "the state of a path");
                if (outcome.kind === "file") return [{ index, file: outcome.file }];
                outcomes[index] = outcome.kind === "out_of_scope" ? outcome : { kind: "not_found" };
                return [];
            });
        };

        /** Read each entry one time, and give back the entries whose file is not at its version any more. */
        const readEntries = async (entries: readonly Entry[]): Promise<Entry[]> => {
            const changed: Entry[] = [];
            const settle = async (entry: Entry, outcome: RangeOutcome): Promise<void> => {
                const { index, file } = entry;
                switch (outcome.kind) {
                    case "ok":
                        outcomes[index] = { kind: "ok", file, value: await use(bufferOf(outcome.bytes), file, index) };
                        return;
                    case "changed":
                        changed.push(entry);
                        return;
                    case "absent":
                        outcomes[index] = { kind: "not_found" };
                        return;
                    case "refused":
                        outcomes[index] = refuse(session, file.target.canonical, file.target.canonical, "host");
                        return;
                    case "failed":
                        outcomes[index] = outcome;
                        return;
                    default: {
                        const unhandled: never = outcome;
                        throw new Error(`unhandled outcome: ${JSON.stringify(unhandled)}`);
                    }
                }
            };
            const byRoot = new Map<string, { readonly root: ReadRoot; readonly held: Entry[] }>();
            for (const entry of entries) {
                const { target, size } = entry.file;
                if (size === 0) {
                    await settle(entry, { kind: "ok", bytes: Buffer.alloc(0) });
                    continue;
                }
                const key = JSON.stringify(target.root);
                const group = byRoot.get(key) ?? { root: target.root, held: [] };
                group.held.push(entry);
                byRoot.set(key, group);
            }
            for (const { root, held } of byRoot.values()) {
                const ranges = held.map(({ file: { target, size, version } }) => ({
                    file: { path: target.relative, size, version },
                    start: 0,
                    length: Math.min(size, length),
                }));
                let at = 0;
                for (const batch of batchesOf(ranges)) {
                    const read = await readBatch(session, root, batch);
                    for (const [position, entry] of held.slice(at, at + batch.length).entries()) {
                        await settle(entry, read.isErr() ? { kind: "failed", error: read.error } : presentAt(read.value, position, "an answer of the batch"));
                    }
                    at += batch.length;
                }
            }
            return changed;
        };

        const readable: Entry[] = [];
        const named: { readonly index: number; readonly path: string }[] = [];
        for (const [index, file] of files.entries()) {
            if (typeof file === "string") named.push({ index, path: file });
            else readable.push({ index, file });
        }
        const changed = await readEntries([...readable, ...(await findEntries(named))]);
        const again = await findEntries(changed.map(({ index, file }) => ({ index, path: file.target.canonical })));
        for (const { index } of await readEntries(again)) outcomes[index] = CHANGED;
        return outcomes;
    }

    /** Most pages one listing call reads when a host returns empty or sparse pages with an advancing cursor. */
    const MAX_LIST_PAGES = 10;

    async function listDecided(session: AgentSession, path: string, folder: ReadTarget, options: ListOptions): Promise<Result<ListOutcome, FsError>> {
        const { recursive = false, limit = MAX_LIST_PAGE } = options;
        const nameOf = (relative: string): string => (folder.relative === "" ? relative : relative.slice(folder.relative.length + 1));
        const entries: AccessEntry[] = [];
        let cursor = options.cursor ?? null;
        let pages = 0;
        do {
            pages += 1;
            const query = { root: folder.root, path: folder.relative, recursive, cursor, pageSize: Math.min(MAX_LIST_PAGE, limit - entries.length) };
            const listed: Result<FolderPage | Refused, FsError> = await pageOf(session, query);
            if (listed.isErr()) return err(listed.error);
            const page = listed.value;
            if (page.kind === "refused") return ok(refuse(session, path, folder.canonical, "host"));
            for (const listedFile of page.files) {
                const file = fileOf(folder, listedFile);
                if (file !== undefined) entries.push({ type: "file", name: nameOf(listedFile.path), file });
            }
            for (const below of page.folders) if (!isPrivate(below)) entries.push({ type: "directory", name: nameOf(below) });
            cursor = page.nextCursor;
        } while (cursor !== null && entries.length < limit && pages < MAX_LIST_PAGES);
        // A storage has no empty folder, thus a folder with no entry is not there. A root is always there.
        if (entries.length === 0 && cursor === null && (options.cursor ?? null) === null && folder.relative !== "") return ok({ kind: "not_found" });
        entries.sort((a, b) => (a.name < b.name ? -1 : 1));
        return ok({ kind: "ok", target: folder, entries, nextCursor: cursor });
    }

    async function fileKeysOf(
        session: AgentSession,
        paths: readonly string[],
        options: { readonly make: boolean },
    ): Promise<Result<readonly FileKeyOutcome[], FsError>> {
        const failed = (cause: Error): Result<never, FsError> => err({ type: "read_failed", op: "hostFiles.fileKeysOf", cause });
        const decided = await decideAll(session, paths);
        if (decided.isErr()) return err(decided.error);
        const outcomes: FileKeyOutcome[] = decided.value.map(({ kind }) => ({ status: kind === "out_of_scope" ? kind : "none" }));
        type Asked = { readonly index: number; readonly target: ReadTarget };
        const byRoot = new Map<string, Asked[]>();
        for (const [index, target] of decided.value.entries()) {
            if (target.kind !== "ok" || target.relative === "") continue;
            const root = JSON.stringify(target.root);
            byRoot.set(root, [...(byRoot.get(root) ?? []), { index, target }]);
        }
        for (const ofRoot of byRoot.values()) {
            const { root } = presentAt(ofRoot, 0, "the first path of a root").target;
            let asked = ofRoot;
            for (const wait of [0, ...BUSY_WAITS_MS]) {
                if (asked.length === 0) break;
                if (wait > 0) await sleep(wait);
                const busy: Asked[] = [];
                for (let start = 0; start < asked.length; start += MAX_KEY_PATHS) {
                    const part = asked.slice(start, start + MAX_KEY_PATHS);
                    const answer = await host.fileKeysOf(
                        session,
                        root,
                        part.map(({ target }) => target.relative),
                        options,
                    );
                    if (answer.isErr()) return err(answer.error);
                    if (answer.value.kind === "refused") {
                        for (const { index, target } of part) {
                            refuse(session, target.canonical, target.canonical, "host");
                            outcomes[index] = { status: "out_of_scope" };
                        }
                        continue;
                    }
                    const { files } = answer.value;
                    if (files.length !== part.length) return failed(new Error(`${files.length} answers for ${part.length} paths`));
                    for (const [at, one] of part.entries()) {
                        const file = presentAt(files, at, "the answer of a path");
                        if (file.status === "key" && !isFileKey(file.fileKey)) return failed(new Error("the host gave a text that is no key"));
                        if (file.status === "busy") busy.push(one);
                        outcomes[one.index] = file;
                    }
                }
                asked = busy;
            }
        }
        return ok(outcomes);
    }

    return {
        resolve: decideOne,
        allows: (session, paths) => new ResultAsync(decideAll(session, paths)),
        find: findOne,
        findEach,

        list(session, path, options = {}) {
            return decideOne(session, path, options).andThen((decided): ResultAsync<ListOutcome, FsError> => {
                if (decided.kind === "out_of_scope") return okAsync(OUT_OF_SCOPE);
                if (decided.kind === "ok") return new ResultAsync(listDecided(session, path, decided, options));
                return viewsOf(session)().map(({ project }) => ({
                    kind: "ok",
                    entries: project.indexRoots.map(({ indexRootId }) => ({ type: "directory", name: indexRootId })),
                    nextCursor: null,
                }));
            });
        },

        open<T>(session: AgentSession, path: string | ReadableFile, options: ReadOptions, use: (file: OpenFile) => Promise<T>) {
            const found: ResultAsync<FindOutcome, FsError> = typeof path === "string" ? findOne(session, path, options) : okAsync({ kind: "file", file: path });
            return found.andThen((outcome) => new ResultAsync(openFound(session, outcome, use)));
        },

        firstBytes,

        fileKeysOf: (session, paths, options) => new ResultAsync(fileKeysOf(session, paths, options)),

        view: (session) => viewFor(session),
        reader: (session, analysisIds) => new ResultAsync(readerOf(session, analysisIds)),
        outputsIn: (session, folders, signal) => {
            const keyOf = ({ indexRootId, folder }: OutputFolder): string => JSON.stringify([indexRootId, folder]);
            const ownId = ownIdOf(session);
            return new ResultAsync(
                askInPages(
                    session,
                    folders,
                    (page) => ({ analysisIds: [], outputFolders: page }),
                    ({ output: ownOutput, siblings }, page) => {
                        const own = ownId === undefined ? [] : [{ analysisId: ownId, output: ownOutput }];
                        const asked = new Set(page.map(keyOf));
                        return [...own, ...siblings].flatMap(({ analysisId, output }) =>
                            output !== null && asked.has(keyOf(output)) ? [{ analysisId, output }] : [],
                        );
                    },
                    signal,
                ),
            );
        },
    };
}
