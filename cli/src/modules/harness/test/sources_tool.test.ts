import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DETAIL_MAX_LENGTH, type AskRequest, type ToolContext } from "@inflexa-ai/harness";
import { MAX_MOUNTED_SOURCES } from "@inflexa-ai/harness/sandbox/mount-plan.js";

import { attachSources } from "../../../db/primary_mutation.ts";
import { getAnalysis, listSourceRefsOfProject } from "../../../db/primary_query.ts";
import { str256 } from "../../../lib/types.ts";
import { buildAgentSession, buildToolContext } from "../../../test_support/builders.ts";
import { freshDb } from "../../../test_support/db.ts";
import { createAnalysis } from "../../analysis/analysis.ts";
import { createManageSourcesTool, type ManageSourcesToolOpts } from "../sources_tool.ts";

type ManageSourcesTool = ReturnType<typeof createManageSourcesTool>;
type ManageSourcesInput = Parameters<ManageSourcesTool["execute"]>[0];

/** The sources whose pass an attach queued, in order. */
const queuedPasses: string[] = [];

/** A copy probe of a sources dir that clones, on the device of every path: no copy warning. The queue records each pass. */
const CLONING: ManageSourcesToolOpts = {
    copyProbe: { sourcesDir: "/sources", clones: () => Promise.resolve(true), deviceOf: () => Promise.resolve(1) },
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

/** The real paths of the sources of the project of `analysisId`, newest attach first. */
function sourcePaths(analysisId: string): string[] {
    const projectId = getAnalysis(analysisId)._unsafeUnwrap()?.projectId ?? "";
    return listSourceRefsOfProject(projectId, 100)
        ._unsafeUnwrap()
        .map((source) => source.path);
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
    const tool = createManageSourcesTool(CLONING);

    test("an attach in the folder of the analysis waits for the person", async () => {
        const ctx = ctxFor(analysis.analysisId);
        const input = { action: "attach" as const, paths: ["."] };
        const request = await tool.approval?.(input, { invocationId: ctx.invocationId, session: ctx.session });

        expect(request?.command).toBe(`attach: ${analysis.dir}`);
        expect(sourcePaths(analysis.analysisId)).toEqual([]);

        const result = (await tool.execute(input, ctx))._unsafeUnwrap();
        expect(result).toEqual({ status: "attached", attached: [{ path: analysis.dir, isDir: true }] });
        expect(sourcePaths(analysis.analysisId)).toEqual([analysis.dir]);
        // The attach queues the pass of the source, as the attach route does.
        const projectId = getAnalysis(analysis.analysisId)._unsafeUnwrap()?.projectId ?? "";
        expect(queuedPasses).toEqual(
            listSourceRefsOfProject(projectId, 10)
                ._unsafeUnwrap()
                .map((source) => source.id),
        );
    });

    test("no standing grant: each attach asks with a new grant key", async () => {
        writeFileSync(join(analysis.dir, "a.csv"), "x\n");
        writeFileSync(join(analysis.dir, "b.csv"), "x\n");

        const first = await runCall(tool, { action: "attach", paths: ["a.csv"] }, analysis.analysisId);
        const second = await runCall(tool, { action: "attach", paths: ["b.csv"] }, analysis.analysisId);

        expect(first.request?.grantKey).toStartWith("manage_sources:attach:");
        expect(second.request?.grantKey).toStartWith("manage_sources:attach:");
        expect(second.request?.grantKey).not.toBe(first.request?.grantKey);
        expect(sourcePaths(analysis.analysisId)).toEqual([join(analysis.dir, "b.csv"), join(analysis.dir, "a.csv")]);
    });

    test("the agent cannot detach: the input refuses each action but list and attach", async () => {
        mkdirSync(join(analysis.dir, "counts"));
        (await runCall(tool, { action: "attach", paths: ["counts"] }, analysis.analysisId)).result._unsafeUnwrap();

        for (const action of ["detach", "remove", "rm"]) {
            expect(tool.inputSchema.safeParse({ action, paths: ["counts"] }).success).toBe(false);
        }
        expect(sourcePaths(analysis.analysisId)).toEqual([join(analysis.dir, "counts")]);
    });

    test("a relative path of the agent joins the folder of the analysis", async () => {
        mkdirSync(join(analysis.dir, "counts"));

        const bare = await runCall(tool, { action: "attach", paths: ["counts"] }, analysis.analysisId);
        const dotted = await runCall(tool, { action: "attach", paths: ["./counts"] }, analysis.analysisId);

        expect(bare.request?.command).toBe(`attach: ${join(analysis.dir, "counts")}`);
        expect(dotted.request?.command).toBe(`attach: ${join(analysis.dir, "counts")}`);
        expect(sourcePaths(analysis.analysisId)).toEqual([join(analysis.dir, "counts")]);
    });

    test("a link cannot carry an attach of the agent: no request, no new source", async () => {
        const other = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-ms-other-")));
        try {
            symlinkSync(other, join(analysis.dir, "ref"));

            const relative = await runCall(tool, { action: "attach", paths: ["ref"] }, analysis.analysisId);
            const absolute = await runCall(tool, { action: "attach", paths: [join(analysis.dir, "ref")] }, analysis.analysisId);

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
            const call = await runCall(tool, { action: "attach", paths: [path] }, analysis.analysisId);
            expect(call.request).toBeUndefined();
            expect(call.result._unsafeUnwrap()).toMatchObject({ status: "refused", path });
        }
        expect(sourcePaths(analysis.analysisId)).toEqual([]);
    });

    test("a path that appears after an approval that asked nothing attaches nothing", async () => {
        const ctx = ctxFor(analysis.analysisId);
        const input = { action: "attach" as const, paths: ["later"] };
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
        const input = { action: "attach" as const, paths: ["counts"] };
        await tool.approval?.(input, { invocationId: asked.invocationId, session: asked.session });

        expect((await tool.execute(input, other))._unsafeUnwrap()).toEqual({ status: "not_approved" });
        expect(sourcePaths(analysis.analysisId)).toEqual([]);
    });

    test("an approval in one project attaches nothing to another project through a call with the same id", async () => {
        const counts = join(analysis.dir, "counts");
        mkdirSync(counts);
        const otherDir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-ms-other-")));
        try {
            const otherId = (await createAnalysis({ cwd: otherDir, name: str256("other")._unsafeUnwrap() }))._unsafeUnwrap().analysis.id;
            const asked = ctxFor(analysis.analysisId);
            const other = { ...ctxFor(otherId), invocationId: asked.invocationId };
            const input = { action: "attach" as const, paths: [counts] };
            await tool.approval?.(input, { invocationId: asked.invocationId, session: asked.session });

            expect((await tool.execute(input, other))._unsafeUnwrap()).toEqual({ status: "not_approved" });
            expect(sourcePaths(otherId)).toEqual([]);
        } finally {
            rmSync(otherDir, { recursive: true, force: true });
        }
    });

    test("an attach of more paths than a project can hold is refused by the input", () => {
        const paths = Array.from({ length: MAX_MOUNTED_SOURCES + 1 }, (_, index) => `p${index}`);
        expect(tool.inputSchema.safeParse({ action: "attach", paths }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ action: "attach", paths: paths.slice(1) }).success).toBe(true);
    });

    test("the request shows the copy warning when the sources dir cannot clone", async () => {
        writeFileSync(join(analysis.dir, "a.csv"), "x\n");
        const copying = createManageSourcesTool({ ...CLONING, copyProbe: { ...CLONING.copyProbe, clones: () => Promise.resolve(false) } });

        const call = await runCall(copying, { action: "attach", paths: ["a.csv"] }, analysis.analysisId);

        expect(call.request?.detail).toContain("cannot clone files");
        expect(call.result._unsafeUnwrap()).toMatchObject({ status: "attached" });
    });

    test("the request shows no copy warning when the sources dir clones on the device of the path", async () => {
        writeFileSync(join(analysis.dir, "a.csv"), "x\n");

        const call = await runCall(tool, { action: "attach", paths: ["a.csv"] }, analysis.analysisId);

        expect(call.request?.detail).toBe("Each analysis of the project can read these sources. The agent asks again for each attach.");
    });

    test("the 65th source is refused before the person is asked, and the project keeps 64", async () => {
        const projectId = getAnalysis(analysis.analysisId)._unsafeUnwrap()?.projectId ?? "";
        const held = Array.from({ length: 64 }, (_, index) => ({ id: randomUUIDv7(), path: `/data/trial/s${index}.csv`, isDir: false }));
        attachSources(projectId, held)._unsafeUnwrap();
        writeFileSync(join(analysis.dir, "s65.csv"), "x\n");

        const call = await runCall(tool, { action: "attach", paths: ["s65.csv"] }, analysis.analysisId);

        expect(call.request).toBeUndefined();
        expect(call.result._unsafeUnwrap()).toEqual({ status: "too_many_sources", current: 64, requested: 1 });
        expect(sourcePaths(analysis.analysisId)).toHaveLength(64);
    });

    test("an attach with no path asks nothing and attaches nothing", async () => {
        const call = await runCall(tool, { action: "attach", paths: [] }, analysis.analysisId);

        expect(call.request).toBeUndefined();
        expect(call.result._unsafeUnwrap()).toEqual({ status: "error", message: "attach requires at least one path" });
    });

    test("list gives the sources of the project, newest attach first, with no request", async () => {
        mkdirSync(join(analysis.dir, "counts"));
        writeFileSync(join(analysis.dir, "meta.tsv"), "x\n");
        (await runCall(tool, { action: "attach", paths: ["counts"] }, analysis.analysisId)).result._unsafeUnwrap();
        (await runCall(tool, { action: "attach", paths: ["meta.tsv"] }, analysis.analysisId)).result._unsafeUnwrap();

        const call = await runCall(tool, { action: "list" }, analysis.analysisId);

        expect(call.request).toBeUndefined();
        expect(call.result._unsafeUnwrap()).toEqual({
            status: "listed",
            sources: [
                { path: join(analysis.dir, "meta.tsv"), isDir: false },
                { path: join(analysis.dir, "counts"), isDir: true },
            ],
            total: 2,
        });
    });

    test("reports no_analysis when the scoped analysis row is gone", async () => {
        const call = await runCall(tool, { action: "list" }, randomUUIDv7());
        expect(call.result._unsafeUnwrap()).toEqual({ status: "no_analysis" });
    });

    test("an attach after the folder of the analysis is gone reports no_anchor and asks nothing", async () => {
        rmSync(analysis.dir, { recursive: true, force: true });

        const call = await runCall(tool, { action: "attach", paths: ["a.csv"] }, analysis.analysisId);

        expect(call.request).toBeUndefined();
        expect(call.result._unsafeUnwrap()).toEqual({ status: "no_anchor" });
    });
});

