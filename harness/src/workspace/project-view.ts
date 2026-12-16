/**
 * The read view of a session: what a session can read beyond its own tree. The embedder gives it through the port
 * `ResolveProjectView`, and the harness checks it here before any use: the bounds, the ids, and the drops.
 *
 * The view holds the sources of the project when the person of the session can read the project, a short list of the
 * other analyses that the person can read (the newest first, and each analysis that the call asks for), and the full
 * set of the other analyses that the person can read in a bounded form. The list orients an agent and selects the
 * sibling mounts of a sandbox. The readable set decides each read, each search, and the entry of a message into a run.
 */

import { err, ok, ResultAsync, type Result } from "neverthrow";

import type { AgentSession, Scope } from "../auth/types.js";
import { RESERVED_RESOURCE_ID } from "../auth/scope.js";
import type { Logger } from "../lib/logger.js";
import { isSafeId } from "./paths.js";

/** A named group of files at one location that a project attaches. The harness owns the layout inside its root. */
export type ProjectSource = {
    readonly sourceId: string;
    readonly name: string;
    /** The host root of the source, the same in each project that attaches it. The harness mounts parts of it, never the root. */
    readonly root: { readonly hostPath: string };
};

/** Another analysis of the project of the session. */
export type ProjectSibling = { readonly analysisId: string; readonly name: string };

/** Each other analysis of the project that the person can read: all of them, all but the named ones, or the named ones. */
export type ReadableSet =
    | { readonly kind: "all" }
    | { readonly kind: "allExcept"; readonly analysisIds: readonly string[] }
    | { readonly kind: "only"; readonly analysisIds: readonly string[] };

export type ProjectView = {
    /** Present when the person of the session can read the project. */
    readonly project?: { readonly sources: readonly ProjectSource[] };
    /**
     * Other analyses of the project that the person can read, the newest change first: at most
     * {@link MAX_LISTED_SIBLINGS} of them, and each analysis of the ask that the person can read.
     */
    readonly siblings: readonly ProjectSibling[];
    /** Each other analysis of the project that the person can read. */
    readonly readable: ReadableSet;
};

/** The analyses that a call asks the port to name, for example the analysis of a path that the list does not name. */
export type ProjectViewAsk = { readonly analysisIds: readonly string[] };

/**
 * The port of the embedder. It resolves the view with the credential of the session, which the harness forwards
 * untouched. A rejection fails the read or the sandbox creation that asked for it, and the harness never falls back to
 * a view without the project.
 */
export type ResolveProjectView = (session: ViewSession, ask?: ProjectViewAsk) => Promise<ProjectView>;

/** What the port reads of a session: the person, the scope, and the credential. */
export type ViewSession = Pick<AgentSession, "identity" | "scope" | "auth">;

export const MAX_LISTED_SIBLINGS = 50;
export const MAX_ASKED_ANALYSES = 50;
export const MAX_READABLE_IDS = 1000;

/** The empty view: a person who can read neither the project nor another analysis of it. */
export const EMPTY_PROJECT_VIEW: ProjectView = { siblings: [], readable: { kind: "only", analysisIds: [] } };

export type ProjectViewFailure =
    | { readonly kind: "port_failed"; readonly cause: unknown }
    /** The view breaks a bound or names an id that is not safe. The harness refuses it whole, because a cut list can widen the set. */
    | { readonly kind: "invalid"; readonly reason: string };

/** Whether the readable set holds the analysis. */
export function readableHolds(readable: ReadableSet, analysisId: string): boolean {
    switch (readable.kind) {
        case "all":
            return true;
        case "allExcept":
            return !readable.analysisIds.includes(analysisId);
        case "only":
            return readable.analysisIds.includes(analysisId);
        default: {
            const exhaustive: never = readable;
            throw new Error(`unknown readable set: ${String(exhaustive)}`);
        }
    }
}

/** Whether `outer` holds each analysis that `inner` holds, decided on the bounded forms alone. */
export function readableContains(outer: ReadableSet, inner: ReadableSet): boolean {
    if (outer.kind === "all") return true;
    if (outer.kind === "allExcept") {
        if (inner.kind === "all") return false;
        if (inner.kind === "allExcept") return outer.analysisIds.every((id) => inner.analysisIds.includes(id));
        return inner.analysisIds.every((id) => !outer.analysisIds.includes(id));
    }
    return inner.kind === "only" && inner.analysisIds.every((id) => outer.analysisIds.includes(id));
}

/**
 * Whether the view `outer` holds each thing that `inner` holds: the project part, each source, and the readable set.
 * A message of a person into the run of another person needs a view that contains the view of the run.
 */
export function viewContains(outer: ProjectView, inner: ProjectView): boolean {
    if (inner.project !== undefined) {
        if (outer.project === undefined) return false;
        const outerSources = new Set(outer.project.sources.map((source) => source.sourceId));
        if (!inner.project.sources.every((source) => outerSources.has(source.sourceId))) return false;
    }
    return readableContains(outer.readable, inner.readable);
}

