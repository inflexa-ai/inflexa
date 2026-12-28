import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createGzip } from "node:zlib";

import { z } from "zod";

import {
    acquireScriptSlot,
    configureHostWorkers,
    DECODE_ANSWER_LIMIT_BYTES,
    DECODE_SLOT_MIB,
    DEFAULT_HOST_WORKER_MEMORY_MIB,
    DRAWING_SLOT_MIB,
    hostWorkerBudget,
    hostWorkerSlotsForTest,
    idleDecodeWorkersForTest,
    ownBuffer,
    packAnswer,
    runHostTask,
    SCRIPT_SLOT_MIB,
    unpackAnswer,
    withDecodeSlot,
} from "../host-workers.js";
import { TABLE_CELL_BUDGET, TABLE_READ_CAP_BYTES } from "../../tools/script/file-tools.js";
import type { DecodeTask, HostTask } from "../../workspace/decode-tasks.js";
import { parseJsonAs } from "../parse-json.js";
import { buildInflatingPdf, buildPdf, deflatedRepeat } from "./pdf-fixture.js";

const DECODE_WORKER_SLOTS = hostWorkerBudget(DEFAULT_HOST_WORKER_MEMORY_MIB).decodeSlots;
const SCRIPT_WORKER_SLOTS = hostWorkerBudget(DEFAULT_HOST_WORKER_MEMORY_MIB).scriptSlots;

/** A table of 20,000,000 rows of one int32 column, 66 KiB on disk. Its rows decode to gigabytes. */
const MANY_ROWS_PARQUET = new URL("./__fixtures__/twenty-million-rows.parquet", import.meta.url);

/** The memory that a bomb asks for: more than twice the memory of a decode slot. */
const PAST_THE_SLOT = 1024 * 1024 * 1024;

function csvBuffer(text: string): ArrayBuffer {
    return new TextEncoder().encode(text).buffer;
}

function tableTask(bytes: ArrayBuffer): DecodeTask {
    return { kind: "table", bytes, path: "t.csv", format: "csv", options: { cellBudget: 1_000_000, numericText: true } };
}

function manyRowsTask(): DecodeTask {
    return {
        kind: "table",
        bytes: ownBuffer(readFileSync(MANY_ROWS_PARQUET)),
        path: "m.parquet",
        format: "parquet",
        options: { cellBudget: Infinity, numericText: false },
    };
}

/** The environment of the process `pid`, as `ps` prints it after the command. */
function environmentOf(pid: number): string {
    return execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)]).toString();
}

/** The options of a `read_table` read: its cell budget, numbers read from text, and a cut at the budget. */
const READ_TABLE_OPTIONS = { cellBudget: TABLE_CELL_BUDGET, numericText: true, cutAtBudget: true } as const;

/** The source of a CSV at the cap of `read_table`: 5 columns of 60-character names, 100,000 rows of 30-character cells. */
const LEGAL_TABLE_SOURCE = `const names = [0, 1, 2, 3, 4].map((i) => \`column_\${i}_\`.padEnd(60, "n"));
const rows = Array.from({ length: 100_000 }, (_, r) => names.map((_, c) => \`v\${r}_\${c}\`.padEnd(30, "x")).join(","));
const table = new TextEncoder().encode(names.join(",") + "\\n" + rows.join("\\n") + "\\n").buffer;`;

const LEGAL_FIRST_ROW = Object.fromEntries([0, 1, 2, 3, 4].map((c) => [`column_${String(c)}_`.padEnd(60, "n"), `v0_${String(c)}`.padEnd(30, "x")]));

/** The CSV of {@link LEGAL_TABLE_SOURCE}, made in the test process. */
function legalTableAtTheCap(): ArrayBuffer {
    const names = [0, 1, 2, 3, 4].map((i) => `column_${String(i)}_`.padEnd(60, "n"));
    const rows = Array.from({ length: 100_000 }, (_, r) => names.map((_, c) => `v${String(r)}_${String(c)}`.padEnd(30, "x")).join(","));
    return new TextEncoder().encode(`${names.join(",")}\n${rows.join("\n")}\n`).buffer;
}

