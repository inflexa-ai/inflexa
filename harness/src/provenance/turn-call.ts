/** From a tool call to the common part of its facts. */

import { analysisScopeOf } from "../auth/types.js";
import type { ToolContext } from "../tools/define-tool.js";
import { callKeyOf } from "./event-id.js";
import type { StepCall, TurnCall } from "./event-map.js";

/** The tools whose writes go through the mutator of the workspace. */
export const MUTATE_TOOL_NAMES = ["write_file", "edit_file", "run_template", "execute_command"] as const;

/**
 * The tools that write files. A background call of one that lost its process can have a file with no fact, and a script waits
 * for each one that it started.
 */
const WRITING_TOOLS = [...MUTATE_TOOL_NAMES, "write_derived", "render_chart", "run_script", "download"] as const;

export type WritingTool = (typeof WRITING_TOOLS)[number];

export function writesFiles(tool: string): boolean {
    return WRITING_TOOLS.some((one) => one === tool);
}

/** What the facts of a call take from its context. */
export type CallOfTool = Pick<ToolContext, "invocationId" | "by" | "session" | "turn">;

/**
 * The key that each run of one call gives again: the key of the call in the log. Outside a workflow nothing runs again, and there is no
 * turn and no key.
 */
export function turnCallKey({ turn, invocationId }: Pick<ToolContext, "turn" | "invocationId">): string | undefined {
    return turn && callKeyOf({ turnId: turn.turnId, callId: invocationId });
}

/** A call of an agent that is no step: a chat, a report session, a sub-agent, or a run agent. */
export function turnCallOf(ctx: CallOfTool): TurnCall {
    const { analysisId, threadId } = analysisScopeOf(ctx.session.scope);
    if (ctx.turn === undefined) throw new Error("a fact of a call needs the turn of its loop");
    const runId = ctx.session.runFrame?.runId ?? null;
    const { turnId, atMs } = ctx.turn;
    const { model, askedModel } = ctx.by;
    const common = {
        analysisId,
        turnId,
        callId: ctx.invocationId,
        atMs,
        userId: ctx.session.identity.user,
        model,
        askedModel,
    };
    if (runId !== null) return { ...common, threadId, runId };
    if (threadId === undefined) throw new Error("a fact of a call needs the thread of its session");
    return { ...common, threadId, runId };
}

/** A call of a tool that a step can have too. */
export function callOf(ctx: CallOfTool): TurnCall | StepCall {
    const { runId, stepId } = ctx.session.runFrame ?? {};
    if (runId === undefined || stepId === undefined) return turnCallOf(ctx);
    if (ctx.turn === undefined) throw new Error("a fact of a call needs the turn of its loop");
    const { model, askedModel } = ctx.by;
    return { analysisId: analysisScopeOf(ctx.session.scope).analysisId, runId, stepId, callId: ctx.invocationId, atMs: ctx.turn.atMs, model, askedModel };
}
