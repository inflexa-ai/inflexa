import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { err, errAsync, ok, okAsync } from "neverthrow";
import { z } from "zod";

import { CredentialRefused, HostOutage } from "../../../catalog/sign-in.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";

import { runLoop, withRunScript } from "../../../loop/run-loop.js";
import { isFatalToolError } from "../../../loop/tool-adapter.js";
import type { AgentDefinition, EmitFn } from "../../../loop/types.js";
import { toChatFrame } from "../../../contracts/chat-frame.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../../testing.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createReportAuthoringTools } from "../../report-authoring/authoring-tools.js";
import { defineTool, withToolResultImage, type Tool } from "../../define-tool.js";
import { createRunScriptTool, RUN_SCRIPT_TOOL_ID, type RunScriptOutput } from "../run-script.js";
import { readToolCallRecord, withToolCallRecord, type ToolContext } from "../../define-tool.js";
import type { SessionProvenanceEvent } from "../../../provenance/seam.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { conversationSessionDir } from "../../../workspace/paths.js";
import { createScriptFileTools } from "../file-tools.js";
import { createScriptScratch } from "../scratch.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads, memoryHost } from "../../../workspace/__fixtures__/read-access.js";
import type { HostFiles } from "../../../workspace/host-files.js";
import type { NameSessionFiles, SessionFileNames } from "../../../workspace/session-files.js";
import { createReadFileTool } from "../../workspace/read-file.js";

const searchGene = defineTool({
    id: "search_gene",
    description: "Resolve gene identifiers against Ensembl. Batch up to 200 identifiers.",
    inputSchema: z.object({ identifiers: z.array(z.string()).min(1) }),
    view: "none",
    describeCall: "none",
    execute: ({ identifiers }) => Promise.resolve(ok({ genes: identifiers.map((symbol, i) => ({ symbol, id: `ENSG${i}` })), notFound: [] })),
});

const pubmed = defineTool({
    id: "pubmed",
    description: "Search PubMed. Returns PMIDs and titles.",
    inputSchema: z.object({ query: z.string() }),
    view: "none",
    describeCall: "none",
    execute: ({ query }) =>
        query === "fail"
            ? Promise.resolve(err({ error: "PubMed is unavailable", retryable: true }))
            : Promise.resolve(ok({ totalFound: 3, results: [1, 2, 3].map((n) => ({ pmid: String(n), title: `${query} ${n}` })) })),
});

async function run(code: string, tools: readonly Tool[] = [searchGene, pubmed]): Promise<RunScriptOutput> {
    return (await createRunScriptTool(tools).execute({ description: "A script.", code }, makeToolContext().ctx))._unsafeUnwrap();
}

