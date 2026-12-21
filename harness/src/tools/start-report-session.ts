/**
 * The tool that starts a report session from a conversation.
 *
 * The tool is the one report path of the conversation agent. It reads the parent
 * thread from the scope of the call, thus the agent cannot name a different
 * conversation. It carries the intent brief of the ask, and the spawn seeds the
 * context of the child with that brief.
 *
 * The order of the checks is fixed. The eyes gate runs first. A composition
 * that names no route to a look is a permanent condition, and the advice is
 * transient state. The advice runs next. At one user turn or less of the parent
 * past the anchor of the newest report child, the tool starts nothing and it
 * names that child. The spawn runs last.
 *
 * Inside a durable step, the child id is the UUIDv5 of the key of the step. A
 * rerun of the call after the spawn, before the checkpoint of the step, finds
 * that child. It skips the advice, and it gives the same session and the same
 * part.
 *
 * Each degraded condition is a typed outcome in the ok channel: a scope with no
 * thread id, a composition with no eyes, the advice, each refusal of the spawn,
 * and a store fault. The tool never throws for one of them.
 */

import { ok, type Result } from "neverthrow";
import type { Querier } from "../state/db.js";
import { z } from "zod";

import type { EnsureSessionStateResult } from "../app/report-session-runtime.js";
import { compositionHasEyes, createReportSessionSpawn, type ReportBrief, type ReportSessionSpawnDeps, type SpawnRefusal } from "../app/spawn-report-session.js";
import type { ChromeConfig } from "../lib/chrome.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { describeDbError, type Connectable, type DbError } from "../lib/db-result.js";
import type { AcquireEyes } from "../lib/eyes.js";
import type { Logger } from "../lib/logger.js";
import { createThreadStore, type ThreadInputError, type ThreadType } from "../memory/thread-store.js";
import type { MemoryPort } from "../memory/port.js";
import { defineTool, type Tool, type ToolError } from "./define-tool.js";
import { durableStepKey, stepUuid } from "./workspace/edit-file.js";
import type { ProvenanceSeam } from "../provenance/seam.js";
import { analysisScopeOf } from "../auth/types.js";

/**
 * The character bound of each brief field. The whole brief lands in one durable
 * message row, thus the schema holds no unbounded string out of the store.
 *
 * The description caps the brief at approximately 2000 tokens, and a token is
 * about four characters. Thus the six bounds sum to 8320 characters, and the
 * widest brief that the schema admits still meets the cap that the agent reads.
 *
 * The share of each field follows its role. `title` names the report in a few
 * words. `audience` names one reader, thus a
 * phrase is enough. `objective` and `angle` carry a sentence or two. Each
 * optional field carries a list of items, thus it takes the largest share.
 *
 * The bound of `audience` holds 400 characters, not the 200 that the phrase
 * alone needs. A model counts tokens, not characters, thus a tight bound gives
 * a rejected call and a retry.
 */
const BRIEF_MAX = {
    title: 120,
    objective: 1500,
    audience: 400,
    angle: 1500,
    exclusions: 2400,
    openQuestions: 2400,
} as const;

/**
 * The brief of the ask, plus the one override of the advice.
 *
 * Each brief field is short prose. No field names a path, a dataset, or a
 * format, because the report session reads those from the workspace itself.
 */
