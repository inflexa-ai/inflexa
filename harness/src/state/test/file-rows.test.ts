/** The pages of a read of a set, and their end after an abort. */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import type { DbError } from "../../lib/db-result.js";
import type { Querier } from "../db.js";
import { readDownloadSources } from "../downloads.js";
import { ITEM_PAGE_ROWS } from "../file-rows.js";
import { queryListedFilePaths } from "../listed-files.js";
import { queryReadEvidence } from "../read-evidence.js";

// The first schema runs all migrations, which is slow on a machine with other work.
setDefaultTimeout(60_000);

let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("file_rows"));
});

afterAll(async () => {
    await drop();
});

type Read = (q: Querier, count: number, signal?: AbortSignal) => ResultAsync<unknown[], DbError>;

const pathsOf = (count: number): string[] => Array.from({ length: count }, (_, n) => `runs/r1/s1/work/f${String(n)}.csv`);
const filesOf = (count: number) => pathsOf(count).map((path) => ({ indexRootId: "s1", path }));
const READS: readonly (readonly [op: string, read: Read])[] = [
    [
        "readEvidence.query",
        (q, count, signal) =>
            queryReadEvidence(
                q,
                { runId: "r-now", stepId: "reader" },
                pathsOf(count).map((path) => ({ analysisId: "a1", path })),
                signal,
            ),
    ],
    ["listedFiles.queryPaths", (q, count, signal) => queryListedFilePaths(q, filesOf(count), signal)],
    ["downloads.readSources", (q, count, signal) => readDownloadSources(q, filesOf(count), signal)],
];

/** The database of the test, with an abort during the statement of the page `page`. */
function abortingAt(page: number): { readonly querier: Querier; readonly signal: AbortSignal; readonly sent: () => number } {
    const limit = new AbortController();
    let sent = 0;
    const querier: Querier = {
        query: async (...args) => {
            if (++sent === page) limit.abort(new Error("too late"));
            return pool.query(...args);
        },
    };
    return { querier, signal: limit.signal, sent: () => sent };
}

describe.each(READS)("the pages of %s", (op, read) => {
    it("stop after an abort, and the read gives the reason of the abort as its error", async () => {
        const { querier, signal, sent } = abortingAt(2);

        const answer = await read(querier, 3 * ITEM_PAGE_ROWS, signal);

        expect(sent()).toBe(2);
        expect(answer._unsafeUnwrapErr()).toEqual({ type: "query_failed", op, cause: new Error("too late") });
    });

    it("are none when the abort comes first", async () => {
        const { querier, sent } = abortingAt(1);

        const answer = await read(querier, 1, AbortSignal.abort(new Error("too late")));

        expect(sent()).toBe(0);
        expect(answer._unsafeUnwrapErr()).toEqual({ type: "query_failed", op, cause: new Error("too late") });
    });

    it("give the whole answer when the abort comes during the last one, and with no signal", async () => {
        const { querier, signal, sent } = abortingAt(2);

        expect((await read(querier, 2 * ITEM_PAGE_ROWS, signal)).isOk()).toBe(true);
        expect((await read(querier, 2 * ITEM_PAGE_ROWS)).isOk()).toBe(true);
        expect(sent()).toBe(4);
    });
});
