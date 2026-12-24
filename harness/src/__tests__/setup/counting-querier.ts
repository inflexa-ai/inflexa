import { Pool } from "pg";

import type { Querier } from "../../state/db.js";

/** Counts the calls to `query`, thus a test sees how many statements a read sends. `pool` is the same querier for a caller that takes a pool. */
export function countingQuerier(pool: Pool): { querier: Querier; pool: Pool; calls: () => number } {
    let calls = 0;
    const querier: Querier = {
        query: (...args) => {
            calls += 1;
            return pool.query(...args);
        },
    };
    // The new pool opens no connection: the wrapper forwards each `query`, and the reads under test only call `query`.
    return { querier, pool: Object.assign(new Pool(), querier), calls: () => calls };
}
