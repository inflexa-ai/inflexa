import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { ok } from "neverthrow";
import { z } from "zod";

import { captureMetrics, type MetricsCapture } from "../../../__tests__/setup/metrics.js";
import {
    acquireScriptSlot,
    hostWorkerSlotsForTest,
    SCRIPT_SLOT_MIB,
    SCRIPT_WORKER_ACK,
    SCRIPT_WORKER_HEAP_MIB,
    scriptWorkersForTest,
    startScriptWorker,
} from "../../../lib/host-workers.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { defineTool } from "../../define-tool.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createRunScriptTool, scriptVmLauncherForTest, type RunScriptOutput } from "../run-script.js";

/** The source of the harness, for the imports of a driver. */
const SRC = join(import.meta.dir, "../../..");
const ENTRY = join(SRC, "tools/script/codemode-worker.ts");
const WASM = join(SRC, "../node_modules/quickjs-wasi/quickjs.wasm");
/** The entry file of a package of the harness, for the import of a driver that lives in another directory. */
const NEVERTHROW = Bun.resolveSync("neverthrow", SRC);
const ZOD = Bun.resolveSync("zod", SRC);

const MiB = 1024 * 1024;
const VM_MEMORY = 256 * MiB;
const node = Bun.which("node");
const built = mkdtempSync(join(tmpdir(), "script-worker-built-"));
afterAll(() => rmSync(built, { recursive: true, force: true }));

const pubmed = defineTool({
    id: "pubmed",
    description: "Search PubMed.",
    inputSchema: z.object({ query: z.string() }),
    view: "none",
    describeCall: "none",
    execute: ({ query }) => Promise.resolve(ok({ query })),
});

/** The output of a script through the tool. */
async function run(code: string, tools: Parameters<typeof createRunScriptTool>[0] = [pubmed]): Promise<RunScriptOutput> {
    return (await createRunScriptTool(tools).execute({ code }, makeToolContext().ctx))._unsafeUnwrap();
}

/** Wait until `ready` holds, for at most 10 seconds. */
async function untilReady(ready: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !ready(); i++) await sleep(20);
    expect(ready()).toBe(true);
}

/** A message of a script worker, as far as a test reads it. */
const MessageSchema = z.looseObject({ type: z.string() });
const CrashSchema = z.looseObject({ type: z.literal("crash"), message: z.string() });
const DoneSchema = z.looseObject({ type: z.literal("done"), ok: z.boolean(), value: z.string().optional() });
const typeOf = (message: unknown): string | undefined => MessageSchema.safeParse(message).data?.type;

/** The start data of a VM with no wasm bytes: the child loads the module from the package beside the entry. */
function startData(code: string): Record<string, unknown> {
    return { code, tools: [], globals: [], memoryLimitBytes: VM_MEMORY, store: {} };
}

/** A script worker that this test drives as its host, with each message that it sent and its end. */
function startWorker(): { child: ChildProcess; messages: unknown[]; ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }> } {
    const child = startScriptWorker();
    const messages: unknown[] = [];
    child.on("message", (message: unknown) => messages.push(message));
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    return { child, messages, ended };
}

/** Whether the process `pid` runs. */
function isAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    return Bun.spawnSync({ cmd: ["ps", "-p", String(pid)] }).exitCode === 0;
}

/**
 * Build `driverSource` with the worker entry for Node into its own directory, and put a copy of the QuickJS wasm
 * beside them. The driver reaches the entry as `./codemode-worker.js` and the wasm as `./quickjs.wasm`.
 */
async function buildForNode(name: string, driverSource: string): Promise<string> {
    const driver = join(built, `${name}.ts`);
    await Bun.write(driver, driverSource);
    const build = await Bun.build({
        entrypoints: [driver, ENTRY],
        outdir: join(built, name),
        target: "node",
        format: "esm",
        naming: "[name].js",
    });
    expect(build.success).toBe(true);
    copyFileSync(WASM, join(built, name, "quickjs.wasm"));
    return join(built, name, `${name}.js`);
}

