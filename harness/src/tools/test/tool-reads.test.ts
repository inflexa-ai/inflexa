/** The files that each tool of the host says that it read. The provenance log and the lineage of a step take them from here. */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeSha256 } from "../../lib/fs-helpers.js";
import { resolveReportAssetFromInstallation } from "../../report-render/asset-lookup.js";
import { makeToolContext } from "../__fixtures__/tool-context.js";
import { readsOf } from "../__fixtures__/reads.js";
import type { Tool } from "../define-tool.js";
import { messageWith, NO_REGIONS, projectFiles, writeFiles } from "../display/__fixtures__/open-view.js";
import { createLookTool } from "../display/look.js";
import { createShowTool } from "../display/show.js";
import { createRenderTemplateTool } from "../knowledge/render-template.js";
import { createReadScriptTools } from "../script/file-tools.js";
import { createGrepTool } from "../workspace/grep.js";
import { createReadFileTool } from "../workspace/read-file.js";

// The product stops a drawing after 50 s, thus a slow machine must not fail a drawing that the product permits.
setDefaultTimeout(60_000);

const DE = "gene,x,y\r\nISG15,1,2\r\nMYC,2,3\r\n";
const PLOT = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000"/></svg>';
const TEMPLATE = ["---", "name: my-de", "description: Run it.", "entrypoint: run.R", "parameters: []", "---", "", "# DE", ""].join("\n");
const FILES = {
    "own/de.csv": DE,
    "own/other.csv": "gene\nTP53\n",
    "own/plot.svg": PLOT,
    "own/tpl/TEMPLATE.md": TEMPLATE,
    "own/tpl/run.R": "1\n",
    "s1/files/de.csv": DE,
};
const sha = (content: string): string => computeSha256(Buffer.from(content));

let root: string;
beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "tool-reads-")));
    await writeFiles(root, FILES);
});
afterAll(() => rm(root, { recursive: true, force: true }));

function toolsOver(workspaceFs = projectFiles(root)): Map<string, Tool> {
    const resolveAsset = resolveReportAssetFromInstallation;
    const tools: Tool[] = [
        createReadFileTool(workspaceFs),
        createGrepTool(workspaceFs),
        createRenderTemplateTool(workspaceFs),
        createLookTool({ pool: NO_REGIONS, workspaceFs, resolveAsset }),
        createShowTool({ pool: { query: () => Promise.reject(new Error("no plan is under test")) }, workspaceFs, resolveAsset }),
        ...createReadScriptTools({ workspaceFs }),
    ];
    return new Map(tools.map((tool) => [tool.id, tool]));
}

/** Each read as its path, its ranges, and its digest. Each one must have a version. */
async function readsBy(id: string, input: object, tools = toolsOver()) {
    const tool = tools.get(id);
    if (tool === undefined) throw new Error(`no tool ${id}`);
    const outcome = await tool.execute(tool.inputSchema.parse(input), { ...makeToolContext().ctx, messages: messageWith() });
    return readsOf(outcome).map(({ path, read }) => {
        expect(read?.version).toBeTruthy();
        return { path, spans: read?.part?.ranges?.spans, digest: read?.part?.digest };
    });
}

const whole = (path: string, content: string): Read => ({ path, spans: undefined, digest: sha(content) });
const chart = (x: string) => ({ type: "scatter", x, y: "y" });

type Read = Awaited<ReturnType<typeof readsBy>>[number];

describe("a tool says each file that it read", () => {
    test.each<[string, object, Read[]]>([
        ["read_file", { path: "de.csv" }, [whole("de.csv", DE)]],
        ["read_file", { path: "/project/s1/de.csv" }, [whole("/project/s1/de.csv", DE)]],
        // The agent gets the lines with no `\r`, and the digest is the one of `head -n 1` on the disk.
        ["read_file", { path: "de.csv", headLines: 1 }, [{ path: "de.csv", spans: [[0, 9]], digest: sha("gene,x,y\r\n") }]],
        ["grep", { pattern: "TP53", path: "." }, [whole("other.csv", FILES["own/other.csv"])]],
        ["render_template", { path: "tpl" }, [whole("tpl/TEMPLATE.md", TEMPLATE), whole("tpl/run.R", "1\n")]],
        ["read_table", { path: "de.csv" }, [whole("de.csv", DE)]],
        ["look", { view: { kind: "table", path: "de.csv", chart: chart("x") } }, [whole("de.csv", DE)]],
        ["look", { view: { kind: "file", path: "plot.svg" } }, [whole("plot.svg", PLOT)]],
        ["show", { views: [{ view: { kind: "table", path: "de.csv", chart: chart("x") } }] }, [whole("de.csv", DE)]],
    ])("%s %j", async (id, input, expected) => {
        expect(await readsBy(id, input)).toEqual(expected);
    });

    test.each([
        ["read_table", { path: "de.csv", columns: ["lfc"] }],
        ["look", { view: { kind: "table", path: "de.csv", chart: chart("lfc") } }],
        ["show", { views: [{ view: { kind: "table", path: "de.csv", chart: chart("lfc") } }] }],
    ])("also when it fails after its read, because its reason names the columns: %s %j", async (id, input) => {
        expect(await readsBy(id, input)).toEqual([whole("de.csv", DE)]);
    });
});

describe("a tool says no file", () => {
    test.each([
        ["read_file", { path: "gone.csv" }],
        ["read_file", { path: "/project/s2/de.csv" }],
        ["grep", { pattern: "BRCA2", path: "." }],
        ["render_template", { path: "gone" }],
        ["read_table", { path: "gone.csv" }],
        ["look", { view: { kind: "table", path: "gone.csv", chart: chart("x") } }],
        ["show", { views: [{ view: { kind: "file", path: "de.csv" } }] }],
    ])("that it did not find, that it must not see, or that gave nothing: %s %j", async (id, input) => {
        expect(await readsBy(id, input)).toEqual([]);
    });

    test.each([
        ["look", { view: { kind: "table", path: "/project/s1/de.csv", chart: chart("x") } }],
        ["show", { views: [{ view: { kind: "table", path: "/project/s1/de.csv", chart: chart("x") } }] }],
    ])("when the person lost the right to it during the drawing, thus the agent got nothing: %s", async (id, input) => {
        expect(await readsBy(id, input, toolsOver(projectFiles(root, { leavesAfterRead: true })))).toEqual([]);
    });
});
