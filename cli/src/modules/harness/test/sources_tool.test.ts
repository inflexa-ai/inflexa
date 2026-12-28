import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DETAIL_MAX_LENGTH, type AskRequest, type ToolContext } from "@inflexa-ai/harness";

import { db } from "../../../db/primary.ts";
import { getAnalysis, getProjectSource, listItemsOfSource } from "../../../db/primary_query.ts";
import { str256 } from "../../../lib/types.ts";
import { buildAgentSession, buildToolContext } from "../../../test_support/builders.ts";
import { freshDb, itemsOf } from "../../../test_support/db.ts";
import { createAnalysis } from "../../analysis/analysis.ts";
import { createManageSourcesTool, type ManageSourcesToolOpts } from "../sources_tool.ts";

type ManageSourcesTool = ReturnType<typeof createManageSourcesTool>;
type ManageSourcesInput = Parameters<ManageSourcesTool["execute"]>[0];

/** The sources whose pass an attach queued, in order. */
const queuedPasses: string[] = [];

/** A copy probe of a sources dir that links, on the device of every path: no copy warning. The queue records each pass. */
const LINKING: ManageSourcesToolOpts = {
    copyProbe: { sourcesDir: "/sources", links: () => Promise.resolve(true), deviceOf: () => Promise.resolve(1) },
    queuePass: (sourceId) => queuedPasses.push(sourceId),
};

function ctxFor(analysisId: string): ToolContext {
    return buildToolContext(buildAgentSession({ scope: { kind: "analysis", analysisId, projectId: "p-test" } }));
}

/**
 * Run one call the way the loop runs it: the approval hook, then the decision of the person on its request, then
 * `execute`. Gives the result and the request that the person saw, or `undefined` when the tool asked nothing.
 */
async function runCall(
    tool: ManageSourcesTool,
    input: ManageSourcesInput,
    analysisId: string,
): Promise<{ result: Awaited<ReturnType<ManageSourcesTool["execute"]>>; request: AskRequest | undefined }> {
    const ctx = ctxFor(analysisId);
    const request = await tool.approval?.(input, { invocationId: ctx.invocationId, session: ctx.session });
    return { result: await tool.execute(input, ctx), request };
}

/** The real paths of the items of the Local files of the project of `analysisId`, in the order of their entries. */
function sourcePaths(analysisId: string): string[] {
    return itemsOf(getAnalysis(analysisId)._unsafeUnwrap()?.projectId ?? "").map((item) => item.path);
}

/** The consent to a copy of each item of the Local files of the project of `analysisId`, in the order of the walk. */
function consentsOf(analysisId: string): boolean[] {
    const source = getProjectSource(getAnalysis(analysisId)._unsafeUnwrap()?.projectId ?? "")._unsafeUnwrap();
    return source === null
        ? []
        : listItemsOfSource(source.source.id, "", 100)
              ._unsafeUnwrap()
              .map((item) => item.copyAllowed);
}

/**
 * One analysis in a new temp folder for each test, with a fresh database. Read `dir` and `analysisId` inside a test,
 * because the beforeEach of each test replaces them.
 */
function useAnalysis() {
    let dir = "";
    let analysisId = "";
    beforeEach(async () => {
        freshDb();
        queuedPasses.length = 0;
        dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-ms-")));
        analysisId = (await createAnalysis({ cwd: dir, name: str256("ms")._unsafeUnwrap() }))._unsafeUnwrap().analysis.id;
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });
    return {
        get dir(): string {
            return dir;
        },
        get analysisId(): string {
            return analysisId;
        },
    };
}

