/**
 * The parts of the built binary that load a file of a package: a WASM module, a font, a script, or a grammar. A compiled
 * executable has no `node_modules`, thus each part works in a source run and can fail only here. The test drives
 * `dist/inflexa-<os>-<arch>` through its server and its terminal, with a scripted model behind them.
 *
 * `bun test` does not find this file by its name, because a checkout has no binary. `bun run test:binary` runs it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { createPool } from "@inflexa-ai/harness";
import { computeSha256 } from "@inflexa-ai/harness/lib/fs-helpers.js";
import { replaceStepOutputs } from "@inflexa-ai/harness/state/outputs.js";
import { z } from "zod";

import { present } from "../../src/lib/present.ts";

const BINARY = resolve("dist", `inflexa-${process.platform}-${process.arch}`);
const START_TIMEOUT_MS = 300_000;
const TURN_TIMEOUT_MS = 60_000;
const TABLE = "runs/run-1/T1S1/work/output/genes.csv";
const ROWS = "gene,effect\nTP53,2.5\nBRCA1,-1.8\nMYC,0.7\n";

/** One turn of the scripted model: a call of one tool and then a short text, or only a text. */
type Turn = { readonly tool: string; readonly input: unknown } | { readonly text: string };

const MessageSchema = z.object({ role: z.string(), content: z.json().optional(), tool_calls: z.json().optional() });
const ToolMessageSchema = z.object({ role: z.literal("tool"), content: z.string() });
const RefusedChartSchema = z.object({ outcome: z.literal("refused"), reason: z.string() });
const StartedReportSchema = z.object({ outcome: z.literal("started"), threadId: z.string() });
const ChatRequestSchema = z.object({ messages: z.array(MessageSchema) });
const DiscoverySchema = z.object({ port: z.number(), token: z.string() });
const ConfigSchema = z.object({ postgres: z.object({ password: z.string() }) });
const AnalysisSchema = z.object({ id: z.string(), projectId: z.string(), outputDir: z.string() });

const turns = new Map<string, Turn>();
/** The result that the model got for the call of a turn. */
const results = new Map<string, unknown>();

function turnOf(messages: readonly z.infer<typeof MessageSchema>[]): { marker: string; turn: Turn; at: number } | undefined {
    for (let at = messages.length - 1; at >= 0; at--) {
        const message = messages[at];
        if (message?.role !== "user") continue;
        const text = JSON.stringify(message.content);
        for (const [marker, turn] of turns) if (text.includes(marker)) return { marker, turn, at };
    }
    return undefined;
}

const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
        if (new URL(request.url).pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "scripted", object: "model" }] });
        if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
        const { messages } = ChatRequestSchema.parse(await request.json());
        const found = turnOf(messages);
        const after = found === undefined ? [] : messages.slice(found.at + 1);
        const called = after.some((message) => message.tool_calls !== undefined);
        const result = after.map((message) => ToolMessageSchema.safeParse(message).data).find((message) => message !== undefined);
        if (found !== undefined && result !== undefined) results.set(found.marker, JSON.parseWith(result.content, z.json()));
        const call = found !== undefined && "tool" in found.turn && !called ? found.turn : undefined;
        const text = found !== undefined && "text" in found.turn ? found.turn.text : "Done.";
        const delta =
            call === undefined
                ? { role: "assistant", content: text }
                : {
                      role: "assistant",
                      tool_calls: [
                          {
                              index: 0,
                              id: `call_${crypto.randomUUID()}`,
                              type: "function",
                              function: { name: call.tool, arguments: JSON.stringify(call.input) },
                          },
                      ],
                  };
        const chunk = { id: "chat", object: "chat.completion.chunk", created: 1, model: "scripted" };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const chunks = [
            { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
            { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: call === undefined ? "stop" : "tool_calls" }], usage },
        ];
        return new Response(`${chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("")}data: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
        });
    },
});

const root = mkdtempSync(join(tmpdir(), "inflexa-binary-"));
const dataDir = join(root, "data", "inflexa");
/** The preload of `bun test` points this process at a development stack, thus the binary gets only what it needs. */
const childEnv = {
    ...Object.fromEntries(["PATH", "HOME", "TMPDIR", "DOCKER_HOST"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    INFLEXA_DATA_DIR: dataDir,
    INFLEXA_BROWSER: "never",
    INFLEXA_NO_UPDATE_NOTIFIER: "1",
    INFLEXA_MODEL_API_KEY: "scripted-key",
};

let analysis: z.infer<typeof AnalysisSchema>;
let chat: string;
let stackIsOurs = false;

async function inflexa(...args: string[]): Promise<string> {
    const child = Bun.spawn([BINARY, ...args], { cwd: root, env: childEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`inflexa ${args.join(" ")} ended with ${String(code)}:\n${out}${error}`);
    return out;
}

function readJson<T>(path: string, schema: z.ZodType<T>): T {
    return present(JSON.parseWith(readFileSync(path, "utf8"), schema), path);
}

function composeFile(): string {
    return readFileSync(join(dataDir, "docker-compose.yml"), "utf8");
}

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
    const { port, token } = readJson(join(dataDir, "server.json"), DiscoverySchema);
    const response = await fetch(`http://127.0.0.1:${String(port)}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${String(response.status)} ${text}`);
    return JSON.parseWith(text, z.json());
}

