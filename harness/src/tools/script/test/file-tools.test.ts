import { buildInflatingPdf, buildPdf } from "../../../lib/test/pdf-fixture.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { zipSync } from "fflate";
import { ok, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { silentLogger } from "../../../__tests__/setup/logger.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { foldCallRecords } from "../../../loop/tool-adapter.js";
import type { ActSession, SessionProvenanceEvent } from "../../../provenance/seam.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { diskVersionOf } from "../../../workspace/confined-open.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { conversationSessionDir } from "../../../workspace/paths.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { defineTool, readToolCallRecord, type Tool, type ToolContext } from "../../define-tool.js";
import { ProvenanceCollector } from "../../../provenance/collector.js";
import { createWorkspaceReadLineage } from "../../../provenance/workspace-reads.js";
import { createReadPdfTool, createReadScriptTools, createScriptFileTools, ReadTableOutputSchema } from "../file-tools.js";
import { createRunScriptTool } from "../run-script.js";
import { createScriptScratch, type ScriptScratch } from "../scratch.js";
import type { SessionFileWrite } from "../../../workspace/session-files.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../workspace/project-view.js";
import { diskReads, memoryHost } from "../../../workspace/__fixtures__/read-access.js";

const ANALYSIS = "analysis-001";
const PARQUET_FIXTURE = fileURLToPath(new URL("../../../report-model/__fixtures__/sample.parquet", import.meta.url));
const THREAD = "thread-1";
const DERIVED = `${conversationSessionDir(THREAD)}/derived`;

let root: string;
let events: SessionProvenanceEvent[];
let sessions: ActSession[];
let scratch: ScriptScratch;
let workspaceFs: WorkspaceFilesystem;
let tools: Map<string, Tool>;

function ctx(invocationId = "call-1"): ToolContext {
    return {
        ...makeToolContext().ctx,
        invocationId,
        session: makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } }),
    };
}

const versionOf = (path: string): string => diskVersionOf(statSync(join(root, path), { bigint: true }));

