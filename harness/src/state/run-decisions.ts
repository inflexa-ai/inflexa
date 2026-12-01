/**
 * The decisions of a run: each rung of the ladder that a tool call showed, each fallback that applied, and each
 * departure from the plan. A row is keyed by the tool call that made it, thus a replay of the call writes no second row.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import { recordRunDecision as recordRunDecisionMetric } from "../lib/metrics.js";
import type { Querier } from "./db.js";

export const RUN_DECISION_KINDS = [
    "step_ask",
    "step_ask_answered",
    "run_ask_fallback",
    "run_ask_hard",
    "answered_by_person",
    "fallback_applied",
    "step_report",
    "run_report",
    "blocker_accepted",
    "departure",
] as const;

export type RunDecisionKind = (typeof RUN_DECISION_KINDS)[number];

/** How much a run agent can change: `fixed` answers facts only, `adapt` can also change a setting or a method of a step. */
export type Latitude = "fixed" | "adapt";

/** Who made the decision: a step agent, the run agent, or a person in a chat. */
export type DecisionActor = "step" | "run-agent" | "person";

export type RunDecisionInput = {
    readonly runId: string;
    /** The key of the tool call that made the decision, with a suffix when one call makes two rows. */
    readonly callKey: string;
    readonly kind: RunDecisionKind;
    readonly stepId?: string;
    readonly actor: DecisionActor;
    readonly latitude: Latitude;
    readonly detail: Readonly<Record<string, unknown>>;
};

export type RunDecision = Omit<RunDecisionInput, "callKey" | "stepId" | "detail"> & {
    readonly detail: Readonly<Record<string, z.infer<ReturnType<typeof z.json>>>>;
    readonly seq: number;
    readonly stepId: string | null;
    readonly at: string;
};

/** Record one decision. True when the row is new, false for a replay of the same call. */
export function recordRunDecision(pool: Querier, decision: RunDecisionInput): ResultAsync<boolean, DbError> {
    return tryMutation("runDecisions.record", async () => {
        const result = await pool.query(
            `INSERT INTO cortex_run_decisions (run_id, call_key, kind, step_id, actor, latitude, detail)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) ON CONFLICT (call_key) DO NOTHING`,
            [decision.runId, decision.callKey, decision.kind, decision.stepId ?? null, decision.actor, decision.latitude, JSON.stringify(decision.detail)],
        );
        return (result.rowCount ?? 0) > 0;
    });
}

/** Record one decision, and count a new row in the counter of the decisions. */
export function recordRunDecisionCounted(pool: Querier, decision: RunDecisionInput): ResultAsync<boolean, DbError> {
    return recordRunDecision(pool, decision).map((fresh) => {
        if (fresh) recordRunDecisionMetric({ kind: decision.kind, latitude: decision.latitude, actor: decision.actor });
        return fresh;
    });
}

const DecisionRowSchema = z.object({
    seq: z.coerce.number(),
    run_id: z.string(),
    kind: z.enum(RUN_DECISION_KINDS),
    step_id: z.string().nullable(),
    actor: z.enum(["step", "run-agent", "person"]),
    latitude: z.enum(["fixed", "adapt"]),
    detail: z.record(z.string(), z.json()),
    at: z.date(),
});

/** The decisions of a run in their order. The index on the run serves the read. */
export function decisionsOf(pool: Querier, runId: string): ResultAsync<RunDecision[], DbError> {
    return tryQuery("runDecisions.of", async () => {
        const { rows } = await pool.query(
            "SELECT seq, run_id, kind, step_id, actor, latitude, detail, at FROM cortex_run_decisions WHERE run_id = $1 ORDER BY seq",
            [runId],
        );
        return rows.map((row) => {
            const parsed = DecisionRowSchema.parse(row);
            return {
                seq: parsed.seq,
                runId: parsed.run_id,
                kind: parsed.kind,
                stepId: parsed.step_id,
                actor: parsed.actor,
                latitude: parsed.latitude,
                detail: parsed.detail,
                at: parsed.at.toISOString(),
            };
        });
    });
}
