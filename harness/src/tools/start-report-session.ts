/**
 * The tool that starts a report session from a conversation.
 *
 * The tool is the one report path of the conversation agent. It reads the parent
 * thread from the scope of the call, thus the agent cannot name a different
 * conversation. It carries the intent brief of the ask, and the spawn seeds the
 * context of the child with that brief.
 *
 * The advice runs before the spawn. At one user turn or less of the parent past
 * the anchor of the newest report child, the tool starts nothing and it names
 * that child.
 *
 * Inside a durable step, the child id is the UUIDv5 of the key of the step. A
 * rerun of the call after the spawn, before the checkpoint of the step, finds
 * that child. It skips the advice, and it gives the same session and the same
 * part.
 *
 * Each degraded condition is a typed outcome in the ok channel: a scope with no
 * thread id, the advice, each refusal of the spawn, and a store fault. The tool never throws for one of them.
 */

import { ok, type Result } from "neverthrow";
import type { Querier } from "../state/db.js";
import { z } from "zod";

import type { EnsureSessionStateResult } from "../app/report-session-runtime.js";
import { createReportSessionSpawn, type SpawnRefusal } from "../app/spawn-report-session.js";
import { ReportBriefSchema } from "../contracts/report-brief.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { describeDbError, type Connectable, type DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { createThreadStore, type ThreadInputError, type ThreadType } from "../memory/thread-store.js";
import type { MemoryPort } from "../memory/port.js";
import { defineTool, type Tool, type ToolError } from "./define-tool.js";
import { durableStepKey, stepUuid } from "./workspace/edit-file.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import type { ProvenanceSeam } from "../provenance/seam.js";
import { analysisScopeOf, type AgentSession } from "../auth/types.js";

/**
 * The brief of the ask, plus the one override of the advice.
 *
 * No item names a path, a dataset, or a format, because the report session reads those from the workspace itself.
 */
const startReportSessionInput = ReportBriefSchema.extend({
    newSessionAnyway: z
        .boolean()
        .optional()
        .describe(
            "Set it to true to start a new session when the conversation holds no user turn of new work after the last report session, and only when the user asks for a separate report. The default is false.",
        ),
});

export type StartReportSessionInput = z.infer<typeof startReportSessionInput>;

/**
 * The typed outcome of the tool. Each arm is ok-channel data, thus the tool
 * never throws for a degraded condition.
 *
 * `started` and `existing-session` name a report thread. `refused` names a call
 * whose scope carries no conversation thread. The refusals of the spawn
 * keep their own names, thus the agent reads one reason from the spawn and from
 * the tool alike. `failed` is a store fault, and it carries a short line.
 */
export type StartReportSessionResult =
    | { outcome: "started"; threadId: string; title: string | null }
    | { outcome: "existing-session"; threadId: string; title: string | null }
    | { outcome: "refused"; detail: string }
    | { outcome: "parent_not_found" }
    | { outcome: "parent_not_a_conversation"; threadType: ThreadType }
    | { outcome: "failed"; detail: string };

/**
 * The construction deps of the tool.
 *
 * The fields build the spawn operation inside the factory. Thus one singleton
 * tool serves every conversation, and it reads the parent from the scope of each
 * call.
 */
export type StartReportSessionToolDeps = {
    readonly pool: Querier & Connectable;
    /**
     * The anchor operation of the report session runtime, which the spawn runs
     * after the seed of the child lands. The composition binds it, thus the tool
     * carries no stale value of its own.
     */
    readonly anchorSession?: (threadId: string, session: AgentSession) => Promise<EnsureSessionStateResult>;
    /**
     * The provenance seam of the composition. The tool hands it to the spawn,
     * which emits the creation of the session at the moment that the child lands.
     * The tool emits nothing of its own.
     */
    readonly provenance?: ProvenanceSeam;
    /** Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "recordIn">;
    /** Optional memory port passed to the report-session spawn for the frozen seed snapshot. */
    readonly memory?: MemoryPort;
    readonly logger?: Logger;
    /** The key of the durable step that runs the call, `undefined` outside one. Defaults to {@link durableStepKey}. */
    readonly stepKey?: () => string | undefined;
};

/** The line that a call reads when the scope names no conversation thread. */
const NO_THREAD_SCOPE_DETAIL = "the scope of the call names no conversation thread, thus the tool cannot start a child session";

/** The line that a call reads when the thread store refuses the shape of the child. */
const STORE_REFUSED_DETAIL = "the thread store refused the shape of the child session";

/**
 * Map a fault of the spawn onto its arm. The switch is exhaustive over the three
 * error unions, thus a new variant fails the build instead of falling into one
 * arm in silence.
 */
function toOutcome(fault: SpawnRefusal | DbError | ThreadInputError): StartReportSessionResult {
    switch (fault.type) {
        case "parent_not_found":
            return { outcome: "parent_not_found" };
        case "parent_not_a_conversation":
            return { outcome: "parent_not_a_conversation", threadType: fault.threadType };
        case "query_failed":
        case "mutation_failed":
        case "connection_failed":
        case "constraint_violation":
            return { outcome: "failed", detail: describeDbError(fault) };
        case "parent_analysis_mismatch":
        case "parent_anchor_unpaired":
        case "unknown_thread_type":
            return { outcome: "failed", detail: STORE_REFUSED_DETAIL };
    }
}

