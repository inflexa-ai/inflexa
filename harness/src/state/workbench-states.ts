/**
 * The workbench states: the rows of `cortex_workbench_states`, one for each person and each analysis. The harness keeps
 * the state and reads neither its content nor its format number.
 */

import { errAsync, okAsync, Result, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

/** The limit of a state, as the UTF-8 bytes of its compact JSON. */
export const MAX_WORKBENCH_STATE_BYTES = 256 * 1024;

/** The limit of the nested objects and arrays, with the state as the first level. */
const MAX_WORKBENCH_STATE_DEPTH = 100;

export type WorkbenchState = {
    readonly revision: number;
    readonly format: number;
    readonly state: Record<string, unknown>;
};

export type WorkbenchWrite = {
    readonly analysisId: string;
    readonly userId: string;
    /** The revision that the caller read, or 0 when it read no state. */
    readonly revision: number;
    readonly format: number;
    readonly state: Record<string, unknown>;
};

export type WorkbenchWriteError =
    | DbError
    | { readonly type: "stale_revision"; readonly revision: number }
    | { readonly type: "state_too_large"; readonly bytes: number; readonly maxBytes: number }
    | { readonly type: "state_too_deep"; readonly maxDepth: number };

export function readWorkbenchState(querier: Querier, analysisId: string, userId: string): ResultAsync<WorkbenchState | null, DbError> {
    return tryQuery("workbenchStates.read", async () => {
        const { rows } = await querier.query<WorkbenchState>({
            text: "SELECT revision, format, state FROM cortex_workbench_states WHERE analysis_id = $1 AND user_id = $2",
            values: [analysisId, userId],
        });
        return rows[0] ?? null;
    });
}

/** The revision of a state that does not exist is 0. */
function currentRevision(querier: Querier, analysisId: string, userId: string): ResultAsync<number, DbError> {
    return tryQuery("workbenchStates.revision", async () => {
        const { rows } = await querier.query<{ revision: number }>({
            text: "SELECT revision FROM cortex_workbench_states WHERE analysis_id = $1 AND user_id = $2",
            values: [analysisId, userId],
        });
        return rows[0]?.revision ?? 0;
    });
}

/**
 * The text that the store writes, with its bytes. `JSON.stringify` overflows the stack for a deep value, at a depth that
 * depends on the process. It also throws for a value that JSON cannot hold, which parsed JSON never contains.
 */
const serializeState = Result.fromThrowable(
    (state: WorkbenchWrite["state"]) => {
        const text = JSON.stringify(state);
        return { text, bytes: Buffer.byteLength(text) };
    },
    (cause): WorkbenchWriteError =>
        cause instanceof RangeError
            ? { type: "state_too_deep", maxDepth: MAX_WORKBENCH_STATE_DEPTH }
            : { type: "mutation_failed", op: "workbenchStates.write", cause },
);

/** Postgres refuses a deep text at a depth that depends on its stack, thus one fixed limit applies before it. */
function isTooDeep(json: string): boolean {
    let depth = 0;
    let inString = false;
    for (let at = 0; at < json.length; at++) {
        const char = json[at];
        if (inString) {
            if (char === "\\") at++;
            else if (char === '"') inString = false;
        } else if (char === '"') inString = true;
        else if (char === "{" || char === "[") {
            depth++;
            if (depth > MAX_WORKBENCH_STATE_DEPTH) return true;
        } else if (char === "}" || char === "]") depth--;
    }
    return false;
}

/** Write the state only on the revision that the caller read, and give the new revision. */
export function writeWorkbenchState(querier: Querier, write: WorkbenchWrite): ResultAsync<number, WorkbenchWriteError> {
    const { analysisId, userId, revision, format } = write;
    const serialized = serializeState(write.state);
    if (serialized.isErr()) return errAsync(serialized.error);
    const { text: state, bytes } = serialized.value;
    if (bytes > MAX_WORKBENCH_STATE_BYTES) return errAsync({ type: "state_too_large", bytes, maxBytes: MAX_WORKBENCH_STATE_BYTES });
    if (isTooDeep(state)) return errAsync({ type: "state_too_deep", maxDepth: MAX_WORKBENCH_STATE_DEPTH });

    return tryMutation("workbenchStates.write", async () => {
        const { rows } = await querier.query<{ revision: number }>(
            revision === 0
                ? {
                      text: `INSERT INTO cortex_workbench_states (analysis_id, user_id, revision, format, state)
                             VALUES ($1, $2, 1, $3, $4::json)
                             ON CONFLICT (analysis_id, user_id) DO NOTHING
                             RETURNING revision`,
                      values: [analysisId, userId, format, state],
                  }
                : {
                      text: `UPDATE cortex_workbench_states SET revision = revision + 1, format = $3, state = $4::json, updated_at = clock_timestamp()
                             WHERE analysis_id = $1 AND user_id = $2 AND revision = $5::bigint
                             RETURNING revision`,
                      values: [analysisId, userId, format, state, revision],
                  },
        );
        return rows[0]?.revision;
    }).andThen((written) =>
        written === undefined
            ? currentRevision(querier, analysisId, userId).andThen((current) =>
                  errAsync<number, WorkbenchWriteError>({ type: "stale_revision", revision: current }),
              )
            : okAsync<number, WorkbenchWriteError>(written),
    );
}