/** Whether the process `pid` runs. */
function isAlive(pid: number): boolean {
    return Bun.spawnSync({ cmd: ["ps", "-p", String(pid)] }).exitCode === 0;
}

describe("the heavy workers", () => {
    test("a decode task runs in a decode worker, and gives its answer", async () => {
        const result = await runHostTask({
            kind: "table",
            bytes: csvBuffer("gene,padj,id\nTP53,0.001,007\nFLT3,0.2,12\nKRAS,0.3,5\n"),
            path: "t.csv",
            format: "csv",
            options: { columns: ["gene", "padj"], offset: 1, limit: 1, cellBudget: 10, numericText: true },
        });

        expect(result._unsafeUnwrap()).toEqual({ kind: "rows", columns: ["gene", "padj"], rows: [{ gene: "FLT3", padj: 0.2 }], totalRows: 3, cut: false });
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

    test("a decode worker that does not start is crashed, and its slot is free", async () => {
        configureHostWorkers({ entry: new URL("./no-such-worker.js", import.meta.url) });
        try {
            const result = await runHostTask(tableTask(csvBuffer("a\n1\n")));

            expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "crashed" });
            expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
        } finally {
            configureHostWorkers({});
        }
    });

    test("a decode past its deadline ends its decode worker as timed_out, and its slot is free", async () => {
        const result = await runHostTask(tableTask(csvBuffer(`a,b\n${"1,2\n".repeat(50_000)}`)), { deadlineMs: 1 });

        expect(result._unsafeUnwrapErr()).toEqual({ kind: "timed_out" });
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
        expect((await runHostTask(tableTask(csvBuffer("a\n1\n"))))._unsafeUnwrap()).toMatchObject({ kind: "rows" });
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
        const smallest = { decodeSlots: 1, scriptSlots: 1, memoryMib: DRAWING_SLOT_MIB + SCRIPT_SLOT_MIB };
        expect(hostWorkerBudget(1392)).toEqual(smallest);
        expect(hostWorkerBudget(4000)).toEqual({ decodeSlots: 2, scriptSlots: 4, memoryMib: DECODE_SLOT_MIB + DRAWING_SLOT_MIB + 4 * SCRIPT_SLOT_MIB });
        expect(hostWorkerBudget(100)).toEqual(smallest);
    });

    test("the host sizes the slots of the process, and the default comes back", () => {
        try {
            expect(configureHostWorkers({ memoryMib: 800 })).toEqual({ decodeSlots: 1, scriptSlots: 1, memoryMib: DRAWING_SLOT_MIB + SCRIPT_SLOT_MIB });
            expect(hostWorkerSlotsForTest()).toEqual({ decode: { width: 1, inUse: 0, waiting: 0 }, script: { width: 1, inUse: 0, waiting: 0 } });
        } finally {
            configureHostWorkers({});
        }
        expect(hostWorkerSlotsForTest().decode.width).toBe(DECODE_WORKER_SLOTS);
        expect(hostWorkerSlotsForTest().script.width).toBe(SCRIPT_WORKER_SLOTS);
    });
});

describe("the memory limit of a decode worker", () => {
    test("a table decode past the memory limit fails as out_of_memory, and the next decode gives its rows", async () => {
        const failed = await runHostTask(manyRowsTask());
        const next = await runHostTask(tableTask(csvBuffer("a\n1\n")));

        expect(failed._unsafeUnwrapErr()).toEqual({ kind: "out_of_memory" });
        expect(next._unsafeUnwrap()).toEqual({ kind: "rows", columns: ["a"], rows: [{ a: 1 }], totalRows: 1, cut: false });
    }, 60_000);

    test("a PDF decode past the memory limit fails as out_of_memory", async () => {
        const bytes = ownBuffer(await buildInflatingPdf(PAST_THE_SLOT));

        const failed = await runHostTask({ kind: "pdf-text", bytes, path: "p.pdf", first: 1, last: 1 });

        expect(failed._unsafeUnwrapErr()).toEqual({ kind: "out_of_memory" });
    }, 60_000);

    test("a gzip start past the memory limit fails as out_of_memory, from typed arrays alone", async () => {
        const start = ownBuffer(await deflatedRepeat(createGzip({ level: 9 }), Buffer.alloc(1024 * 1024), PAST_THE_SLOT));

        const failed = await runHostTask({ kind: "gzip-starts", starts: [start], cap: 2 * PAST_THE_SLOT });

        expect(failed._unsafeUnwrapErr()).toEqual({ kind: "out_of_memory" });
    }, 60_000);

    test("a decode gets the memory of a decode slot, and not the memory of a drawing", async () => {
        // The decoder holds a multiple of its answer: this one peaks between the two limits, on Linux and on macOS.
        const size = 140 * 1024 * 1024;
        const start = ownBuffer(await deflatedRepeat(createGzip({ level: 9 }), Buffer.alloc(1024 * 1024), size));

        const failed = await runHostTask({ kind: "gzip-starts", starts: [start], cap: size });

        expect(failed._unsafeUnwrapErr()).toEqual({ kind: "out_of_memory" });
    }, 60_000);
});

