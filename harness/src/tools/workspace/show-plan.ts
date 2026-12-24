/**
 * showPlan tool — references a stored plan by id.
 *
 * Validates that the plan exists and is scoped to the current analysis,
 * then emits a `data-plan` event with the full plan content embedded so the
 * UI can render it without a follow-up fetch.
 *
 * Dependency-bearing: the database `Pool` is captured by the factory
 * (see the harness-durable-runtime spec). The analysis id is read from the request-scoped `Session`.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { buildPlanCardData } from "../../memory/card-builders.js";
import { scopeResource } from "../../auth/types.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { PLAN_ID_RE } from "../../contracts/schemas/chat-parts.js";
import type { PlanRowQuerier } from "../../state/plans.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

type ShowPlanOutput = { shown: false; reason: "plan_not_found" } | { shown: true; id: string };

const ShowPlanInputSchema = z.object({
    planId: z
        .string()
        .regex(PLAN_ID_RE, "planId must match pln-<8hex>")
        .describe("Plan ID (`pln-<8hex>`) from the report of a planner (newly created) or `inspect_run` (each run carries the planId it ran)"),
    title: z.string().optional().describe("Optional card heading; defaults to the plan's own title"),
});

export function createShowPlanTool(pool: PlanRowQuerier): Tool<z.infer<typeof ShowPlanInputSchema>, ShowPlanOutput> {
    return defineTool({
        id: "show_plan",
        description:
            "Display a stored plan in chat by its planId. The plan is loaded from storage and embedded in the card, " +
            "so the UI renders it directly. Use it to show the plan of a planner report, and when the user asks to see an earlier plan again. " +
            "Pick this tool by what you are referencing, not by how the output looks: " +
            "Not for a plan you are drafting in conversation (that is the work of a planner), not for other composed content " +
            "(`show_user`), and not for files (`show_file`). A plan's steps re-typed into a `show_user` markdown " +
            "card render a second, divergent copy of the same plan. " +
            "`shown: false` with `plan_not_found` means that the planId is no longer valid: generate a new plan, because a retry of the same planId fails the same way.",
        inputSchema: ShowPlanInputSchema,
        view: "none",
        describeCall: ({ planId }) => planId,
        execute: async ({ planId, title }, ctx): Promise<Result<ShowPlanOutput, ToolError>> => {
            const resourceId = scopeResource(ctx.session.scope).resourceId;
            // "Plan not found" / "plan no longer parses" are expected outcomes —
            // discriminated data variants the model reasons about, not errors.
            const card = unwrapOrThrow(await buildPlanCardData(pool, planId, { analysisId: resourceId, viewer: { userId: ctx.session.identity.user } }, title));
            if (!card) return ok({ shown: false as const, reason: "plan_not_found" as const });

            await ctx.emit({
                type: "data-plan",
                source: ctx.session.provenance,
                data: card,
            });

            return ok({ shown: true as const, id: card.id });
        },
    });
}