describe("run_script", () => {
    test("throws an outage of the host that a nested call met, also when the script catches it", async () => {
        const outage = new HostOutage("the vault does not answer");
        const vault = defineTool({
            id: "vault",
            description: "Read a value of the host.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.reject(outage),
        });
        await expect(run("try { await tools.vault({}); } catch {} return 1;", [vault])).rejects.toMatchObject({
            name: "HostOutage",
            message: outage.message,
            cause: outage,
        });
    });

    test("throws a refused credential that a nested call met, also when the script catches it", async () => {
        const refused = new CredentialRefused("the mandate is closed");
        const vault = defineTool({
            id: "vault",
            description: "Read a value of the host.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.reject(refused),
        });
        await expect(run("try { await tools.vault({}); } catch {} return 1;", [vault])).rejects.toMatchObject({
            name: "CredentialRefused",
            message: refused.message,
            cause: refused,
        });
    });

    for (const failure of [new HostOutage("the file service restarts"), new CredentialRefused("the mandate is closed")]) {
        test(`throws the ${failure.name} of a file read of the host, also when the script catches it`, async () => {
            const { host } = memoryHost({ "notes.txt": "hello" });
            const files: HostFiles = { ...host, read: () => errAsync({ type: "fetch_failed", op: "host.read", cause: failure }) };
            const readFile = createReadFileTool(createWorkspaceFilesystem({ files, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }));
            const code = 'try { await tools.read_file({ path: "notes.txt" }); } catch {} return 1;';
            await expect(run(code, [readFile])).rejects.toMatchObject({ name: failure.name, message: failure.message, cause: failure });
        });
    }

    test("throws the outage also when the end of a call that still runs fails", async () => {
        const outage = new HostOutage("the vault does not answer");
        const vault = defineTool({
            id: "vault",
            description: "Read a value of the host.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.reject(outage),
        });
        const slow = defineTool({
            id: "slow",
            description: "Never ends.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            concurrent: true,
            execute: () => new Promise<never>(() => undefined),
        });
        const ctx: ToolContext = {
            ...makeToolContext().ctx,
            emit: (frame) => {
                if (frame.type === "tool-finished" && frame.name === "slow") throw new Error("the stream does not answer");
            },
        };
        const code = "void tools.slow({}).catch(() => {}); try { await tools.vault({}); } catch {} return 1;";
        await expect(createRunScriptTool([vault, slow]).execute({ description: "A script.", code }, ctx)).rejects.toMatchObject({
            name: "HostOutage",
            cause: outage,
        });
    });

    test("runs tools in parallel, and only what the script prints and returns comes back", async () => {
        const result = await run(`
            const [genes, papers] = await Promise.all([
                tools.search_gene({ identifiers: ["TP53", "FLT3"] }),
                tools.pubmed({ query: "TP53 AML" }),
            ]);
            text("genes: " + genes.genes.map((g) => g.symbol).join(","));
            return papers.results.filter((p) => p.pmid !== "2").map((p) => p.pmid);
        `);

        expect(result).toEqual({
            ok: true,
            output: "genes: TP53,FLT3",
            value: ["1", "3"],
            calls: [
                { tool: "search_gene", ok: true },
                { tool: "pubmed", ok: true },
            ],
        });
    });

    test("folds the call record of each nested call into its tool, in the order of the calls", async () => {
        const folded: unknown[] = [];
        const lookup = defineTool({
            id: "lookup",
            description: "Look up an id.",
            inputSchema: z.object({ id: z.string() }),
            view: "none",
            describeCall: "none",
            foldCallRecord: (record) => {
                folded.push(record);
            },
            execute: ({ id }) => Promise.resolve(ok(withToolCallRecord({ id }, { seen: id }))),
        });
        const tool = createRunScriptTool([lookup]);

        const result = (
            await tool.execute({ description: "A script.", code: 'await tools.lookup({ id: "a" }); await tools.lookup({ id: "b" });' }, makeToolContext().ctx)
        )._unsafeUnwrap();
        tool.foldCallRecord?.(readToolCallRecord(result), { model: "test-model" }, makeSession(), "test-tool-call");

        expect(folded).toEqual([{ seen: "a" }, { seen: "b" }]);
    });

    test("runs each nested call in the async context of the run_script call, as a durable step reads it", async () => {
        const store = new AsyncLocalStorage<string>();
        const reader = defineTool({
            id: "read_context",
            description: "Read the context of the call.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({ context: store.getStore() ?? "lost" })),
        });

        const result = await store.run("the step of the call", () => run("return (await tools.read_context({})).context;", [reader]));

        expect(result).toMatchObject({ ok: true, value: "the step of the call" });
    });

    test("shows the result type of a tool in its signature", () => {
        const typed = defineTool({
            id: "count_genes",
            description: "Count the genes of a set.",
            inputSchema: z.object({ set: z.string() }),
            outputSchema: z.object({ count: z.number().describe("The number of genes.") }),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({ count: 3 })),
        });

        expect(createRunScriptTool([typed]).description).toContain("count_genes(args: { set: string; }): Promise<{ count: number; }>;");
    });

    test("keeps a field with the name of a prose keyword in a signature, and drops the prose of the field", () => {
        const named = defineTool({
            id: "add_term",
            description: "Add a term.",
            inputSchema: z.object({ description: z.string().describe("The text of the term."), examples: z.array(z.string()) }),
            outputSchema: z.object({ description: z.string().describe("The stored text.") }),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({ description: "a term" })),
        });

        const catalog = createRunScriptTool([named]).description;

        expect(catalog).toContain("add_term(args: { description: string; examples: Array<string>; }): Promise<{ description: string; }>;");
        expect(catalog).not.toContain("The text of the term.");
        expect(catalog).not.toContain("The stored text.");
    });

    test("a failed tool call is an Error that the script can catch", async () => {
        const result = await run(`
            try { await tools.pubmed({ query: "fail" }); } catch (e) { text("caught: " + e.message); }
        `);

        expect(result).toMatchObject({ ok: true, output: "caught: pubmed: PubMed is unavailable", calls: [{ tool: "pubmed", ok: false }] });
    });

    test("a nested result over the size limit is an Error that the script catches, and the VM gets none of it", async () => {
        const dump = defineTool({
            id: "dump",
            description: "Give a large result.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({ blob: "x".repeat(33 * 1024 * 1024) })),
        });

        const result = await run(`try { await tools.dump({}); } catch (e) { text(e.message); }`, [dump]);

        expect(result).toMatchObject({
            ok: true,
            output: "dump: the result is more than 32 MiB of JSON, the most that a script receives from one call; ask the tool for less",
        });
        expect(result.calls).toEqual([{ tool: "dump", ok: false }]);
    });

    test("an input that the schema of the tool refuses is an Error that names the field", async () => {
        const result = await run(`await tools.search_gene({ identifiers: [] });`);

        expect(result.ok).toBe(false);
        expect(result.error).toContain("search_gene: identifiers:");
        expect(result.calls).toEqual([{ tool: "search_gene", ok: false }]);
    });

    test("shows the real shape of an input that a tool unions with the empty schema", async () => {
        const permissive = defineTool({
            id: "add_item",
            description: "Add one item. A malformed item comes back as a refusal.",
            inputSchema: z.object({ item: z.union([z.object({ kind: z.literal("note"), text: z.string() }), z.unknown()]) }),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({ applied: true })),
        });
        const catalog = createRunScriptTool([permissive]).description;
        const described = await run(`return await describe("add_item");`, [permissive]);

        expect(catalog).toContain('kind: "note"');
        expect(described.value).toContain('kind: "note"');
    });

    test("describe gives the full description and the input type of one tool", async () => {
        const result = await run(`return await describe("search_gene");`);

        expect(result.value).toContain("Batch up to 200 identifiers.");
        expect(result.value).toContain("identifiers: Array<string>");
    });

    /** The real edit tools of a report session. `describe` runs no tool, thus the gateway stays out of reach. */
    const reportTools = (): Tool[] => {
        const unused = (): never => {
            throw new Error("describe reaches no gateway");
        };
        const { add_block, change_block } = createReportAuthoringTools({
            load: unused,
            persist: unused,
            claimScript: unused,
            saveRenderedView: unused,
            stampSeenChart: unused,
        });
        return [add_block, change_block];
    };

    test.each(["add_block", "change_block"])("describe of the large tool %s gives each field with its short meaning", async (name) => {
        const value = z.string().parse((await run(`return await describe("${name}");`, reportTools())).value);

        expect(value).not.toContain("args: unknown");
        expect(value).toContain(`await describe("${name}.<path>")`);
        expect(value).toContain("- block.encoding.risk: The number of subjects at risk at the time of the row.\n");
        expect(value).toContain("- block.chartType: The quick path.\n");
        expect(value).not.toContain("The number-at-risk table under the plot");
        expect(value.length).toBeLessThan(16_000);
    });

    test("describe of one field of a large tool gives its full meaning", async () => {
        const risk = await run(`return await describe("add_block.block.encoding.risk");`, reportTools());
        const chartType = await run(`return await describe("add_block.block.chartType");`, reportTools());

        expect(risk.value).toContain("\n  risk?: string | {");
        expect(chartType.value).toContain("chartType?: ");
        expect((await run(`return await describe("add_block.block.id");`, reportTools())).value).toContain("\n  id: string;");
        expect(risk.value).toContain("The number-at-risk table under the plot reads it at each tick of the time axis.");
        expect(chartType.value).toContain("`km` (x time, y survival, group arm, low, high, censor, risk)");
        expect(chartType.value).toContain('"oncoprint"');
    });

    test("describe of a field that block kinds define in different ways gives each definition", async () => {
        const { value } = await run(`return await describe("add_block.block.binding");`, reportTools());

        for (const meaning of ["The whole-table artifact to render.", "The whole-table artifact to plot.", "The image artifact."])
            expect(value).toContain(meaning);
    });

    test("describe of a field that is itself too long gives the fields of that field", async () => {
        const { value } = await run(`return await describe("add_block.block.encoding");`, reportTools());

        expect(value).toContain("- block.encoding.risk: ");
        expect(value).not.toContain("- block.chartType");
    });

    test("describe of a path that names no field lists the fields of the last part that it reaches", async () => {
        const { ok: passed, error } = await run(`return await describe("add_block.block.axis");`, reportTools());

        expect(passed).toBe(false);
        expect(error).toContain('add_block has no field "block.axis"; the fields of "block" are ');
        expect(error).toContain("chartType");
    });

    test("describe says how many fields it leaves out when the list itself is too long", async () => {
        const wide = defineTool({
            id: "wide",
            description: "A tool with many fields.",
            inputSchema: z.object(
                Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`field_${String(i)}`, z.string().describe(`The meaning of field ${String(i)}.`)])),
            ),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok({})),
        });
        const value = z.string().parse((await run(`return await describe("wide");`, [wide])).value);
        const shown = value.split("\n").filter((line) => line.startsWith("- field_")).length;

        expect(value.length).toBeLessThan(17_000);
        expect(shown).toBeGreaterThan(100);
        expect(value).toContain(`${String(900 - shown)} more fields`);
        expect(createRunScriptTool([wide]).description).toContain('wide(args: unknown /* too long to show: await describe("wide") gives the fields */)');
    });

    test("a nested call that outlasts the interval shows live before it ends", async () => {
        const slow = defineTool({
            id: "slow_lookup",
            description: "A lookup that takes longer than the interval of the live copies.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: async () => {
                await sleep(800);
                return ok({ done: true });
            },
        });
        const { ctx, emitted } = makeToolContext();
        const live = () =>
            emitted.flatMap((event) => {
                const part = z
                    .object({
                        type: z.literal("data-subagent-activity"),
                        transient: z.literal(true),
                        data: z.object({ entries: z.array(z.object({ tool: z.string() })) }),
                    })
                    .safeParse(event);
                return part.success ? [part.data.data.entries.map((entry) => entry.tool)] : [];
            });

        (
            await createRunScriptTool([pubmed, slow]).execute(
                { description: "A script.", code: `await tools.pubmed({ query: "x" }); await tools.slow_lookup({});` },
                { ...ctx, invocationId: "toolu_1" },
            )
        )._unsafeUnwrap();

        // The first copy holds pubmed in flight. The copy that the interval held back goes while slow_lookup runs.
        expect(live()).toEqual([["pubmed"], ["pubmed", "slow_lookup"]]);
    });

    test("each call of a script gets its own invocation id, also two calls in parallel", async () => {
        const echo = defineTool({
            id: "echo_id",
            description: "Give the invocation id.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: (_input, ctx) => Promise.resolve(ok({ id: ctx.invocationId })),
        });

        const result = await run(`const both = await Promise.all([tools.echo_id({}), tools.echo_id({})]); return both.map((r) => r.id);`, [echo]);

        expect(result.value).toEqual(["test-tool-call:1", "test-tool-call:2"]);
    });

    test("runs the nested calls of a tool that is not concurrent one at a time", async () => {
        let active = 0;
        let max = 0;
        const write = defineTool({
            id: "slow_write",
            description: "Write slowly.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: async () => {
                active++;
                max = Math.max(max, active);
                await sleep(100);
                active--;
                return ok({ done: true });
            },
        });

        const result = await run(`await Promise.all([tools.slow_write({}), tools.slow_write({})]);`, [write]);

        expect(result.ok).toBe(true);
        expect(max).toBe(1);
    });

    test("runs the nested calls of a concurrent tool at the same time", async () => {
        let active = 0;
        let max = 0;
        const lookup = defineTool({
            id: "slow_lookup",
            description: "Look up slowly.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            concurrent: true,
            execute: async () => {
                active++;
                max = Math.max(max, active);
                await sleep(100);
                active--;
                return ok({ done: true });
            },
        });

        const result = await run(`await Promise.all([tools.slow_lookup({}), tools.slow_lookup({})]);`, [lookup]);

        expect(result.ok).toBe(true);
        expect(max).toBe(2);
    });

    test("a cancel of the call rejects with the abort, and gives no result", async () => {
        const controller = new AbortController();
        controller.abort();
        const ctx = { ...makeToolContext().ctx, signal: controller.signal };

        const rejected = await createRunScriptTool([pubmed])
            .execute({ description: "A script.", code: `return 1;` }, ctx)
            .then(
                () => undefined,
                (error: unknown) => error,
            );

        expect(rejected).toBeInstanceOf(DOMException);
        expect(rejected instanceof DOMException ? rejected.name : "").toBe("AbortError");
    });

    test("a script runtime with a wasm path loads the VM from that path", async () => {
        const tool = createRunScriptTool([pubmed], { wasmPath: "/no/such/dir/quickjs.wasm" });

        const result = (await tool.execute({ description: "A script.", code: "return 1;" }, makeToolContext().ctx))._unsafeUnwrap();

        expect(result.ok).toBe(false);
        expect(result.error).toContain("/no/such/dir/quickjs.wasm");
    });

    test("a call whose result carries pictures is an Error that tells to call the tool directly", async () => {
        const renderFigure = defineTool({
            id: "render_figure",
            description: "Render a figure.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok(withToolResultImage({ caption: "volcano" }, { base64: "iVBORw0KGgo=", mediaType: "image/png" }))),
        });

        const result = await run(`try { await tools.render_figure({}); } catch (e) { text(e.message); }`, [renderFigure]);

        expect(result).toEqual({
            ok: true,
            output: "render_figure: the result holds pictures, and a script cannot carry pictures. Call render_figure directly, not from a script.",
            calls: [{ tool: "render_figure", ok: false }],
        });
    });

    test("an uncaught error ends the script and reports its kind", async () => {
        const result = await run(`throw new Error("no answer");`);

        expect(result.ok).toBe(false);
        expect(result.error).toContain("no answer");
    });

    test("the description gives each tool its first sentence and its input signature, with no other prose", () => {
        const { description } = createRunScriptTool([searchGene, pubmed]);

        expect(description).toContain("/** Resolve gene identifiers against Ensembl. */\nsearch_gene(args: {");
        expect(description).toContain("identifiers: Array<string>;");
        expect(description).toContain("/** Search PubMed. */\npubmed(args: {");
        expect(description).not.toContain("Batch up to 200 identifiers.");
    });
});

