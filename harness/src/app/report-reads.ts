/**
 * The report of a thread for a host: the view of the draft, the view of the recorded version, and the two files.
 *
 * A host gives the session of the person that reads, with the report thread in its scope. A thread of another analysis
 * and an archived thread read as absent. A read writes nothing.
 */

import { err, ok, type Result } from "neverthrow";

import { analysisScopeOf, type AgentSession } from "../auth/types.js";
import type { ReportView } from "../contracts/report-view.js";
import type { ReportDocument } from "../contracts/report-blocks.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { describeDbError, type DbError } from "../lib/db-result.js";
import type { LogFields, Logger } from "../lib/logger.js";
import { computeDraftHash } from "../report-model/draft-hash.js";
import { finishDraft } from "../report-model/draft-finish.js";
import type { ReferenceResolver, ReportResolverScope, ReportSnapshot } from "../report-model/reference-resolver.js";
import type { ResolveReportAsset } from "../report-render/assets.js";
import { createReportFiles, type ReportFiles } from "../report-render/export-files.js";
import type { ReportSessionStateStore, SessionStateReadError } from "../state/report-session-state.js";
import type { ReportVersionStore, VersionReadError } from "../state/report-versions.js";
import { buildSessionView, type SessionViewFailure } from "../tools/report-session/session-view.js";
import type { ReadAccess } from "../workspace/read-access.js";
import { serveMembership } from "./report-session-runtime.js";

/** `current` is false when the agent changed the draft after the view. The view then shows the last finished draft. */
export type DraftView = { readonly view: ReportView; readonly current: boolean };

export type VersionView = { readonly view: ReportView; readonly versionId: string };

/** The report did not read. `detail` is a sentence for a person, and the log holds the cause. */
export type ReportReadError = { readonly type: "report_unavailable"; readonly detail: string };

export type ReportReads = ReportFiles & {
    /** The view of the last finished draft, or `null` for a draft that did not finish yet. A finished draft that cannot show refuses. */
    draftView(session: AgentSession): Promise<Result<DraftView | null, ReportReadError>>;
    /** The view of the recorded version, or `null` for a thread with no version. */
    versionView(session: AgentSession): Promise<Result<VersionView | null, ReportReadError>>;
};

export type ReportReadsDeps = {
    readonly state: Pick<ReportSessionStateStore, "readDraft" | "readState">;
    readonly versions: Pick<ReportVersionStore, "getThreadView">;
    readonly makeResolver: (scope: ReportResolverScope) => Promise<ReferenceResolver>;
    readonly readAccess: ReadAccess;
    readonly resolveAsset: ResolveReportAsset;
    readonly logger?: Logger;
};

/** The log fields of a view that did not build. They hold no detail, because a detail can quote a cell of the evidence. */
function causeOf(failure: SessionViewFailure): LogFields {
    const { outcome } = failure;
    switch (failure.outcome) {
        case "unresolved-references":
            return { outcome, blocks: failure.unresolved.map(({ blockId, failure: { reason } }) => ({ blockId, cause: reason })) };
        case "bridge-mismatch":
            return { outcome, blocks: failure.mismatches.map(({ blockId, actual }) => ({ blockId, cause: `resolved to ${actual}` })) };
        case "render-problems":
            return { outcome, blocks: failure.problems.map(({ blockId, kind }) => ({ blockId, cause: kind })) };
        case "resolver-unavailable":
        case "root-unresolvable":
            return { outcome };
        default: {
            const unhandled: never = failure;
            return unhandled;
        }
    }
}

export function createReportReads(deps: ReportReadsDeps): ReportReads {
    const logger = (deps.logger ?? createNoopLogger()).named("report-reads");

    // A person opens the report here, and no agent gets its content, thus the log has no read of it.
    const viewDeps = { ...deps, logger, onRead: () => undefined };

    function unavailable(detail: string): Result<never, ReportReadError> {
        return err({ type: "report_unavailable", detail });
    }

    function stored(threadId: string, error: DbError | SessionStateReadError | VersionReadError): Result<never, ReportReadError> {
        if (error.type === "corrupt_session_state" || error.type === "corrupt_version") {
            logger.error("the stored report cannot parse", { threadId, part: error.part });
            return unavailable(`the stored ${error.part} of the report cannot parse`);
        }
        logger.error("the report did not read", { threadId, reason: error.type, ...logger.errorFields(error.cause) });
        return unavailable(describeDbError(error));
    }

    async function draftView(session: AgentSession): Promise<Result<DraftView | null, ReportReadError>> {
        const { threadId, analysisId } = analysisScopeOf(session.scope);
        if (threadId === undefined) return ok(null);
        const read = await deps.state.readDraft(threadId, analysisId);
        if (read.isErr()) return stored(threadId, read.error);
        if (read.value === null) return ok(null);
        const { state, rendered } = read.value;
        const { document, derivations } = state;
        if (document === null || state.snapshot === null) return ok(null);
        if (rendered !== null) return ok({ view: rendered.view, current: rendered.hash === computeDraftHash(document) });
        const snapshot = serveMembership(state.snapshot, derivations);
        const finished = finishDraft(document, snapshot, derivations);
        if (!finished.valid) return ok(null);
        const built = await buildSessionView(viewDeps, { analysisId, session, document: finished.document, snapshot, derivations });
        if (built.outcome === "built") return ok({ view: built.view, current: true });
        logger.warn("a finished draft gives no view", { threadId, analysisId, ...causeOf(built) });
        return unavailable("the draft of the report is finished, but it cannot show now");
    }

    async function versionView(session: AgentSession): Promise<Result<VersionView | null, ReportReadError>> {
        const { threadId, analysisId } = analysisScopeOf(session.scope);
        if (threadId === undefined) return ok(null);
        const read = await deps.versions.getThreadView(threadId, analysisId);
        if (read.isErr()) return stored(threadId, read.error);
        if (read.value === null) return ok(null);
        const { version, view } = read.value;
        const { versionId } = version;
        if (view !== null) return ok({ view, versionId });
        const rebuilt = await viewFromPins(session, threadId, analysisId, version);
        return rebuilt.map((built) => ({ view: built, versionId }));
    }

    /** The view of a version that a release before the report view recorded. Its files must still hold the pinned bytes. */
    async function viewFromPins(
        session: AgentSession,
        threadId: string,
        analysisId: string,
        { document, snapshot }: { readonly document: ReportDocument; readonly snapshot: ReportSnapshot },
    ): Promise<Result<ReportView, ReportReadError>> {
        const state = await deps.state.readState(threadId);
        if (state.isErr()) return stored(threadId, state.error);
        const derivations = state.value?.derivations ?? [];
        const built = await buildSessionView(viewDeps, { analysisId, session, document, snapshot, derivations });
        if (built.outcome === "built") return ok(built.view);
        logger.warn("a recorded version gives no view", { threadId, analysisId, ...causeOf(built) });
        return unavailable("a source of the recorded report changed or is absent, thus the report cannot show");
    }

    return { ...createReportFiles(deps.resolveAsset), draftView, versionView };
}
