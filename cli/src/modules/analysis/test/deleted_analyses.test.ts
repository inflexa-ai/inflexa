import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { dirname } from "node:path";

import { z } from "zod";

import { deleteAnalysis, insertAnchor } from "../../../db/primary_mutation.ts";
import { listDeletedAnalyses } from "../../../db/primary_query.ts";
import * as util from "../../../db/util.ts";
import { env } from "../../../lib/env.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../../test_support/db.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { anyOf, stringContaining } from "../../../test_support/matchers.ts";
import { clearDeletedAnalyses } from "../deleted_analyses.ts";

const NAME = "liver biopsy of ward 7";
let conn: Database;

const due = (): string[] =>
    listDeletedAnalyses(10)
        ._unsafeUnwrap()
        .map(({ id }) => id);
/** Whether a file of the database has the name of the deleted analysis. */
const nameIsOnDisk = (): boolean => [env.dbPath, `${env.dbPath}-wal`].some((path) => existsSync(path) && readFileSync(path).includes(NAME));

beforeEach(() => {
    conn = freshDb();
    insertAnchor({ id: "anchor-1", createdAt: 1, updatedAt: 1, cachedPath: "/work", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256(NAME) }));
});
afterEach(resetDb);

describe("the old text of the deleted analyses", () => {
    test("the first cleanup is due with no delete, and it removes the text of a delete (scenario: The first start after the update)", () => {
        expect(due()).toEqual(["before-this-table"]);
        deleteAnalysis("a1", "any")._unsafeUnwrap();
        expect([nameIsOnDisk(), due()]).toEqual([true, ["before-this-table", "a1"]]);

        clearDeletedAnalyses();

        expect([nameIsOnDisk(), due()]).toEqual([false, []]);
    });

    test("the log has a line before the server stops for a cleanup, and a line with its time, and none with nothing due", async () => {
        const log = captureLog();
        clearDeletedAnalyses();
        clearDeletedAnalyses();
        await log.stop();

        const lines: unknown[] = log.lines.map((line) => parsedJson(line, z.object({ msg: z.string(), durationMs: z.number().optional() })));
        expect(lines).toEqual([
            { msg: stringContaining("the server gives no answer before its end") },
            { msg: "removed the old text of the deleted analyses", durationMs: anyOf(Number) },
        ]);
    });

    test("a cleanup that cannot run stays due, and the next one does it (scenario: The cleanup fails)", async () => {
        deleteAnalysis("a1", "any")._unsafeUnwrap();
        conn.run("PRAGMA busy_timeout = 0");
        const other = new Database(env.dbPath);
        other.run("BEGIN");
        other.query("SELECT id FROM projects").all();
        const log = captureLog();

        expect(clearDeletedAnalyses()).toBe(false);
        await log.stop();
        other.run("ROLLBACK");
        other.close();

        expect(log.lines.join("\n")).toContain("the old text of a deleted analysis stays in the database files until the next cleanup");
        expect(due()).toEqual(["before-this-table", "a1"]);

        expect(clearDeletedAnalyses()).toBe(true);
        expect([nameIsOnDisk(), due()]).toEqual([false, []]);
    });

    test("a full disk leaves the cleanup due, and the log names the space that is necessary", async () => {
        deleteAnalysis("a1", "any")._unsafeUnwrap();
        const disk = spyOn(fs, "statfsSync").mockReturnValue(Object.assign(statfsSync(dirname(env.dbPath)), { bavail: 0 }));
        const log = captureLog();

        clearDeletedAnalyses();
        await log.stop();
        disk.mockRestore();

        expect(log.lines.join("\n")).toContain("and it has 0 bytes");
        expect(due()).toEqual(["before-this-table", "a1"]);

        clearDeletedAnalyses();
        expect([nameIsOnDisk(), due()]).toEqual([false, []]);
    });

    test("an analysis that comes back and goes again during a cleanup stays due", () => {
        deleteAnalysis("a1", "any")._unsafeUnwrap();
        const { wipeDeletedText } = util;
        // The place of the write of another process: after the `VACUUM`, and before the rows go.
        const wipe = spyOn(util, "wipeDeletedText").mockImplementation((op) =>
            wipeDeletedText(op).map(() => {
                insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256(NAME) }));
                deleteAnalysis("a1", "any")._unsafeUnwrap();
            }),
        );

        clearDeletedAnalyses();
        wipe.mockRestore();
        expect([nameIsOnDisk(), due()]).toEqual([true, ["a1"]]);

        clearDeletedAnalyses();
        expect([nameIsOnDisk(), due()]).toEqual([false, []]);
    });

    test("with nothing due, the database file is not written again", () => {
        clearDeletedAnalyses();
        const pages = (): unknown => conn.query("PRAGMA freelist_count").get();
        conn.run("CREATE TABLE filler (text TEXT)");
        conn.run("INSERT INTO filler (text) VALUES (hex(zeroblob(100000)))");
        conn.run("DROP TABLE filler");
        const before = pages();
        expect(before).not.toEqual({ freelist_count: 0 });

        clearDeletedAnalyses();

        expect(pages()).toEqual(before);
    });
});