describe("run_script with a scratch directory", () => {
    const THREAD = "thread-1";
    let root: string;
    let events: SessionProvenanceEvent[];

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "run-script-"));
        mkdirSync(join(root, "runs/r1/s1/output"), { recursive: true });
        writeFileSync(join(root, "runs/r1/s1/output/de.csv"), "gene,padj\nTP53,0.001\nFLT3,0.2\nKIT,0.03\n");
        events = [];
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    function setup(nameSessionFiles?: NameSessionFiles): { tool: Tool; ctx: ToolContext; emitted: unknown[] } {
        const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
        const scratch = createScriptScratch({
            resolveWorkspaceRoot,
            sessionDir: conversationSessionDir,
            provenance: { emitSessionEvent: (event) => events.push(event) },
            nameSessionFiles,
        });
        const fileTools = createScriptFileTools({
            workspaceFs: createWorkspaceFilesystem(diskReads({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot })),
            scratch,
        });
        const { ctx, emitted } = makeToolContext();
        const session = makeSession({ scope: { kind: "analysis", analysisId: "analysis-001", projectId: "p1", threadId: THREAD } });
        return {
            tool: createRunScriptTool([...fileTools, pubmed, vault], {}, { scratch, isFatal: isFatalToolError }),
            ctx: { ...ctx, invocationId: "toolu_1", session },
            emitted,
        };
    }

    let vaultFailure: Error = new HostOutage("the vault does not answer");
    const vault = defineTool({
        id: "vault",
        description: "Read a value of the host.",
        inputSchema: z.object({}),
        view: "none",
        describeCall: "none",
        execute: () => Promise.reject(vaultFailure),
    });

    const code = `
        const table = await tools.read_table({ path: "runs/r1/s1/output/de.csv" });
        const top = table.rows.filter((row) => row.padj < 0.05);
        await tools.write_derived({ name: "top.csv", rows: top });
        return top.length;
    `;

    test("saves the script, derives the file, and gives both paths", async () => {
        const { tool, ctx } = setup();

        const result = (await tool.execute({ description: "Significant genes", code }, ctx))._unsafeUnwrap();

        const dir = conversationSessionDir(THREAD);
        expect(result).toMatchObject({ ok: true, value: 2, script: `${dir}/scripts/toolu_1.js`, files: [`${dir}/derived/top.csv`] });
        expect(readFileSync(join(root, dir, "scripts/toolu_1.js"), "utf8")).toBe(code);
        expect(readFileSync(join(root, dir, "derived/top.csv"), "utf8")).toBe("gene,padj\nTP53,0.001\nKIT,0.03\n");
    });

    test("names the script and its file with the line of the agent, and keeps the words of a file that it only writes again", async () => {
        const named: SessionFileNames[] = [];
        // The key is in two parts, thus the secret scan of the repository does not read it as a key.
        const splitKey = ["ghp_", "x7Kq2ZmR9tLw4VbN 8cYh3JpGd6TsXe1UaWo5"].join("");
        const { tool, ctx } = setup((names) => {
            named.push(names);
            return okAsync(undefined);
        });
        const dir = conversationSessionDir(THREAD);

        (await tool.execute({ description: "Significant genes", code }, ctx))._unsafeUnwrap();
        (await tool.execute({ description: `The same genes, api_key=hunter2hunter2, ${splitKey}`, code }, { ...ctx, invocationId: "toolu_2" }))._unsafeUnwrap();

        expect(named.map(({ paths }) => paths)).toEqual([[`${dir}/scripts/toolu_1.js`, `${dir}/derived/top.csv`], [`${dir}/scripts/toolu_2.js`]]);
        expect(named[0]?.title).toBe("Significant genes");
        expect(named[1]?.title).toStartWith("The same genes");
        expect(named[1]?.title).not.toContain("hunter2");
        expect(named[1]?.title).not.toContain("x7Kq2ZmR9tLw4VbN");
    });

    test("gives its result when the store of the names fails", async () => {
        const { tool, ctx } = setup(() => errAsync({ reason: "the store does not answer" }));

        expect((await tool.execute({ description: "Significant genes", code }, ctx))._unsafeUnwrap()).toMatchObject({ ok: true, value: 2 });
    });

    test("gives no value for a nested call, in an event or in a frame", async () => {
        const { tool, ctx } = setup();
        const seen: Array<Parameters<EmitFn>[0]> = [];

        (await tool.execute({ description: "Significant genes", code }, { ...ctx, emit: (event) => void seen.push(event) }))._unsafeUnwrap();

        const nested = seen.filter((event) => event.type === "tool-started" || event.type === "tool-finished");
        expect(nested.map((event) => event.type)).toContain("tool-started");
        expect(nested.map((event) => event.type)).toContain("tool-finished");
        for (const event of nested) {
            for (const key of ["input", "result", "error"]) expect(key in event).toBe(false);
            const frame = parseUnknownRecord(toChatFrame(event, { agentId: RUN_SCRIPT_TOOL_ID, callPath: ["conversation-agent", RUN_SCRIPT_TOOL_ID] }));
            expect(frame).toBeDefined();
            for (const key of ["input", "result", "error"]) expect(frame?.[key]).toBeUndefined();
        }
    });

    test("streams each nested call under the run_script call, and shows the derived file and the script in one card", async () => {
        const { tool, ctx, emitted } = setup();

        (await tool.execute({ description: "Significant genes", code }, ctx))._unsafeUnwrap();

        const source = { agentId: RUN_SCRIPT_TOOL_ID, callPath: ["conversation-agent", RUN_SCRIPT_TOOL_ID], invocationId: "toolu_1" };
        expect(emitted).toContainEqual(
            expect.objectContaining({ type: "tool-started", source, toolUseId: "toolu_1:1", name: "read_table", detail: "runs/r1/s1/output/de.csv" }),
        );
        expect(emitted).toContainEqual(expect.objectContaining({ type: "tool-finished", source, toolUseId: "toolu_1:1", outcome: "ok", detail: "3 rows" }));
        expect(emitted).toContainEqual(
            expect.objectContaining({ type: "tool-finished", source, toolUseId: "toolu_1:2", name: "write_derived", outcome: "ok" }),
        );
        const parts = emitted.filter((event) => {
            const part = z.object({ type: z.string(), transient: z.boolean().optional() }).safeParse(event).data;
            return part?.type.startsWith("data-") === true && part.transient !== true;
        });
        const dir = conversationSessionDir(THREAD);
        expect(parts).toMatchObject([
            { type: "data-subagent-activity", data: { toolCallId: "toolu_1", entries: [{ tool: "read_table" }, { tool: "write_derived" }] } },
            {
                type: "data-file-reference",
                data: { title: "Significant genes", files: [{ path: `${dir}/derived/top.csv` }, { path: `${dir}/scripts/toolu_1.js` }] },
            },
        ]);
    });

    test("a live copy of the nested calls goes at the first call, and the stored part goes at the end", async () => {
        const { tool, ctx, emitted } = setup();

        (await tool.execute({ description: "Derives a table", code }, ctx))._unsafeUnwrap();

        const Activity = z.object({ type: z.literal("data-subagent-activity"), transient: z.boolean().optional() });
        const copies = emitted.flatMap((event) => {
            const part = Activity.safeParse(event);
            return part.success ? [part.data] : [];
        });
        // Both nested calls end inside one interval, thus one live copy goes, and the stored part closes the call.
        expect(copies).toEqual([{ type: "data-subagent-activity", transient: true }, { type: "data-subagent-activity" }]);
        expect(emitted[emitted.findIndex((event) => Activity.safeParse(event).success)]).toMatchObject({
            data: { toolCallId: "toolu_1", entries: [{ tool: "read_table" }] },
        });
    });

    test("the fold of the call record gives provenance the script, the table it read, and the file it derived", async () => {
        const { tool, ctx } = setup();

        const result = (await tool.execute({ description: "Derives a table", code }, ctx))._unsafeUnwrap();
        tool.foldCallRecord?.(readToolCallRecord(result), { model: "test-model" }, makeSession(), "test-tool-call");

        const dir = conversationSessionDir(THREAD);
        expect(events).toMatchObject([
            {
                type: "run-script",
                analysisId: "analysis-001",
                threadId: THREAD,
                invocationId: "toolu_1",
                script: { path: `${dir}/scripts/toolu_1.js` },
                reads: [{ path: "runs/r1/s1/output/de.csv" }],
                writes: [{ path: `${dir}/derived/top.csv` }],
                tools: ["read_table", "write_derived"],
                ok: true,
            },
        ]);
    });

    test("a script that meets an outage after a write gives its card and its record, and then the outage", async () => {
        const { tool, ctx, emitted } = setup();
        const outageCode = `
            await tools.write_derived({ name: "top.csv", rows: [{ gene: "TP53" }] });
            try { await tools.vault({}); } catch {}
            return 1;
        `;

        const failed: unknown = await tool.execute({ description: "Significant genes", code: outageCode }, ctx).then(
            () => undefined,
            (failure: unknown) => failure,
        );
        tool.foldCallRecord?.(readToolCallRecord(failed), { model: "test-model" }, makeSession(), "test-tool-call");

        expect(failed).toMatchObject({ name: "HostOutage", message: "the vault does not answer" });
        const dir = conversationSessionDir(THREAD);
        const cards = emitted.filter((event) => z.object({ type: z.literal("data-file-reference") }).safeParse(event).success);
        expect(cards).toMatchObject([{ data: { files: [{ path: `${dir}/derived/top.csv` }, { path: `${dir}/scripts/toolu_1.js` }] } }]);
        expect(events).toMatchObject([
            {
                type: "run-script",
                invocationId: "toolu_1",
                writes: [{ path: `${dir}/derived/top.csv` }],
                tools: ["write_derived", "vault"],
                ok: false,
            },
        ]);
    });

    test("a script that meets a refused credential after a write gives its card and its record, and then the refusal", async () => {
        const { tool, ctx, emitted } = setup();
        const refusedCode =
            'await tools.write_derived({ name: "top.csv", rows: [{ gene: "TP53" }] }); try { await tools.vault({}); } catch (failure) { await tools.write_derived({ name: "seen.csv", rows: [{ seen: String(failure.message) }] }); } return 1;';
        const before = vaultFailure;
        vaultFailure = new CredentialRefused("the mandate is closed");
        try {
            const failed: unknown = await tool.execute({ description: "Derives a table", code: refusedCode }, ctx).then(
                () => undefined,
                (failure: unknown) => failure,
            );
            tool.foldCallRecord?.(readToolCallRecord(failed), { model: "test-model" }, makeSession(), "test-tool-call");

            expect(failed).toMatchObject({ name: "CredentialRefused", message: "the mandate is closed" });
            const dir = conversationSessionDir(THREAD);
            const writes = [{ path: `${dir}/derived/top.csv` }, { path: `${dir}/derived/seen.csv` }];
            const cards = emitted.filter((event) => z.object({ type: z.literal("data-file-reference") }).safeParse(event).success);
            expect(cards).toMatchObject([{ data: { files: [...writes, { path: `${dir}/scripts/toolu_1.js` }] } }]);
            expect(events).toMatchObject([{ type: "run-script", writes, ok: false }]);
            // The reason of the host is for the log only, and the script can write what it catches.
            expect(readFileSync(join(root, dir, "derived/seen.csv"), "utf8")).not.toContain("mandate");
        } finally {
            vaultFailure = before;
        }
    });

    test("a card that does not reach the stream does not replace the outage, and the record stays", async () => {
        const { tool, ctx } = setup();
        const outageCode = 'await tools.write_derived({ name: "top.csv", rows: [{ gene: "TP53" }] }); await tools.vault({});';
        const emit: EmitFn = (frame) => {
            if (frame.type === "data-file-reference") throw new Error("the stream does not answer");
        };

        const failed: unknown = await tool.execute({ description: "Derives a table", code: outageCode }, { ...ctx, emit }).then(
            () => undefined,
            (failure: unknown) => failure,
        );

        expect(failed).toMatchObject({ name: "HostOutage" });
        expect(readToolCallRecord(failed)).toMatchObject({ run: { ok: false, writes: [{ path: `${conversationSessionDir(THREAD)}/derived/top.csv` }] } });
    });

    test("an activity part that does not reach the stream does not take the card of the files with it", async () => {
        const { tool, ctx } = setup();
        const outageCode = 'await tools.write_derived({ name: "top.csv", rows: [{ gene: "TP53" }] }); await tools.vault({});';
        const shown: string[] = [];
        const emit: EmitFn = (frame) => {
            if (frame.type === "data-subagent-activity") throw new Error("the stream does not answer");
            shown.push(frame.type);
        };

        await expect(tool.execute({ description: "Derives a table", code: outageCode }, { ...ctx, emit })).rejects.toMatchObject({ name: "HostOutage" });

        expect(shown).toContain("data-file-reference");
    });

    test.each([
        ["a cancel of the workflow", new DBOSErrors.DBOSWorkflowCancelledError("w-1")],
        ["a stop", new DOMException("stopped", "AbortError")],
    ])("%s at the end of the script wins over the outage", async (_name, fatal) => {
        const { tool, ctx } = setup();
        const outageCode = 'await tools.write_derived({ name: "top.csv", rows: [{ gene: "TP53" }] }); await tools.vault({});';
        const emit: EmitFn = (frame) => {
            if (frame.type === "data-file-reference") throw fatal;
        };

        await expect(tool.execute({ description: "Derives a table", code: outageCode }, { ...ctx, emit })).rejects.toBe(fatal);
    });

    test("a script that catches an outage reads no reason of the host", async () => {
        const { tool, ctx } = setup();
        const outageCode = `
            try { await tools.vault({}); } catch (failure) {
                await tools.write_derived({ name: "why.csv", rows: [{ why: String(failure.message) }] });
            }
        `;

        await expect(tool.execute({ description: "Derives a table", code: outageCode }, ctx)).rejects.toMatchObject({ message: "the vault does not answer" });

        const written = readFileSync(join(root, conversationSessionDir(THREAD), "derived/why.csv"), "utf8");
        expect(written).toContain("a service of the host does not answer");
        expect(written).not.toContain("vault");
    });

    test("the description names the call, and the result names the tools that the script called", () => {
        const { tool } = setup();

        expect(tool.describeCall?.({ description: "Significant genes", code })).toBe("Significant genes");
        expect(tool.describeResult?.({ description: "Significant genes", code }, { ok: true, output: "", calls: [{ tool: "read_table", ok: true }] })).toBe(
            "Significant genes (read_table)",
        );
    });
});