describe("manage_sources: describeCall", () => {
    const tool = createManageSourcesTool(CLONING);

    /** Read the hook the way the harness emit site reads it. */
    function describeCall(input: ManageSourcesInput): string | undefined {
        expect(typeof tool.describeCall).toBe("function");
        return tool.describeCall?.(input);
    }

    test("an attach enumerates what fits on one line", () => {
        expect(describeCall({ action: "attach", paths: ["counts.csv"] })).toBe("attach counts.csv");
        // A count is not the gate: five short names still fit.
        expect(describeCall({ action: "attach", paths: ["a.csv", "b.csv", "c.csv", "d.csv", "e.csv"] })).toBe("attach a.csv, b.csv, c.csv, d.csv, e.csv");
    });

    test("a list too long for the cap becomes a count, never a cut path", () => {
        // The harness would cut mid-path and mark it, which names a file that does not exist.
        const long = [
            "/Users/alice/data/experiments/rnaseq/batch-02/counts_matrix_filtered.csv",
            "/Users/alice/data/experiments/rnaseq/batch-02/sample_metadata.tsv",
        ];
        expect(describeCall({ action: "attach", paths: long })).toBe("attach 2 paths");

        const atCap = "x".repeat(DETAIL_MAX_LENGTH - "attach ".length);
        expect(Array.from(describeCall({ action: "attach", paths: [atCap] }) ?? "").length).toBe(DETAIL_MAX_LENGTH);
        expect(describeCall({ action: "attach", paths: [`${atCap}y`] })).toBe("attach 1 path");
    });

    test("a call with no paths is described by its action alone", () => {
        expect(describeCall({ action: "list" })).toBe("list");
        expect(describeCall({ action: "attach" })).toBe("attach");
        expect(describeCall({ action: "attach", paths: [] })).toBe("attach");
    });
});

describe("manage_sources: view", () => {
    const analysis = useAnalysis();
    const tool = createManageSourcesTool(CLONING);

    test("an attach call shows its input and its result, and the view declares the error", async () => {
        writeFileSync(join(analysis.dir, "data.csv"), "x,y\n1,2\n");
        const input = { action: "attach" as const, paths: ["data.csv"] };
        const result = (await runCall(tool, input, analysis.analysisId)).result._unsafeUnwrap();

        expect(result).toEqual({ status: "attached", attached: [{ path: join(analysis.dir, "data.csv"), isDir: false }] });
        expect(tool.view?.input?.(input)).toEqual(input);
        expect(tool.view?.result?.(input, result)).toEqual(result);
        expect(tool.view?.error).toBe(true);
    });
});