async function until<T>(what: string, timeoutMs: number, read: () => Promise<T | undefined> | T | undefined): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`${what} did not come in ${String(timeoutMs)} ms`);
        await Bun.sleep(200);
    }
}

/** Send one message to a thread. The scripted model answers it with `turn`. */
async function send(threadId: string, turn: Turn): Promise<string> {
    const marker = `turn-${crypto.randomUUID()}`;
    turns.set(marker, turn);
    await api("POST", `/analyses/${analysis.id}/threads/${threadId}/chat`, { messageId: crypto.randomUUID(), message: marker });
    return marker;
}

/** Send one message to a thread, and give the result of the tool that the model calls for it. */
async function callIn(threadId: string, tool: string, input: unknown): Promise<unknown> {
    const marker = await send(threadId, { tool, input });
    return until(`the result of ${tool}`, TURN_TIMEOUT_MS, () => results.get(marker));
}

/** Start the server, and wait until its runtime is ready. */
async function start(): Promise<void> {
    await inflexa("server", "start");
    await until("the ready server", START_TIMEOUT_MS, async () => {
        const { phase, bootError } = z.object({ phase: z.string(), bootError: z.json().optional() }).parse(await api("GET", "/server"));
        if (phase === "failed") throw new Error(`the server did not start: ${JSON.stringify(bootError)}`);
        return phase === "ready" ? true : undefined;
    });
}

/** The table that a report binds. A report binds only the output of a run, thus the test writes the record of one step. */
async function writeStepOutput(): Promise<void> {
    const path = join(analysis.outputDir, TABLE);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, ROWS);
    const { postgres } = readJson(join(root, "config", "inflexa", "config.json"), ConfigSchema);
    const port = composeFile().split(':5432"')[0]?.split(":").at(-1) ?? "";
    const pool = createPool({ host: "127.0.0.1", port, database: "inflexa", user: "inflexa", password: postgres.password, sslMode: "disable" });
    const step = { runId: "run-1", stepId: "T1S1" };
    const origin = {
        by: "step",
        ...step,
        stepTitle: "Compare",
        role: "output",
        hash: computeSha256(Buffer.from(ROWS)),
        artifactType: "table",
        template: null,
        linkTarget: null,
    } as const;
    const output = { path: TABLE, sizeBytes: ROWS.length, format: "csv", columns: ["gene", "effect"], kind: "file", origin } as const;
    const written = await replaceStepOutputs(pool, { kind: "analysis", analysisId: analysis.id, projectId: analysis.projectId }, step, [output]);
    await pool.end();
    expect(written._unsafeUnwrap()).toEqual({ written: 1, refused: 0 });
}

beforeAll(async () => {
    const baseUrl = `http://127.0.0.1:${String(model.port)}/v1`;
    const connection = ["--connection", "direct", "--provider", "scripted", "--base-url", baseUrl, "--protocol", "openai-compatible", "--model", "scripted"];
    await inflexa("setup", "--yes", "--runtime", "docker", ...connection, "--embeddings", "local", "--no-start");
    const [stack = ""] = composeFile().split('name: "').slice(1, 2).join("").split('"');
    const containers = await Bun.$`docker ps --all --format {{.Names}} --filter name=^${stack}-`.env(childEnv).text();
    // The containers of a stack have one name on a computer, thus the test would replace and then remove the ones of a person.
    if (stack === "" || containers !== "") throw new Error(`the stack "${stack}" of this binary is on this computer: ${containers}`);
    stackIsOurs = true;
    await start();

    const folder = join(root, "study");
    mkdirSync(folder);
    const { id } = z.object({ id: z.string() }).parse(await api("POST", "/analyses", { name: "Binary", folder }));
    analysis = AnalysisSchema.parse(await api("GET", `/analyses/${id}`));
    const conversation = await api("GET", `/analyses/${analysis.id}/conversation`);
    chat = z.object({ id: z.string() }).parse(conversation).id;
    await writeStepOutput();
}, START_TIMEOUT_MS);

afterAll(async () => {
    void model.stop(true);
    if (stackIsOurs) {
        try {
            await inflexa("server", "stop");
        } finally {
            await inflexa("down");
        }
    }
    // On Linux, the user of the Postgres container owns the data folder, thus this process cannot delete it.
    if (process.platform !== "linux") rmSync(root, { recursive: true, force: true });
}, START_TIMEOUT_MS);

