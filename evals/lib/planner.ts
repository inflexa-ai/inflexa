/** The messages of a planner case, made from the facts of the case by the functions of production. */

import { chatHandleOf } from "@inflexa-ai/harness/inbox/agent-kinds.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import {
    composePlannerSeed,
    PLANNER_BUDGET,
    renderAvailablePackages,
    renderDataContext,
    renderDownloads,
} from "@inflexa-ai/harness/tools/research/generate-plan.js";
import { queryPackages } from "@inflexa-ai/harness/tools/sandbox/list-available-packages.js";

import type { PlannerCase } from "./case.js";
import { withDownloads } from "./downloads.js";
import { instanceItem } from "./kinds.js";
import { profiledSourceOf } from "./project.js";

/** The first message of a planner. */
export function plannerSeedOf({ study, references, pool, request, brief }: PlannerCase["start"]): LoopMessage {
    const census = queryPackages(pool, {});
    if (!("content" in census)) throw new Error("the pool gives no listing");
    const content = composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: renderDataContext(study === null ? { kind: "pending" } : { kind: "index_roots", indexRoots: [profiledSourceOf(withDownloads(study, references))] }),
        groundingBlock: [renderAvailablePackages(census.content), renderDownloads(true)].join("\n\n"),
        budget: PLANNER_BUDGET,
        input: { request, brief },
    });
    return { role: "user", content };
}

/** A message of the chat to the planner that made a plan, which opens its next turn. */
export function messageToPlanner(text: string): LoopMessage {
    return instanceItem("agent.message", "thread:eval-thread", {
        from: chatHandleOf("eval-thread"),
        to: "planner-1",
        instance: "eval-planner",
        generation: 1,
        callId: "chat-call-1",
        text,
        replyTo: "eval-thread",
    });
}
