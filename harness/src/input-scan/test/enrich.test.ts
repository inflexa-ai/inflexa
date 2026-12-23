import { describe, expect, it } from "bun:test";

import type { SandboxClient } from "../../sandbox/client.js";
import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import type { ExecRequest, ExecResult } from "../../sandbox/types.js";
import { readFileSync } from "node:fs";

import { zipSync } from "fflate";

import { hostWorkerSlotsForTest } from "../../lib/host-workers.js";

import { DOCUMENT_READOUT_BYTES } from "../container-readout.js";
import { enrichShapes, readHeaders, type EnrichShapesArgs } from "../enrich.js";
import { leaseOverClient } from "../../sandbox/__fixtures__/leases.js";
import { observeShapes } from "../shapes.js";
import type { ScannedFile } from "../types.js";
import type { AgentSession } from "../../auth/types.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { memoryWorkspace } from "../../workspace/__fixtures__/read-access.js";

const PARQUET = readFileSync(new URL("../../report-model/__fixtures__/sample.parquet", import.meta.url));
const DOCX = Buffer.from(zipSync({ "docProps/app.xml": new TextEncoder().encode("<Properties><Pages>3</Pages></Properties>") }));

const SESSION: AgentSession = {
    identity: { user: "tester", org: "org-1" },
    scope: { kind: "analysis", analysisId: "analysis-1", projectId: "p1" },
    provenance: { agentId: "enrich", callPath: ["enrich"] },
    auth: {},
};

function file(path: string, format: string): ScannedFile {
    const base = path.slice(path.lastIndexOf("/") + 1);
    const dot = base.indexOf(".");
    return { path, size: 4096, extensions: dot <= 0 ? [] : base.slice(dot + 1).split("."), format };
}

/** Four shapes over a few thousand files — cost has to stay on the shape count. */
function motivatingTree(): ScannedFile[] {
    const pad = (n: number) => String(n).padStart(4, "0");
    return [
        ...Array.from({ length: 800 }, (_, i) => file(`data/inputs/vcf/PATIENT_${pad(i + 1)}.vcf.gz`, "vcf")),
        ...Array.from({ length: 800 }, (_, i) => file(`data/inputs/tbi/PATIENT_${pad(i + 1)}.vcf.gz.tbi`, "tabix-index")),
        ...Array.from({ length: 1200 }, (_, i) => file(`data/inputs/bam/SAMPLE_${pad(i + 1)}.bam`, "bam")),
        ...Array.from({ length: 3 }, (_, i) => file(`data/inputs/meta/sheet_${i + 1}.csv`, "csv")),
    ];
}

function recordingSandbox(): { client: SandboxClient; submitted: ExecRequest[] } {
    const submitted: ExecRequest[] = [];
    const client: SandboxClient = {
        ...makeFakeSandboxClient(),
        exec(_ref: unknown, request: ExecRequest): Promise<ExecResult> {
            submitted.push(request);
            const paths = request.command.slice(3);
            const stdout = paths.map((path) => JSON.stringify({ path, fields: { columnCount: 7 } })).join("\n");
            return Promise.resolve({ execId: "wf:7", exitCode: 0, stdout, stderr: "", durationMs: 5, timedOut: false });
        },
    };
    return { client, submitted };
}

/** A sandbox whose decoder exec produced no usable stdout, with the outcome under test. */
function failingSandbox(result: Partial<ExecResult>): SandboxClient {
    return {
        ...makeFakeSandboxClient(),
        exec(): Promise<ExecResult> {
            return Promise.resolve({ execId: "wf:7", exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, ...result });
        },
    };
}

function enrichArgs(overrides: Pick<EnrichShapesArgs, "shapes" | "fs"> & Partial<EnrichShapesArgs>) {
    return {
        session: SESSION,
        mountRoot: "/a1",
        emit: async () => {},
        ...overrides,
    };
}