const SPEC = { spec: { xAxis: { type: "category", data: ["a", "b"] }, yAxis: {}, series: [{ type: "bar", data: [1, 2] }] } };

/** The color that the terminal has at `word`, which is the last one before it in the output. */
function colorAt(screen: string, word: string): string | undefined {
    const before = screen.slice(0, screen.lastIndexOf(word));
    return before.slice(before.lastIndexOf("38;2;")).split("m")[0];
}

describe("the parts of the built binary that load a file of a package", () => {
    test("run_script loads its VM", async () => {
        expect(await callIn(chat, "run_script", { code: "return 6 * 7" })).toMatchObject({ ok: true, value: 42 });
    });

    test("draw_chart draws an option", async () => {
        expect(await callIn(chat, "draw_chart", SPEC)).toMatchObject({ outcome: "drawn" });
    });

    test("draw_chart draws a view of a table", async () => {
        const view = { kind: "table", source: { path: TABLE }, chart: { type: "bar", x: "gene", y: "effect" } };
        expect(await callIn(chat, "draw_chart", { view })).toMatchObject({ outcome: "drawn", facts: { rows: { file: 3, shown: 3 } } });
    });

    test("a report shows its chart to the agent, and exports to HTML and to Word", async () => {
        const brief = { title: "Genes", objective: "Which genes respond?", audience: ["Biologists"], findings: [], exclusions: [], openQuestions: [] };
        const { threadId } = StartedReportSchema.parse(await callIn(chat, "start_report_session", brief));
        const chart = { kind: "chart", id: "c1", chartType: "bar", encoding: { x: "gene", y: "effect" }, binding: { kind: "artifact-table", path: TABLE } };
        const section = { kind: "section", id: "s1", title: "Result", blocks: [chart] };
        const code = `await tools.set_title({ title: "Genes" }); return await tools.add_block({ block: ${JSON.stringify(section)} });`;
        expect(await callIn(threadId, "run_script", { code })).toMatchObject({ ok: true, value: { applied: true } });

        expect(await callIn(threadId, "look_at_block", { blockIds: ["c1"] })).toEqual({ outcome: "looked", blocks: [{ blockId: "c1", shown: true }] });

        expect(await callIn(threadId, "finish_draft", {})).toMatchObject({ valid: true });
        const exported = async (format: "html" | "docx"): Promise<string> => {
            const output = join(root, `report.${format}`);
            await api("POST", `/analyses/${analysis.id}/report-sessions/${threadId}/export`, { format, draft: true, output });
            return readFileSync(output, "latin1");
        };
        expect(await exported("html")).toContain("font/woff2");
        const docx = await exported("docx");
        expect(docx).toContain("word/fonts/font1.odttf");
        expect(docx).toContain("word/media/image1.png");
    }, 180_000);

    test("the terminal colors Python, R, and JSON", async () => {
        const text = '```python\ndef pyname():\n    pass\n```\n\n```r\nrname <- function(x) x\n```\n\n```json\n{"jname": 1234}\n```\n';
        await send(chat, { text });
        await until("the answer with the code", TURN_TIMEOUT_MS, async () =>
            JSON.stringify(await api("GET", `/analyses/${analysis.id}/threads/${chat}/messages`)).includes("jname") ? true : undefined,
        );
        let screen = "";
        const decoder = new TextDecoder();
        const data = (_terminal: unknown, bytes: Uint8Array): void => {
            screen += decoder.decode(bytes, { stream: true });
        };
        const child = Bun.spawn([BINARY, "resume", analysis.id], { cwd: root, env: childEnv, terminal: { cols: 120, rows: 50, data } });
        try {
            const pairs = [
                ["pass", "pyname"],
                ["function", "rname"],
                ['"jname"', "1234"],
            ] as const;
            for (const [one, other] of pairs) {
                await until(`two colors for ${one} and ${other}`, TURN_TIMEOUT_MS, () =>
                    screen.includes(one) && screen.includes(other) && colorAt(screen, one) !== colorAt(screen, other) ? true : undefined,
                );
            }
        } finally {
            child.kill();
            await child.exited;
        }
    }, 240_000);

    test("a chart with no assets folder gives the agent a reason, and the next start unpacks the folder again", async () => {
        const [hash = ""] = readdirSync(join(dataDir, "content"));
        // A decode worker keeps the files that it read, thus the server starts again before the folder goes away.
        await inflexa("server", "stop");
        await start();
        rmSync(join(dataDir, "content", hash, "assets"), { recursive: true });
        const refused = RefusedChartSchema.parse(await callIn(chat, "draw_chart", SPEC));
        expect(refused.reason).toStartWith("the picture did not draw");

        await inflexa("server", "stop");
        await start();
        expect(await callIn(chat, "draw_chart", SPEC)).toMatchObject({ outcome: "drawn" });
    }, 180_000);
});