const startReportSessionInput = z.object({
    title: z.string().trim().min(1).max(BRIEF_MAX.title).describe("The title of the report: what it is about and for whom, in a few words."),
    objective: z.string().min(1).max(BRIEF_MAX.objective).describe("The question that the report must answer."),
    audience: z.string().min(1).max(BRIEF_MAX.audience).describe("The reader of the report."),
    angle: z.string().min(1).max(BRIEF_MAX.angle).describe("The line that the report takes through the evidence."),
    exclusions: z.string().max(BRIEF_MAX.exclusions).optional().describe("The material that the report must leave out."),
    openQuestions: z.string().max(BRIEF_MAX.openQuestions).optional().describe("The points that the user did not decide yet."),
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
 * whose scope carries no conversation thread. The three refusals of the spawn
 * keep their own names, thus the agent reads one reason from the spawn and from
 * the tool alike. `failed` is a store fault, and it carries a short line.
 */
export type StartReportSessionResult =
    | { outcome: "started"; threadId: string; title: string | null }
    | { outcome: "existing-session"; threadId: string; title: string | null }
    | { outcome: "refused"; detail: string }
    | { outcome: "no_browser"; detail: string }
    | { outcome: "parent_not_found" }
    | { outcome: "parent_not_a_conversation"; threadType: ThreadType }
    | { outcome: "failed"; detail: string };

/**
 * The construction deps of the tool.
 *
 * The fields build the spawn operation inside the factory. Thus one singleton
 * tool serves every conversation, and it reads the parent from the scope of each
 * call.
 *
 * Two of the fields name a route to a look at the rendered page: `eyes` and a
 * `chrome` config that names a browser. The tool binds no capture seam. That
 * seam replaces the transport of the eyes tool, and the tool here never looks at
 * a page. A composition that binds a capture seam straight to the spawn still
 * opens the gate of that spawn.
 */
export type StartReportSessionToolDeps = {
    readonly pool: Querier & Connectable;
    readonly chrome: ChromeConfig;
    /**
     * The eyes seam of the composition. A bound seam gives a browser for one
     * look, thus the spawn accepts a session with no configured endpoint. The
     * tool passes the seam to the spawn, and it acquires no lease.
     */
    readonly eyes?: AcquireEyes;
    /**
     * The anchor operation of the report session runtime, which the spawn runs
     * after the seed of the child lands. The composition binds it, thus the tool
     * carries no stale value of its own.
     */
    readonly anchorSession?: (threadId: string) => Promise<EnsureSessionStateResult>;
    /**
     * The provenance seam of the composition. The tool hands it to the spawn,
     * which emits the creation of the session at the moment that the child lands.
     * The tool emits nothing of its own.
     */
    readonly provenance?: ProvenanceSeam;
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
        case "no_browser":
            return { outcome: "no_browser", detail: fault.detail };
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

/**
 * Make the tool that starts a report session, over one Postgres pool and the
 * eyes of the composition.
 *
 * The factory builds the deps of the spawn one time. The spawn and the gate of
 * the tool read that one value, thus the two gates cannot disagree. The tool
 * holds no per-conversation value.
 */
export function createStartReportSessionTool(deps: StartReportSessionToolDeps): Tool<StartReportSessionInput, StartReportSessionResult> {
    const logger = (deps.logger ?? createNoopLogger()).named("start-report-session");
    const spawnDeps: ReportSessionSpawnDeps = {
        pool: deps.pool,
        chrome: deps.chrome,
        eyes: deps.eyes,
        anchorSession: deps.anchorSession,
        provenance: deps.provenance,
        memory: deps.memory,
        logger: deps.logger,
    };
    const spawn = createReportSessionSpawn(spawnDeps);
    const threads = createThreadStore(deps.pool);
    const stepKey = deps.stepKey ?? durableStepKey;
    // The gate reads the routes of the very spawn below, thus the two answers
    // come from one value. The routes are fixed at construction, thus the gate
    // reads one boolean and never a live probe of the sidecar.
    const eyesAvailable = compositionHasEyes(spawnDeps);

    return defineTool({
        id: "start_report_session",
        description:
            "Start an interactive report session as a child of this conversation. " +
            "The user composes the report in that chat, with the report agent. " +
            "Give the intent brief: the title, the objective, the audience, and the angle of the report. " +
            "The brief carries intent only. Do not name a path, a dataset, or a format in it, " +
            "because the session reads those from the workspace. " +
            "Keep the whole brief under approximately 2000 tokens. " +
            "When the conversation holds no user turn of new work after the last report session, the tool " +
            "starts nothing and it names that session. The ask that started that session is not new work. " +
            "Then tell the user to continue in that chat. " +
            "The result `outcome` is `started` or `existing-session` with the `threadId` of the report chat. " +
            "`no_browser` means that this deployment has no browser for the report agent, thus no report session can start; tell the user. " +
            "`refused`, `parent_not_found`, `parent_not_a_conversation`, and `failed` mean that nothing started, and `detail` gives the reason where there is one.",
        inputSchema: startReportSessionInput,
        view: "none",
        describeCall: "none",
        execute: async (input, ctx): Promise<Result<StartReportSessionResult, ToolError>> => {
            const brief: ReportBrief = {
                title: input.title,
                objective: input.objective,
                audience: input.audience,
                angle: input.angle,
                exclusions: input.exclusions,
                openQuestions: input.openQuestions,
            };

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

            // The eyes gate has priority over the advice, and the advice costs two
            // reads. The spawn holds the same gate before each read of its own,
            // thus a blind composition reaches the `no_browser` refusal of the
            // spawn with no read and no write. As a result the tool copies no
            // detail line of the spawn.
            if (eyesAvailable && !rerun) {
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

            const spawned = await spawn.spawnReportSession(parentThreadId, brief, childThreadId, ctx.session.identity.user);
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
