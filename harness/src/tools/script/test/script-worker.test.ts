import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
import { defineTool, readToolCallRecord, withToolCallRecord } from "../../define-tool.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createRunScriptTool, createRunScriptToolWithTimeoutForTest, SCRIPT_CALL_SLOTS, scriptVmLauncherForTest, type RunScriptOutput } from "../run-script.js";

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
    return (await createRunScriptTool(tools).execute({ description: "A script.", code }, makeToolContext().ctx))._unsafeUnwrap();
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
        child.once("close", (code, signal) => resolve({ code, signal: typeof signal === "string" ? signal : null })),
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
function runNode(
    file: string,
    start: { readonly env?: Record<string, string>; readonly argv?: readonly string[]; readonly scriptArgs?: readonly string[] } = {},
): Line[] {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env["NODE_OPTIONS"];
    delete env["NODE_V8_COVERAGE"];
    const host = Bun.spawnSync({
        cmd: [node ?? "node", ...(start.argv ?? []), file, ...(start.scriptArgs ?? [])],
        env: { ...env, ...start.env },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
    });
    expect(host.exitCode, `stderr:\n${host.stderr.toString()}\nstdout:\n${host.stdout.toString()}`).toBe(0);
    return host.stdout
        .toString()
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => parseJsonAs(line, z.record(z.string(), z.json())));
}

/** The imports that each driver shares. */
function driverImports(): string {
    return `import { createRunScriptTool, SCRIPT_CALL_SLOTS, scriptVmLauncherForTest } from ${JSON.stringify(join(SRC, "tools/script/run-script.ts"))};
import { hostWorkerSlotsForTest, scriptWorkersForTest, startScriptWorker } from ${JSON.stringify(join(SRC, "lib/host-workers.ts"))};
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
 * A Node host under a heap flag. In every mode it checks Rules 1, 2, and 3 (including an independent inner-thread V8
 * isolate cap check). When invoked with `--full`, it also runs the non-flag-dependent Node checks once: relative
 * `workerUrl`, lazy `wasmPath` retry, mid-write `EPIPE` disconnect, single 62 MiB UTF-16 RSS, and 8-call concurrent
 * 62 MiB UTF-16 backpressure + RSS.
 */
function hostDriverSource(): string {
    return `${driverImports()}
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

const driverDir = fileURLToPath(new URL(".", import.meta.url));
const runFull = process.argv.includes("--full");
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

const next = await createRunScriptTool([pubmed], runtime).execute({ description: "Runs a script", code: 'const r = await tools.pubmed({ query: "q" }); return r.query;' }, makeToolContext().ctx);
out({ next: next.isOk() ? next.value : next.error });

// Rule 3 (independent inner Worker thread isolate check under host flags): launched through production
// startScriptWorker (exercising forkWorker env and execArgv) so the inner Worker thread inherits the child's
// V8 limits, reports ~152 MiB heap_size_limit, and dies on a 150 MiB allocation.
const innerProbeFile = join(driverDir, "inner-thread-probe.mjs");
writeFileSync(
    innerProbeFile,
    [
        'import { isMainThread, parentPort, Worker } from "node:worker_threads";',
        'import { getHeapStatistics } from "node:v8";',
        'if (isMainThread) {',
        '  const w = new Worker(new URL(import.meta.url));',
        '  w.on("message", (m) => process.send?.(m));',
        '  w.on("error", (e) => process.send?.({ workerErrorCode: e && typeof e === "object" && "code" in e ? String(e.code) : String(e) }, () => process.exit(1)));',
        '} else {',
        '  const MiB = 1024 * 1024;',
        '  parentPort?.postMessage({ innerHeapLimitMib: getHeapStatistics().heap_size_limit / MiB });',
        '  const held = [];',
        '  for (let i = 0; i < 160; i++) held.push(Array.from({ length: 128 * 1024 }, () => i));',
        '  parentPort?.postMessage({ survived: held.length });',
        '}',
    ].join("\\n"),
);
const innerProbe = await new Promise<{ innerHeapLimitMib: number | null; workerErrorCode: string | null; survived: number | null; signal: string | null; code: number | null }>((resolve) => {
    let innerHeapLimitMib: number | null = null;
    let workerErrorCode: string | null = null;
    let survived: number | null = null;
    const child = startScriptWorker(innerProbeFile);
    const LimitSchema = z.object({ innerHeapLimitMib: z.number() });
    const ErrorCodeSchema = z.object({ workerErrorCode: z.string() });
    const SurvivedSchema = z.object({ survived: z.number() });
    child.on("message", (message: unknown) => {
        const limit = LimitSchema.safeParse(message);
        if (limit.success) innerHeapLimitMib = limit.data.innerHeapLimitMib;
        const errCode = ErrorCodeSchema.safeParse(message);
        if (errCode.success) workerErrorCode = errCode.data.workerErrorCode;
        const surv = SurvivedSchema.safeParse(message);
        if (surv.success) survived = surv.data.survived;
    });
    child.once("close", (code, signal) => resolve({ innerHeapLimitMib, workerErrorCode, survived, signal: typeof signal === "string" ? signal : null, code }));
});
out({ innerProbe });

// Rules 1 and 2: child env isolation (including NODE_V8_COVERAGE inside driverDir and NODE_OPTIONS) and explicit V8 flags.
process.env.HOST_WORKERS_TEST_SECRET = "a-key-of-the-host";
process.env.NODE_V8_COVERAGE = join(driverDir, "v8-cov");
let inspected: { command: string; rssAtRestMib: number } | undefined;
const gateTool = defineTool({
    id: "open_gate",
    description: "Inspects the live script worker.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: () => {
        const worker = scriptWorkersForTest()[0] ?? -1;
        inspected = { command: execFileSync("ps", ["eww", "-o", "command=", "-p", String(worker)]).toString(), rssAtRestMib: rssOf(worker) };
        return Promise.resolve(ok({ open: true }));
    },
});
const opened = await createRunScriptTool([gateTool], runtime).execute({ description: "Runs a script", code: "await tools.open_gate({}); return 1;" }, makeToolContext().ctx);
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