/** One JSON line that a driver printed. */
type Line = Record<string, unknown>;

/** Start a Node host from `file`, and give each JSON line that it printed. The host ends with the code 0. */
function runNode(file: string, start: { readonly env?: Record<string, string>; readonly argv?: readonly string[] } = {}): Line[] {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env["NODE_OPTIONS"];
    delete env["NODE_V8_COVERAGE"];
    const host = Bun.spawnSync({
        cmd: [node ?? "node", ...(start.argv ?? []), file],
        env: { ...env, ...start.env },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
    });
    expect(host.exitCode, host.stderr.toString()).toBe(0);
    return host.stdout
        .toString()
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => parseJsonAs(line, z.record(z.string(), z.json())));
}

/** The imports that each driver shares. */
function driverImports(): string {
    return `import { createRunScriptTool, scriptVmLauncherForTest } from ${JSON.stringify(join(SRC, "tools/script/run-script.ts"))};
import { hostWorkerSlotsForTest, scriptWorkersForTest } from ${JSON.stringify(join(SRC, "lib/host-workers.ts"))};
import { defineTool } from ${JSON.stringify(join(SRC, "tools/define-tool.ts"))};
import { makeToolContext } from ${JSON.stringify(join(SRC, "tools/__fixtures__/tool-context.ts"))};
import { ok } from ${JSON.stringify(NEVERTHROW)};
import { z } from ${JSON.stringify(ZOD)};
const MiB = 1024 * 1024;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const out = (value: unknown) => console.log(JSON.stringify(value));
const runtime = { workerUrl: new URL("./codemode-worker.js", import.meta.url), wasmPath: new URL("./quickjs.wasm", import.meta.url).pathname };
const pubmed = defineTool({ id: "pubmed", description: "Search PubMed.", inputSchema: z.object({ query: z.string() }), view: "none", describeCall: "none", execute: ({ query }) => Promise.resolve(ok({ query })) });
`;
}

/**
 * A host under a heap flag. It drives the launcher with a 100 MiB message (event-synchronized through the VM) and a
 * 150 MiB message past the V8 cap, verifies a subsequent script, inspects child env and flags (including
 * `NODE_V8_COVERAGE`), verifies relative `workerUrl` resolution and lazy `wasmPath` retry, and measures RSS under a
 * 62 MiB UTF-16 result and under 4 concurrent 62 MiB UTF-16 results.
 */
