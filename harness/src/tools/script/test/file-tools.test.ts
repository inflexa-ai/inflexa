import { buildInflatingPdf, buildPdf } from "../../../lib/test/pdf-fixture.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { zipSync } from "fflate";
import { okAsync } from "neverthrow";
import { z } from "zod";

import { computeSha256 } from "../../../lib/fs-helpers.js";
import type { SessionProvenanceEvent } from "../../../provenance/seam.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { conversationSessionDir } from "../../../workspace/paths.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolCallRecord, type Tool, type ToolContext } from "../../define-tool.js";
import { ProvenanceCollector } from "../../../provenance/collector.js";
import { createWorkspaceReadLineage } from "../../../provenance/workspace-reads.js";
import { createReadPdfTool, createScriptFileTools, ReadTableOutputSchema } from "../file-tools.js";
import type { RefStoreDeps } from "../../sandbox/ref-mounts.js";
import { createRunScriptTool } from "../run-script.js";
import { createScriptScratch, type ScriptScratch } from "../scratch.js";
import type { SessionFileWrite } from "../../../workspace/session-files.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";

const ANALYSIS = "analysis-001";
const PARQUET_FIXTURE = fileURLToPath(new URL("../../../report-model/__fixtures__/sample.parquet", import.meta.url));
const THREAD = "thread-1";
const DERIVED = `${conversationSessionDir(THREAD)}/derived`;

let root: string;
let events: SessionProvenanceEvent[];
let scratch: ScriptScratch;
let tools: Map<string, Tool>;

