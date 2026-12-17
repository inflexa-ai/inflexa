import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { ok } from "neverthrow";
import { z } from "zod";

import { captureMetrics, type MetricsCapture } from "../../../__tests__/setup/metrics.js";
import { hostWorkerSlotsForTest, SCRIPT_SLOT_MIB, startScriptWorker } from "../../../lib/host-workers.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { defineTool } from "../../define-tool.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createRunScriptTool, type RunScriptOutput } from "../run-script.js";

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
    const host = Bun.spawnSync({
        cmd: [node ?? "node", ...(start.argv ?? []), file],
        env: { ...process.env, ...start.env },
        stdout: "pipe",
        stderr: "pipe",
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
 * A host under a heap flag. It gives the launcher of the VM a `result` message under the V8 limit of a script worker and
 * one past it, then it runs a script, a script whose worker it inspects, and a script under a load near the limits. The
 * VM of the launcher waits for nothing, thus each message only crosses the worker.
 */
function hostDriverSource(): string {
    return `${driverImports()}
import { execFileSync } from "node:child_process";
import { getHeapStatistics } from "node:v8";
const rssOf = (pid: number) => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString()) / 1024;
out({ hostHeapLimitMib: getHeapStatistics().heap_size_limit / MiB, nodeOptions: process.env.NODE_OPTIONS ?? null, execArgv: process.execArgv });
const failures: unknown[] = [];
const channel = await scriptVmLauncherForTest(runtime)({ code: "", tools: [], globals: [], memoryLimitBytes: 256 * MiB, store: {} }, { message: () => undefined, failure: (error) => failures.push(error) });
channel.post({ type: "result", id: 1, ok: true, payload: "\u0100".repeat(50 * MiB) });
await sleep(2000);
out({ failuresUnderTheLimit: failures, slots: hostWorkerSlotsForTest().script });
channel.post({ type: "result", id: 2, ok: true, payload: "\u0100".repeat(75 * MiB) });
for (let i = 0; i < 100 && failures.length === 0; i++) await sleep(100);
out({ failuresPastTheLimit: failures, slotsAfter: hostWorkerSlotsForTest().script });
await channel.stop();
const next = await createRunScriptTool([pubmed], runtime).execute({ code: 'const r = await tools.pubmed({ query: "q" }); return r.query;' }, makeToolContext().ctx);
out({ next: next.isOk() ? next.value : next.error });
process.env.HOST_WORKERS_TEST_SECRET = "a-key-of-the-host";
// The tool runs when the VM runs, thus its worker is node with its entry by then. A process has its pid before its exec.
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
out({ hasSecret: command.includes("HOST_WORKERS_TEST_SECRET"), hasNodeOptions: command.includes("NODE_OPTIONS"), hasV8Flag: command.includes("--max-old-space-size=128"), rssAtRestMib, opened: opened.isOk() ? opened.value.ok : false });
const big = defineTool({ id: "big", description: "Gives a long string.", inputSchema: z.object({}), view: "none", describeCall: "none", execute: () => ok({ text: "x".repeat(31 * MiB) }) });
let peakRssMib = 0;
let polling = true;
const poll = (async () => { while (polling) { for (const pid of scriptWorkersForTest()) peakRssMib = Math.max(peakRssMib, rssOf(pid)); await sleep(10); } })();
const loaded = await createRunScriptTool([big], runtime).execute({ code: "const held = [(await tools.big({})).text]; for (let i = 0; i < 4; i++) held.push(\\"x\\".repeat(40 * 1024 * 1024)); return held.length;" }, makeToolContext().ctx);
polling = false;
await poll;
out({ loaded: loaded.isOk() ? { ok: loaded.value.ok, value: loaded.value.value, error: loaded.value.error } : loaded.error, peakRssMib });
`;
}

describe.skipIf(node === null)("the script worker under a Node host with a heap flag", () => {
    let file: string;
    beforeAll(async () => {
        file = await buildForNode("node-host", hostDriverSource());
    });

    for (const [start, how] of [
        [{ env: { NODE_OPTIONS: "--max-old-space-size=3072" } }, "in NODE_OPTIONS"],
        [{ argv: ["--max-old-space-size=3072"] }, "on the command line"],
    ] as const) {
        test(`a message under the V8 limit passes, one past it ends the worker, its slot is free, and the next script runs, with the flag ${how}`, () => {
            const lines = runNode(file, start);
            const [boot, under, past, next] = lines;
            const printed = JSON.stringify(lines);

            expect(boot?.["hostHeapLimitMib"], printed).toBeGreaterThan(3000);
            expect(under?.["failuresUnderTheLimit"], printed).toEqual([]);
            expect(past?.["failuresPastTheLimit"], printed).toHaveLength(1);
            expect(JSON.stringify(past?.["failuresPastTheLimit"]), printed).toContain("signal SIGABRT");
            expect(past?.["slotsAfter"], printed).toEqual({ width: 3, inUse: 0, waiting: 0 });
            expect(next?.["next"], printed).toMatchObject({ ok: true, value: "q" });
        }, 180_000);

        test(`the worker holds no variable of the host, its flag is its own, and its memory stays in its budget, with the flag ${how}`, () => {
            const [, , , , worker, loaded] = runNode(file, start);
            const printed = JSON.stringify([worker, loaded]);

            expect(worker, printed).toMatchObject({ hasSecret: false, hasNodeOptions: false, hasV8Flag: true, opened: true });
            expect(loaded, printed).toMatchObject({ loaded: { ok: true, value: 5 } });
            // The budget of a script slot is 624 MiB. A child at rest and under a load near its limits stays in it.
            expect(loaded?.["peakRssMib"], printed).toBeLessThan(SCRIPT_SLOT_MIB);
        }, 180_000);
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

        expect(await running).toBeInstanceOf(DOMException);
        await untilReady(() => hostWorkerSlotsForTest().script.inUse === 0);
        expect(await run("return 6 * 7;")).toMatchObject({ ok: true, value: 42 });
    }, 60_000);
});

describe("the role script of the worker entry", () => {
    test("ends with the code 0 when the host closes its channel while the VM runs", async () => {
        const { child, messages, ended } = startWorker();
        child.send(startData('console.log("up"); for (;;) {}'));

        await untilReady(() => messages.length > 0);
        child.disconnect();

        expect(await ended).toEqual({ code: 0, signal: null });
    }, 60_000);

    test("ends with the code 0 when the host closes its channel before the start", async () => {
        const { child, ended } = startWorker();
        child.disconnect();

        expect(await ended).toEqual({ code: 0, signal: null });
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
        const printed = await host.stdout.getReader().read();
        const worker = Number(new TextDecoder().decode(printed.value).trim());
        try {
            expect(worker).toBeGreaterThan(0);
            await sleep(300);
            expect(isAlive(worker)).toBe(true);

            host.kill("SIGKILL");
            await host.exited;
            for (let i = 0; i < 100 && isAlive(worker); i++) await sleep(20);

            expect(isAlive(worker)).toBe(false);
        } finally {
            if (isAlive(worker)) process.kill(worker, "SIGKILL");
        }
    }, 60_000);

    test("a start whose module does not compile gives a crash that names the cause, and ends with a code other than 0", async () => {
        const { child, messages, ended } = startWorker();
        child.send({ ...startData("return 1;"), wasm: new Uint8Array([0, 1, 2, 3]) });

        expect(await ended).toMatchObject({ code: 1, signal: null });
        const crash = CrashSchema.safeParse(messages[0]).data?.message ?? "";
        expect(crash).toContain("did not start: ");
        expect(crash).toContain("CompileError");
        expect(messages).toHaveLength(1);
    }, 60_000);

    test("a message of the host that comes before the thread runs loses nothing, and the script gets each answer", async () => {
        const { child, messages, ended } = startWorker();
        // The first result answers no call: the VM drops it. The second answers the call of the script.
        child.send({ ...startData("return (await tools.echo({})).a;"), tools: [{ name: "echo", jsName: "echo", description: "" }] });
        child.send({ type: "result", id: 7, ok: true, payload: "1" });
        await untilReady(() => messages.some((message) => typeOf(message) === "call"));
        child.send({ type: "result", id: 1, ok: true, payload: '{"a":1}' });

        await untilReady(() => typeOf(messages.at(-1)) === "done");
        child.kill("SIGKILL");
        await ended;
        expect(DoneSchema.safeParse(messages.at(-1)).data).toMatchObject({ type: "done", ok: true, value: "1" });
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