function hostDriverSource(): string {
    return `${driverImports()}
import { execFileSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

const rssOf = (pid: number): number => {
    try {
        const raw = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
        const kb = Number(raw);
        return Number.isFinite(kb) && kb > 0 ? kb / 1024 : 0;
    } catch {
        return 0;
    }
};

out({ hostHeapLimitMib: getHeapStatistics().heap_size_limit / MiB, nodeOptions: process.env.NODE_OPTIONS ?? null, execArgv: process.execArgv });

// Rule 3: event-driven 100 MiB under-limit delivery followed by 150 MiB V8 cap abort.
const failures: unknown[] = [];
const calls: Array<{ id: number; args: unknown }> = [];
const waiters: Array<() => void> = [];
const notify = () => { for (const wake of waiters.splice(0)) wake(); };
const waitFor = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 30_000;
    while (!predicate() && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 50);
            waiters.push(() => { clearTimeout(timer); resolve(); });
        });
    }
};
const CallMessageSchema = z.object({ type: z.literal("call"), id: z.number(), args: z.string().optional() });
const CallArgsSchema = z.object({ len: z.number() });
const channel = await scriptVmLauncherForTest(runtime)(
    {
        code: "let len = 0; try { await tools.echo({}); } catch (e) { len = e.message.length; } await tools.echo({ len }); return len;",
        tools: [{ name: "echo", jsName: "echo", description: "" }],
        globals: [],
        memoryLimitBytes: 256 * MiB,
        store: {},
    },
    {
        message: (message: unknown) => {
            const parsed = CallMessageSchema.safeParse(message);
            if (!parsed.success) return;
            calls.push({ id: parsed.data.id, args: parsed.data.args === undefined ? undefined : JSON.parse(parsed.data.args) });
            notify();
        },
        failure: (error) => { failures.push(error); notify(); },
    },
);
await waitFor(() => calls.length >= 1);
const firstCall = calls[0];
if (firstCall === undefined) throw new Error("expected first call from VM");
channel.post({ type: "result", id: firstCall.id, ok: false, payload: "\\u0100".repeat(50 * MiB) });
await waitFor(() => calls.length >= 2 || failures.length > 0);
const secondCall = calls[1];
const parsedArgs = CallArgsSchema.safeParse(secondCall?.args);
out({
    failuresUnderTheLimit: [...failures],
    slots: hostWorkerSlotsForTest().script,
    deliveredLength: parsedArgs.success ? parsedArgs.data.len : null,
});
if (secondCall === undefined) throw new Error("expected second call from VM");
channel.post({ type: "result", id: secondCall.id, ok: false, payload: "\\u0100".repeat(75 * MiB) });
await waitFor(() => failures.length > 0 && hostWorkerSlotsForTest().script.inUse === 0);
out({ failuresPastTheLimit: [...failures], slotsAfter: hostWorkerSlotsForTest().script });
await channel.stop();

const next = await createRunScriptTool([pubmed], runtime).execute({ code: 'const r = await tools.pubmed({ query: "q" }); return r.query;' }, makeToolContext().ctx);
out({ next: next.isOk() ? next.value : next.error });

// Rules 1 and 2: child env isolation (including NODE_V8_COVERAGE and NODE_OPTIONS) and explicit V8 flags.
process.env.HOST_WORKERS_TEST_SECRET = "a-key-of-the-host";
process.env.NODE_V8_COVERAGE = "/tmp/host-workers-test-cov";
let inspected: { command: string; rssAtRestMib: number } | undefined;
let open!: () => void;
const gate = new Promise<void>((resolve) => { open = resolve; });
const gateTool = defineTool({ id: "open_gate", description: "Waits for the host.", inputSchema: z.object({}), view: "none", describeCall: "none", execute: () => {
    const worker = scriptWorkersForTest()[0] ?? -1;
    inspected = { command: execFileSync("ps", ["eww", "-o", "command=", "-p", String(worker)]).toString(), rssAtRestMib: rssOf(worker) };
    return gate.then(() => ok({ open: true }));
} });
const waiting = createRunScriptTool([gateTool], runtime).execute({ code: "await tools.open_gate({}); return 1;" }, makeToolContext().ctx);
for (let i = 0; i < 500 && inspected === undefined; i++) await sleep(20);
open();
const opened = await waiting;
const { command, rssAtRestMib } = inspected ?? { command: "", rssAtRestMib: 0 };
out({
    hasSecret: command.includes("HOST_WORKERS_TEST_SECRET"),
    hasNodeOptions: command.includes("NODE_OPTIONS"),
    hasV8Coverage: command.includes("NODE_V8_COVERAGE"),
    hasOldSpaceFlag: command.includes(${JSON.stringify(`--max-old-space-size=${String(SCRIPT_WORKER_HEAP_MIB)}`)}),
    hasSemiSpaceFlag: command.includes("--max-semi-space-size=8"),
    hasHostFlag: command.includes("--max-old-space-size=3072"),
    rssAtRestMib,
    opened: opened.isOk() ? opened.value.ok : false,
});

// Rule 12: relative workerUrl path resolves cleanly even when fork changes cwd.
const relWorker = relative(process.cwd(), fileURLToPath(runtime.workerUrl));
const fromRelative = await createRunScriptTool([pubmed], { workerUrl: relWorker, wasmPath: runtime.wasmPath }).execute(
    { code: 'return (await tools.pubmed({ query: "rel" })).query;' },
    makeToolContext().ctx,
);
out({ fromRelative: fromRelative.isOk() ? { ok: fromRelative.value.ok, value: fromRelative.value.value } : fromRelative.error });

// Rule 5: missing wasmPath names the path and the same tool recovers once the file appears.
const deferredWasm = join(fileURLToPath(new URL(".", import.meta.url)), "deferred-quickjs.wasm");
rmSync(deferredWasm, { force: true });
const retryTool = createRunScriptTool([pubmed], { workerUrl: runtime.workerUrl, wasmPath: deferredWasm });
const firstTry = await retryTool.execute({ code: "return 1;" }, makeToolContext().ctx);
copyFileSync(runtime.wasmPath, deferredWasm);
const secondTry = await retryTool.execute({ code: 'return (await tools.pubmed({ query: "retry" })).query;' }, makeToolContext().ctx);
rmSync(deferredWasm, { force: true });
out({
    missingWasmPath: deferredWasm,
    firstTry: firstTry.isOk() ? { ok: firstTry.value.ok, error: firstTry.value.error } : firstTry.error,
    secondTry: secondTry.isOk() ? { ok: secondTry.value.ok, value: secondTry.value.value } : secondTry.error,
});

// Rules 11 and 13: RSS under a 62 MiB UTF-16 nested result + 160 MiB VM heap, and under 4 concurrent 62 MiB UTF-16 results.
const samplePeak = async <T>(body: () => Promise<T>): Promise<{ result: T; peakRssMib: number }> => {
    let peakRssMib = 0;
    let polling = true;
    const poll = (async () => {
        while (polling) {
            for (const pid of scriptWorkersForTest()) peakRssMib = Math.max(peakRssMib, rssOf(pid));
            await sleep(10);
        }
    })();
    try {
        const result = await body();
        return { result, peakRssMib };
    } finally {
        polling = false;
        await poll;
    }
};

const bigSingle = defineTool({
    id: "big",
    description: "Gives a 62 MiB UTF-16 string.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: () => Promise.resolve(ok({ text: "\\u0100".repeat(31 * MiB) })),
});
const single = await samplePeak(() =>
    createRunScriptTool([bigSingle], runtime).execute(
        { code: 'const held = [(await tools.big({})).text]; for (let i = 0; i < 4; i++) held.push("x".repeat(40 * 1024 * 1024)); return held.length;' },
        makeToolContext().ctx,
    ),
);

let barrierCount = 0;
let releaseBarrier!: () => void;
const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
const bigConcurrent = defineTool({
    id: "big",
    description: "Gives a 62 MiB UTF-16 string after all 4 parallel calls arrive.",
    inputSchema: z.object({}),
    concurrent: true,
    view: "none",
    describeCall: "none",
    execute: async () => {
        barrierCount += 1;
        if (barrierCount === 4) releaseBarrier();
        await barrier;
        return ok({ text: "\\u0100".repeat(31 * MiB) });
    },
});
const concurrent = await samplePeak(() =>
    createRunScriptTool([bigConcurrent], runtime).execute(
        { code: "return await Promise.all([1, 2, 3, 4].map(() => tools.big({}).then((r) => r.text.length)));" },
        makeToolContext().ctx,
    ),
);

out({
    single: single.result.isOk() ? { ok: single.result.value.ok, value: single.result.value.value, error: single.result.value.error } : single.result.error,
    singlePeakRssMib: single.peakRssMib,
    concurrent: concurrent.result.isOk()
        ? { ok: concurrent.result.value.ok, value: concurrent.result.value.value, error: concurrent.result.value.error }
        : concurrent.result.error,
    concurrentPeakRssMib: concurrent.peakRssMib,
});
`;
}