describe("enrichShapes", () => {
    it("reads one member per shape, not one per file, and never touches the sandbox for them", async () => {
        const tree = motivatingTree();
        const observed = observeShapes(tree);
        const { fs, calls } = memoryWorkspace(Object.fromEntries(tree.map(({ path }) => [path, "x"])));
        const { client, submitted } = recordingSandbox();

        const shapes = await enrichShapes(
            enrichArgs({ shapes: observed.shapes, fs, lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }) }),
        );

        expect([...new Set(calls.ranges.map((range) => range.path))].sort()).toEqual([
            "data/inputs/bam/SAMPLE_0001.bam",
            "data/inputs/meta/sheet_1.csv",
            "data/inputs/tbi/PATIENT_0001.vcf.gz.tbi",
            "data/inputs/vcf/PATIENT_0001.vcf.gz",
        ]);
        expect(submitted).toEqual([]);
        expect(shapes.map((shape) => shape.header?.path).sort()).toEqual([
            "data/inputs/bam/SAMPLE_0001.bam",
            "data/inputs/meta/sheet_1.csv",
            "data/inputs/tbi/PATIENT_0001.vcf.gz.tbi",
            "data/inputs/vcf/PATIENT_0001.vcf.gz",
        ]);
    });

    it("reads a header in process, with no sandbox wired at all", async () => {
        const observed = observeShapes([file("data/inputs/meta/sheet_1.csv", "csv"), file("data/inputs/meta/sheet_2.csv", "csv")]);
        const { fs } = memoryWorkspace({ "data/inputs/meta/sheet_1.csv": Buffer.from("subject,arm,dose\nS1,a,10\n") });

        const shapes = await enrichShapes(enrichArgs({ shapes: observed.shapes, fs }));

        expect(presentAt(shapes, 0).header?.fields).toMatchObject({ delimiter: "comma", columnCount: 3, columns: "subject, arm, dose" });
    });

    it("bounds the read it issues per member", async () => {
        const observed = observeShapes([file("data/inputs/meta/sheet_1.csv", "csv"), file("data/inputs/meta/sheet_2.csv", "csv")]);
        const { fs, calls } = memoryWorkspace({ "data/inputs/meta/sheet_1.csv": Buffer.alloc(1024 * 1024, "a,b\n") });

        await enrichShapes(enrichArgs({ shapes: observed.shapes, fs }));

        expect(calls.ranges).toEqual([{ path: "data/inputs/meta/sheet_1.csv", start: 0, length: 262_144 }]);
    });

    it("notes an unreadable member instead of dropping its shape", async () => {
        const observed = observeShapes([file("data/inputs/meta/sheet_1.csv", "csv"), file("data/inputs/meta/sheet_2.csv", "csv")]);
        const { fs } = memoryWorkspace({});

        const shapes = await enrichShapes(enrichArgs({ shapes: observed.shapes, fs }));

        expect(presentAt(shapes, 0).header?.unavailable).toBe("prefix unreadable (not_found)");
    });

    it("reads a DOCX and a Parquet file in the host, and sends only HDF5-family containers to the sandbox decoder", async () => {
        const observed = observeShapes([
            file("data/inputs/tables/counts_1.parquet", "parquet"),
            file("data/inputs/tables/counts_2.parquet", "parquet"),
            file("data/inputs/matrix/cells_1.h5ad", "h5ad"),
            file("data/inputs/matrix/cells_2.h5ad", "h5ad"),
            file("data/inputs/docs/methods_1.docx", "docx"),
            file("data/inputs/docs/methods_2.docx", "docx"),
        ]);
        const { fs, calls } = memoryWorkspace({ "data/inputs/docs/methods_1.docx": DOCX, "data/inputs/tables/counts_1.parquet": PARQUET });
        const { client, submitted } = recordingSandbox();

        const shapes = await enrichShapes(
            enrichArgs({ shapes: observed.shapes, fs, lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }) }),
        );

        expect(submitted.map((body) => body.command.slice(3))).toEqual([["/a1/data/inputs/matrix/cells_1.h5ad"]]);
        expect(presentAt(submitted, 0).command[2]).toContain("def hdf5_fields(");
        expect(presentFind(shapes, (shape) => shape.format === "parquet").header?.fields).toEqual({
            columnCount: 3,
            columns: "gene, score, rank",
            rowCount: 3,
        });
        expect(presentFind(shapes, (shape) => shape.format === "docx").header?.fields).toEqual({ parts: 1, pages: 3 });
        expect([...new Set(calls.ranges.map((range) => range.path))].sort()).toEqual([
            "data/inputs/docs/methods_1.docx",
            "data/inputs/tables/counts_1.parquet",
        ]);
    });

    it("reads a DOCX with no lease at all", async () => {
        const observed = observeShapes([file("data/inputs/docs/methods_1.docx", "docx"), file("data/inputs/docs/methods_2.docx", "docx")]);
        const { fs } = memoryWorkspace({ "data/inputs/docs/methods_1.docx": DOCX });

        const shapes = await enrichShapes(enrichArgs({ shapes: observed.shapes, fs }));

        expect(presentAt(shapes, 0).header?.fields).toEqual({ parts: 1, pages: 3 });
    });

    it("reads only the end of a large Parquet file, also when its footer is longer than the first read", async () => {
        const data = Buffer.alloc(40 * 1024 * 1024);
        const sample = Buffer.concat([data, PARQUET]);
        const footerLength = 200_000;
        const long = Buffer.concat([data, Buffer.alloc(footerLength), Buffer.from([0x40, 0x0d, 0x03, 0x00]), Buffer.from("PAR1")]);
        const { fs, calls } = memoryWorkspace({ "data/big.parquet": sample, "data/long.parquet": long });
        const readouts = await readHeaders({
            ...enrichArgs({ shapes: [], fs }),
            targets: [
                { path: "data/big.parquet", format: "parquet" },
                { path: "data/long.parquet", format: "parquet" },
            ],
        });

        expect(readouts.get("data/big.parquet")?.fields).toEqual({ columnCount: 3, columns: "gene, score, rank", rowCount: 3 });
        const bytesOf = (path: string) => calls.ranges.filter((range) => range.path === path).reduce((sum, range) => sum + range.length, 0);
        expect(bytesOf("data/big.parquet")).toBe(64 * 1024);
        // The footer of zeros is no footer, but the read took exactly its bytes and its trailer.
        expect(bytesOf("data/long.parquet")).toBe(footerLength + 8);
    });

    it("reads no footer of a file that does not end as a Parquet file", async () => {
        const trailer = Buffer.alloc(8);
        trailer.writeUInt32LE(200_000);
        const { fs, calls } = memoryWorkspace({ "data/not.parquet": Buffer.concat([Buffer.alloc(1024 * 1024), trailer]) });
        const readouts = await readHeaders({ ...enrichArgs({ shapes: [], fs }), targets: [{ path: "data/not.parquet", format: "parquet" }] });

        expect(readouts.get("data/not.parquet")?.unavailable).toBe("the parquet read did not succeed");
        expect(calls.ranges).toHaveLength(1);
    });

    it("refuses a Parquet footer over the table cap of read_table, with one read of the end of the file", async () => {
        const trailer = Buffer.alloc(8);
        trailer.writeUInt32LE(16 * 1024 * 1024 + 1);
        trailer.write("PAR1", 4, "latin1");
        const { fs, calls } = memoryWorkspace({ "data/big.parquet": Buffer.concat([Buffer.alloc(20 * 1024 * 1024), trailer]) });
        const readouts = await readHeaders({ ...enrichArgs({ shapes: [], fs }), targets: [{ path: "data/big.parquet", format: "parquet" }] });

        expect(readouts.get("data/big.parquet")?.unavailable).toBe("footer larger than the readout's byte cap of 16 MiB: acquire a sandbox to read this file");
        expect(calls.ranges).toHaveLength(1);
    });

    it("refuses a document over the byte cap from its size, with no read", async () => {
        const { fs, calls } = memoryWorkspace({ "data/big.docx": Buffer.alloc(DOCUMENT_READOUT_BYTES + 1) });
        const readouts = await readHeaders({ ...enrichArgs({ shapes: [], fs }), targets: [{ path: "data/big.docx", format: "docx" }] });

        expect(readouts.get("data/big.docx")).toEqual({
            path: "data/big.docx",
            fields: {},
            unavailable: "file larger than the readout's byte cap of 32 MiB: acquire a sandbox to read this file",
        });
        expect(calls.ranges).toEqual([]);
    });

    it("sends a PDF to the sandbox decoder, never to a host parser", async () => {
        const { fs, calls } = memoryWorkspace({ "data/paper.pdf": Buffer.from("%PDF-1.7\n") });
        const { client, submitted } = recordingSandbox();
        const readouts = await readHeaders({
            ...enrichArgs({ shapes: [], fs, lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }) }),
            targets: [{ path: "data/paper.pdf", format: "pdf" }],
        });

        expect(submitted.map((body) => body.command.slice(3))).toEqual([["/a1/data/paper.pdf"]]);
        expect(readouts.get("data/paper.pdf")?.fields).toEqual({ columnCount: 7 });
        expect(calls.ranges).toEqual([]);
    });

    it("keeps a wrapped container out of the sandbox and out of the host container readout", async () => {
        const { client, submitted } = recordingSandbox();
        const readouts = await readHeaders({
            ...enrichArgs({
                shapes: [],
                fs: memoryWorkspace({}).fs,
                lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }),
            }),
            targets: [{ path: "data/cells.h5ad.gz", format: "h5ad", wrapper: "gzip" }],
        });

        expect(submitted).toEqual([]);
        expect(readouts.get("data/cells.h5ad.gz")?.unavailable).toBe("prefix unreadable (not_found)");
    });

    it("says that a sandbox can read a container that the host cannot, when no lease is given", async () => {
        const readouts = await readHeaders({
            ...enrichArgs({ shapes: [], fs: memoryWorkspace({}).fs }),
            targets: [
                { path: "data/cells.h5ad", format: "h5ad" },
                { path: "data/cells.h5mu", format: "h5mu" },
                { path: "data/paper.pdf", format: "pdf" },
            ],
        });

        for (const path of ["data/cells.h5ad", "data/cells.h5mu", "data/paper.pdf"])
            expect(readouts.get(path)?.unavailable).toContain("acquire a sandbox to read this file");
    });

    it("holds at most one decode slot for the container readouts of one call", async () => {
        const docx = Buffer.from(zipSync({ "docProps/app.xml": new TextEncoder().encode("<Pages>1</Pages>") }));
        const contents: Record<string, Buffer> = {};
        for (let i = 0; i < 6; i++) contents[`data/d${String(i)}.docx`] = docx;
        const slotsAtRead: number[] = [];
        const { fs } = memoryWorkspace(contents, () => {
            slotsAtRead.push(hostWorkerSlotsForTest().decode.inUse);
            return Promise.resolve();
        });

        const readouts = await readHeaders({
            ...enrichArgs({ shapes: [], fs }),
            targets: Object.keys(contents).map((path) => ({ path, format: "docx" })),
        });

        expect([...readouts.values()].map((readout) => readout.fields)).toEqual(Array.from({ length: 6 }, () => ({ parts: 1, pages: 1 })));
        expect(Math.max(...slotsAtRead)).toBe(1);
    });

    it("gives each container readout after the budget of the call the reason that the budget is spent", async () => {
        const docx = Buffer.from(zipSync({ "docProps/app.xml": new TextEncoder().encode("<Pages>1</Pages>") }));
        const contents: Record<string, Buffer> = { "data/a.docx": docx, "data/b.docx": docx, "data/c.docx": docx };

        // The first read outlasts the budget, thus no readout ends before the budget is spent.
        const { fs } = memoryWorkspace(contents, () => Bun.sleep(20));
        const readouts = await readHeaders({
            ...enrichArgs({ shapes: [], fs }),
            targets: Object.keys(contents).map((path) => ({ path, format: "docx" })),
            budgetMs: 1,
        });

        expect([...readouts.values()].map((readout) => readout.unavailable)).toEqual(["readout budget spent", "readout budget spent", "readout budget spent"]);
    });

    it("reads no container after a cancel", async () => {
        const { fs, calls } = memoryWorkspace({ "data/methods.docx": Buffer.from("PK") });
        const controller = new AbortController();
        controller.abort();
        const readouts = await readHeaders({
            ...enrichArgs({ shapes: [], fs }),
            targets: [{ path: "data/methods.docx", format: "docx" }],
            signal: controller.signal,
        });

        expect(readouts.get("data/methods.docx")?.unavailable).toBe("container decode was cancelled");
        expect(calls.ranges).toEqual([]);
    });

    it("gives an HDF5 readout with a lease that holds no sandbox the reason that names acquire_sandbox", async () => {
        const { client, submitted } = recordingSandbox();
        const readouts = await readHeaders({
            ...enrichArgs({
                shapes: [],
                fs: memoryWorkspace({}).fs,
                lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }, { held: false }),
            }),
            targets: [{ path: "data/b.h5", format: "hdf5" }],
        });

        expect(readouts.get("data/b.h5")?.unavailable).toContain("Call acquire_sandbox");
        expect(submitted).toEqual([]);
    });

    it("says why it read no container when no sandbox is wired, keeping the shape", async () => {
        const observed = observeShapes([file("data/inputs/tables/counts_1.h5ad", "h5ad"), file("data/inputs/tables/counts_2.h5ad", "h5ad")]);
        const { fs } = memoryWorkspace({});

        const shapes = await enrichShapes(enrichArgs({ shapes: observed.shapes, fs }));

        expect(shapes).toHaveLength(1);
        expect(presentAt(shapes, 0).header?.unavailable).toContain("acquire a sandbox");
    });

    it("names the exec's own failure when the decoder produced no line for a container", async () => {
        const observed = observeShapes([file("data/inputs/tables/counts_1.h5ad", "h5ad"), file("data/inputs/tables/counts_2.h5ad", "h5ad")]);
        const { fs } = memoryWorkspace({});
        const client = failingSandbox({ exitCode: 1, stderr: "python3: not found" });

        const shapes = await enrichShapes(
            enrichArgs({ shapes: observed.shapes, fs, lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }) }),
        );

        expect(presentAt(shapes, 0).header?.unavailable).toBe("container decoder exited 1: python3: not found");
    });

    it("names a decoder timeout rather than reporting silence", async () => {
        const observed = observeShapes([file("data/inputs/tables/counts_1.h5ad", "h5ad"), file("data/inputs/tables/counts_2.h5ad", "h5ad")]);
        const { fs } = memoryWorkspace({});
        const client = failingSandbox({ exitCode: null, timedOut: true });

        const shapes = await enrichShapes(
            enrichArgs({ shapes: observed.shapes, fs, lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }) }),
        );

        expect(presentAt(shapes, 0).header?.unavailable).toBe("container decoder timed out after 120s");
    });

    it("reports silence as silence when the decoder exited cleanly", async () => {
        const observed = observeShapes([file("data/inputs/tables/counts_1.h5ad", "h5ad"), file("data/inputs/tables/counts_2.h5ad", "h5ad")]);
        const { fs } = memoryWorkspace({});
        const client = failingSandbox({ exitCode: 0 });

        const shapes = await enrichShapes(
            enrichArgs({ shapes: observed.shapes, fs, lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }) }),
        );

        expect(presentAt(shapes, 0).header?.unavailable).toBe("container decoder reported nothing for this member");
    });

    it("keeps the readouts before a cut last line and gives the cut path the exec outcome", async () => {
        const stdout = [
            JSON.stringify({ path: "/a1/data/a.hdf5", fields: { columnCount: 3 } }),
            JSON.stringify({ path: "/a1/data/b.h5ad", fields: { columnCount: 5 } }),
            '{"path": "/a1/data/c.loom", "fie',
        ].join("\n");
        const readouts = await readHeaders({
            ...enrichArgs({
                shapes: [],
                fs: memoryWorkspace({}).fs,
                lease: leaseOverClient(failingSandbox({ stdout }), { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }),
            }),
            targets: [
                { path: "data/a.hdf5", format: "hdf5" },
                { path: "data/b.h5ad", format: "h5ad" },
                { path: "data/c.loom", format: "loom" },
            ],
        });

        expect(readouts.get("data/a.hdf5")?.fields).toEqual({ columnCount: 3 });
        expect(readouts.get("data/b.h5ad")?.fields).toEqual({ columnCount: 5 });
        expect(readouts.get("data/c.loom")?.unavailable).toBe("container decoder reported nothing for this member");
    });

    /** The headers of a decoder run whose stdout stopped at the sandbox byte cap: the two-column target list of the cut tests. */
    async function readTruncatedHeaders(stdout: string): Promise<Awaited<ReturnType<typeof readHeaders>>> {
        return readHeaders({
            ...enrichArgs({
                shapes: [],
                fs: memoryWorkspace({}).fs,
                lease: leaseOverClient(failingSandbox({ stdout, stdoutTruncated: true }), {
                    sandboxId: "s1",
                    host: "127.0.0.1",
                    port: 8080,
                    backend: "docker",
                }),
            }),
            targets: [
                { path: "data/a.hdf5", format: "hdf5" },
                { path: "data/b.h5ad", format: "h5ad" },
            ],
        });
    }

    it("names the cut output when the sandbox capped the decoder stdout", async () => {
        const stdout = [JSON.stringify({ path: "/a1/data/a.hdf5", fields: { columnCount: 3 } }), '{"path": "/a1/data/b.h5ad", "fie'].join("\n");
        const readouts = await readTruncatedHeaders(stdout);
        expect(readouts.get("data/a.hdf5")?.fields).toEqual({ columnCount: 3 });
        expect(readouts.get("data/b.h5ad")?.unavailable).toBe("container decoder output was cut at the sandbox byte cap");
    });

    it("names the cut output for a path that the capped stdout never reached", async () => {
        const stdout = JSON.stringify({ path: "/a1/data/a.hdf5", fields: { columnCount: 3 } });
        const readouts = await readTruncatedHeaders(stdout);
        expect(readouts.get("data/b.h5ad")?.unavailable).toBe("container decoder output was cut at the sandbox byte cap");
    });

    it("names the cut output together with a non-zero exit of the decoder", async () => {
        const readouts = await readHeaders({
            ...enrichArgs({
                shapes: [],
                fs: memoryWorkspace({}).fs,
                lease: leaseOverClient(failingSandbox({ stdout: "", stdoutTruncated: true, exitCode: 2, stderr: "boom" }), {
                    sandboxId: "s1",
                    host: "127.0.0.1",
                    port: 8080,
                    backend: "docker",
                }),
            }),
            targets: [{ path: "data/b.h5ad", format: "h5ad" }],
        });

        const reason = readouts.get("data/b.h5ad")?.unavailable;
        expect(reason).toContain("container decoder exited 2: boom");
        expect(reason).toContain("container decoder output was cut at the sandbox byte cap");
    });

    it("names the cut output together with a timeout of the decoder", async () => {
        const readouts = await readHeaders({
            ...enrichArgs({
                shapes: [],
                fs: memoryWorkspace({}).fs,
                lease: leaseOverClient(failingSandbox({ stdout: "", stdoutTruncated: true, timedOut: true, exitCode: null }), {
                    sandboxId: "s1",
                    host: "127.0.0.1",
                    port: 8080,
                    backend: "docker",
                }),
            }),
            targets: [{ path: "data/b.h5ad", format: "h5ad" }],
        });

        const reason = readouts.get("data/b.h5ad")?.unavailable;
        expect(reason).toContain("container decoder timed out after");
        expect(reason).toContain("container decoder output was cut at the sandbox byte cap");
    });

    it("issues nothing when there is nothing to read", async () => {
        const { fs, calls } = memoryWorkspace({});
        const { client, submitted } = recordingSandbox();

        const shapes = await enrichShapes(
            enrichArgs({ shapes: [], fs, lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }) }),
        );

        expect(shapes).toEqual([]);
        expect(calls.ranges).toEqual([]);
        expect(submitted).toEqual([]);
    });
});