describe("the answer of a decode worker", () => {
    test("an answer past the limit of the channel fails as answer_too_large, and the host never holds it", async () => {
        const size = DECODE_ANSWER_LIMIT_BYTES + 8 * 1024 * 1024;
        const start = ownBuffer(await deflatedRepeat(createGzip({ level: 9 }), Buffer.alloc(1024 * 1024), size));

        const failed = await runHostTask({ kind: "gzip-starts", starts: [start], cap: size });

        expect(failed._unsafeUnwrapErr()).toEqual({ kind: "answer_too_large" });
    }, 60_000);
});

describe("the host reads a reply as untrusted", () => {
    test("a table answer past the budget of its task is no answer", () => {
        const task: HostTask = { kind: "table", bytes: new ArrayBuffer(0), path: "t.csv", format: "csv", options: { cellBudget: 2, numericText: true } };
        const packed = packAnswer({ kind: "rows", columns: ["a"], rows: [{ a: 1 }, { a: 2 }, { a: 3 }], totalRows: 3, cut: false });

        expect(unpackAnswer(task, packed)).toBeUndefined();
        expect(unpackAnswer({ ...task, options: { cellBudget: 3, numericText: true } }, packed)).toEqual({
            kind: "rows",
            columns: ["a"],
            rows: [{ a: 1 }, { a: 2 }, { a: 3 }],
            totalRows: 3,
            cut: false,
        });
    });
});

describe("the host reads a reply as untrusted, more cases", () => {
    const tableOf = (cellBudget: number): HostTask => ({
        kind: "table",
        bytes: new ArrayBuffer(0),
        path: "t.json",
        format: "json",
        options: { cellBudget, numericText: true },
    });

    test("a table answer of rows with no column counts each row as a cell", () => {
        const packed = packAnswer({ kind: "rows", columns: [], rows: [{}, {}, {}], totalRows: 3, cut: false });

        expect(unpackAnswer(tableOf(2), packed)).toBeUndefined();
    });

    test("a table answer whose list of rows has an empty place is no answer", () => {
        const cells: unknown[] = [["1"]];
        cells.length = 2;

        expect(unpackAnswer(tableOf(10), { kind: "rows", columns: ["a"], cells, totalRows: 2, cut: false })).toBeUndefined();
    });

    test("a table answer that is not packed is no answer", () => {
        expect(unpackAnswer(tableOf(10), { kind: "rows", columns: ["a"], rows: [{ a: 1 }], totalRows: 1, cut: false })).toBeUndefined();
    });

    test("a column with the name of an inherited member reads as a column", async () => {
        const table = csvBuffer("constructor,__proto__,toString\n,1,\n2,,x\n");

        const read = await runHostTask({ kind: "table", bytes: table, path: "t.csv", format: "csv", options: { cellBudget: 100, numericText: true } });

        const rows = read._unsafeUnwrap();
        expect(rows.kind).toBe("rows");
        if (rows.kind !== "rows") return;
        expect(rows.rows.map((row) => Object.getPrototypeOf(row) === Object.prototype)).toEqual([true, true]);
        expect(rows.rows[1]).toMatchObject({ constructor: 2, toString: "x" });
        expect(Object.hasOwn(rows.rows[0] ?? {}, "__proto__") && rows.rows[0]?.["__proto__"]).toBe(1);
    });

    test("a worker memory that is no positive finite number is refused at boot", () => {
        expect(() => configureHostWorkers({ memoryMib: Number.NaN })).toThrow("hostWorkerMemoryMib");
        expect(() => configureHostWorkers({ memoryMib: Number.POSITIVE_INFINITY })).toThrow("hostWorkerMemoryMib");
        expect(() => configureHostWorkers({ memoryMib: 4 * 1024 ** 3 })).toThrow("hostWorkerMemoryMib");
        expect(() => configureHostWorkers({ memoryMib: 0 })).toThrow("hostWorkerMemoryMib");
        expect(() => configureHostWorkers({ memoryMib: 0.5 })).toThrow("hostWorkerMemoryMib");
        expect(hostWorkerSlotsForTest().decode.width).toBe(DECODE_WORKER_SLOTS);
    });
});