function checkId(id: string, label: string): string | undefined {
    return isSafeId(id) ? undefined : `the ${label} ${JSON.stringify(id)} is not a safe id`;
}

/**
 * Check a view of the port for a session, and give the view that the harness uses.
 *
 * The bounds and the safety of each id refuse the view whole. The harness drops with a warning each sibling that is the
 * own analysis or the reserved id, each duplicate, each listed sibling that the readable set does not hold, and each
 * duplicate source. A session of a source scope keeps the source of its scope only, and no sibling.
 */
export function checkProjectView(view: ProjectView, scope: Scope, ask: ProjectViewAsk | undefined, logger: Logger): Result<ProjectView, ProjectViewFailure> {
    const askCount = ask?.analysisIds.length ?? 0;
    if (askCount > MAX_ASKED_ANALYSES) return err({ kind: "invalid", reason: `an ask names more than ${MAX_ASKED_ANALYSES} analyses` });
    if (view.siblings.length > MAX_LISTED_SIBLINGS + askCount) {
        return err({ kind: "invalid", reason: `the view lists ${view.siblings.length} siblings, past ${MAX_LISTED_SIBLINGS} and the ask` });
    }
    const readableIds = view.readable.kind === "all" ? [] : view.readable.analysisIds;
    if (readableIds.length > MAX_READABLE_IDS) return err({ kind: "invalid", reason: `the readable set names more than ${MAX_READABLE_IDS} ids` });

    for (const id of readableIds) {
        const unsafe = checkId(id, "readable analysis id");
        if (unsafe !== undefined) return err({ kind: "invalid", reason: unsafe });
    }
    for (const sibling of view.siblings) {
        const unsafe = checkId(sibling.analysisId, "sibling id");
        if (unsafe !== undefined) return err({ kind: "invalid", reason: unsafe });
    }
    for (const source of view.project?.sources ?? []) {
        const unsafe = checkId(source.sourceId, "source id");
        if (unsafe !== undefined) return err({ kind: "invalid", reason: unsafe });
    }

    const log = logger.named("project-view");
    const sources: ProjectSource[] = [];
    const seenSources = new Set<string>();
    for (const source of view.project?.sources ?? []) {
        if (source.sourceId === RESERVED_RESOURCE_ID || seenSources.has(source.sourceId)) {
            log.warn("a source of the view is dropped", { sourceId: source.sourceId });
            continue;
        }
        if (scope.kind === "source" && source.sourceId !== scope.sourceId) continue;
        seenSources.add(source.sourceId);
        sources.push(source);
    }
    const project = view.project === undefined ? undefined : { sources };
    if (scope.kind === "source") return ok({ project, siblings: [], readable: EMPTY_PROJECT_VIEW.readable });

    const siblings: ProjectSibling[] = [];
    const seenSiblings = new Set<string>();
    for (const sibling of view.siblings) {
        const id = sibling.analysisId;
        if (id === scope.analysisId || id === RESERVED_RESOURCE_ID || seenSiblings.has(id) || !readableHolds(view.readable, id)) {
            log.warn("a sibling of the view is dropped", { siblingId: id, analysisId: scope.analysisId });
            continue;
        }
        seenSiblings.add(id);
        siblings.push(sibling);
    }
    return ok({ project, siblings, readable: view.readable });
}

/** Resolve the view of a session through the port, and check it. A rejection of the port is a failure value. */
export function resolveProjectViewOf(
    resolve: ResolveProjectView,
    session: ViewSession,
    ask: ProjectViewAsk | undefined,
    logger: Logger,
): ResultAsync<ProjectView, ProjectViewFailure> {
    return ResultAsync.fromPromise(resolve(session, ask), (cause): ProjectViewFailure => ({ kind: "port_failed", cause })).andThen((view) =>
        checkProjectView(view, session.scope, ask, logger),
    );
}

/** The cut of a display name in the project map and in the marker of another analysis. */
export const MAX_DISPLAY_NAME_CHARS = 128;

/**
 * A name of a person as the harness gives it to an agent: no control character, no line or paragraph separator, no
 * bidi format character, and at most {@link MAX_DISPLAY_NAME_CHARS} characters. A name is free text, thus it must not
 * carry a hidden instruction into the context of an agent.
 */
export function cleanDisplayName(name: string): string {
    const kept = Array.from(name).filter((char) => {
        const code = char.codePointAt(0) ?? 0;
        if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return false;
        if (code === 0x2028 || code === 0x2029) return false;
        if (code === 0x061c || code === 0x200e || code === 0x200f) return false;
        if (code >= 0x202a && code <= 0x202e) return false;
        if (code >= 0x2066 && code <= 0x2069) return false;
        return code !== 0xfeff;
    });
    return kept.slice(0, MAX_DISPLAY_NAME_CHARS).join("");
}