describe.skipIf(node === null)("the script worker under a Node host with a heap flag", () => {
    let file: string;
    const runs = new Map<string, Line[]>();
    beforeAll(async () => {
        file = await buildForNode("node-host", hostDriverSource());
        runs.set("in NODE_OPTIONS", runNode(file, { env: { NODE_OPTIONS: "--max-old-space-size=3072" } }));
        runs.set("on the command line", runNode(file, { argv: ["--max-old-space-size=3072"] }));
    }, 180_000);

    for (const how of ["in NODE_OPTIONS", "on the command line"] as const) {
        test(`a message under the V8 limit passes, one past it ends the worker, its slot is free, and the next script runs, with the flag ${how}`, () => {
            const lines = runs.get(how) ?? [];
            const [boot, under, past, next] = lines;
            const printed = JSON.stringify(lines);

            expect(boot?.["hostHeapLimitMib"], printed).toBeGreaterThan(3000);
            expect(under?.["failuresUnderTheLimit"], printed).toEqual([]);
            expect(under?.["slots"], printed).toEqual({ width: 3, inUse: 1, waiting: 0 });
            expect(under?.["deliveredLength"], printed).toBe(50 * MiB);
            expect(past?.["failuresPastTheLimit"], printed).toHaveLength(1);
            expect(JSON.stringify(past?.["failuresPastTheLimit"]), printed).toContain("signal SIGABRT");
            expect(past?.["slotsAfter"], printed).toEqual({ width: 3, inUse: 0, waiting: 0 });
            expect(next?.["next"], printed).toMatchObject({ ok: true, value: "q" });
        });

        test(`the worker holds no variable of the host, keeps its own flags, resolves relative paths, recovers from missing wasm, and bounds RSS, with the flag ${how}`, () => {
            const lines = runs.get(how) ?? [];
            const [, , , , worker, fromRelative, retry, loaded] = lines;
            const printed = JSON.stringify([worker, fromRelative, retry, loaded]);

            expect(worker, printed).toMatchObject({
                hasSecret: false,
                hasNodeOptions: false,
                hasV8Coverage: false,
                hasOldSpaceFlag: true,
                hasSemiSpaceFlag: true,
                hasHostFlag: false,
                opened: true,
            });
            expect(Number(worker?.["rssAtRestMib"]), printed).toBeGreaterThan(0);
            expect(Number(worker?.["rssAtRestMib"]), printed).toBeLessThan(SCRIPT_SLOT_MIB);

            expect(fromRelative, printed).toMatchObject({ fromRelative: { ok: true, value: "rel" } });

            expect(retry?.["firstTry"], printed).toMatchObject({ ok: false });
            expect(JSON.stringify(retry?.["firstTry"]), printed).toContain(z.string().parse(retry?.["missingWasmPath"]));
            expect(retry?.["secondTry"], printed).toMatchObject({ ok: true, value: "retry" });

            expect(loaded?.["single"], printed).toMatchObject({ ok: true, value: 5 });
            expect(Number(loaded?.["singlePeakRssMib"]), printed).toBeGreaterThan(0);
            // A single 62 MiB UTF-16 nested result plus 160 MiB in the VM stays within the slot budget plus the one-message margin.
            expect(Number(loaded?.["singlePeakRssMib"]), printed).toBeLessThan(SCRIPT_SLOT_MIB + 256);

            expect(loaded?.["concurrent"], printed).toMatchObject({ ok: true, value: [31 * MiB, 31 * MiB, 31 * MiB, 31 * MiB] });
            expect(Number(loaded?.["concurrentPeakRssMib"]), printed).toBeGreaterThan(0);
            expect(Number(loaded?.["concurrentPeakRssMib"]), printed).toBeLessThan(1100);
        });
    }
});