describe("a JSON table of many small rows", () => {
    test("a page of a 16 MiB JSON array of one-key rows gives its rows", async () => {
        const table = new TextEncoder().encode(`[${Array.from({ length: 2_000_000 }, () => '{"a":1}').join(",")}]`).buffer;
        expect(table.byteLength).toBeLessThanOrEqual(TABLE_READ_CAP_BYTES);

        const read = await runHostTask({ kind: "table", bytes: table, path: "t.json", format: "json", options: { ...READ_TABLE_OPTIONS, limit: 100 } });

        const rows = read._unsafeUnwrap();
        expect(rows.kind === "rows" && { rows: rows.rows.length, totalRows: rows.totalRows }).toEqual({ rows: 100, totalRows: 2_000_000 });
    }, 60_000);
});

describe("a legal table answer at the read_table cap", () => {
    test("gives its rows, because the answer sends each column name one time", async () => {
        const table = legalTableAtTheCap();
        expect(table.byteLength).toBeLessThanOrEqual(TABLE_READ_CAP_BYTES);

        const read = await runHostTask({ kind: "table", bytes: table, path: "de.csv", format: "csv", options: READ_TABLE_OPTIONS });

        const rows = read._unsafeUnwrap();
        expect(rows.kind === "rows" && { rows: rows.rows.length, first: rows.rows[0], cut: rows.cut }).toEqual({
            rows: 100_000,
            first: LEGAL_FIRST_ROW,
            cut: false,
        });
    }, 60_000);
});

describe("a decode worker ends with its host", () => {
    test("the memory thread ends a process whose main thread blocks, when the kernel ends its host", async () => {
        const entry = join(import.meta.dir, "../../tools/script/codemode-worker.ts");
        const blocked = join(built, "blocked-worker.ts");
        const hostFile = join(built, "dying-host.ts");
        // The process of a decode worker whose decode never yields: the memory thread of the entry, then a busy loop.
        await Bun.write(
            blocked,
            `import { Worker } from "node:worker_threads";
const thread = new Worker(${JSON.stringify(entry)}, { workerData: { role: "memory-thread", memoryLimitMib: 4000, host: process.ppid } });
thread.once("message", () => { for (;;) {} });
`,
        );
        await Bun.write(
            hostFile,
            `import { fork } from "node:child_process";
const worker = fork(${JSON.stringify(blocked)}, [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
console.log(String(worker.pid));
setInterval(() => {}, 1000);
`,
        );
        const host = Bun.spawn({ cmd: [process.execPath, hostFile], stdout: "pipe" });
        const printed = await host.stdout.getReader().read();
        const worker = Number(new TextDecoder().decode(printed.value).trim());
        try {
            // The worker blocks once its memory thread samples; give it the time to start.
            await Bun.sleep(500);
            expect(isAlive(worker)).toBe(true);

            host.kill("SIGKILL");
            await host.exited;
            let alive = true;
            for (let i = 0; i < 50 && alive; i++) {
                await Bun.sleep(20);
                alive = isAlive(worker);
            }

            expect(alive).toBe(false);
        } finally {
            if (isAlive(worker)) process.kill(worker, "SIGKILL");
        }
    }, 60_000);
});

