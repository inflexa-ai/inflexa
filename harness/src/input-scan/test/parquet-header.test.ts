/** The read of many Parquet headers (project-items spec, "The reads of many Parquet headers have one bound"). */

import { describe, expect, it } from "bun:test";
import { ok } from "neverthrow";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { hostWorkerSlotsForTest } from "../../lib/host-workers.js";
import { parquetWithColumns } from "../__fixtures__/parquet.js";
import { readParquetHeaders, type ReadFooter } from "../parquet-header.js";

const PATHS = Array.from({ length: 5 }, (_, index) => `t${index}.parquet`);

describe("the headers of many Parquet files", () => {
    it("read one at a time, in one decode slot", async () => {
        const slots: number[] = [];
        const readFooter: ReadFooter<null> = (path) => {
            slots.push(hostWorkerSlotsForTest().decode.inUse);
            return Promise.resolve(ok({ bytes: parquetWithColumns([path]), file: null }));
        };

        const headers = await readParquetHeaders(readFooter, PATHS, { logger: createCapturingLogger() });

        expect([...headers].map(([path, { columns }]) => [path, columns])).toEqual(PATHS.map((path) => [path, [path]]));
        expect(slots).toEqual([1, 1, 1, 1, 1]);
    });

    it("stop at the end of their time: the headers before it stay, no later file opens, and one warning gives the count of the rest", async () => {
        const logger = createCapturingLogger();
        const time = new AbortController();
        const opened: string[] = [];
        const readFooter: ReadFooter<null> = (path) => {
            opened.push(path);
            if (path === "t2.parquet") time.abort();
            return Promise.resolve(ok({ bytes: parquetWithColumns([path]), file: null }));
        };

        const headers = await readParquetHeaders(readFooter, PATHS, { logger, signal: time.signal });

        expect([...headers.keys()]).toEqual(["t0.parquet", "t1.parquet"]);
        expect(opened).toEqual(["t0.parquet", "t1.parquet", "t2.parquet"]);
        expect(logger.records.map(({ level, fields }) => [level, fields])).toEqual([["warn", { unread: 3, files: 5 }]]);
    });
});