describe("the script worker of a script", () => {
    let capture: MetricsCapture;
    beforeEach(() => {
        capture = captureMetrics();
    });
    afterEach(async () => {
        await capture.dispose();
    });

    test("a script past the heap of its VM fails as memory, its slot is free, and the next script gives its result", async () => {
        const failed = await run('const blocks = []; for (;;) blocks.push("x".repeat(16 * 1024 * 1024));');

        expect(failed.ok).toBe(false);
        expect(failed.error?.startsWith("script: ")).toBe(true);
        expect(failed.error).toContain("out of memory");
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
        const sums = await capture.sums("cortex.harness.script.runs");
        expect(sums.map(([attributes, value]) => [attributes["failure"], value])).toEqual([["memory", 1]]);
        expect(await run("return 6 * 7;")).toMatchObject({ ok: true, value: 42 });
    }, 60_000);

    test("a cancel of a script that runs frees its slot, and the next script gives its result", async () => {
        let announced!: () => void;
        const started = new Promise<void>((resolve) => {
            announced = resolve;
        });
        const announce = defineTool({
            id: "announce",
            description: "Tells the host that the script runs.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => {
                announced();
                return Promise.resolve(ok({}));
            },
        });
        const controller = new AbortController();
        const ctx = { ...makeToolContext().ctx, signal: controller.signal };

        const running = createRunScriptTool([announce])
            .execute({ code: "await tools.announce({}); for (;;) {}" }, ctx)
            .then(
                () => undefined,
                (error: unknown) => error,
            );
        await started;
        expect(hostWorkerSlotsForTest().script.inUse).toBe(1);
        controller.abort();

        const rejected = await running;
        expect(rejected).toBeInstanceOf(DOMException);
        expect(rejected instanceof DOMException ? rejected.name : "").toBe("AbortError");
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(await run("return 6 * 7;")).toMatchObject({ ok: true, value: 42 });
    }, 60_000);

    test("a cancel while waiting for a script slot leaves the queue without starting a worker", async () => {
        const held = await Promise.all(Array.from({ length: hostWorkerSlotsForTest().script.width }, () => acquireScriptSlot()));
        try {
            const controller = new AbortController();
            const ctx = { ...makeToolContext().ctx, signal: controller.signal };
            const waiting = createRunScriptTool([pubmed])
                .execute({ code: "return 1;" }, ctx)
                .then(
                    () => undefined,
                    (error: unknown) => error,
                );
            await untilReady(() => hostWorkerSlotsForTest().script.waiting === 1);
            controller.abort();

            const rejected = await waiting;
            expect(rejected).toBeInstanceOf(DOMException);
            expect(rejected instanceof DOMException ? rejected.name : "").toBe("AbortError");
            expect(hostWorkerSlotsForTest().script.waiting).toBe(0);
            expect(scriptWorkersForTest()).toEqual([]);
        } finally {
            for (const free of held) free();
        }
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
    }, 60_000);

    test("a failed worker start frees its slot, leaks no worker entry, formats the failure cleanly, and lets the next script run", async () => {
        const result = (
            await createRunScriptTool([], { workerUrl: "/no/such/dir/codemode-worker.js" }).execute({ code: "return 1;" }, makeToolContext().ctx)
        )._unsafeUnwrap();

        expect(result.ok).toBe(false);
        expect(result.error?.startsWith("sandbox: ")).toBe(true);
        expect(result.error).not.toContain("signal undefined");
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
        expect(scriptWorkersForTest()).toEqual([]);
        expect(await run("return 6 * 7;")).toMatchObject({ ok: true, value: 42 });
    }, 60_000);

    test("corrupt wasm through createRunScriptTool reports CompileError before close and frees the slot", async () => {
        const corrupt = join(built, "corrupt-quickjs.wasm");
        writeFileSync(corrupt, new Uint8Array([0, 1, 2, 3]));
        const result = (await createRunScriptTool([], { wasmPath: corrupt }).execute({ code: "return 1;" }, makeToolContext().ctx))._unsafeUnwrap();

        expect(result.ok).toBe(false);
        expect(result.error).toContain("CompileError");
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
    }, 60_000);

    test("posting to a stopped channel does nothing and leaves the script slot free", async () => {
        const channel = await scriptVmLauncherForTest({})(
            { code: "return 1;", tools: [], globals: [], memoryLimitBytes: VM_MEMORY, store: {} },
            { message: () => undefined, failure: () => undefined },
        );
        await channel.stop();
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);

        expect(() => channel.post({ type: "result", id: 1, ok: true, payload: "1" })).not.toThrow();
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
    }, 60_000);
});

