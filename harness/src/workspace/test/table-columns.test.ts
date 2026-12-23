/** The columns of the tables of a step (project-items spec, "The columns of a table come from its header" and "The columns of an item have a bound"). */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCapturingLogger, silentLogger } from "../../__tests__/setup/logger.js";
import { deepParquet, parquetWithColumns } from "../../input-scan/__fixtures__/parquet.js";
import { readStepColumns } from "../table-columns.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const clean of cleanups.splice(0)) await clean();
});

async function stepWith(files: Record<string, string | Buffer>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "table-columns-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
    return dir;
}

const numbered = (count: number): string[] => Array.from({ length: count }, (_, index) => `s${index}`);

describe("the columns of the tables of a step", () => {
    it("hold the first 200 names of a wide table, for a CSV and for a Parquet", async () => {
        const dir = await stepWith({
            "at.parquet": parquetWithColumns(numbered(200)),
            "past.parquet": parquetWithColumns(numbered(201)),
            "past.csv": `${numbered(201).join(",")}\n`,
        });

        const columns = await readStepColumns(dir, ["at.parquet", "past.parquet", "past.csv"], silentLogger);

        expect(Object.fromEntries(columns)).toEqual({ "at.parquet": numbered(200), "past.parquet": numbered(200), "past.csv": numbered(200) });
    });

    it("hold at most 256 KiB of the names of a Parquet table", async () => {
        const long = (letter: string): string => letter.repeat(100 * 1024);
        const dir = await stepWith({ "long.parquet": parquetWithColumns([long("a"), long("b"), long("c")]) });

        const columns = await readStepColumns(dir, ["long.parquet"], silentLogger);

        expect(columns.get("long.parquet")).toEqual([long("a"), long("b")]);
    });

    it("are absent when one name alone is past 256 KiB, and a cleaned name has no control character", async () => {
        const dir = await stepWith({
            "one.parquet": parquetWithColumns(["a".repeat(256 * 1024 + 1)]),
            "odd.parquet": parquetWithColumns(["", "\u0000", "ge\u0000ne"]),
        });

        expect([...(await readStepColumns(dir, ["one.parquet", "odd.parquet"], silentLogger))]).toEqual([["odd.parquet", ["gene"]]]);
    });

    it("hold at most 256 KiB when the bytes of the names are no text, for a CSV and for a Parquet", async () => {
        // Each byte that is no UTF-8 decodes to a character of 3 bytes.
        const broken = Buffer.alloc(100 * 1024, 0xff);
        const parquet = parquetWithColumns(["a".repeat(broken.length), "b"]);
        broken.copy(parquet, parquet.indexOf("aaaa"));
        const dir = await stepWith({ "broken.parquet": parquet, "broken.csv": Buffer.concat([broken, Buffer.from(",b\n")]) });

        expect([...(await readStepColumns(dir, ["broken.parquet", "broken.csv"], silentLogger))]).toEqual([]);
    });

    it("come from a footer whose groups nest deep, inside the memory of the decode worker", async () => {
        const logger = createCapturingLogger();
        const dir = await stepWith({ "deep.parquet": deepParquet(1024 * 1024, 500) });

        const columns = await readStepColumns(dir, ["deep.parquet"], logger);

        expect(logger.records.map(({ fields }) => fields)).toEqual([]);
        expect([...columns]).toEqual([["deep.parquet", ["g"]]]);
    });

    it("are absent for a file that is no Parquet, with a warning that names it, and the table beside it keeps its columns", async () => {
        const logger = createCapturingLogger();
        const dir = await stepWith({ "broken.parquet": "gene,padj\nTP53,0.01\n", "empty.parquet": "", "de.parquet": parquetWithColumns(["gene", "padj"]) });

        const columns = await readStepColumns(dir, ["broken.parquet", "empty.parquet", "de.parquet"], logger);

        expect([...columns]).toEqual([["de.parquet", ["gene", "padj"]]]);
        expect(logger.records.map(({ level, fields }) => [level, fields])).toEqual([
            ["warn", { path: "broken.parquet", reason: "the parquet read did not succeed" }],
            ["warn", { path: "empty.parquet", reason: "the parquet read did not succeed" }],
        ]);
    });

    it("read no Parquet file through a link that leads outside the step", async () => {
        const outside = await stepWith({ "secret.parquet": parquetWithColumns(["secret"]) });
        const dir = await stepWith({});
        await symlink(join(outside, "secret.parquet"), join(dir, "link.parquet"));

        expect([...(await readStepColumns(dir, ["link.parquet"], silentLogger))]).toEqual([]);
    });
});