function ctx(invocationId = "call-1"): ToolContext {
    return {
        ...makeToolContext().ctx,
        invocationId,
        session: makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } }),
    };
}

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
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
    scratch = createScriptScratch({
        resolveWorkspaceRoot,
        sessionDir: conversationSessionDir,
        provenance: { emitSessionEvent: (event) => events.push(event) },
    });
    const list = createScriptFileTools({
        workspaceFs: createWorkspaceFilesystem({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot }),
        resolveWorkspaceRoot,
        scratch,
    });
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
        expect(readToolCallRecord(result)).toEqual({ reads: [{ path: "data/inputs/f1/paper.pdf", hash: computeSha256(bytes), size: bytes.length }] });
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
                workspaceFs: createWorkspaceFilesystem({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot }),
                resolveWorkspaceRoot,
                lineage,
            }),
        ]);

        const code = 'return (await tools.read_pdf({ path: "data/inputs/f1/paper.pdf" })).totalPages;';
        const result = (await script.execute({ code }, ctx()))._unsafeUnwrap();
        script.foldCallRecord?.(readToolCallRecord(result));

        expect(result).toMatchObject({ ok: true, value: 1 });
        expect(collector.getTrackedInputs().map(({ path, hash, size, source }) => ({ path, hash, size, source }))).toEqual([
            { path: `/${ANALYSIS}/data/inputs/f1/paper.pdf`, hash: computeSha256(bytes), size: bytes.length, source: "input" },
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
        expect(readToolCallRecord(result)).toEqual({ reads: [{ path: "runs/r1/s1/output/de.csv", hash: computeSha256(bytes), size: bytes.length }] });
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
        const result = (await script.execute({ code }, ctx()))._unsafeUnwrap();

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
        expect(readToolCallRecord(table)).toEqual({ reads: [{ path: "runs/r1/s1/output/GSE1.zip", hash: computeSha256(zip), size: zip.length }] });
    });

    test("read_pdf reads a PDF inside it", async () => {
        const pdf = (await tool("read_pdf").execute({ path: "runs/r1/s1/output/GSE1.zip", entry: "GSE1/paper.pdf" }, ctx()))._unsafeUnwrap();
        expect(pdf).toMatchObject({ totalPages: 2 });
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

describe("a reference file", () => {
    const COUNTS = "gene,GSM1,GSM2\nCNR1,3,5\nTRPV1,0,1\n";
    let refs: string;

    function refTool(refStores: RefStoreDeps, id: string): Tool {
        const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
        const list = createScriptFileTools({
            workspaceFs: createWorkspaceFilesystem({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot }),
            resolveWorkspaceRoot,
            scratch,
            refStores,
        });
        const found = list.find((t) => t.id === id);
        if (found === undefined) throw new Error(`no tool ${id}`);
        return found;
    }

    function stores(): RefStoreDeps {
        return {
            resolveRefStores: () =>
                Promise.resolve({
                    writable: { mountName: "org-1", hostPath: join(refs, "org-1") },
                    readOnly: [{ mountName: "catalog", hostPath: join(refs, "catalog") }],
                }),
        };
    }

    beforeEach(() => {
        refs = mkdtempSync(join(tmpdir(), "script-refs-"));
        mkdirSync(join(refs, "org-1/ftp.ncbi.nlm.nih.gov/geo"), { recursive: true });
        mkdirSync(join(refs, "org-1/.inflexa"), { recursive: true });
        mkdirSync(join(refs, "catalog/genesets"), { recursive: true });
        writeFileSync(join(refs, "org-1/ftp.ncbi.nlm.nih.gov/geo/GSE1_RawCountsTable.txt.gz"), gzipSync(Buffer.from(COUNTS.replaceAll(",", "\t"))));
        writeFileSync(join(refs, "org-1/.inflexa/sources.csv"), "url\nx\n");
        writeFileSync(join(refs, "catalog/genesets/hallmark.csv"), "set,gene\nHALLMARK_APOPTOSIS,TP53\n");
        writeFileSync(join(refs, "catalog/genesets/paper.pdf"), buildPdf(1));
        writeFileSync(join(root, "secret.csv"), "a\n1\n");
        symlinkSync(join(root, "secret.csv"), join(refs, "catalog/genesets/link.csv"));
        symlinkSync(root, join(refs, "catalog/escape"));
    });

    afterEach(() => {
        rmSync(refs, { recursive: true, force: true });
    });

    test("read_table reads a file of the writable store and of a read-only store, and records the /mnt/refs path", async () => {
        const path = "/mnt/refs/org-1/ftp.ncbi.nlm.nih.gov/geo/GSE1_RawCountsTable.txt.gz";

        const counts = (await refTool(stores(), "read_table").execute({ path }, ctx()))._unsafeUnwrap();
        const sets = (await refTool(stores(), "read_table").execute({ path: "/mnt/refs/catalog/genesets/hallmark.csv" }, ctx()))._unsafeUnwrap();
        const pdf = (await refTool(stores(), "read_pdf").execute({ path: "/mnt/refs/catalog/genesets/paper.pdf" }, ctx()))._unsafeUnwrap();

        expect(counts).toMatchObject({ path, columns: ["gene", "GSM1", "GSM2"], rows: [{ gene: "CNR1", GSM1: 3, GSM2: 5 }, { gene: "TRPV1" }] });
        const bytes = readFileSync(join(refs, "org-1/ftp.ncbi.nlm.nih.gov/geo/GSE1_RawCountsTable.txt.gz"));
        expect(readToolCallRecord(counts)).toEqual({ reads: [{ path, hash: computeSha256(bytes), size: bytes.length }] });
        expect(sets).toMatchObject({ path: "/mnt/refs/catalog/genesets/hallmark.csv", rows: [{ set: "HALLMARK_APOPTOSIS", gene: "TP53" }] });
        expect(pdf).toMatchObject({ path: "/mnt/refs/catalog/genesets/paper.pdf", totalPages: 1 });
    });

    test("reads the flat store at /mnt/refs from refStorePath when no resolver is bound", async () => {
        const flat = refTool({ refStorePath: join(refs, "catalog") }, "read_table");

        const result = (await flat.execute({ path: "/mnt/refs/genesets/hallmark.csv" }, ctx()))._unsafeUnwrap();

        expect(result).toMatchObject({ path: "/mnt/refs/genesets/hallmark.csv", rowCount: 1 });
    });

    test("refuses a symbolic link, a path through one, store metadata, a traversal, and a store that does not exist", async () => {
        const read = refTool(stores(), "read_table");
        const error = async (path: string): Promise<string> => (await read.execute({ path }, ctx()))._unsafeUnwrapErr().error;

        expect(await error("/mnt/refs/catalog/genesets/link.csv")).toBe(
            "/mnt/refs/catalog/genesets/link.csv is outside the reference stores, or crosses a symbolic link",
        );
        expect(await error("/mnt/refs/catalog/escape/secret.csv")).toBe(
            "/mnt/refs/catalog/escape/secret.csv is outside the reference stores, or crosses a symbolic link",
        );
        expect(await error("/mnt/refs/org-1/.inflexa/sources.csv")).toBe(
            "/mnt/refs/org-1/.inflexa/sources.csv is outside the reference stores, or crosses a symbolic link",
        );
        expect(await error("/mnt/refs/catalog/../org-1/x.csv")).toBe(
            "/mnt/refs/catalog/../org-1/x.csv is outside the reference stores, or crosses a symbolic link",
        );
        expect(await error("/mnt/refs/other/genesets/hallmark.csv")).toBe(
            "/mnt/refs/other/genesets/hallmark.csv does not exist; find the path with list_available_refs",
        );
    });

    test("with no reference stores bound, a /mnt/refs path is outside the analysis", async () => {
        const result = await tool("read_table").execute({ path: "/mnt/refs/catalog/genesets/hallmark.csv" }, ctx());

        expect(result._unsafeUnwrapErr().error).toBe("/mnt/refs/catalog/genesets/hallmark.csv is outside this analysis");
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

describe("export_pdf", () => {
    test("writes a PDF with a chart of render_chart, and records the chart that it read and the PDF that it wrote", async () => {
        const spec = { xAxis: { type: "category" }, yAxis: { type: "value" }, dataset: { source: [{ g: "TNF-α", v: 1 }] }, series: [{ type: "bar" }] };
        const chart = z.object({ path: z.string() }).parse((await tool("render_chart").execute({ name: "bars", spec }, ctx()))._unsafeUnwrap());
        const markdown = `# Response\n\nISG15 rises.\n\n![The bars](${chart.path})\n\n![Gone](missing.png)`;

        const result = (await tool("export_pdf").execute({ name: "summary", markdown, title: "Summary" }, ctx("call-2")))._unsafeUnwrap();

        expect(result).toMatchObject({ path: `${DERIVED}/summary.pdf`, missingImages: ["missing.png"] });
        const pdf = readFileSync(join(root, DERIVED, "summary.pdf"));
        expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
        const record = readToolCallRecord(result);
        expect(record).toMatchObject({
            reads: [{ path: chart.path }],
            writes: [{ path: `${DERIVED}/summary.pdf`, hash: computeSha256(pdf), size: pdf.length }],
        });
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

        await syncing.saveScript({ session, invocationId: "call-9", code: "return 1;" });
        const written = await syncing.writeDerived({ session, invocationId: "call-9", name: "top.csv", content: "gene\nTP53\n" });

        expect(written.status).toBe("written");
        expect(synced.map((write) => [write.owner, write.path])).toEqual([
            [{ kind: "thread", threadId: THREAD }, `${conversationSessionDir(THREAD)}/scripts/call-9.js`],
            [{ kind: "thread", threadId: THREAD }, `${DERIVED}/top.csv`],
        ]);
        expect(Buffer.from(synced[1]?.content ?? []).toString("utf8")).toBe("gene\nTP53\n");
    });

    test("saves a script under the id of its call, and a scope with no thread saves nothing", async () => {
        const saved = await scratch.saveScript({ session: ctx().session, invocationId: "toolu_01", code: "return 1;" });
        const none = await scratch.saveScript({ session: makeSession(), invocationId: "toolu_02", code: "return 2;" });

        expect(saved?.path).toBe(`${conversationSessionDir(THREAD)}/scripts/toolu_01.js`);
        expect(readFileSync(join(root, conversationSessionDir(THREAD), "scripts/toolu_01.js"), "utf8")).toBe("return 1;");
        expect(none).toBeUndefined();
    });

    test("records a script that read or wrote a file, and nothing for a script that only looked up", () => {
        const base = { analysisId: ANALYSIS, threadId: THREAD, invocationId: "c", tools: ["pubmed"], ok: true };
        scratch.recordRun({ ...base, reads: [], writes: [] });
        scratch.recordRun({ ...base, reads: [{ path: "runs/r1/s1/output/de.csv", hash: "h1", size: 3 }], writes: [] });

        expect(events).toEqual([
            {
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
    });
});