describe("the role script of the worker entry", () => {
    test("ends with the code 0 when the host closes its channel while the VM runs", async () => {
        const { child, messages, ended } = startWorker();
        try {
            child.send(startData('console.log("up"); for (;;) {}'));

            await untilReady(() => messages.length > 0);
            child.disconnect();

            expect(await ended).toEqual({ code: 0, signal: null });
        } finally {
            child.kill("SIGKILL");
        }
    }, 60_000);

    test("ends with the code 0 when the host closes its channel before the start", async () => {
        const { child, ended } = startWorker();
        try {
            child.disconnect();

            expect(await ended).toEqual({ code: 0, signal: null });
        } finally {
            child.kill("SIGKILL");
        }
    }, 60_000);

    test("ends when the kernel ends its host, while the VM runs", async () => {
        const hostFile = join(built, "dying-host.ts");
        await Bun.write(
            hostFile,
            `import { startScriptWorker } from ${JSON.stringify(join(SRC, "lib/host-workers.ts"))};
const child = startScriptWorker();
child.send({ code: 'console.log("up"); for (;;) {}', tools: [], globals: [], memoryLimitBytes: ${String(VM_MEMORY)}, store: {} });
child.on("message", () => console.log(String(child.pid)));
setInterval(() => {}, 1000);
`,
        );
        const host = Bun.spawn({ cmd: [process.execPath, hostFile], stdout: "pipe", stderr: "pipe" });
        let worker = 0;
        try {
            const printed = await host.stdout.getReader().read();
            worker = Number(new TextDecoder().decode(printed.value).trim());
            expect(worker).toBeGreaterThan(0);
            await sleep(300);
            expect(isAlive(worker)).toBe(true);

            host.kill("SIGKILL");
            await host.exited;
            for (let i = 0; i < 100 && isAlive(worker); i++) await sleep(20);

            expect(isAlive(worker)).toBe(false);
        } finally {
            host.kill("SIGKILL");
            await host.exited;
            if (Number.isInteger(worker) && worker > 0 && isAlive(worker)) process.kill(worker, "SIGKILL");
        }
    }, 60_000);

    test("a start whose module does not compile gives a crash that names the cause, and ends with a code other than 0", async () => {
        const { child, messages, ended } = startWorker();
        try {
            child.send({ ...startData("return 1;"), wasm: new Uint8Array([0, 1, 2, 3]) });

            expect(await ended).toMatchObject({ code: 1, signal: null });
            const crash = CrashSchema.safeParse(messages[0]).data?.message ?? "";
            expect(crash).toContain("did not start: ");
            expect(crash).toContain("CompileError");
            expect(messages).toHaveLength(1);
        } finally {
            child.kill("SIGKILL");
        }
    }, 60_000);

    test("a malformed start message gives a crash that names the cause, and ends with code 1", async () => {
        const { child, messages, ended } = startWorker();
        try {
            child.send({ invalid: true });

            expect(await ended).toMatchObject({ code: 1, signal: null });
            const crash = CrashSchema.safeParse(messages[0]).data?.message ?? "";
            expect(crash).toContain("did not start: ");
            expect(messages).toHaveLength(1);
        } finally {
            child.kill("SIGKILL");
        }
    }, 60_000);

    test("a message of the host that comes before the thread runs loses nothing, and the script gets the answer", async () => {
        const { child, messages, ended } = startWorker();
        try {
            // Send the real answer (id: 1) immediately after start without waiting for `call`, so dropping early messages hangs this test.
            child.send({ ...startData("return (await tools.echo({})).a;"), tools: [{ name: "echo", jsName: "echo", description: "" }] });
            child.send({ type: "result", id: 1, ok: true, payload: '{"a":1}' });

            await untilReady(() => messages.some((message) => typeOf(message) === "done"));
            await untilReady(() => messages.some((message) => typeOf(message) === SCRIPT_WORKER_ACK));
            const done = messages.find((message) => typeOf(message) === "done");
            expect(DoneSchema.safeParse(done).data).toMatchObject({ type: "done", ok: true, value: "1" });
        } finally {
            child.kill("SIGKILL");
            await ended;
        }
    }, 60_000);

    test("multiple early results are relayed one at a time and acknowledged individually", async () => {
        const { child, messages, ended } = startWorker();
        try {
            child.send({
                ...startData("const [x, y] = await Promise.all([tools.echo({}), tools.echo({})]); return x.a + y.a;"),
                tools: [{ name: "echo", jsName: "echo", description: "" }],
            });
            child.send({ type: "result", id: 1, ok: true, payload: '{"a":20}' });
            child.send({ type: "result", id: 2, ok: true, payload: '{"a":22}' });

            await untilReady(() => messages.some((message) => typeOf(message) === "done"));
            await untilReady(() => messages.filter((message) => typeOf(message) === SCRIPT_WORKER_ACK).length >= 2);
            const done = messages.find((message) => typeOf(message) === "done");
            expect(DoneSchema.safeParse(done).data).toMatchObject({ type: "done", ok: true, value: "42" });
        } finally {
            child.kill("SIGKILL");
            await ended;
        }
    }, 60_000);
});

