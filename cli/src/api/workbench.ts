import type { ApiError } from "./common.ts";

/** The answer of `GET {A}/workbench`. With no kept state, `revision` is 0 and the other fields are `null`. */
export type WorkbenchState = {
    /** The number of the write. The next write names it. */
    revision: number;
    /** The version of the shape of `state`, which the page owns. */
    format: number | null;
    state: Record<string, unknown> | null;
};

/** The body of `PUT {A}/workbench`. */
export type WriteWorkbenchRequest = {
    /** The revision that the client read, 0 for the first write. */
    revision: number;
    format: number;
    state: Record<string, unknown>;
};

/** The answer of `PUT {A}/workbench`: the new revision. */
export type WriteWorkbenchResult = { revision: number };

/** The 409 body of a write over a revision that is not the current one. */
export type StaleWorkbenchError = ApiError & {
    error: "stale_revision";
    /** The current revision, 0 when no state is kept. */
    revision: number;
};