function tool(id: string): Tool {
    const found = tools.get(id);
    if (found === undefined) throw new Error(`no tool ${id}`);
    return found;
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "script-files-"));
    mkdirSync(join(root, "runs/r1/s1/output"), { recursive: true });
    writeFileSync(join(root, "runs/r1/s1/output/de.csv"), "gene,padj,id\nTP53,0.001,007\nFLT3,0.2,12\n");
    events = [];
    sessions = [];
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
    scratch = createScriptScratch({
        resolveWorkspaceRoot,
        sessionDir: conversationSessionDir,
        provenance: {
            emitSessionEvent: (event, session) => {
                events.push(event);
                sessions.push(session);
            },
        },
    });
    workspaceFs = createWorkspaceFilesystem(diskReads({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot }));
    const list = createScriptFileTools({ workspaceFs, scratch });
    tools = new Map(list.map((t) => [t.id, t]));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe("read_pdf", () => {
    test("reads the text of the asked pages, gives the page count, and records the read", async () => {
        mkdirSync(join(root, "data/inputs/f1"), { recursive: true });
        const bytes = buildPdf(3);
        writeFileSync(join(root, "data/inputs/f1/paper.pdf"), bytes);

        const result = (await tool("read_pdf").execute({ path: "data/inputs/f1/paper.pdf", firstPage: 2 }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({
            path: "data/inputs/f1/paper.pdf",
            totalPages: 3,
            pages: [
                { page: 2, text: "Page 2 body text" },
                { page: 3, text: "Page 3 body text" },
            ],
        });
        expect(readToolCallRecord(result)).toEqual({
            reads: [
                {
                    path: "data/inputs/f1/paper.pdf",
                    hash: computeSha256(bytes),
                    size: bytes.length,
                    read: { version: versionOf("data/inputs/f1/paper.pdf"), size: bytes.length, part: { ranges: { unit: "pages", spans: [[2, 3]] } } },
                },
            ],
        });
    });

    test("a read past the memory limit fails the call with the limit, and the next read runs", async () => {
        mkdirSync(join(root, "data/inputs/f1"), { recursive: true });
        writeFileSync(join(root, "data/inputs/f1/bomb.pdf"), await buildInflatingPdf(1024 * 1024 * 1024));
        writeFileSync(join(root, "data/inputs/f1/paper.pdf"), buildPdf(1));

        const failed = await tool("read_pdf").execute({ path: "data/inputs/f1/bomb.pdf" }, ctx());
        const next = await tool("read_pdf").execute({ path: "data/inputs/f1/paper.pdf" }, ctx());

        expect(failed._unsafeUnwrapErr().error).toBe(
            "the decode of data/inputs/f1/bomb.pdf passed the memory limit of a script read (512 MiB); read less of the file: fewer columns or rows of a table, or fewer pages of a PDF",
        );
        expect(next._unsafeUnwrap()).toMatchObject({ totalPages: 1 });
    }, 60_000);

    test("records a read of no page for a page after the end of the file", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/paper.pdf"), buildPdf(1));

        const result = (await tool("read_pdf").execute({ path: "runs/r1/s1/output/paper.pdf", firstPage: 9 }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({ totalPages: 1, pages: [] });
        expect(readToolCallRecord(result)).toMatchObject({ reads: [{ read: { part: { ranges: { unit: "pages", spans: [] } } } }] });
    });

    test("refuses a file that is not a PDF, and a file that does not open as one", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/fake.pdf"), "not a pdf");

        const notPdf = await tool("read_pdf").execute({ path: "runs/r1/s1/output/de.csv" }, ctx());
        const broken = await tool("read_pdf").execute({ path: "runs/r1/s1/output/fake.pdf" }, ctx());

        expect(notPdf._unsafeUnwrapErr().error).toContain("is not a PDF");
        expect(broken._unsafeUnwrapErr().error).toContain("did not open as a PDF");
    });

    test("in a script of a step, records its read in the lineage of the step", async () => {
        mkdirSync(join(root, "data/inputs/f1"), { recursive: true });
        const bytes = buildPdf(1);
        writeFileSync(join(root, "data/inputs/f1/paper.pdf"), bytes);
        const collector = new ProvenanceCollector({ stepId: "s1", runId: "r1" });
        const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
        const lineage = createWorkspaceReadLineage({ collector, analysisId: ANALYSIS });
        const script = createRunScriptTool([
            createReadPdfTool({
                workspaceFs: createWorkspaceFilesystem(diskReads({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot })),
                lineage,
            }),
        ]);

        const code = 'return (await tools.read_pdf({ path: "data/inputs/f1/paper.pdf" })).totalPages;';
        const result = (await script.execute({ description: "A script.", code }, ctx()))._unsafeUnwrap();
        script.foldCallRecord?.(readToolCallRecord(result), { model: "test-model" }, ctx().session, "test-tool-call");

        expect(result).toMatchObject({ ok: true, value: 1 });
        expect(collector.getTrackedInputs().map(({ path, hash, size, source }) => ({ path, hash, size, source }))).toEqual([
            { path: `/${ANALYSIS}/data/inputs/f1/paper.pdf`, hash: computeSha256(bytes), size: bytes.length, source: "input" },
        ]);
    });

    test("in a script of a step, records a read that ends in a refusal, because the reason names the columns of the file (scenario: A wrong column in a script of a step)", async () => {
        const collector = new ProvenanceCollector({ stepId: "now", runId: "r2" });
        const lineage = createWorkspaceReadLineage({ collector, analysisId: ANALYSIS });
        const script = createRunScriptTool(createReadScriptTools({ workspaceFs, lineage }));
        const path = "runs/r1/s1/output/de.csv";

        const code = `try { await tools.read_table({ path: "${path}", columns: ["lfc"] }); } catch (error) { return error.message; }`;
        const result = (await script.execute({ description: "A script.", code }, ctx()))._unsafeUnwrap();
        const call = { toolName: script.id, toolCallId: "test-tool-call", by: { model: "test-model" }, record: readToolCallRecord(result) };
        foldCallRecords([script], [call], ctx().session, silentLogger);

        expect(JSON.stringify(result)).toContain("padj");
        expect(collector.getActs()).toEqual([
            { kind: "tool_read", path, version: versionOf(path), size: statSync(join(root, path)).size, digest: computeSha256(readFileSync(join(root, path))) },
        ]);
    });
});

describe("read_table", () => {
    test("reads the rows, a plain number as a number, and an identifier with a leading zero as text", async () => {
        const result = (await tool("read_table").execute({ path: "runs/r1/s1/output/de.csv" }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({
            path: "runs/r1/s1/output/de.csv",
            columns: ["gene", "padj", "id"],
            rowCount: 2,
            rows: [
                { gene: "TP53", padj: 0.001, id: "007" },
                { gene: "FLT3", padj: 0.2, id: 12 },
            ],
        });
        const bytes = readFileSync(join(root, "runs/r1/s1/output/de.csv"));
        expect(readToolCallRecord(result)).toEqual({
            reads: [
                {
                    path: "runs/r1/s1/output/de.csv",
                    hash: computeSha256(bytes),
                    size: bytes.length,
                    read: { version: versionOf("runs/r1/s1/output/de.csv"), size: bytes.length, part: { digest: computeSha256(bytes) } },
                },
            ],
        });
    });

    test("names a read of a project file by the version of the host, thus the script chains to the download of the file", async () => {
        const resolveProjectView = (): Promise<ProjectView> =>
            Promise.resolve({
                project: { indexRoots: [{ indexRootId: "s1", name: "Raw", root: { hostPath: "/unused" }, protected: false }] },
                output: null,
                outputsProtected: false,
                siblings: [],
            });
        const table = "gene,n\nTP53,4\n";
        const { host } = memoryHost({ "raw/counts.csv": table }, { "raw/counts.csv": "v7" });
        const [readTable] = createScriptFileTools({
            workspaceFs: createWorkspaceFilesystem({ files: host, resolveProjectView }),
            scratch,
        }).filter(({ id }) => id === "read_table");

        const result = (await readTable?.execute({ path: "/project/s1/raw/counts.csv" }, ctx()))?._unsafeUnwrap();

        expect(readToolCallRecord(result)).toEqual({
            reads: [
                {
                    path: "/project/s1/raw/counts.csv",
                    hash: "version:v7",
                    size: table.length,
                    read: { version: "v7", size: table.length, part: { digest: computeSha256(Buffer.from(table)) } },
                },
            ],
        });
    });

    test("keeps only the named columns, and names the columns when one is missing", async () => {
        const kept = (await tool("read_table").execute({ path: "runs/r1/s1/output/de.csv", columns: ["gene"] }, ctx()))._unsafeUnwrap();
        expect(kept).toMatchObject({ columns: ["gene"], rows: [{ gene: "TP53" }, { gene: "FLT3" }] });

        const missing = await tool("read_table").execute({ path: "runs/r1/s1/output/de.csv", columns: ["log2fc"] }, ctx());
        expect(missing._unsafeUnwrapErr().error).toBe("runs/r1/s1/output/de.csv has no column log2fc; its columns are gene, padj, id");
    });

    test("refuses a format with no parser, a missing file, and a path of another analysis", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/cells.h5ad"), "x");

        const format = await tool("read_table").execute({ path: "runs/r1/s1/output/cells.h5ad" }, ctx());
        const missing = await tool("read_table").execute({ path: "runs/r1/s1/output/none.csv" }, ctx());
        const foreign = await tool("read_table").execute({ path: "/analysis-002/runs/r1/s1/output/de.csv" }, ctx());

        expect(format._unsafeUnwrapErr().error).toContain("has no table format that a script reads");
        expect(missing._unsafeUnwrapErr().error).toContain("does not exist");
        expect(foreign._unsafeUnwrapErr().error).toContain("is outside this analysis");
    });

    test("reads a parquet table with zstd pages", async () => {
        copyFileSync(new URL("../../../report-model/__fixtures__/zstd.parquet", import.meta.url), join(root, "runs/r1/s1/output/zstd.parquet"));

        const result = (await tool("read_table").execute({ path: "runs/r1/s1/output/zstd.parquet" }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({
            columns: ["gene", "score", "rank"],
            rows: [
                { gene: "TP53", score: 0.5, rank: 1 },
                { gene: "KRAS", score: 1.25, rank: 2 },
                { gene: "EGFR", rank: 3 },
            ],
        });
    });

    test.each(["lz4", "big-page"])("names the pages that it reads when %s.parquet does not parse", async (name) => {
        const path = `runs/r1/s1/output/${name}.parquet`;
        copyFileSync(new URL(`../../../report-model/__fixtures__/${name}.parquet`, import.meta.url), join(root, path));

        const refusal = await tool("read_table").execute({ path }, ctx());

        expect(refusal._unsafeUnwrapErr().error).toContain("a page is over 64 MiB, or its compression is not snappy, gzip, brotli, or zstd");
    });

    test("reads a .tab and a .txt table as TSV", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/counts.tab"), "gene\tGSM1\nCNR1\t3\n");
        writeFileSync(join(root, "runs/r1/s1/output/counts.txt"), "gene\tGSM1\nTRPV1\t0\n");

        const tab = (await tool("read_table").execute({ path: "runs/r1/s1/output/counts.tab" }, ctx()))._unsafeUnwrap();
        const txt = (await tool("read_table").execute({ path: "runs/r1/s1/output/counts.txt" }, ctx()))._unsafeUnwrap();

        expect(tab).toMatchObject({ columns: ["gene", "GSM1"], rows: [{ gene: "CNR1", GSM1: 3 }] });
        expect(txt).toMatchObject({ columns: ["gene", "GSM1"], rows: [{ gene: "TRPV1", GSM1: 0 }] });
    });

    test("reads a page of rows with offset and limit, and gives the rows of the whole table", async () => {
        const lines = Array.from({ length: 1000 }, (_, i) => `G${String(i + 1)},${String(i + 1)}`);
        writeFileSync(join(root, "runs/r1/s1/output/page.csv"), `gene,rank\n${lines.join("\n")}\n`);

        const result = (await tool("read_table").execute({ path: "runs/r1/s1/output/page.csv", offset: 100, limit: 2 }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({
            rowCount: 2,
            totalRows: 1000,
            rows: [
                { gene: "G101", rank: 101 },
                { gene: "G102", rank: 102 },
            ],
        });
    });

    test("a read over the cell budget gives the first rows that fit, and its note names the cut and the ways to read less", async () => {
        const row = "a,b,c,d,e";
        writeFileSync(join(root, "runs/r1/s1/output/wide.csv"), `c1,c2,c3,c4,c5\n${`${row}\n`.repeat(100_001)}`);

        const cut = ReadTableOutputSchema.parse((await tool("read_table").execute({ path: "runs/r1/s1/output/wide.csv" }, ctx()))._unsafeUnwrap());
        const narrowed = await tool("read_table").execute({ path: "runs/r1/s1/output/wide.csv", columns: ["c1", "c2"] }, ctx());

        expect(cut).toMatchObject({ rowCount: 100_000, totalRows: 100_001 });
        expect(cut.rows[0]).toEqual({ c1: "a", c2: "b", c3: "c", c4: "d", c5: "e" });
        expect(cut.note).toBe(
            "runs/r1/s1/output/wide.csv holds 100001 rows, and this read gives 100000 rows from `offset: 0`: one read gives at most 500000 cells. " +
                "Read on from `offset: 100000`, name the columns that you need with `columns`, read a page of rows with `offset` and `limit`, or find a few rows with `grep`. " +
                "The columns of the read are c1, c2, c3, c4, c5",
        );
        expect(narrowed._unsafeUnwrap()).toMatchObject({ columns: ["c1", "c2"], rowCount: 100_001, totalRows: 100_001 });
        expect(narrowed._unsafeUnwrap()).not.toHaveProperty("note");
    });

    test("a cut read names its note in the calls of the run_script result, thus the model sees the cut", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/wide.csv"), `c1,c2,c3,c4,c5\n${"a,b,c,d,e\n".repeat(100_001)}`);
        const script = createRunScriptTool([tool("read_table")]);

        const code = 'const t = await tools.read_table({ path: "runs/r1/s1/output/wide.csv" }); return t.rowCount;';
        const result = (await script.execute({ description: "A script.", code }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({ ok: true, value: 100_000 });
        expect(result.calls.map((call) => ({ tool: call.tool, ok: call.ok }))).toEqual([{ tool: "read_table", ok: true }]);
        expect(result.calls[0]?.note).toContain("Read on from `offset: 100000`");
    }, 60_000);

    test("reads the named columns and rows of a parquet table", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/de.parquet"), readFileSync(PARQUET_FIXTURE));

        const result = (
            await tool("read_table").execute({ path: "runs/r1/s1/output/de.parquet", columns: ["gene", "score"], offset: 1, limit: 1 }, ctx())
        )._unsafeUnwrap();

        expect(result).toMatchObject({ columns: ["gene", "score"], rowCount: 1, totalRows: 3, rows: [{ gene: "TP53", score: 0.8 }] });
    });

    test("refuses a table over the cap of a script read", async () => {
        writeFileSync(join(root, "runs/r1/s1/output/big.csv"), `a\n${"1\n".repeat(9 * 1024 * 1024)}`);

        const result = await tool("read_table").execute({ path: "runs/r1/s1/output/big.csv" }, ctx());

        expect(result._unsafeUnwrapErr().error).toContain("over the 16 MiB cap of a script read");
    });
});

describe("a compressed file", () => {
    const COUNTS = "gene,n\nTP53,4\nKIT,9\n";

    beforeEach(() => {
        const zip = zipSync({
            "GSE1/counts.csv": Buffer.from(COUNTS),
            "GSE1/paper.pdf": buildPdf(2),
            "GSE1/big.csv": Buffer.from(`a\n${"1\n".repeat(9 * 1024 * 1024)}`),
        });
        writeFileSync(join(root, "runs/r1/s1/output/GSE1.zip"), zip);
        writeFileSync(join(root, "runs/r1/s1/output/counts.csv.gz"), gzipSync(Buffer.from(COUNTS)));
    });

    test("list_archive lists its files, and read_table reads one as its entry, with the hash of the compressed file", async () => {
        const listed = (await tool("list_archive").execute({ path: "runs/r1/s1/output/GSE1.zip" }, ctx()))._unsafeUnwrap();
        expect(listed).toMatchObject({ entries: [{ name: "GSE1/counts.csv", bytes: COUNTS.length }, { name: "GSE1/paper.pdf" }, { name: "GSE1/big.csv" }] });

        const table = (await tool("read_table").execute({ path: "runs/r1/s1/output/GSE1.zip", entry: "GSE1/counts.csv" }, ctx()))._unsafeUnwrap();
        expect(table).toMatchObject({
            rowCount: 2,
            rows: [
                { gene: "TP53", n: 4 },
                { gene: "KIT", n: 9 },
            ],
        });
        const zip = readFileSync(join(root, "runs/r1/s1/output/GSE1.zip"));
        expect(readToolCallRecord(table)).toEqual({
            reads: [
                {
                    path: "runs/r1/s1/output/GSE1.zip",
                    hash: computeSha256(zip),
                    size: zip.length,
                    read: { version: versionOf("runs/r1/s1/output/GSE1.zip"), size: zip.length, part: { digest: computeSha256(zip) } },
                },
            ],
        });
    });

    test("read_pdf reads a PDF inside it", async () => {
        const pdf = (await tool("read_pdf").execute({ path: "runs/r1/s1/output/GSE1.zip", entry: "GSE1/paper.pdf" }, ctx()))._unsafeUnwrap();
        expect(pdf).toMatchObject({ totalPages: 2 });
        const digest = computeSha256(readFileSync(join(root, "runs/r1/s1/output/GSE1.zip")));
        expect(readToolCallRecord(pdf)).toMatchObject({ reads: [{ path: "runs/r1/s1/output/GSE1.zip", hash: digest, read: { part: { digest } } }] });
    });

    test("a gzip-compressed table reads with no entry", async () => {
        const table = (await tool("read_table").execute({ path: "runs/r1/s1/output/counts.csv.gz" }, ctx()))._unsafeUnwrap();
        expect(table).toMatchObject({ columns: ["gene", "n"], rowCount: 2 });
    });

    test("refuses a read with no entry, an absent entry, and an entry over the cap", async () => {
        const noEntry = await tool("read_table").execute({ path: "runs/r1/s1/output/GSE1.zip" }, ctx());
        const absent = await tool("read_table").execute({ path: "runs/r1/s1/output/GSE1.zip", entry: "GSE1/none.csv" }, ctx());
        const big = await tool("read_table").execute({ path: "runs/r1/s1/output/GSE1.zip", entry: "GSE1/big.csv" }, ctx());

        expect(noEntry._unsafeUnwrapErr().error).toBe("runs/r1/s1/output/GSE1.zip is a compressed file; list_archive gives its files, and an entry names one");
        expect(absent._unsafeUnwrapErr().error).toBe("runs/r1/s1/output/GSE1.zip holds no file GSE1/none.csv; list_archive gives its files");
        expect(big._unsafeUnwrapErr().error).toContain("GSE1/big.csv in runs/r1/s1/output/GSE1.zip is over the 16 MiB cap of a script read");
    });

    test("list_archive refuses a file that is not compressed", async () => {
        const result = await tool("list_archive").execute({ path: "runs/r1/s1/output/de.csv" }, ctx());
        expect(result._unsafeUnwrapErr().error).toBe("runs/r1/s1/output/de.csv is not a compressed file that a script opens (zip, tar, tar.gz, gz)");
    });
});

describe("write_derived", () => {
    test("writes rows as CSV in the derived directory of the conversation, with each cell quoted where it must be", async () => {
        const result = (
            await tool("write_derived").execute(
                {
                    name: "top.csv",
                    rows: [
                        { gene: "TP53", note: "a, b" },
                        { gene: "FLT3", note: null },
                    ],
                },
                ctx(),
            )
        )._unsafeUnwrap();

        const text = readFileSync(join(root, DERIVED, "top.csv"), "utf8");
        expect(text).toBe('gene,note\nTP53,"a, b"\nFLT3,\n');
        expect(result).toMatchObject({ path: `${DERIVED}/top.csv`, bytes: text.length });
        expect(readToolCallRecord(result)).toEqual({ writes: [{ path: `${DERIVED}/top.csv`, hash: computeSha256(Buffer.from(text)), size: text.length }] });
    });

    test("the same bytes under a name pass again, and other bytes under the name are refused", async () => {
        (await tool("write_derived").execute({ name: "notes.md", content: "one" }, ctx()))._unsafeUnwrap();

        const again = await tool("write_derived").execute({ name: "notes.md", content: "one" }, ctx("call-2"));
        const other = await tool("write_derived").execute({ name: "notes.md", content: "two" }, ctx("call-3"));

        expect(again.isOk()).toBe(true);
        expect(other._unsafeUnwrapErr().error).toBe("this session already holds a different notes.md, thus this file takes a new name");
        expect(readFileSync(join(root, DERIVED, "notes.md"), "utf8")).toBe("one");
    });

    test("rows under a name with no extension land as a .csv file", async () => {
        const result = (await tool("write_derived").execute({ name: "top_genes", rows: [{ gene: "TP53" }] }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({ path: `${DERIVED}/top_genes.csv` });
        expect(readFileSync(join(root, DERIVED, "top_genes.csv"), "utf8")).toBe("gene\nTP53\n");
    });

    test("refuses a name with a directory, rows under a name that names no table format, and both content and rows", async () => {
        const nested = await tool("write_derived").execute({ name: "../x.csv", content: "a" }, ctx());
        const format = await tool("write_derived").execute({ name: "x.txt", rows: [{ a: 1 }] }, ctx());
        const both = await tool("write_derived").execute({ name: "x.csv", content: "a", rows: [{ a: 1 }] }, ctx());

        expect(nested._unsafeUnwrapErr().error).toContain("one file name");
        expect(format._unsafeUnwrapErr().error).toContain("names no table format");
        expect(both._unsafeUnwrapErr().error).toBe("give exactly one of `content` and `rows`");
    });

    test("refuses a symbolic link at the name", async () => {
        mkdirSync(join(root, DERIVED), { recursive: true });
        symlinkSync(join(root, "runs/r1/s1/output/de.csv"), join(root, DERIVED, "de.csv"));

        const result = await tool("write_derived").execute({ name: "de.csv", content: "x" }, ctx());

        expect(result._unsafeUnwrapErr().error).toBe(`${DERIVED}/de.csv is not a regular file`);
    });
});

describe("render_chart", () => {
    test("writes an SVG at the double column width", async () => {
        const spec = { xAxis: { type: "category" }, yAxis: { type: "value" }, dataset: { source: [{ g: "a", v: 1 }] }, series: [{ type: "bar" }] };

        const result = (await tool("render_chart").execute({ name: "bars", spec }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({ path: `${DERIVED}/bars.svg` });
        const svg = readFileSync(join(root, DERIVED, "bars.svg"), "utf8");
        expect(svg.startsWith("<svg")).toBe(true);
        expect(svg).toContain('width="183mm"');
    });

    test("refuses a chart with more points than an SVG file holds", async () => {
        const source = Array.from({ length: 10_001 }, (_, i) => ({ x: i, y: i }));
        const spec = { xAxis: {}, yAxis: {}, dataset: { source }, series: [{ type: "scatter" }] };

        const result = await tool("render_chart").execute({ name: "cloud.svg", spec }, ctx());

        expect(result._unsafeUnwrapErr().error).toContain("the chart draws 10001 points");
    });
});

describe("the scratch directory", () => {
    test("each file that lands reaches the file sync of the host, owned by the thread, and an unbound sync changes nothing", async () => {
        const synced: SessionFileWrite[] = [];
        const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
        const syncing = createScriptScratch({
            resolveWorkspaceRoot,
            sessionDir: conversationSessionDir,
            syncSessionFile: (write) => {
                synced.push(write);
                return okAsync(undefined);
            },
        });
        const session = ctx().session;

        await syncing.saveScript({ ctx: { ...makeToolContext().ctx, session, invocationId: "call-9" }, code: "return 1;" });
        const written = await syncing.writeDerived({ session, invocationId: "call-9", name: "top.csv", content: "gene\nTP53\n" });

        expect(written.status).toBe("written");
        expect(synced.map((write) => [write.owner, write.path])).toEqual([
            [{ kind: "thread", threadId: THREAD }, `${conversationSessionDir(THREAD)}/scripts/call-9.js`],
            [{ kind: "thread", threadId: THREAD }, `${DERIVED}/top.csv`],
        ]);
        expect(Buffer.from(synced[1]?.content ?? []).toString("utf8")).toBe("gene\nTP53\n");
    });

    test("has each derived file before the result of its script, also one that the script did not wait for", async () => {
        const started = Promise.withResolvers<undefined>();
        let isNoticed = false;
        const slow = createScriptScratch({
            resolveWorkspaceRoot: () => Promise.resolve(root),
            sessionDir: conversationSessionDir,
            syncSessionFile: () => {
                started.resolve(undefined);
                return ResultAsync.fromSafePromise(
                    sleep(50).then(() => {
                        isNoticed = true;
                    }),
                );
            },
        });
        const writeDerived = createScriptFileTools({ workspaceFs, scratch: slow }).filter(({ id }) => id === "write_derived");
        const untilStarted = defineTool({
            id: "until_started",
            description: "Wait until the derived file is in its place.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            concurrent: true,
            execute: () => started.promise.then(() => ok({})),
        });

        const code = 'void tools.write_derived({ name: "late.csv", content: "a" }); await tools.until_started({}); return 1;';
        const result = await createRunScriptTool([...writeDerived, untilStarted]).execute({ description: "Derive a file.", code }, ctx());

        expect({ ok: result._unsafeUnwrap().ok, isNoticed }).toEqual({ ok: true, isNoticed: true });
    });

    test("saves a script under the id of its call, and a scope with no thread saves nothing", async () => {
        const saved = await scratch.saveScript({ ctx: { ...ctx(), invocationId: "toolu_01" }, code: "return 1;" });
        const none = await scratch.saveScript({ ctx: { ...ctx(), session: makeSession(), invocationId: "toolu_02" }, code: "return 2;" });

        expect(saved?.path).toBe(`${conversationSessionDir(THREAD)}/scripts/toolu_01.js`);
        expect(readFileSync(join(root, conversationSessionDir(THREAD), "scripts/toolu_01.js"), "utf8")).toBe("return 1;");
        expect(none).toBeUndefined();
    });

    test("records a script that read or wrote a file, and nothing for a script that only looked up", () => {
        const base = { analysisId: ANALYSIS, threadId: THREAD, invocationId: "c", tools: ["pubmed"], ok: true };
        scratch.recordRun({ ...base, reads: [], writes: [] }, { model: "test-model" }, ctx().session);
        scratch.recordRun({ ...base, reads: [{ path: "runs/r1/s1/output/de.csv", hash: "h1", size: 3 }], writes: [] }, { model: "test-model" }, ctx().session);

        expect(events).toEqual([
            {
                by: { model: "test-model" },
                type: "run-script",
                analysisId: ANALYSIS,
                threadId: THREAD,
                invocationId: "c",
                reads: [{ path: "runs/r1/s1/output/de.csv", hash: "h1" }],
                writes: [],
                tools: ["pubmed"],
                ok: true,
            },
        ]);
        expect(sessions).toEqual([ctx().session]);
    });
});