describe("a Bun executable", () => {
    test("a script runs from a copy of the embedded entry and from the embedded wasm", async () => {
        const driver = join(built, "bun-driver.ts");
        await Bun.write(
            driver,
            `import wasmPath from ${JSON.stringify(WASM)} with { type: "file" };
import { createRunScriptTool } from ${JSON.stringify(join(SRC, "tools/script/run-script.ts"))};
import { defineTool } from ${JSON.stringify(join(SRC, "tools/define-tool.ts"))};
import { makeToolContext } from ${JSON.stringify(join(SRC, "tools/__fixtures__/tool-context.ts"))};
import { ok } from ${JSON.stringify(NEVERTHROW)};
import { z } from ${JSON.stringify(ZOD)};
const pubmed = defineTool({ id: "pubmed", description: "Search PubMed.", inputSchema: z.object({ query: z.string() }), view: "none", describeCall: "none", execute: ({ query }) => Promise.resolve(ok({ query })) });
const runtime = { workerUrl: ${JSON.stringify(`/$bunfs/root/${relative("/", ENTRY).slice(0, -".ts".length)}.js`)}, wasmPath };
const result = await createRunScriptTool([pubmed], runtime).execute({ code: 'return (await tools.pubmed({ query: "q" })).query;' }, makeToolContext().ctx);
console.log(JSON.stringify(result.isOk() ? { value: result.value.value } : { error: result.error }));
`,
        );
        const outfile = join(built, "host");
        const build = await Bun.build({ entrypoints: [driver, ENTRY], root: "/", compile: { outfile } });
        expect(build.success).toBe(true);

        const host = Bun.spawnSync({ cmd: [outfile], timeout: 60_000 });

        expect(host.exitCode, host.stderr.toString()).toBe(0);
        expect(parseJsonAs(host.stdout.toString(), z.record(z.string(), z.json()))).toEqual({ value: "q" });
    }, 120_000);
});