/** The cause of a fault, or `undefined` for a fault that carries none. */
function causeOf(fault: SpawnRefusal | DbError | ThreadInputError): unknown {
    return "cause" in fault ? fault.cause : undefined;
}

/** Make the tool that starts a report session. The tool holds no per-conversation value. */
export function createStartReportSessionTool(deps: StartReportSessionToolDeps): Tool<StartReportSessionInput, StartReportSessionResult> {
    const logger = (deps.logger ?? createNoopLogger()).named("start-report-session");
    const spawn = createReportSessionSpawn({
        pool: deps.pool,
        anchorSession: deps.anchorSession,
        provenance: deps.provenance,
        provRecorder: deps.provRecorder,
        memory: deps.memory,
        logger: deps.logger,
    });
    const threads = createThreadStore(deps.pool);
    const stepKey = deps.stepKey ?? durableStepKey;

    return defineTool({
        id: "start_report_session",
        description:
            "Start an interactive report session as a child of this conversation. " +
            "The user composes the report in that chat, with the report agent. " +
            "Give the intent brief: the title, the objective, and each section as a list of one-line items. " +
            "The findings are only the findings that the person asked for, in order of strength. When the person named none, leave them empty, and the session proposes an outline. " +
            "The brief carries intent only. Do not name a path, a dataset, or a format in it, " +
            "because the session reads those from the workspace. " +
            "When the conversation holds no user turn of new work after the last report session, the tool " +
            "starts nothing and it names that session. The ask that started that session is not new work. " +
            "Then tell the user to continue in that chat. " +
            "The result `outcome` is `started` or `existing-session` with the `threadId` of the report chat. " +
            "`refused`, `parent_not_found`, `parent_not_a_conversation`, and `failed` mean that nothing started, and `detail` gives the reason where there is one.",
        inputSchema: startReportSessionInput,
        view: "none",
        describeCall: "none",
        execute: async (input, ctx): Promise<Result<StartReportSessionResult, ToolError>> => {
            const { newSessionAnyway: _override, ...brief } = input;

            const scope = analysisScopeOf(ctx.session.scope);
            if (scope.threadId === undefined || scope.threadId.length === 0) {
                return ok({ outcome: "refused", detail: NO_THREAD_SCOPE_DETAIL });
            }
            const parentThreadId = scope.threadId;

            // Inside a durable step the child id comes from the step, thus a rerun of
            // the call finds the child of its first run. The advice would name that
            // child as an existing session, thus a found child skips the advice, and
            // the spawn gives the child back with no second write.
            const key = stepKey();
            const childThreadId = key === undefined ? undefined : stepUuid(key);
            let rerun = false;
            if (childThreadId !== undefined) {
                const earlier = await threads.getThread(childThreadId);
                if (earlier.isErr()) {
                    logger.warn("the child of an earlier run did not read", {
                        parentThreadId,
                        reason: earlier.error.type,
                        ...logger.errorFields(earlier.error.cause),
                    });
                    return ok(toOutcome(earlier.error));
                }
                rerun = earlier.value !== null;
            }

            if (!rerun) {
                const delta = await spawn.reportSessionDelta(parentThreadId);
                if (delta.isErr()) {
                    logger.warn("the report session delta did not read", {
                        parentThreadId,
                        reason: delta.error.type,
                        ...logger.errorFields(delta.error.cause),
                    });
                    return ok(toOutcome(delta.error));
                }
                const { newestChild, userTurnsSinceAnchor } = delta.value;
                // The rule admits one turn. A turn appends after its own loop
                // runs, thus the ask that made the child is itself one user turn
                // past the anchor. A rule at zero would never advise again after
                // that turn commits. A second user turn is real work, and a new
                // session can report on it.
                if (input.newSessionAnyway !== true && newestChild !== null && userTurnsSinceAnchor !== null && userTurnsSinceAnchor <= 1) {
                    return ok({ outcome: "existing-session", threadId: newestChild.threadId, title: newestChild.title });
                }
            }

            const spawned = await spawn.spawnReportSession(parentThreadId, brief, childThreadId, ctx.session, ctx.by);
            if (spawned.isOk()) {
                const child = spawned.value;
                // The part rides the started arm only. The existing-session arm
                // names a session that an earlier turn announced, thus a second
                // part would put a second entry into the transcript.
                await ctx.emit({
                    type: "data-child-session-started",
                    data: { threadId: child.threadId, parentThreadId, threadType: "report" },
                });
                return ok({ outcome: "started", threadId: child.threadId, title: child.title });
            }
            const fault = spawned.error;
            const outcome = toOutcome(fault);
            if (outcome.outcome === "failed") {
                logger.warn("the report session did not start", { parentThreadId, reason: fault.type, ...logger.errorFields(causeOf(fault)) });
            }
            return ok(outcome);
        },
    });
}