describe("withRunScript", () => {
    const agent: AgentDefinition = { id: "a", systemPrompt: "s", model: "m", tools: [pubmed], maxIterations: 3 };

    test("adds run_script after the tools of the agent", () => {
        const expanded = withRunScript({ ...agent, scriptTools: [searchGene] });

        expect(expanded.tools.map((tool) => tool.id)).toEqual(["pubmed", RUN_SCRIPT_TOOL_ID]);
    });

    test("leaves an agent with no script tools as it is", () => {
        expect(withRunScript(agent)).toBe(agent);
        expect(withRunScript({ ...agent, scriptTools: [] }).tools).toEqual([pubmed]);
    });

    test("refuses a script tool that must run as its own durable step", () => {
        const exec: Tool = { ...pubmed, ownStep: true };

        expect(() => withRunScript({ ...agent, scriptTools: [exec] })).toThrow("the script tool pubmed of agent a must run as its own durable step");
    });

    test("refuses a quiet script tool", () => {
        const hush: Tool = { ...pubmed, quiet: true };

        expect(() => withRunScript({ ...agent, scriptTools: [hush] })).toThrow(
            "the script tool pubmed of agent a is quiet, but a script shows each of its calls",
        );
    });

    test("refuses a script tool that asks an approval", () => {
        const asking = defineTool({
            id: "write_note",
            description: "Write a note.",
            inputSchema: z.object({ text: z.string() }),
            view: "none",
            describeCall: "none",
            approval: () => ({ title: "Write", command: "write" }),
            execute: () => Promise.resolve(ok({ written: true })),
        });

        expect(() => withRunScript({ ...agent, scriptTools: [asking] })).toThrow("the script tool write_note of agent a asks an approval or starts a workflow");
    });
});

