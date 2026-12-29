import { DBOS } from "@dbos-inc/dbos-sdk";

import { RUN_AGENT_OUTCOME_TOPIC } from "../../agents/run-agent-turn.js";
import type { Querier } from "../../state/db.js";

/** The wake of a run agent that runs no model: after the end of the steps it sends a report, thus the run ends. */
export async function reportAtStepsEnd(pool: Querier, threadId: string): Promise<void> {
    const { rows } = await pool.query<{ run_id: string }>(
        "SELECT t.run_id FROM cortex_analysis_threads t JOIN cortex_inbox_items i ON i.thread_id = t.thread_id WHERE t.thread_id = $1 AND i.kind = 'run.steps.ended'",
        [threadId],
    );
    const runId = rows[0]?.run_id;
    if (runId === undefined) return;
    const outcome = { status: "reported", reason: "The steps ended.", findings: [], text: "The steps ended." };
    await DBOS.send(runId, outcome, RUN_AGENT_OUTCOME_TOPIC, `outcome:${runId}`);
}