describe("manage_sources: the agent attaches a source only after the approval of the person", () => {
    const analysis = useAnalysis();
    const tool = createManageSourcesTool(LINKING);

    test("an attach in the folder of the analysis waits for the person", async () => {
        const ctx = ctxFor(analysis.analysisId);
        const input = { action: "add" as const, paths: ["."] };
        const request = await tool.approval?.(input, { invocationId: ctx.invocationId, session: ctx.session });

        expect(request?.command).toBe(`add: ${analysis.dir}`);
        expect(sourcePaths(analysis.analysisId)).toEqual([]);

        const result = (await tool.execute(input, ctx))._unsafeUnwrap();
        const projectId = getAnalysis(analysis.analysisId)._unsafeUnwrap()?.projectId ?? "";
        const sourceId = getProjectSource(projectId)._unsafeUnwrap()?.source.id ?? "";
        const entry = analysis.dir.slice(analysis.dir.lastIndexOf("/") + 1);
        expect(result).toEqual({ status: "added", sourceId, items: [{ path: analysis.dir, entry, isDir: true }] });
        expect(sourcePaths(analysis.analysisId)).toEqual([analysis.dir]);
        // The add queues the pass of the source, as the add route does.
        expect(queuedPasses).toEqual([sourceId]);
    });

    test("no standing grant: each attach asks with a new grant key", async () => {
        writeFileSync(join(analysis.dir, "a.csv"), "x\n");
        writeFileSync(join(analysis.dir, "b.csv"), "x\n");

        const first = await runCall(tool, { action: "add", paths: ["a.csv"] }, analysis.analysisId);
        const second = await runCall(tool, { action: "add", paths: ["b.csv"] }, analysis.analysisId);

        expect(first.request?.grantKey).toStartWith("manage_sources:add:");
        expect(second.request?.grantKey).toStartWith("manage_sources:add:");
        expect(second.request?.grantKey).not.toBe(first.request?.grantKey);
        expect(sourcePaths(analysis.analysisId)).toEqual([join(analysis.dir, "a.csv"), join(analysis.dir, "b.csv")]);
    });

    test("scenario: The agent cannot remove an item: the input refuses each action but list and add", async () => {
        mkdirSync(join(analysis.dir, "counts"));
        (await runCall(tool, { action: "add", paths: ["counts"] }, analysis.analysisId)).result._unsafeUnwrap();

        for (const action of ["detach", "remove", "rm"]) {
            expect(tool.inputSchema.safeParse({ action, paths: ["counts"] }).success).toBe(false);
        }
        expect(sourcePaths(analysis.analysisId)).toEqual([join(analysis.dir, "counts")]);
    });

    test("a relative path of the agent joins the folder of the analysis", async () => {
        mkdirSync(join(analysis.dir, "counts"));

        const bare = await runCall(tool, { action: "add", paths: ["counts"] }, analysis.analysisId);
        const dotted = await runCall(tool, { action: "add", paths: ["./counts"] }, analysis.analysisId);

        expect(bare.request?.command).toBe(`add: ${join(analysis.dir, "counts")}`);
        expect(dotted.request?.command).toBe(`add: ${join(analysis.dir, "counts")}`);
        expect(sourcePaths(analysis.analysisId)).toEqual([join(analysis.dir, "counts")]);
    });

    test("a link cannot carry an attach of the agent: no request, no new source", async () => {
        const other = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-ms-other-")));
        try {
            symlinkSync(other, join(analysis.dir, "ref"));

            const relative = await runCall(tool, { action: "add", paths: ["ref"] }, analysis.analysisId);
            const absolute = await runCall(tool, { action: "add", paths: [join(analysis.dir, "ref")] }, analysis.analysisId);

            for (const call of [relative, absolute]) {
                expect(call.request).toBeUndefined();
                expect(call.result._unsafeUnwrap()).toMatchObject({ status: "refused" });
            }
            expect(relative.result._unsafeUnwrap()).toMatchObject({ path: "ref" });
            expect(sourcePaths(analysis.analysisId)).toEqual([]);
        } finally {
            rmSync(other, { recursive: true, force: true });
        }
    });

    test("a hidden path and a path that does not exist ask nothing and attach nothing", async () => {
        writeFileSync(join(analysis.dir, ".env"), "SECRET=1\n");

        for (const path of [".env", "ghost.csv"]) {
            const call = await runCall(tool, { action: "add", paths: [path] }, analysis.analysisId);
            expect(call.request).toBeUndefined();
            expect(call.result._unsafeUnwrap()).toMatchObject({ status: "refused", path });
        }
        expect(sourcePaths(analysis.analysisId)).toEqual([]);
    });

    test("a path that appears after an approval that asked nothing attaches nothing", async () => {
        const ctx = ctxFor(analysis.analysisId);
        const input = { action: "add" as const, paths: ["later"] };
        const request = await tool.approval?.(input, { invocationId: ctx.invocationId, session: ctx.session });
        mkdirSync(join(analysis.dir, "later"));

        const result = (await tool.execute(input, ctx))._unsafeUnwrap();

        expect(request).toBeUndefined();
        expect(result.status).toBe("not_approved");
        expect(sourcePaths(analysis.analysisId)).toEqual([]);
        expect(queuedPasses).toEqual([]);
    });

    test("an attach of a call whose approval this tool did not ask attaches nothing", async () => {
        mkdirSync(join(analysis.dir, "counts"));
        const asked = ctxFor(analysis.analysisId);
        const other = { ...ctxFor(analysis.analysisId), invocationId: "another-call" };
        const input = { action: "add" as const, paths: ["counts"] };
        await tool.approval?.(input, { invocationId: asked.invocationId, session: asked.session });

        expect((await tool.execute(input, other))._unsafeUnwrap()).toEqual({ status: "not_approved" });
        expect(sourcePaths(analysis.analysisId)).toEqual([]);
    });

    test("a file that becomes a folder after the approval attaches nothing", async () => {
        const path = join(analysis.dir, "counts");
        writeFileSync(path, "x\n");
        const ctx = ctxFor(analysis.analysisId);
        const input = { action: "add" as const, paths: ["counts"] };
        await tool.approval?.(input, { invocationId: ctx.invocationId, session: ctx.session });
        rmSync(path);
        mkdirSync(path);

        expect((await tool.execute(input, ctx))._unsafeUnwrap()).toEqual({ status: "not_approved" });
        expect(sourcePaths(analysis.analysisId)).toEqual([]);
        expect(queuedPasses).toEqual([]);
    });

    test("an approval in one project attaches nothing to another project through a call with the same id", async () => {
        const counts = join(analysis.dir, "counts");
        mkdirSync(counts);
        const otherDir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-ms-other-")));
        try {
            const otherId = (await createAnalysis({ cwd: otherDir, name: str256("other")._unsafeUnwrap() }))._unsafeUnwrap().analysis.id;
            const asked = ctxFor(analysis.analysisId);
            const other = { ...ctxFor(otherId), invocationId: asked.invocationId };
            const input = { action: "add" as const, paths: [counts] };
            await tool.approval?.(input, { invocationId: asked.invocationId, session: asked.session });

            expect((await tool.execute(input, other))._unsafeUnwrap()).toEqual({ status: "not_approved" });
            expect(sourcePaths(otherId)).toEqual([]);
        } finally {
            rmSync(otherDir, { recursive: true, force: true });
        }
    });

    test("an add of more paths than one request can name is refused by the input", () => {
        const paths = Array.from({ length: 1001 }, (_, index) => `p${index}`);
        expect(tool.inputSchema.safeParse({ action: "add", paths }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ action: "add", paths: paths.slice(1) }).success).toBe(true);
    });

    test("the request shows the copy warning when the sources dir cannot link", async () => {
        writeFileSync(join(analysis.dir, "a.csv"), "x\n");
        const copying = createManageSourcesTool({ ...LINKING, copyProbe: { ...LINKING.copyProbe, links: () => Promise.resolve(false) } });

        const call = await runCall(copying, { action: "add", paths: ["a.csv"] }, analysis.analysisId);

        expect(call.request?.detail).toContain("cannot link files");
        expect(call.result._unsafeUnwrap()).toMatchObject({ status: "added" });
        expect(consentsOf(analysis.analysisId)).toEqual([true]);
    });

    test("the request shows no copy warning when the sources dir links on the device of the path", async () => {
        writeFileSync(join(analysis.dir, "a.csv"), "x\n");

        const call = await runCall(tool, { action: "add", paths: ["a.csv"] }, analysis.analysisId);

        expect(call.request?.detail).toBe("Each analysis of the project can read these files. The agent asks again for each add.");
        expect(consentsOf(analysis.analysisId)).toEqual([false]);
    });

    test("an attach with no path asks nothing and attaches nothing", async () => {
        const call = await runCall(tool, { action: "add", paths: [] }, analysis.analysisId);

        expect(call.request).toBeUndefined();
        expect(call.result._unsafeUnwrap()).toEqual({ status: "error", message: "add requires at least one path" });
    });

    test("list gives the sources of the project, newest attach first, with no request", async () => {
        mkdirSync(join(analysis.dir, "counts"));
        writeFileSync(join(analysis.dir, "meta.tsv"), "x\n");
        (await runCall(tool, { action: "add", paths: ["counts"] }, analysis.analysisId)).result._unsafeUnwrap();
        (await runCall(tool, { action: "add", paths: ["meta.tsv"] }, analysis.analysisId)).result._unsafeUnwrap();

        const call = await runCall(tool, { action: "list" }, analysis.analysisId);

        expect(call.request).toBeUndefined();
        const dirName = analysis.dir.slice(analysis.dir.lastIndexOf("/") + 1);
        expect(call.result._unsafeUnwrap()).toEqual({
            status: "listed",
            items: [
                { path: join(analysis.dir, "counts"), entry: "counts", isDir: true },
                { path: join(analysis.dir, "meta.tsv"), entry: `${dirName}/meta.tsv`, isDir: false },
            ],
            total: 2,
        });
    });

    test("list tells how many links the last pass left out", async () => {
        writeFileSync(join(analysis.dir, "meta.tsv"), "x\n");
        (await runCall(tool, { action: "add", paths: ["meta.tsv"] }, analysis.analysisId)).result._unsafeUnwrap();
        const projectId = getAnalysis(analysis.analysisId)._unsafeUnwrap()?.projectId ?? "";
        const sourceId = getProjectSource(projectId)._unsafeUnwrap()?.source.id ?? "";
        db()._unsafeUnwrap().query("INSERT INTO source_states (source_id) VALUES (?)").run(sourceId);
        db()
            ._unsafeUnwrap()
            .query("INSERT INTO source_reports (source_id, report) VALUES (?, ?)")
            .run(sourceId, JSON.stringify({ counts: { files: 1, link: 1 } }));

        const call = await runCall(tool, { action: "list" }, analysis.analysisId);

        expect(call.result._unsafeUnwrap()).toMatchObject({
            status: "listed",
            total: 1,
            notice: "1 link left out. If a link leads outside its folder, add the folder or file that it leads to. If it leads inside, its files are already there, under their own folder.",
        });
    });

    test("reports no_analysis when the scoped analysis row is gone", async () => {
        const call = await runCall(tool, { action: "list" }, randomUUIDv7());
        expect(call.result._unsafeUnwrap()).toEqual({ status: "no_analysis" });
    });

    test("an attach after the folder of the analysis is gone reports no_anchor and asks nothing", async () => {
        rmSync(analysis.dir, { recursive: true, force: true });

        const call = await runCall(tool, { action: "add", paths: ["a.csv"] }, analysis.analysisId);

        expect(call.request).toBeUndefined();
        expect(call.result._unsafeUnwrap()).toEqual({ status: "no_anchor" });
    });
});

