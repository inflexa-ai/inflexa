/** The work of each statement of a read, from its plan, thus a test of the growth of a read needs no clock. */

import type { Pool, QueryConfig } from "pg";

import type { Querier } from "../../state/db.js";

export type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Actual Rows": number;
    "Actual Loops": number;
    "Rows Removed by Filter"?: number;
    "Rows Removed by Join Filter"?: number;
    "Rows Removed by Index Recheck"?: number;
    "Shared Hit Blocks": number;
    "Shared Read Blocks": number;
    Plans?: PlanNode[];
};

export type StatementPlan = { readonly text: string; readonly plan: PlanNode };

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** The rows that the table scans gave, and the rows that a filter removed, of one relation or of the whole plan. */
export function rowsRead(plan: PlanNode, relation?: string): number {
    return nodesOf(plan)
        .filter((node) => relation === undefined || node["Relation Name"] === relation)
        .reduce((sum, node) => {
            const scanned = node["Relation Name"] !== undefined && node["Node Type"] !== "ModifyTable" ? node["Actual Rows"] : 0;
            const removed = (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Join Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0);
            return sum + (scanned + removed) * node["Actual Loops"];
        }, 0);
}

/**
 * A querier that keeps the plan of each statement. It runs the statement under `EXPLAIN ANALYZE` in a transaction that
 * rolls back, then runs it again for its answer, thus a write changes the tables one time.
 */
export function planRecording(pool: Pool): { readonly querier: Querier; readonly statements: StatementPlan[] } {
    const statements: StatementPlan[] = [];
    const querier: Querier = {
        query: async (config, values?: unknown[]) => {
            const { text, values: given = [] }: QueryConfig = typeof config === "string" ? { text: config, values } : config;
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const { rows } = await client.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, given);
                statements.push(...rows.map((row) => ({ text, plan: row["QUERY PLAN"][0].Plan })));
                await client.query("ROLLBACK");
            } finally {
                client.release();
            }
            return pool.query(text, given);
        },
    };
    return { querier, statements };
}

/** The sums over the statements. The buffers of the root of a plan hold those of its nodes. */
export function workOf(statements: readonly StatementPlan[]): { readonly rows: number; readonly buffers: number } {
    return {
        rows: statements.reduce((sum, { plan }) => sum + rowsRead(plan), 0),
        buffers: statements.reduce((sum, { plan }) => sum + plan["Shared Hit Blocks"] + plan["Shared Read Blocks"], 0),
    };
}