if (runFull) {
    // Rule 12: relative workerUrl path resolves cleanly even when fork changes cwd.
    const relWorker = relative(process.cwd(), fileURLToPath(runtime.workerUrl));
    const fromRelative = await createRunScriptTool([pubmed], { workerUrl: relWorker, wasmPath: runtime.wasmPath }).execute(
        { code: 'return (await tools.pubmed({ query: "rel" })).query;' },
        makeToolContext().ctx,
    );
    out({ fromRelative: fromRelative.isOk() ? { ok: fromRelative.value.ok, value: fromRelative.value.value } : fromRelative.error });

    // Rule 5: missing wasmPath names the path and the same tool recovers once the file appears.
    const deferredWasm = join(driverDir, "deferred-quickjs.wasm");
    rmSync(deferredWasm, { force: true });
    const retryTool = createRunScriptTool([pubmed], { workerUrl: runtime.workerUrl, wasmPath: deferredWasm });
    const firstTry = await retryTool.execute({ description: "Runs a script", code: "return 1;" }, makeToolContext().ctx);
    copyFileSync(runtime.wasmPath, deferredWasm);
    const secondTry = await retryTool.execute({ description: "Runs a script", code: 'return (await tools.pubmed({ query: "retry" })).query;' }, makeToolContext().ctx);
    rmSync(deferredWasm, { force: true });
    out({
        missingWasmPath: deferredWasm,
        firstTry: firstTry.isOk() ? { ok: firstTry.value.ok, error: firstTry.value.error } : firstTry.error,
        secondTry: secondTry.isOk() ? { ok: secondTry.value.ok, value: secondTry.value.value } : secondTry.error,
    });

    // Rule 9: disconnecting under Node exits with code 0, and closing the parent fd mid-write causes no unhandled EPIPE.
    const epipeExit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        const child = startScriptWorker(runtime.workerUrl);
        let disconnected = false;
        child.on("message", () => {
            if (disconnected) return;
            disconnected = true;
            child.disconnect();
        });
        // Node 24 does not emit "close" after explicit child.disconnect() when all stdio handles are "ignore".
        child.once("exit", (code, signal) => resolve({ code, signal: typeof signal === "string" ? signal : null }));
        child.send({
            code: 'console.log("up"); for (;;) {}',
            tools: [],
            globals: [],
            memoryLimitBytes: 256 * MiB,
            store: {},
            wasm: readFileSync(runtime.wasmPath),
        });
    });
    const epipeStderr = join(driverDir, "epipe-stderr.txt");
    const epipeHost = join(driverDir, "epipe-host.mjs");
    writeFileSync(
        epipeHost,
        [
            'import { fork } from "node:child_process";',
            'import { closeSync, openSync, readFileSync } from "node:fs";',
            'const [workerFile, wasmFile, stderrFile] = process.argv.slice(2);',
            'const errFd = openSync(stderrFile, "w");',
            'const child = fork(workerFile, ["script"], { execArgv: ["--max-old-space-size=128", "--max-semi-space-size=8"], serialization: "advanced", stdio: ["ignore", "ignore", errFd, "ipc"] });',
            'closeSync(errFd);',
            'child.once("message", () => { console.log(String(child.pid)); process.exit(0); });',
            'const burst = "const chunk = String.fromCharCode(120).repeat(256 * 1024); for (let i = 0; i < 40; i++) console.log(chunk); for (;;) {}";',
            'child.send({ code: burst, tools: [], globals: [], memoryLimitBytes: 256 * 1024 * 1024, store: {}, wasm: readFileSync(wasmFile) });',
        ].join("\\n"),
    );
    const epipePid = Number(execFileSync(process.execPath, [epipeHost, fileURLToPath(runtime.workerUrl), runtime.wasmPath, epipeStderr]).toString().trim());
    const epipeDeadline = Date.now() + 10_000;
    while (rssOf(epipePid) > 0 && Date.now() < epipeDeadline) await sleep(20);
    const epipeAlive = rssOf(epipePid) > 0;
    const epipeErr = readFileSync(epipeStderr, "utf8");
    out({ epipeExit, epipeAlive, epipeErr });

    // Rules 11 and 13: RSS under a single 62 MiB UTF-16 nested result + 160 MiB VM heap, and under 8 concurrent
    // 62 MiB UTF-16 calls proving per-script callSlots backpressure bounds active calls <= SCRIPT_CALL_SLOTS.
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

    let active = 0;
    let maxActive = 0;
    let startedCount = 0;
    let releaseFirstBatch!: () => void;
    const firstBatch = new Promise<void>((resolve) => { releaseFirstBatch = resolve; });
    const bigConcurrent = defineTool({
        id: "big",
        description: "Gives a 62 MiB UTF-16 string while tracking simultaneous active calls.",
        inputSchema: z.object({}),
        concurrent: true,
        view: "none",
        describeCall: "none",
        execute: async () => {
            active += 1;
            startedCount += 1;
            maxActive = Math.max(maxActive, active);
            try {
                if (startedCount <= SCRIPT_CALL_SLOTS) {
                    if (startedCount === SCRIPT_CALL_SLOTS) releaseFirstBatch();
                    await firstBatch;
                }
                return ok({ text: "\\u0100".repeat(31 * MiB) });
            } finally {
                active -= 1;
            }
        },
    });
    const concurrent = await samplePeak(() =>
        createRunScriptTool([bigConcurrent], runtime).execute(
            { code: "return await Promise.all(Array.from({ length: 8 }, () => tools.big({}).then((r) => r.text.length)));" },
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
        maxActive,
        callSlotLimit: SCRIPT_CALL_SLOTS,
    });
}
`;
}

describe.skipIf(node === null)("the script worker under a Node host with a heap flag", () => {
    let file: string;
    const runs = new Map<string, Line[]>();
    beforeAll(async () => {
        file = await buildForNode("node-host", hostDriverSource());
        runs.set("in NODE_OPTIONS", runNode(file, { env: { NODE_OPTIONS: "--max-old-space-size=3072" }, scriptArgs: ["--full"] }));
        runs.set("on the command line", runNode(file, { argv: ["--max-old-space-size=3072"] }));
    }, 180_000);

    for (const how of ["in NODE_OPTIONS", "on the command line"] as const) {
        test(`a message under the V8 limit passes, one past it ends the worker, its slot is free, and the next script runs, with the flag ${how}`, () => {
            const lines = runs.get(how) ?? [];
            const [boot, under, past, next, inner] = lines;
            const printed = JSON.stringify(lines);

            expect(boot?.["hostHeapLimitMib"], printed).toBeGreaterThan(3000);
            expect(under?.["failuresUnderTheLimit"], printed).toEqual([]);
            expect(under?.["slots"], printed).toEqual({ width: 3, inUse: 1, waiting: 0 });
            expect(under?.["deliveredLength"], printed).toBe(50 * MiB);
            expect(past?.["failuresPastTheLimit"], printed).toHaveLength(1);
            expect(JSON.stringify(past?.["failuresPastTheLimit"]), printed).toContain("signal SIGABRT");
            expect(past?.["slotsAfter"], printed).toEqual({ width: 3, inUse: 0, waiting: 0 });
            expect(next?.["next"], printed).toMatchObject({ ok: true, value: "q" });

            const InnerProbeSchema = z.object({
                innerHeapLimitMib: z.number(),
                workerErrorCode: z.string().nullable(),
                survived: z.number().nullable(),
                signal: z.string().nullable(),
                code: z.number().nullable(),
            });
            const parsedInner = InnerProbeSchema.parse(inner?.["innerProbe"]);
            expect(parsedInner.innerHeapLimitMib, printed).toBeGreaterThan(100);
            expect(parsedInner.innerHeapLimitMib, printed).toBeLessThan(200);
            expect(parsedInner.survived, printed).toBeNull();
            expect(parsedInner.workerErrorCode === "ERR_WORKER_OUT_OF_MEMORY" || parsedInner.signal === "SIGABRT", printed).toBe(true);
        });

        test(`the worker holds no variable of the host and keeps its own flags, with the flag ${how}`, () => {
            const lines = runs.get(how) ?? [];
            const [, , , , , worker] = lines;
            const printed = JSON.stringify(worker);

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
        });
    }

    test("resolves relative paths, recovers from missing wasm, survives mid-write EPIPE disconnect, and bounds concurrent backpressure and RSS", () => {
        const lines = runs.get("in NODE_OPTIONS") ?? [];
        const [, , , , , , fromRelative, retry, epipe, loaded] = lines;
        const printed = JSON.stringify([fromRelative, retry, epipe, loaded]);

        expect(fromRelative, printed).toMatchObject({ fromRelative: { ok: true, value: "rel" } });

        expect(retry?.["firstTry"], printed).toMatchObject({ ok: false });
        expect(JSON.stringify(retry?.["firstTry"]), printed).toContain(z.string().parse(retry?.["missingWasmPath"]));
        expect(retry?.["secondTry"], printed).toMatchObject({ ok: true, value: "retry" });

        expect(epipe, printed).toEqual({ epipeExit: { code: 0, signal: null }, epipeAlive: false, epipeErr: "" });

        expect(loaded?.["single"], printed).toMatchObject({ ok: true, value: 5 });
        expect(Number(loaded?.["singlePeakRssMib"]), printed).toBeGreaterThan(0);
        // A single 62 MiB UTF-16 nested result plus 160 MiB in the VM stays within the slot budget plus the one-message margin.
        expect(Number(loaded?.["singlePeakRssMib"]), printed).toBeLessThan(SCRIPT_SLOT_MIB + 256);

        expect(loaded?.["concurrent"], printed).toMatchObject({
            ok: true,
            value: Array.from({ length: 8 }, () => 31 * MiB),
        });
        expect(Number(loaded?.["maxActive"]), printed).toBeGreaterThanOrEqual(2);
        expect(Number(loaded?.["maxActive"]), printed).toBeLessThanOrEqual(SCRIPT_CALL_SLOTS);
        expect(Number(loaded?.["concurrentPeakRssMib"]), printed).toBeGreaterThan(0);
        expect(Number(loaded?.["concurrentPeakRssMib"]), printed).toBeLessThan(1150);
    });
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
            .execute({ description: "A script.", code: "await tools.announce({}); for (;;) {}" }, ctx)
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
                .execute({ description: "A script.", code: "return 1;" }, ctx)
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

    test("a timeout while waiting for a script slot leaves the queue and spawns no ghost worker when a slot frees", async () => {
        const held = await Promise.all(Array.from({ length: hostWorkerSlotsForTest().script.width }, () => acquireScriptSlot()));
        try {
            const result = (
                await createRunScriptToolWithTimeoutForTest([pubmed], 80).execute({ description: "A script.", code: "return 1;" }, makeToolContext().ctx)
            )._unsafeUnwrap();

            expect(result.ok).toBe(false);
            expect(result.error?.startsWith("timeout: ")).toBe(true);
            expect(hostWorkerSlotsForTest().script.waiting).toBe(0);
            expect(scriptWorkersForTest()).toEqual([]);
        } finally {
            for (const free of held) free();
        }
        await Promise.resolve();
        await Promise.resolve();
        expect(scriptWorkersForTest()).toEqual([]);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
    }, 60_000);

    test("a synchronous startScriptWorker throw fails cleanly, leaks no temp dir, and frees its script slot", async () => {
        const workerDirs = (): string[] => readdirSync(tmpdir()).filter((entry) => entry.startsWith("harness-worker-"));
        const before = new Set(workerDirs());
        // Missing embedded path throws synchronously inside copyOfEmbeddedEntry (readFileSync) before mkdtempSync and fork.
        const result = (
            await createRunScriptTool([], { workerUrl: "/$bunfs/no-such-worker.js" }).execute(
                { description: "A script.", code: "return 1;" },
                makeToolContext().ctx,
            )
        )._unsafeUnwrap();

        expect(result.ok).toBe(false);
        expect(result.error).toContain("Failed to start the script worker");
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
        expect(scriptWorkersForTest()).toEqual([]);
        expect(workerDirs().filter((entry) => !before.has(entry))).toEqual([]);
    }, 60_000);

    test("a failed worker start frees its slot, leaks no worker entry, formats the failure cleanly, and lets the next script run", async () => {
        const result = (
            await createRunScriptTool([], { workerUrl: "/no/such/dir/codemode-worker.js" }).execute(
                { description: "A script.", code: "return 1;" },
                makeToolContext().ctx,
            )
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
        const result = (
            await createRunScriptTool([], { wasmPath: corrupt }).execute({ description: "A script.", code: "return 1;" }, makeToolContext().ctx)
        )._unsafeUnwrap();

        expect(result.ok).toBe(false);
        expect(result.error).toContain("CompileError");
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
    }, 60_000);

    test("posting to a stopped channel does nothing, emits no failure, and leaves the script slot free", async () => {
        const failures: unknown[] = [];
        const channel = await scriptVmLauncherForTest({})(
            { code: "return 1;", tools: [], globals: [], memoryLimitBytes: VM_MEMORY, store: {} },
            { message: () => undefined, failure: (error) => failures.push(error) },
        );
        await channel.stop();
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);

        expect(() => channel.post({ type: "result", id: 1, ok: true, payload: "1" })).not.toThrow();
        await sleep(50);
        expect(failures).toEqual([]);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
    }, 60_000);

    test("posting an uncloneable message emits a sandbox failure and frees the script slot", async () => {
        const failures: Array<{ kind: string; message: string }> = [];
        const channel = await scriptVmLauncherForTest({})(
            { code: "for (;;) {}", tools: [], globals: [], memoryLimitBytes: VM_MEMORY, store: {} },
            { message: () => undefined, failure: (error) => failures.push(error) },
        );
        try {
            // An enumerable function property is rejected synchronously by the structured-clone IPC serializer.
            const uncloneable: Parameters<typeof channel.post>[0] = { type: "result", id: 1, ok: true, payload: "1" };
            Object.defineProperty(uncloneable, "fn", { value: () => undefined, enumerable: true });
            channel.post(uncloneable);
            await untilReady(() => failures.length > 0 && hostWorkerSlotsForTest().script.inUse === 0);
            expect(failures[0]?.kind).toBe("sandbox");
            expect(failures[0]?.message).toContain("The script worker took no message");
            expect(scriptWorkersForTest()).toEqual([]);
        } finally {
            await channel.stop();
        }
    }, 60_000);

    test("exceeding the launcher pending reply ceiling fails the sandbox and frees its slot", async () => {
        const failures: Array<{ kind: string; message: string }> = [];
        const channel = await scriptVmLauncherForTest({})(
            { code: "for (;;) {}", tools: [], globals: [], memoryLimitBytes: VM_MEMORY, store: {} },
            { message: () => undefined, failure: (error) => failures.push(error) },
            { maxPendingReplies: 2 },
        );
        try {
            // First post is in-flight; next two reach the exact queued limit (2) with no failure; fourth trips maxPendingReplies.
            channel.post({ type: "result", id: 1, ok: true, payload: "1" });
            channel.post({ type: "result", id: 2, ok: true, payload: "2" });
            channel.post({ type: "result", id: 3, ok: true, payload: "3" });
            expect(failures).toEqual([]);
            channel.post({ type: "result", id: 4, ok: true, payload: "4" });

            await untilReady(() => failures.length > 0 && hostWorkerSlotsForTest().script.inUse === 0);
            expect(failures[0]?.kind).toBe("sandbox");
            expect(failures[0]?.message).toContain("pending replies");
            expect(scriptWorkersForTest()).toEqual([]);
        } finally {
            await channel.stop();
        }
    }, 60_000);

    test("exceeding the launcher pending reply character ceiling fails the sandbox and frees its slot", async () => {
        const failures: Array<{ kind: string; message: string }> = [];
        const channel = await scriptVmLauncherForTest({})(
            { code: "for (;;) {}", tools: [], globals: [], memoryLimitBytes: VM_MEMORY, store: {} },
            { message: () => undefined, failure: (error) => failures.push(error) },
            { maxPendingReplyChars: 16 },
        );
        try {
            // First post is in-flight; second queued payload hits exact limit (16 chars) with no failure; third (+1 char) trips the ceiling.
            channel.post({ type: "result", id: 1, ok: true, payload: "1" });
            channel.post({ type: "result", id: 2, ok: true, payload: "x".repeat(16) });
            expect(failures).toEqual([]);
            channel.post({ type: "result", id: 3, ok: true, payload: "x" });

            await untilReady(() => failures.length > 0 && hostWorkerSlotsForTest().script.inUse === 0);
            expect(failures[0]?.kind).toBe("sandbox");
            expect(failures[0]?.message).toContain("pending replies");
            expect(scriptWorkersForTest()).toEqual([]);
        } finally {
            await channel.stop();
        }
    }, 60_000);

    test("a running script past its deadline fails as timeout, frees its slot, and lets the next script run", async () => {
        let announced = false;
        const announce = defineTool({
            id: "announce",
            description: "Confirms the VM started executing before the deadline.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => {
                announced = true;
                return Promise.resolve(ok({}));
            },
        });
        const result = (
            await createRunScriptToolWithTimeoutForTest([announce], 1000).execute(
                { description: "A script.", code: "await tools.announce({}); for (;;) {}" },
                makeToolContext().ctx,
            )
        )._unsafeUnwrap();

        expect(announced).toBe(true);
        expect(result.ok).toBe(false);
        expect(result.error?.startsWith("timeout: ")).toBe(true);
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
        expect(await run("return 6 * 7;")).toMatchObject({ ok: true, value: 42 });
    }, 60_000);

    test("a run_script call waits for a held script slot and completes once a slot frees", async () => {
        const held = await Promise.all(Array.from({ length: hostWorkerSlotsForTest().script.width }, () => acquireScriptSlot()));
        try {
            const pending = createRunScriptTool([pubmed]).execute({ description: "A script.", code: "return 6 * 7;" }, makeToolContext().ctx);
            await untilReady(() => hostWorkerSlotsForTest().script.waiting === 1);

            held.pop()?.();
            const result = (await pending)._unsafeUnwrap();
            expect(result).toMatchObject({ ok: true, value: 42 });
        } finally {
            for (const free of held) free();
        }
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(hostWorkerSlotsForTest().script).toMatchObject({ inUse: 0, waiting: 0 });
    }, 60_000);

    test("many parallel describe() calls succeed through callSlots without tripping the reply ceiling", async () => {
        const manyTools = Array.from({ length: 12 }, (_, index) =>
            defineTool({
                id: `tool_${String(index)}`,
                description: `Tool ${String(index)}.`,
                inputSchema: z.object({ value: z.string() }),
                view: "none",
                describeCall: "none",
                execute: ({ value }) => Promise.resolve(ok({ value })),
            }),
        );

        const result = (
            await createRunScriptTool(manyTools).execute(
                { description: "A script.", code: "return (await Promise.all(ALL_TOOLS.map((t) => describe(t.name)))).length;" },
                makeToolContext().ctx,
            )
        )._unsafeUnwrap();

        expect(result).toMatchObject({ ok: true, value: 12 });
    }, 60_000);

    test("blocked serial tools do not starve concurrent tools, keep invocation ID order, release ctx.callLock while waiting for callSlots, and skip aborted queued calls", async () => {
        const { ctx } = makeToolContext();
        let releaseSerial!: () => void;
        const serialGate = new Promise<void>((resolve) => {
            releaseSerial = resolve;
        });
        let serialStarts = 0;
        let concurrentRan = false;
        let serialId = "";
        let concurrentId = "";
        const serialTool = defineTool({
            id: "serial_op",
            description: "Blocks behind the serial lock.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: async (_args, toolCtx) => {
                serialStarts += 1;
                serialId = toolCtx.invocationId;
                await serialGate;
                return ok({ ok: true });
            },
        });
        const fastConcurrent = defineTool({
            id: "fast_lookup",
            description: "Runs concurrently without waiting for serial_op.",
            inputSchema: z.object({}),
            concurrent: true,
            view: "none",
            describeCall: "none",
            execute: (_args, toolCtx) => {
                concurrentRan = true;
                concurrentId = toolCtx.invocationId;
                return Promise.resolve(ok({ fast: true }));
            },
        });

        let timedOutCalls: readonly { readonly tool: string; readonly ok: boolean }[] = [];
        try {
            const result = (
                await createRunScriptToolWithTimeoutForTest([serialTool, fastConcurrent], 1000).execute(
                    {
                        description: "A script.",
                        code: "const s = [1, 2, 3, 4].map(() => tools.serial_op({})); const c = await tools.fast_lookup({}); text(String(c.fast)); await Promise.all(s);",
                    },
                    ctx,
                )
            )._unsafeUnwrap();

            expect(result.ok).toBe(false);
            expect(result.error?.startsWith("timeout: ")).toBe(true);
            expect(concurrentRan).toBe(true);
            expect(result.output).toBe("true");
            expect(serialStarts).toBe(1);
            // The 4 serial calls were issued first (ids :1..:4), so fast_lookup gets :5 even though it runs while :2..:4 wait.
            expect(serialId).toBe("test-tool-call:1");
            expect(concurrentId).toBe("test-tool-call:5");
            expect(result.calls).toEqual([
                { tool: "serial_op", ok: false },
                { tool: "fast_lookup", ok: true },
            ]);
            timedOutCalls = result.calls;
        } finally {
            releaseSerial();
        }
        await ctx.callLock.run(() => Promise.resolve());
        // None of the 3 queued serial calls started after the lock released post-timeout, and returned calls stayed immutable.
        expect(serialStarts).toBe(1);
        expect(timedOutCalls).toEqual([
            { tool: "serial_op", ok: false },
            { tool: "fast_lookup", ok: true },
        ]);

        // Verify a serial call waiting for callSlots does not hold shared ctx.callLock.
        let releaseHolders!: () => void;
        const holdersGate = new Promise<void>((resolve) => {
            releaseHolders = resolve;
        });
        let holdersActive = 0;
        let holdersReleased = false;
        let serialRan = false;
        let serialRanBeforeRelease = false;
        const holdConcurrent = defineTool({
            id: "hold_slot",
            description: "Holds a concurrent call slot.",
            inputSchema: z.object({}),
            concurrent: true,
            view: "none",
            describeCall: "none",
            execute: async () => {
                holdersActive += 1;
                await holdersGate;
                return ok({});
            },
        });
        const waitingSerial = defineTool({
            id: "wait_serial",
            description: "Waits for a call slot before running under ctx.callLock.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => {
                serialRan = true;
                if (!holdersReleased) serialRanBeforeRelease = true;
                return Promise.resolve(ok({ done: true }));
            },
        });
        const { ctx: lockCtx } = makeToolContext();
        const scriptPromise = createRunScriptTool([holdConcurrent, waitingSerial]).execute(
            {
                description: "A script.",
                code: `const h = Array.from({ length: ${String(SCRIPT_CALL_SLOTS)} }, () => tools.hold_slot({})); const w = tools.wait_serial({}); await Promise.all([...h, w]); return true;`,
            },
            lockCtx,
        );
        try {
            await untilReady(() => holdersActive === SCRIPT_CALL_SLOTS);
            await new Promise<void>((resolve) => setImmediate(resolve));
            const unrelated = await Promise.race([lockCtx.callLock.run(() => Promise.resolve("free")), sleep(5000).then(() => "blocked")]);
            expect(unrelated).toBe("free");
            expect(serialRan).toBe(false);
        } finally {
            holdersReleased = true;
            releaseHolders();
        }
        expect((await scriptPromise)._unsafeUnwrap()).toMatchObject({ ok: true, value: true });
        expect(serialRan).toBe(true);
        expect(serialRanBeforeRelease).toBe(false);
    }, 60_000);

    test("parallel nested calls preserve call order in outcome.calls and folded provenance records even when completing out of order", async () => {
        const gates = new Map<number, () => void>();
        const promises = new Map<number, Promise<void>>();
        for (const id of [1, 2, 3]) {
            promises.set(
                id,
                new Promise<void>((resolve) => {
                    gates.set(id, resolve);
                }),
            );
        }
        const entered: number[] = [];
        const folded: number[] = [];
        const RecordSchema = z.object({ id: z.number() });
        const orderedLookup = defineTool({
            id: "ordered_lookup",
            description: "Completes in controlled order.",
            inputSchema: z.object({ id: z.number().int() }),
            concurrent: true,
            view: "none",
            describeCall: "none",
            foldCallRecord: (record) => {
                const parsed = RecordSchema.safeParse(record);
                if (parsed.success) folded.push(parsed.data.id);
            },
            execute: async ({ id }) => {
                entered.push(id);
                await promises.get(id);
                return ok(withToolCallRecord({ id, note: `call-${String(id)}` }, { id }));
            },
        });

        const runTool = createRunScriptTool([orderedLookup]);
        const scriptPromise = runTool.execute(
            { description: "A script.", code: "return await Promise.all([1, 2, 3].map((id) => tools.ordered_lookup({ id })));" },
            makeToolContext().ctx,
        );
        await untilReady(() => entered.length === 3);
        // Complete strictly out of order: 3, then 1, then 2.
        gates.get(3)?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
        gates.get(1)?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
        gates.get(2)?.();

        const result = (await scriptPromise)._unsafeUnwrap();
        expect(result.ok).toBe(true);
        expect(result.calls).toEqual([
            { tool: "ordered_lookup", ok: true, note: "call-1" },
            { tool: "ordered_lookup", ok: true, note: "call-2" },
            { tool: "ordered_lookup", ok: true, note: "call-3" },
        ]);
        runTool.foldCallRecord?.(readToolCallRecord(result), { model: "test-model" }, makeToolContext().ctx.session, "test-tool-call");
        expect(folded).toEqual([1, 2, 3]);
    }, 60_000);

    test("a serial call blocked behind an external ctx.callLock holder across timeout finalizes before the final activity frame and never mutates results after release", async () => {
        const { ctx, emitted } = makeToolContext();
        let releaseExternal!: () => void;
        const externalGate = new Promise<void>((resolve) => {
            releaseExternal = resolve;
        });
        let externalHeld = false;
        const externalHolder = ctx.callLock.run(async () => {
            externalHeld = true;
            await externalGate;
        });
        await untilReady(() => externalHeld);

        let serialExecuted = false;
        const serialTool = defineTool({
            id: "serial_op",
            description: "Needs ctx.callLock.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => {
                serialExecuted = true;
                return Promise.resolve(ok({ ok: true }));
            },
        });

        const FrameSchema = z.looseObject({ type: z.string(), name: z.string().optional(), outcome: z.string().optional(), transient: z.boolean().optional() });
        let result: RunScriptOutput;
        let framesAfterReturn = 0;
        let callsAfterReturn: readonly { readonly tool: string; readonly ok: boolean }[] = [];
        try {
            result = (
                await createRunScriptToolWithTimeoutForTest([serialTool], 1000).execute({ description: "A script.", code: "await tools.serial_op({});" }, ctx)
            )._unsafeUnwrap();

            expect(result.ok).toBe(false);
            expect(result.error?.startsWith("timeout: ")).toBe(true);
            expect(serialExecuted).toBe(false);
            expect(result.calls).toEqual([{ tool: "serial_op", ok: false }]);

            const parsed = emitted.map((event) => FrameSchema.safeParse(event).data);
            const startIndex = parsed.findIndex((frame) => frame?.type === "tool-started" && frame.name === "serial_op");
            const finishIndex = parsed.findIndex((frame) => frame?.type === "tool-finished" && frame.name === "serial_op" && frame.outcome === "error");
            const finalActivityIndex = parsed.findIndex((frame) => frame?.type === "data-subagent-activity" && frame.transient !== true);
            expect(startIndex).toBeGreaterThanOrEqual(0);
            expect(finishIndex).toBeGreaterThan(startIndex);
            expect(finalActivityIndex).toBeGreaterThan(finishIndex);

            framesAfterReturn = emitted.length;
            callsAfterReturn = [...result.calls];
        } finally {
            releaseExternal();
            await externalHolder;
        }
        await ctx.callLock.run(() => Promise.resolve());
        expect(serialExecuted).toBe(false);
        expect(result.calls).toEqual(callsAfterReturn);
        expect(emitted).toHaveLength(framesAfterReturn);
    }, 60_000);

    test("aborting during async ctx.emit on tool-started and throwing from tool.execute each emit paired tool-finished frames", async () => {
        const controller = new AbortController();
        const { ctx: baseCtx, emitted } = makeToolContext(controller.signal);
        const FrameSchema = z.looseObject({ type: z.string(), name: z.string().optional(), outcome: z.string().optional() });
        const emitCtx = {
            ...baseCtx,
            emit: async (event: Parameters<typeof baseCtx.emit>[0]) => {
                await baseCtx.emit(event);
                const parsed = FrameSchema.safeParse(event).data;
                if (parsed?.type === "tool-started" && parsed.name === "guarded_op") {
                    controller.abort();
                    await Promise.resolve();
                }
            },
        };
        let guardedExecuted = false;
        const guardedTool = defineTool({
            id: "guarded_op",
            description: "Should not run after abort during start emit.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => {
                guardedExecuted = true;
                return Promise.resolve(ok({}));
            },
        });

        let caught: unknown;
        try {
            (await createRunScriptTool([guardedTool]).execute({ description: "A script.", code: "await tools.guarded_op({});" }, emitCtx))._unsafeUnwrap();
        } catch (error) {
            caught = error;
        }
        expect(caught instanceof DOMException ? caught.name : "").toBe("AbortError");
        expect(guardedExecuted).toBe(false);
        const abortFrames = emitted.map((event) => FrameSchema.safeParse(event).data);
        expect(abortFrames.filter((frame) => frame?.type === "tool-started" && frame.name === "guarded_op")).toHaveLength(1);
        expect(abortFrames.filter((frame) => frame?.type === "tool-finished" && frame.name === "guarded_op" && frame.outcome === "error")).toHaveLength(1);

        // Throwing from tool.execute also emits paired tool-started and tool-finished (outcome: "error") frames.
        const { ctx: throwCtx, emitted: throwEmitted } = makeToolContext();
        const throwingTool = defineTool({
            id: "boom_op",
            description: "Throws from execute.",
            inputSchema: z.object({}),
            concurrent: true,
            view: "none",
            describeCall: "none",
            execute: () => Promise.reject(new Error("boom")),
        });
        const throwResult = (
            await createRunScriptTool([throwingTool]).execute({ description: "A script.", code: "await tools.boom_op({});" }, throwCtx)
        )._unsafeUnwrap();
        expect(throwResult.ok).toBe(false);
        expect(throwResult.error).toContain("boom");
        expect(throwResult.calls).toEqual([{ tool: "boom_op", ok: false }]);
        const throwFrames = throwEmitted.map((event) => FrameSchema.safeParse(event).data);
        expect(throwFrames.filter((frame) => frame?.type === "tool-started" && frame.name === "boom_op")).toHaveLength(1);
        expect(throwFrames.filter((frame) => frame?.type === "tool-finished" && frame.name === "boom_op" && frame.outcome === "error")).toHaveLength(1);
    }, 60_000);

    test("rejected finish emission causes no unhandledRejection and still drains sibling finishes before settlement", async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        let releaseStartB!: () => void;
        const startBGate = new Promise<void>((resolve) => {
            releaseStartB = resolve;
        });
        let releaseTools!: () => void;
        const toolsGate = new Promise<void>((resolve) => {
            releaseTools = resolve;
        });
        let slowBFinished = false;
        const { ctx: baseCtx } = makeToolContext();
        const FrameSchema = z.looseObject({ type: z.string(), name: z.string().optional(), outcome: z.string().optional() });
        const emitCtx = {
            ...baseCtx,
            emit: async (event: Parameters<typeof baseCtx.emit>[0]) => {
                const parsed = FrameSchema.safeParse(event).data;
                if (parsed?.type === "tool-started" && parsed.name === "slow_b") {
                    await startBGate;
                    return;
                }
                if (parsed?.type === "tool-finished" && parsed.name === "slow_a") {
                    // Release slow_b's start emission right as slow_a's finish rejects; finalizePending must drain slow_b before settled = true.
                    releaseStartB();
                    throw new Error("emit-finish-failed");
                }
                if (parsed?.type === "tool-finished" && parsed.name === "slow_b") {
                    slowBFinished = true;
                }
            },
        };
        const makeSlowTool = (id: string) =>
            defineTool({
                id,
                description: "Blocks until script timeout.",
                inputSchema: z.object({}),
                concurrent: true,
                view: "none",
                describeCall: "none",
                execute: async () => {
                    await toolsGate;
                    return ok({});
                },
            });

        let caught: unknown;
        try {
            (
                await createRunScriptToolWithTimeoutForTest([makeSlowTool("slow_a"), makeSlowTool("slow_b")], 1000).execute(
                    { description: "A script.", code: "await Promise.all([tools.slow_a({}), tools.slow_b({})]);" },
                    emitCtx,
                )
            )._unsafeUnwrap();
        } catch (error) {
            caught = error;
        } finally {
            releaseStartB();
            releaseTools();
            await new Promise<void>((resolve) => setImmediate(resolve));
            process.off("unhandledRejection", onUnhandled);
        }

        expect(caught).toMatchObject({ message: "emit-finish-failed" });
        expect(slowBFinished).toBe(true);
        expect(unhandled).toEqual([]);
    }, 60_000);

    test("rejected tool-started emission closes the local activity tracker entry as error", async () => {
        const { ctx: baseCtx, emitted } = makeToolContext();
        const FrameSchema = z.looseObject({ type: z.string(), name: z.string().optional() });
        const ActivitySchema = z.object({
            type: z.literal("data-subagent-activity"),
            transient: z.boolean().optional(),
            data: z.object({
                entries: z.array(z.looseObject({ tool: z.string(), outcome: z.string().optional() })),
            }),
        });
        const emitCtx = {
            ...baseCtx,
            emit: async (event: Parameters<typeof baseCtx.emit>[0]) => {
                const parsed = FrameSchema.safeParse(event).data;
                if (parsed?.type === "tool-started" && parsed.name === "bad_start") throw new Error("start-emit-failed");
                await baseCtx.emit(event);
            },
        };
        const badStart = defineTool({
            id: "bad_start",
            description: "Start emission fails.",
            inputSchema: z.object({}),
            concurrent: true,
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({ ok: true })),
        });
        const goodOp = defineTool({
            id: "good_op",
            description: "Succeeds.",
            inputSchema: z.object({}),
            concurrent: true,
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({ ok: true })),
        });

        const result = (
            await createRunScriptTool([badStart, goodOp]).execute(
                { description: "A script.", code: "try { await tools.bad_start({}); } catch {} return await tools.good_op({});" },
                emitCtx,
            )
        )._unsafeUnwrap();
        expect(result.ok).toBe(true);
        const finalActivity = emitted.map((event) => ActivitySchema.safeParse(event)).find((parsed) => parsed.success && parsed.data.transient !== true);
        expect(finalActivity?.success).toBe(true);
        const entries = finalActivity?.success ? finalActivity.data.data.entries : [];
        expect(entries.find((entry) => entry.tool === "bad_start")?.outcome).toBe("error");
        expect(entries.find((entry) => entry.tool === "good_op")?.outcome).toBe("ok");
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

    test("a VM initialization failure emits a single crash naming the cause and exits with code 1", async () => {
        const { child, messages, ended } = startWorker();
        try {
            // A valid 8-byte empty wasm module compiles in the relay, spawns the VM thread, and fails QuickJS init.
            child.send({ ...startData("return 1;"), wasm: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]) });

            expect(await ended).toEqual({ code: 1, signal: null });
            expect(messages).toHaveLength(1);
            const crash = CrashSchema.safeParse(messages[0]).data?.message ?? "";
            expect(crash.length).toBeGreaterThan(0);
            expect(crash).not.toContain("VM thread of the script worker exited");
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

    test("multiple early results before thread start are buffered and acknowledged individually", async () => {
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
const result = await createRunScriptTool([pubmed], runtime).execute({ description: "Runs a script", code: 'return (await tools.pubmed({ query: "q" })).query;' }, makeToolContext().ctx);
console.log(JSON.stringify(result.isOk() ? { value: result.value.value } : { error: result.error }));
`,
        );
        const outfile = join(built, "host");
        const build = await Bun.build({ entrypoints: [driver, ENTRY], root: "/", compile: { outfile } });
        expect(build.success).toBe(true);

        const host = Bun.spawnSync({ cmd: [outfile], timeout: 60_000 });

        expect(host.exitCode, `stderr:\n${host.stderr.toString()}\nstdout:\n${host.stdout.toString()}`).toBe(0);
        expect(parseJsonAs(host.stdout.toString(), z.record(z.string(), z.json()))).toEqual({ value: "q" });
    }, 120_000);
});