describe("manage_sources: describeCall", () => {
    const tool = createManageSourcesTool(LINKING);

    /** Read the hook the way the harness emit site reads it. */
    function describeCall(input: ManageSourcesInput): string | undefined {
        expect(typeof tool.describeCall).toBe("function");
        return tool.describeCall?.(input);
    }

    test("an add enumerates what fits on one line", () => {
        expect(describeCall({ action: "add", paths: ["counts.csv"] })).toBe("add counts.csv");
        // A count is not the gate: five short names still fit.
        expect(describeCall({ action: "add", paths: ["a.csv", "b.csv", "c.csv", "d.csv", "e.csv"] })).toBe("add a.csv, b.csv, c.csv, d.csv, e.csv");
    });

    test("a list too long for the cap becomes a count, never a cut path", () => {
        // The harness would cut mid-path and mark it, which names a file that does not exist.
        const long = [
            "/Users/alice/data/experiments/rnaseq/batch-02/counts_matrix_filtered.csv",
            "/Users/alice/data/experiments/rnaseq/batch-02/sample_metadata.tsv",
        ];
        expect(describeCall({ action: "add", paths: long })).toBe("add 2 paths");

        const atCap = "x".repeat(DETAIL_MAX_LENGTH - "add ".length);
        expect(Array.from(describeCall({ action: "add", paths: [atCap] }) ?? "").length).toBe(DETAIL_MAX_LENGTH);
        expect(describeCall({ action: "add", paths: [`${atCap}y`] })).toBe("add 1 path");
    });

    test("a call with no paths is described by its action alone", () => {
        expect(describeCall({ action: "list" })).toBe("list");
        expect(describeCall({ action: "add" })).toBe("add");
        expect(describeCall({ action: "add", paths: [] })).toBe("add");
    });
});

describe("manage_sources: view", () => {
    const analysis = useAnalysis();
    const tool = createManageSourcesTool(LINKING);

    test("an attach call shows its input and its result, and the view declares the error", async () => {
        writeFileSync(join(analysis.dir, "data.csv"), "x,y\n1,2\n");
        const input = { action: "add" as const, paths: ["data.csv"] };
        const result = (await runCall(tool, input, analysis.analysisId)).result._unsafeUnwrap();

        const dirName = analysis.dir.slice(analysis.dir.lastIndexOf("/") + 1);
        expect(result).toMatchObject({ status: "added", items: [{ path: join(analysis.dir, "data.csv"), entry: `${dirName}/data.csv`, isDir: false }] });
        expect(tool.view?.input?.(input)).toEqual(input);
        expect(tool.view?.result?.(input, result)).toEqual(result);
        expect(tool.view?.error).toBe(true);
    });
});
