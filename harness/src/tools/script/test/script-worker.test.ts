import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { hostWorkerSlotsForTest } from "../../../lib/host-workers.js";
import { parseJsonAs } from "../../../lib/parse-json.js";

/** The source of the harness, for the imports of a driver. */
const SRC = join(import.meta.dir, "../../..");
const ENTRY = join(SRC, "tools/script/codemode-worker.ts");
const WASM = join(SRC, "../node_modules/quickjs-wasi/quickjs.wasm");

const MiB = 1024 * 1024;
const node = Bun.which("node");
const built = mkdtempSync(join(tmpdir(), "script-worker-built-"));
afterAll(() => rmSync(built, { recursive: true, force: true }));

/** One JSON line that a driver printed. */
type Line = Record<string, unknown>;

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

/** Start a Node host from `file`, and give each JSON line that it printed. The host ends with the code 0. */
function runNode(file: string, start: { readonly env?: Record<string, string>; readonly argv?: string[] } = {}): Line[] {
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
        .map((line) => parseJsonAs(line, z.record(z.string(), z.unknown())));
}

/** The entry file of a package of the harness, for the import of a driver that lives in another directory. */
const neverthrow = Bun.resolveSync("neverthrow", SRC);
const zod = Bun.resolveSync("zod", SRC);

/** The imports that each driver of a Node host shares. */
function driverImports(): string {
    return `import { createRunScriptTool, scriptVmLauncherForTest } from ${JSON.stringify(join(SRC, "tools/script/run-script.ts"))};
import { hostWorkerSlotsForTest } from ${JSON.stringify(join(SRC, "lib/host-workers.ts"))};
import { defineTool } from ${JSON.stringify(join(SRC, "tools/define-tool.ts"))};
import { makeToolContext } from ${JSON.stringify(join(SRC, "tools/__fixtures__/tool-context.ts"))};
import { ok } from ${JSON.stringify(neverthrow)};
import { z } from ${JSON.stringify(zod)};
const MiB = 1024 * 1024;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const out = (value: unknown) => console.log(JSON.stringify(value));
const runtime = { workerUrl: new URL("./codemode-worker.js", import.meta.url), wasmPath: new URL("./quickjs.wasm", import.meta.url).pathname };
const pubmed = defineTool({ id: "pubmed", description: "Search PubMed.", inputSchema: z.object({ query: z.string() }), view: "none", describeCall: "none", execute: ({ query }) => Promise.resolve(ok({ query })) });
`;
}

/**
 * A host that gives the launcher of the VM a `result` message under the V8 limit of a script worker and one past it,
 * then runs a script. The VM of the launcher waits for nothing, thus each message only crosses the worker.
 */
function capDriverSource(): string {
    return `${driverImports()}
import { getHeapStatistics } from "node:v8";
out({ hostHeapLimitMib: getHeapStatistics().heap_size_limit / MiB, nodeOptions: process.env.NODE_OPTIONS ?? null, execArgv: process.execArgv });
const failures: unknown[] = [];
const channel = await scriptVmLauncherForTest(runtime)({ code: "", tools: [], globals: [], memoryLimitBytes: 256 * MiB, store: {} }, { message: () => undefined, failure: (error) => failures.push(error) });
channel.post({ type: "result", id: 1, ok: true, payload: "\\u0100".repeat(50 * MiB) });
await sleep(2000);
out({ failuresUnderTheLimit: failures, slots: hostWorkerSlotsForTest().script });
channel.post({ type: "result", id: 2, ok: true, payload: "\\u0100".repeat(75 * MiB) });
for (let i = 0; i < 100 && failures.length === 0; i++) await sleep(100);
out({ failuresPastTheLimit: failures, slotsAfter: hostWorkerSlotsForTest().script });
await channel.stop();
const result = await createRunScriptTool([pubmed], runtime).execute({ code: 'const r = await tools.pubmed({ query: "q" }); return r.query;' }, makeToolContext().ctx);
out({ next: result.isOk() ? result.value : result.error });
`;
}

describe.skipIf(node === null)("the script worker under a Node host with a heap flag", () => {
    test("a message under the V8 limit passes, one past it ends the worker, its slot is free, and the next script runs", async () => {
        const file = await buildForNode("node-cap", capDriverSource());
        for (const start of [{ env: { NODE_OPTIONS: "--max-old-space-size=3072" } }, { argv: ["--max-old-space-size=3072"] }]) {
            const lines = runNode(file, start);
            const [boot, under, past, next] = lines;
            const printed = JSON.stringify(lines);

            expect(boot?.["hostHeapLimitMib"], printed).toBeGreaterThan(3000);
            expect(under?.["failuresUnderTheLimit"], printed).toEqual([]);
            expect(past?.["failuresPastTheLimit"], printed).toHaveLength(1);
            expect(JSON.stringify(past?.["failuresPastTheLimit"]), printed).toMatch(/signal SIGABRT|reaching memory limit/);
            expect(past?.["slotsAfter"], printed).toEqual({ width: 3, inUse: 0, waiting: 0 });
            expect(next?.["next"], printed).toMatchObject({ ok: true, value: "q" });
        }
    }, 180_000);
});