describe("the reuse of a decode worker", () => {
    test("two small reads run in one decode worker, and a read after a failed decode runs in a new one", async () => {
        configureHostWorkers({ memoryMib: 800 });
        try {
            (await runHostTask(tableTask(csvBuffer("a\n1\n"))))._unsafeUnwrap();
            const first = idleDecodeWorkersForTest();
            (await runHostTask(tableTask(csvBuffer("a\n2\n"))))._unsafeUnwrap();
            const second = idleDecodeWorkersForTest();
            expect((await runHostTask(manyRowsTask()))._unsafeUnwrapErr()).toEqual({ kind: "out_of_memory" });
            const afterFailure = idleDecodeWorkersForTest();
            (await runHostTask(tableTask(csvBuffer("a\n3\n"))))._unsafeUnwrap();
            const third = idleDecodeWorkersForTest();

            expect(first).toHaveLength(1);
            expect(second).toEqual(first);
            expect(afterFailure).toEqual([]);
            expect(third).toHaveLength(1);
            expect(third).not.toEqual(first);
        } finally {
            configureHostWorkers({});
        }
    }, 60_000);

    test("a read that fits a new decode worker fits after large reads too, because a worker that grew does not serve again", async () => {
        configureHostWorkers({ memoryMib: 800 });
        try {
            const large = `a,b,c,d\n${"aaaaaaaa,bbbbbbbb,cccccccc,dddddddd\n".repeat(100_000)}`;
            const kinds: string[] = [];
            for (let i = 0; i < 4; i++) {
                const read = await runHostTask({
                    kind: "table",
                    bytes: csvBuffer(large),
                    path: "l.csv",
                    format: "csv",
                    options: { cellBudget: 1_000_000, numericText: false },
                });
                kinds.push(read.isOk() ? read.value.kind : read.error.kind);
            }

            expect(kinds).toEqual(["rows", "rows", "rows", "rows"]);
            expect(idleDecodeWorkersForTest()).toEqual([]);
        } finally {
            configureHostWorkers({});
        }
    }, 60_000);

    test("a task that throws ends as crashed, and the next task runs in a new decode worker", async () => {
        configureHostWorkers({ memoryMib: 800 });
        try {
            (await runHostTask(tableTask(csvBuffer("a\n1\n"))))._unsafeUnwrap();
            const before = idleDecodeWorkersForTest();
            // A task of no kind: the decode worker throws for it, as for a fault of a decoder.
            const bogus = parseJsonAs(
                '{"kind":"no-such-task"}',
                z.custom<DecodeTask>(() => true),
            );

            const failed = await runHostTask(bogus);
            (await runHostTask(tableTask(csvBuffer("a\n2\n"))))._unsafeUnwrap();

            const failure = failed._unsafeUnwrapErr();
            expect(failure.kind === "crashed" && failure.detail).toContain("unhandled decode task");
            expect(idleDecodeWorkersForTest()).toHaveLength(1);
            expect(idleDecodeWorkersForTest()).not.toEqual(before);
        } finally {
            configureHostWorkers({});
        }
    });

    test("an abort during a decode ends its decode worker as aborted", async () => {
        const failed = await runHostTask(manyRowsTask(), { signal: AbortSignal.timeout(20) });

        expect(failed._unsafeUnwrapErr()).toEqual({ kind: "aborted" });
        expect(hostWorkerSlotsForTest().decode).toEqual({ width: DECODE_WORKER_SLOTS, inUse: 0, waiting: 0 });
    }, 60_000);

    test("a decode worker holds no environment variable of the host", async () => {
        configureHostWorkers({});
        process.env.HOST_WORKERS_TEST_SECRET = "a-key-of-the-host";
        try {
            (await runHostTask(tableTask(csvBuffer("a\n1\n"))))._unsafeUnwrap();
            const environments = idleDecodeWorkersForTest().map(environmentOf);

            expect(environments).toHaveLength(1);
            for (const environment of environments) expect(environment).not.toContain("HOST_WORKERS_TEST_SECRET");
        } finally {
            delete process.env.HOST_WORKERS_TEST_SECRET;
        }
    });

    test("a decode worker reads no bunfig.toml and no .env of the directory of the host", async () => {
        const directory = mkdtempSync(join(tmpdir(), "host-workers-cwd-"));
        const marker = join(directory, "preload-ran");
        writeFileSync(join(directory, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`);
        writeFileSync(join(directory, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
        writeFileSync(join(directory, ".env"), "HOST_WORKERS_DOTENV=from-dotenv\n");
        const cwd = process.cwd();
        configureHostWorkers({});
        process.chdir(directory);
        try {
            (await runHostTask(tableTask(csvBuffer("a\n1\n"))))._unsafeUnwrap();
        } finally {
            process.chdir(cwd);
            configureHostWorkers({});
        }

        expect(existsSync(marker)).toBe(false);
        rmSync(directory, { recursive: true, force: true });
    });

    test("a decode reads a PDF in a decode worker", async () => {
        const result = await runHostTask({ kind: "pdf-text", bytes: ownBuffer(buildPdf(2)), path: "p.pdf", first: 1, last: 2 });

        expect(result._unsafeUnwrap()).toMatchObject({ kind: "text", text: { totalPages: 2 } });
    });
});

const node = Bun.which("node");
const built = mkdtempSync(join(tmpdir(), "host-workers-built-"));
afterAll(() => rmSync(built, { recursive: true, force: true }));

/** A gzip start in `built` that decompresses past the memory of a decode slot. */
async function writeGzipStart(): Promise<string> {
    const path = join(built, "start.gz");
    await Bun.write(path, await deflatedRepeat(createGzip({ level: 9 }), Buffer.alloc(1024 * 1024), PAST_THE_SLOT));
    return path;
}

/**
 * A host that decodes the many-rows table, a gzip start of `gzipStart`, and a small table, and prints the outcomes. It
 * ends with no exit call.
 */
function driverSource(entry: string, gzipStart: string): string {
    return `import { readFileSync } from "node:fs";
import { configureHostWorkers, ownBuffer, runHostTask } from ${JSON.stringify(join(import.meta.dir, "../host-workers.ts"))};
configureHostWorkers({ entry: ${entry} });
const many = ownBuffer(readFileSync(${JSON.stringify(MANY_ROWS_PARQUET.pathname)}));
const first = await runHostTask({ kind: "table", bytes: many, path: "m.parquet", format: "parquet", options: { cellBudget: Infinity, numericText: false } });
const gzip = await runHostTask({ kind: "gzip-starts", starts: [ownBuffer(readFileSync(${JSON.stringify(gzipStart)}))], cap: ${String(2 * PAST_THE_SLOT)} });
const small = new TextEncoder().encode("a\\n1\\n").buffer;
const second = await runHostTask({ kind: "table", bytes: small, path: "s.csv", format: "csv", options: { cellBudget: 10, numericText: true } });
console.log(JSON.stringify({ first: first.isErr() ? first.error : "rows", gzip: gzip.isErr() ? gzip.error : "starts", second: second.isOk() ? second.value : second.error }));
`;
}

const EXPECTED_OUTCOMES = {
    first: { kind: "out_of_memory" },
    gzip: { kind: "out_of_memory" },
    second: { kind: "rows", columns: ["a"], rows: [{ a: 1 }], totalRows: 1, cut: false },
};

describe.skipIf(node === null)("the decode workers under Node", () => {
    test("a decode past the memory limit fails as out_of_memory, the next decode runs, and the host ends with no exit call", async () => {
        const driver = join(built, "node-driver.ts");
        await Bun.write(driver, driverSource('new URL("./codemode-worker.js", import.meta.url)', await writeGzipStart()));
        const build = await Bun.build({
            entrypoints: [driver, join(import.meta.dir, "../../tools/script/codemode-worker.ts")],
            outdir: join(built, "node"),
            target: "node",
            format: "esm",
            naming: "[name].js",
        });
        expect(build.success).toBe(true);

        const host = Bun.spawnSync({ cmd: [node ?? "node", join(built, "node", "node-driver.js")], timeout: 60_000 });

        expect(host.exitCode).toBe(0);
        expect(parseJsonAs(host.stdout.toString(), z.json())).toEqual(EXPECTED_OUTCOMES);
    }, 90_000);

    test("a legal table answer at the read_table cap gives its rows, because the answer sends each column name one time", async () => {
        const driver = join(built, "node-legal.ts");
        await Bun.write(
            driver,
            `import { configureHostWorkers, runHostTask } from ${JSON.stringify(join(import.meta.dir, "../host-workers.ts"))};
configureHostWorkers({ entry: new URL("./codemode-worker.js", import.meta.url) });
${LEGAL_TABLE_SOURCE}
const read = await runHostTask({ kind: "table", bytes: table, path: "de.csv", format: "csv", options: ${JSON.stringify(READ_TABLE_OPTIONS)} });
console.log(JSON.stringify(read.isOk() && read.value.kind === "rows" ? { rows: read.value.rows.length, first: read.value.rows[0], cut: read.value.cut } : read.isErr() ? read.error : read.value.kind));
`,
        );
        const build = await Bun.build({
            entrypoints: [driver, join(import.meta.dir, "../../tools/script/codemode-worker.ts")],
            outdir: join(built, "node-legal"),
            target: "node",
            format: "esm",
            naming: "[name].js",
        });
        expect(build.success).toBe(true);

        const host = Bun.spawnSync({ cmd: [node ?? "node", join(built, "node-legal", "node-legal.js")], timeout: 60_000 });

        expect(host.exitCode).toBe(0);
        expect(parseJsonAs(host.stdout.toString(), z.json())).toEqual({ rows: 100_000, first: LEGAL_FIRST_ROW, cut: false });
    }, 90_000);
});

describe.skipIf(node === null)("the parquet footer check under Node", () => {
    /** Decode the Parquet file that `footer` makes in a decode worker under Node, then a small CSV table in the same host. */
    async function parquetThenCsv(name: string, footer: string): Promise<{ readonly exitCode: number; readonly stderr: string; readonly answers: unknown }> {
        const driver = join(built, `${name}.ts`);
        await Bun.write(
            driver,
            `import { configureHostWorkers, runHostTask } from ${JSON.stringify(join(import.meta.dir, "../host-workers.ts"))};
configureHostWorkers({ entry: new URL("./codemode-worker.js", import.meta.url) });
${footer}
const first = await runHostTask({ kind: "table", bytes: footer, path: "f.parquet", format: "parquet", options: { limit: 0, cellBudget: 1, numericText: false } });
const small = new TextEncoder().encode("a\\n1\\n").buffer;
const second = await runHostTask({ kind: "table", bytes: small, path: "s.csv", format: "csv", options: { cellBudget: 10, numericText: true } });
console.log(JSON.stringify({ first: first.isOk() ? first.value : first.error, second: second.isOk() ? second.value : second.error }));
`,
        );
        const build = await Bun.build({
            entrypoints: [driver, join(import.meta.dir, "../../tools/script/codemode-worker.ts")],
            outdir: join(built, name),
            target: "node",
            format: "esm",
            naming: "[name].js",
        });
        expect(build.success).toBe(true);
        const child = Bun.spawnSync({ cmd: [node ?? "node", join(built, name, `${name}.js`)], timeout: 60_000 });
        const stdout = child.stdout.toString();
        return { exitCode: child.exitCode, stderr: child.stderr.toString(), answers: stdout === "" ? undefined : parseJsonAs(stdout, z.json()) };
    }

    const NEXT_TASK = { kind: "rows", columns: ["a"], rows: [{ a: 1 }], totalRows: 1, cut: false };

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

    test("the largest parquet footer that the check admits fails only its decode worker, and the process runs the next task", async () => {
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

describe("the decode workers of a Bun executable", () => {
    test("a decode worker starts from a copy of the embedded entry", async () => {
        const entry = join(import.meta.dir, "../../tools/script/codemode-worker.ts");
        const driver = join(built, "bun-driver.ts");
        // A standalone executable embeds each entrypoint at its path relative to the root of the build.
        await Bun.write(driver, driverSource(JSON.stringify(`/$bunfs/root/${relative("/", entry).slice(0, -".ts".length)}.js`), await writeGzipStart()));
        const outfile = join(built, "host");
        const build = await Bun.build({ entrypoints: [driver, entry], root: "/", compile: { outfile } });
        expect(build.success).toBe(true);

        const host = Bun.spawnSync({ cmd: [outfile], timeout: 60_000 });

        expect(host.exitCode).toBe(0);
        expect(parseJsonAs(host.stdout.toString(), z.json())).toEqual(EXPECTED_OUTCOMES);
    }, 120_000);
});