describe("run_script in the loop", () => {
    test("a request declares run_script and not the script tools, and the script result reaches the next request", async () => {
        const model = scriptedModel([
            callTools(
                toolCall("c1", RUN_SCRIPT_TOOL_ID, {
                    description: "A script.",
                    code: 'const r = await tools.pubmed({ query: "FOXP3" }); return r.totalFound;',
                }),
            ),
            reply([text("Three papers.")]),
        ]);
        const agent: AgentDefinition = { id: "a", systemPrompt: "s", model: "m", tools: [searchGene], scriptTools: [pubmed], maxIterations: 3 };

        const result = await runLoop(agent, [], makeSession(), {
            provider: model.provider,
            signal: new AbortController().signal,
            emit: () => undefined,
            turnInput: [{ role: "user", content: "How many?" }],
        });

        expect(model.calls[0]?.tools?.map((tool) => tool.name)).toEqual(["search_gene", RUN_SCRIPT_TOOL_ID]);
        expect(JSON.stringify(model.calls[1]?.prompt)).toContain('"value":3');
        expect(result.steps[0]?.calls[0]).toMatchObject({
            toolName: RUN_SCRIPT_TOOL_ID,
            output: { outcome: "ok", value: { ok: true, value: 3, calls: [{ tool: "pubmed", ok: true }] } },
        });
    });
});

