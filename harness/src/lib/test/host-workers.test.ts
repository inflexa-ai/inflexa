import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import {
    acquireScriptSlot,
    configureHostWorkers,
    DECODE_SLOT_MIB,
    DEFAULT_HOST_WORKER_MEMORY_MIB,
    hostWorkerBudget,
    hostWorkerSlotsForTest,
    runHostTask,
    SCRIPT_SLOT_MIB,
    withDecodeSlot,
} from "../host-workers.js";

const DECODE_WORKER_SLOTS = hostWorkerBudget(DEFAULT_HOST_WORKER_MEMORY_MIB).decodeSlots;
const SCRIPT_WORKER_SLOTS = hostWorkerBudget(DEFAULT_HOST_WORKER_MEMORY_MIB).scriptSlots;
import { TABLE_READ_CAP_BYTES } from "../../tools/script/file-tools.js";
import type { HostTask } from "../../workspace/decode-tasks.js";
import { parseJsonAs } from "../parse-json.js";

function csvBuffer(text: string): ArrayBuffer {
    return new TextEncoder().encode(text).buffer;
}

function tableTask(bytes: ArrayBuffer): HostTask {
    return { kind: "table", bytes, path: "t.csv", format: "csv", options: { cellBudget: 1_000_000, numericText: true } };
}

describe("the heavy workers", () => {
    test("a decode task runs in a worker, and the bytes move to it", async () => {
        const bytes = csvBuffer("gene,padj,id\nTP53,0.001,007\nFLT3,0.2,12\nKRAS,0.3,5\n");

        const result = await runHostTask(
            {
                kind: "table",
                bytes,
                path: "t.csv",
                format: "csv",
                options: { columns: ["gene", "padj"], offset: 1, limit: 1, cellBudget: 10, numericText: true },
            },
            { transfer: [bytes] },
        );

        expect(result._unsafeUnwrap()).toEqual({ kind: "rows", columns: ["gene", "padj"], rows: [{ gene: "FLT3", padj: 0.2 }], totalRows: 3 });
        expect(bytes.byteLength).toBe(0);
    });

    test("a decode past the free slots waits, and each slot is free after the decodes", async () => {
        const text = `a,b\n${"1,2\n".repeat(50_000)}`;
        const tasks = Array.from({ length: DECODE_WORKER_SLOTS + 1 }, () => runHostTask(tableTask(csvBuffer(text))));
        await Promise.resolve();

        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: DECODE_WORKER_SLOTS, waiting: 1 });
        const results = await Promise.all(tasks);

        expect(results.map((result) => result.isOk() && result.value.kind)).toEqual(Array.from({ length: DECODE_WORKER_SLOTS + 1 }, () => "rows"));
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
    });

    test("a worker that does not start is crashed, and its slot is free", async () => {
        configureHostWorkers({ entry: new URL("./no-such-worker.js", import.meta.url) });
        try {
            const result = await runHostTask(tableTask(csvBuffer("a\n1\n")));

            expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "crashed" });
            expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
        } finally {
            configureHostWorkers({});
        }
    });

    test("a decode past its deadline ends its worker as timed_out, and its slot is free", async () => {
        const result = await runHostTask(tableTask(csvBuffer(`a,b\n${"1,2\n".repeat(50_000)}`)), { deadlineMs: 1 });

        expect(result._unsafeUnwrapErr()).toEqual({ kind: "timed_out" });
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
    });

    test("an abort ends the task", async () => {
        const controller = new AbortController();
        controller.abort();

        expect((await runHostTask(tableTask(csvBuffer("a\n1\n")), { signal: controller.signal }))._unsafeUnwrapErr()).toEqual({ kind: "aborted" });
    });

    test("a body holds its decode slot from before its read to the end of its decode", async () => {
        const releases: Array<() => void> = [];
        const holding = Array.from({ length: DECODE_WORKER_SLOTS }, () =>
            withDecodeSlot(undefined, () => new Promise<void>((resolve) => releases.push(resolve))),
        );
        let read = false;
        const waiting = withDecodeSlot(undefined, (run) => {
            read = true;
            return Promise.resolve(run(tableTask(csvBuffer("a\n1\n"))));
        });
        await Promise.resolve();

        expect(read).toBe(false);
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: DECODE_WORKER_SLOTS, waiting: 1 });
        releases[0]?.();
        expect((await waiting)._unsafeUnwrap()._unsafeUnwrap()).toMatchObject({ kind: "rows" });
        expect(read).toBe(true);
        for (const release of releases) release();
        await Promise.all(holding);
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
    });

    test("a cancel while a read waits for a slot leaves the queue, and the read does not run", async () => {
        const releases: Array<() => void> = [];
        const holding = Array.from({ length: DECODE_WORKER_SLOTS }, () =>
            withDecodeSlot(undefined, () => new Promise<void>((resolve) => releases.push(resolve))),
        );
        const controller = new AbortController();
        let read = false;
        const waiting = withDecodeSlot(controller.signal, () => {
            read = true;
            return Promise.resolve();
        });
        await Promise.resolve();

        controller.abort();

        expect((await waiting)._unsafeUnwrapErr()).toEqual({ kind: "aborted" });
        expect(read).toBe(false);
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: DECODE_WORKER_SLOTS, waiting: 0 });
        for (const release of releases) release();
        await Promise.all(holding);
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
    });

    test("a script past the free script slots waits for one", async () => {
        const held = await Promise.all(Array.from({ length: SCRIPT_WORKER_SLOTS }, () => acquireScriptSlot()));
        let started = false;
        const waiting = acquireScriptSlot().then((free) => {
            started = true;
            return free;
        });
        await Promise.resolve();

        expect(started).toBe(false);
        held[0]?.();
        const free = await waiting;
        expect(started).toBe(true);
        free();
        for (const release of held.slice(1)) release();
        expect(hostWorkerSlotsForTest().script).toEqual({ width: SCRIPT_WORKER_SLOTS, inUse: 0, waiting: 0 });
    });

    test("the slots fit in the worker memory of the host, with at least one of each kind", () => {
        expect(hostWorkerBudget(DEFAULT_HOST_WORKER_MEMORY_MIB)).toEqual({ decodeSlots: 2, scriptSlots: 3, memoryMib: DEFAULT_HOST_WORKER_MEMORY_MIB });
        expect(hostWorkerBudget(800)).toEqual({ decodeSlots: 1, scriptSlots: 1, memoryMib: DECODE_SLOT_MIB + SCRIPT_SLOT_MIB });
        expect(hostWorkerBudget(4000)).toEqual({ decodeSlots: 4, scriptSlots: 6, memoryMib: 4 * DECODE_SLOT_MIB + 6 * SCRIPT_SLOT_MIB });
        expect(hostWorkerBudget(100)).toEqual({ decodeSlots: 1, scriptSlots: 1, memoryMib: DECODE_SLOT_MIB + SCRIPT_SLOT_MIB });
    });

    test("the host sizes the slots of the process, and the default comes back", () => {
        try {
            expect(configureHostWorkers({ memoryMib: 800 })).toEqual({ decodeSlots: 1, scriptSlots: 1, memoryMib: 800 });
            expect(hostWorkerSlotsForTest()).toEqual({ decode: { width: 1, inUse: 0, waiting: 0 }, script: { width: 1, inUse: 0, waiting: 0 } });
        } finally {
            configureHostWorkers({});
        }
        expect(hostWorkerSlotsForTest().decode.width).toBe(DECODE_WORKER_SLOTS);
        expect(hostWorkerSlotsForTest().script.width).toBe(SCRIPT_WORKER_SLOTS);
    });
});