describe("run_script — the values of a call", () => {
    async function callOf(code: unknown) {
        const model = scriptedModel([callTools(toolCall("c1", RUN_SCRIPT_TOOL_ID, code)), reply([text("done")])]);
        const agent: AgentDefinition = { id: "a", systemPrompt: "s", model: "m", tools: [], scriptTools: [pubmed], maxIterations: 3 };
        const events: Parameters<EmitFn>[0][] = [];
        await runLoop(agent, [], makeSession(), {
            provider: model.provider,
            signal: new AbortController().signal,
            emit: (event) => {
                events.push(event);
            },
            turnInput: [{ role: "user", content: "go" }],
        });
        const started = events.find((event) => event.type === "tool-started" && event.name === RUN_SCRIPT_TOOL_ID);
        const finished = events.find((event) => event.type === "tool-finished" && event.name === RUN_SCRIPT_TOOL_ID);
        if (started?.type !== "tool-started" || finished?.type !== "tool-finished") throw new Error("the loop emitted no event pair for run_script");
        return { started, finished };
    }

    test("shows the code of the script as javascript code", async () => {
        const { started } = await callOf({ description: "A script.", code: "return 1 + 1" });

        expect(started.input).toEqual({ kind: "code", language: "javascript", text: "return 1 + 1", cut: false });
    });

    test("shows the output, then the value of a script that succeeded", async () => {
        const { finished } = await callOf({ description: "A script.", code: 'text("hello"); return { n: 2 };' });

        expect(finished.outcome).toBe("ok");
        expect(finished.result).toEqual({
            kind: "fields",
            fields: [
                { name: "output", kind: "text", text: "hello", cut: false },
                { name: "value", kind: "json", text: '{"n":2}', cut: false },
            ],
        });
    });

    test("leaves out the output of a script that printed nothing, and the value of a script that returned nothing", async () => {
        const returned = await callOf({ description: "A script.", code: "return 5" });
        const printed = await callOf({ description: "A script.", code: 'text("only")' });

        expect(returned.finished.result).toEqual({ kind: "fields", fields: [{ name: "value", kind: "json", text: "5", cut: false }] });
        expect(printed.finished.result).toEqual({ kind: "fields", fields: [{ name: "output", kind: "text", text: "only", cut: false }] });
    });

    test("gives no result for a script that printed nothing and returned nothing", async () => {
        const { finished } = await callOf({ description: "A script.", code: "const x = 1;" });

        expect(finished.outcome).toBe("ok");
        expect(finished.result).toBeUndefined();
    });

    test("shows the failure first, then the output, of a failed script that is an ok outcome", async () => {
        const { finished } = await callOf({ description: "A script.", code: 'text("start"); throw new Error("boom");' });

        expect(finished.outcome).toBe("ok");
        expect(finished.result).toMatchObject({
            kind: "fields",
            fields: [
                { name: "error", kind: "text" },
                { name: "output", kind: "text", text: "start" },
            ],
        });
        const failure = finished.result?.kind === "fields" ? finished.result.fields[0] : undefined;
        expect(failure?.kind === "text" ? failure.text : "").toContain("boom");
    });

    test("names no nested call in the result", async () => {
        const { finished } = await callOf({ description: "A script.", code: 'await tools.pubmed({ query: "FOXP3" }); return 1;' });

        expect(finished.result).toEqual({ kind: "fields", fields: [{ name: "value", kind: "json", text: "1", cut: false }] });
        expect(JSON.stringify(finished.result)).not.toContain("pubmed");
    });

    test("shows the error text of a call that ended in error", async () => {
        const { finished } = await callOf({ notCode: true });

        expect(finished.outcome).toBe("error");
        expect(finished.error?.kind).toBe("text");
        expect(finished.result).toBeUndefined();
    });
});