const node = Bun.which("node");
const built = mkdtempSync(join(tmpdir(), "host-workers-node-"));
afterAll(() => rmSync(built, { recursive: true, force: true }));

// Bun accepts `resourceLimits` and does not enforce it, thus the heap limit is a fact of Node only.
describe.skipIf(node === null)("the heavy workers under Node", () => {
    test("a decode past the heap of its worker fails as out_of_memory, and the process runs the next task", async () => {
        const driver = join(built, "driver.ts");
        await Bun.write(
            driver,
            `import { configureHostWorkers, runHostTask } from ${JSON.stringify(join(import.meta.dir, "../host-workers.ts"))};
configureHostWorkers({ entry: new URL("./codemode-worker.js", import.meta.url) });
const wide = new TextEncoder().encode("a,b,c,d\\n" + "aaaaaaaa,bbbbbbbb,cccccccc,dddddddd\\n".repeat(400_000)).buffer;
const first = await runHostTask({ kind: "table", bytes: wide, path: "w.csv", format: "csv", options: { cellBudget: Infinity, numericText: false } }, { transfer: [wide], heapMib: 32 });
const small = new TextEncoder().encode("a\\n1\\n").buffer;
const second = await runHostTask({ kind: "table", bytes: small, path: "s.csv", format: "csv", options: { cellBudget: 10, numericText: true } }, { transfer: [small] });
console.log(JSON.stringify({ first: first.isErr() ? first.error : "rows", second: second.isOk() ? second.value : second.error }));
`,
        );
        const build = await Bun.build({
            entrypoints: [driver, join(import.meta.dir, "../../tools/script/codemode-worker.ts")],
            outdir: built,
            target: "node",
            format: "esm",
            naming: "[name].js",
        });
        expect(build.success).toBe(true);

        const child = Bun.spawnSync({ cmd: [node ?? "node", join(built, "driver.js")] });

        expect(child.exitCode).toBe(0);
        expect(parseJsonAs(child.stdout.toString(), z.json())).toEqual({
            first: { kind: "out_of_memory" },
            second: { kind: "rows", columns: ["a"], rows: [{ a: 1 }], totalRows: 1 },
        });
    }, 60_000);

    /** Decode the Parquet file that `footer` makes in a worker under Node, then a small CSV table in the same process. */
    async function parquetThenCsv(name: string, footer: string): Promise<{ readonly exitCode: number; readonly stderr: string; readonly answers: unknown }> {
        const driver = join(built, `${name}.ts`);
        await Bun.write(
            driver,
            `import { configureHostWorkers, runHostTask } from ${JSON.stringify(join(import.meta.dir, "../host-workers.ts"))};
configureHostWorkers({ entry: new URL("./codemode-worker.js", import.meta.url) });
${footer}
const first = await runHostTask({ kind: "table", bytes: footer, path: "f.parquet", format: "parquet", options: { limit: 0, cellBudget: 1, numericText: false } }, { transfer: [footer] });
const small = new TextEncoder().encode("a\\n1\\n").buffer;
const second = await runHostTask({ kind: "table", bytes: small, path: "s.csv", format: "csv", options: { cellBudget: 10, numericText: true } }, { transfer: [small] });
console.log(JSON.stringify({ first: first.isOk() ? first.value : first.error, second: second.isOk() ? second.value : second.error }));
`,
        );
        const build = await Bun.build({
            entrypoints: [driver, join(import.meta.dir, "../../tools/script/codemode-worker.ts")],
            outdir: built,
            target: "node",
            format: "esm",
            naming: "[name].js",
        });
        expect(build.success).toBe(true);
        const child = Bun.spawnSync({ cmd: [node ?? "node", join(built, `${name}.js`)] });
        const stdout = child.stdout.toString();
        return { exitCode: child.exitCode, stderr: child.stderr.toString(), answers: stdout === "" ? undefined : parseJsonAs(stdout, z.json()) };
    }

    const NEXT_TASK = { kind: "rows", columns: ["a"], rows: [{ a: 1 }], totalRows: 1 };

    test("a parquet footer that declares more list entries than its bytes gives unparsable, and the process runs the next task", async () => {
        const run = await parquetThenCsv(
            "parquet-lying",
            `// FileMetaData: version 1, then a schema list that declares 1e9 structs and holds no byte for them.
const meta = [0x15, 0x02, 0x19, 0xfc, 0x80, 0x94, 0xeb, 0xdc, 0x03];
const footer = new Uint8Array([...meta, meta.length, 0, 0, 0, 0x50, 0x41, 0x52, 0x31]).buffer;`,
        );

        expect(run.stderr).not.toContain("FATAL");
        expect(run.exitCode).toBe(0);
        expect(run.answers).toEqual({ first: { kind: "unparsable" }, second: NEXT_TASK });
    }, 60_000);

    test("the largest parquet footer that the check admits fails only its worker, and the process runs the next task", async () => {
        // A file at the table cap of read_table: a schema list of one empty struct for each byte, then the stop
        // byte of the metadata. The check admits it because each element has its byte.
        const run = await parquetThenCsv(
            "parquet-largest",
            `const size = ${String(TABLE_READ_CAP_BYTES)};
const count = size - 17;
const file = new Uint8Array(size);
file.set([0x15, 0x02, 0x19, 0xfc]);
const varint = []; for (let v = count; ; v >>>= 7) { if (v >>> 7) varint.push((v & 0x7f) | 0x80); else { varint.push(v); break; } }
file.set(varint, 4);
new DataView(file.buffer).setUint32(size - 8, size - 8, true);
file.set([0x50, 0x41, 0x52, 0x31], size - 4);
const footer = file.buffer;`,
        );

        expect(run.stderr).not.toContain("FATAL");
        expect(run.exitCode).toBe(0);
        expect(run.answers).toEqual({ first: { kind: "out_of_memory" }, second: NEXT_TASK });
    }, 120_000);
});
