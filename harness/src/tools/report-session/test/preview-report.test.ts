/** The tests of the preview tool, over a session in memory, the fixture resolver, and a workspace on disk. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errAsync, okAsync } from "neverthrow";

import { ReportViewSchema } from "../../../contracts/report-view.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import type { ThreadStore } from "../../../memory/thread-store.js";
import type { ActSession, ProvenanceSeam, SessionProvenanceEvent } from "../../../provenance/seam.js";
import type { DraftBlock, DraftDocument } from "../../../report-model/draft.js";
import { computeDraftHash } from "../../../report-model/draft-hash.js";
import { createFixtureResolver } from "../../../report-model/fixture-resolver.js";
import type { ReportSnapshot } from "../../../report-model/reference-resolver.js";
import { readAccessOver } from "../../../workspace/__fixtures__/read-access.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { memorySession, sessionContext, type MemorySession } from "../__fixtures__/session.js";
import { createPreviewReportTool, type PreviewReportResult, type PreviewReportToolDeps } from "../preview-report.js";

const TABLE = { kind: "artifact-table", path: "data/de.csv", hash: "sha256:aa" } as const;
const METRIC: DraftBlock = {
    kind: "metric",
    id: "m1",
    label: "p-value",
    value: { kind: "artifact-value", path: "data/de.csv", hash: "sha256:aa", locator: { column: "padj", row: 0 } },
};
const BLOT = computeSha256(Buffer.from("PNG"));
const figure = (path: string): DraftBlock => ({ kind: "figure", id: "f1", binding: { kind: "artifact-file", path, hash: BLOT }, caption: "A blot" });

const snapshot: ReportSnapshot = {
    artifacts: {
        "data/de.csv": { hash: "sha256:aa", rows: Array.from({ length: 12 }, (_, n) => ({ gene_name: `G${n}`, padj: (n + 1) * 3.81e-7 })) },
        "figures/blot.png": { hash: BLOT },
        "figures/moved.png": { hash: BLOT },
        "figures/blot.tif": { hash: BLOT },
        "figures/absent.png": { hash: BLOT },
        "../outside.png": { hash: BLOT },
    },
};

function draft(...blocks: DraftBlock[]): DraftDocument {
    return { title: "Report", sections: [{ kind: "section", id: "s1", title: "Intro", blocks }] };
}

let root: string;

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "preview-report-"));
    await Bun.write(join(root, "figures/blot.png"), "PNG");
    await writeFile(join(root, "figures/blot.tif"), "TIF");
});

afterAll(() => rm(root, { recursive: true, force: true }));

type Previewed = { readonly result: PreviewReportResult; readonly emitted: unknown[]; readonly session: MemorySession };

async function preview(
    document: DraftDocument,
    deps: Partial<PreviewReportToolDeps> = {},
    session = memorySession("t1", document, snapshot),
): Promise<Previewed> {
    const tool = createPreviewReportTool({
        gateway: session.gateway,
        makeResolver: () => Promise.resolve(createFixtureResolver()),
        readAccess: readAccessOver(root),
        ...deps,
    });
    const { ctx, emitted } = sessionContext("t1");
    return { result: (await tool.execute({}, ctx))._unsafeUnwrap(), emitted, session };
}

describe("a finished draft", () => {
    const document = draft(
        METRIC,
        { kind: "table", id: "t", binding: { ...TABLE, columnLabels: { gene_name: "Gene" } } },
        { kind: "chart", id: "c", chartType: "bar", encoding: { x: "gene_name", y: "padj" }, binding: TABLE },
        figure("figures/blot.png"),
    );

    it("gives each value as the report prints it, and names the chart that needs a look", async () => {
        const { result } = await preview(document);
        if (result.outcome !== "rendered") throw new Error(result.outcome);
        const [metric, table, chart, blot] = result.blocks;
        expect(metric).toEqual({ id: "m1", kind: "metric", label: "p-value", text: "3.8e-7" });
        expect(table).toMatchObject({ id: "t", kind: "table", status: "12 rows", columns: ["Gene", "padj"] });
        if (table?.kind !== "table") throw new Error("no table");
        expect([table.rows.length, table.rows[0]]).toEqual([10, ["G0", "3.8e-7"]]);
        expect(chart).toMatchObject({ id: "c", kind: "chart", type: "bar", axes: ["padj"], points: 12 });
        expect(blot).toEqual({ id: "f1", kind: "figure", path: "figures/blot.png" });
        expect(result.chartsToLookAt).toEqual(["c"]);
    });

    it("saves the view with the hash of the draft, and emits one part and one act", async () => {
        const acts: SessionProvenanceEvent[] = [];
        const sessions: ActSession[] = [];
        const provenance: ProvenanceSeam = {
            emitSessionEvent: (event, session) => {
                acts.push(event);
                sessions.push(session);
            },
        };
        const { session, emitted } = await preview(document, { provenance });
        const documentHash = computeDraftHash(document);
        const saved = session.rendered();
        expect(saved?.hash).toBe(documentHash);
        expect(parseJsonAs(JSON.stringify(saved?.view), ReportViewSchema).values.f1).toEqual({ type: "figure", src: "data:image/png;base64,UE5H" });
        expect(emitted).toHaveLength(1);
        expect(emitted[0]).toMatchObject({ type: "data-report-rendered", data: { id: "test-tool-call", title: "Report" } });
        expect(acts).toEqual([{ type: "preview", by: { model: "test-model" }, analysisId: "analysis-001", threadId: "t1", documentHash }]);
        expect(sessions).toEqual([sessionContext("t1").ctx.session]);
    });

    it("gives no part when the view does not save", async () => {
        const session = memorySession("t1", document, snapshot);
        session.failWrites();
        const { result, emitted } = await preview(document, {}, session);
        expect(result).toEqual({ outcome: "save-failed", detail: "the store is down" });
        expect(emitted).toEqual([]);
    });
});

describe("a draft that does not render", () => {
    it("gives the gaps with the warnings of the finish, and saves no view", async () => {
        const { result, emitted, session } = await preview({
            ...draft({ kind: "text", id: "t1", content: { prose: "The cohort holds 48 samples." } }),
            title: "",
        });
        expect(result).toMatchObject({ outcome: "gaps", warnings: [{ blockId: "t1", kind: "free-numeral", detail: "48" }] });
        expect(session.rendered()).toBeUndefined();
        expect(emitted).toEqual([]);
    });

    it("names the block and the slot of a statistic that does not resolve", async () => {
        const chart: DraftBlock = {
            kind: "chart",
            id: "c",
            chartType: "bar",
            encoding: { x: "gene_name", y: "padj" },
            binding: TABLE,
            statistics: [{ label: "p", value: { kind: "artifact-value", path: "data/de.csv", hash: "sha256:aa", locator: { column: "padj", row: 99 } } }],
        };
        const { result, session } = await preview(draft(chart));
        if (result.outcome !== "unresolved-references") throw new Error(result.outcome);
        expect(result.unresolved.map(({ blockId, slot }) => [blockId, slot])).toEqual([["c", "statistic:0"]]);
        expect(session.rendered()).toBeUndefined();
    });

    it.each([
        ["figures/blot.tif", "A report shows a PNG"],
        ["figures/absent.png", "is not a readable file"],
        ["../outside.png", "is outside the files that this session reads"],
    ])("names the figure %s that cannot show", async (path, sentence) => {
        const { result } = await preview(draft(figure(path)));
        if (result.outcome !== "render-problems") throw new Error(result.outcome);
        const [problem, ...rest] = result.problems;
        expect([problem?.blockId, problem?.kind, rest.length]).toEqual(["f1", "unreadable-figure", 0]);
        expect(problem?.detail).toContain(sentence);
    });

    it("shows no figure whose bytes changed after the gate resolved its pin", async () => {
        const resolver = createFixtureResolver();
        const makeResolver = () =>
            Promise.resolve({
                ...resolver,
                resolve: async (...args: Parameters<typeof resolver.resolve>) => {
                    const resolved = await resolver.resolve(...args);
                    await Bun.write(join(root, "figures/moved.png"), "NEW");
                    return resolved;
                },
            });
        await Bun.write(join(root, "figures/moved.png"), "PNG");
        const { result, session } = await preview(draft(figure("figures/moved.png")), { makeResolver });
        if (result.outcome !== "render-problems") throw new Error(result.outcome);
        expect(result.problems).toEqual([{ blockId: "f1", kind: "unreadable-figure", detail: "figures/moved.png changed after the report pinned it." }]);
        expect(session.rendered()).toBeUndefined();
    });

    it("names the absent resolver and the root that does not resolve", async () => {
        expect((await preview(draft(METRIC), { makeResolver: undefined })).result).toEqual({ outcome: "resolver-unavailable" });
        const { result } = await preview(draft(METRIC), { makeResolver: () => Promise.reject(new Error("no root")) });
        expect(result).toEqual({ outcome: "root-unresolvable", detail: "the workspace root did not resolve" });
    });
});

describe("the session of the call", () => {
    async function refusal(ctx: Parameters<ReturnType<typeof createPreviewReportTool>["execute"]>[1]): Promise<string> {
        const { gateway } = memorySession("t1", draft(METRIC), snapshot);
        const result = (await createPreviewReportTool({ gateway, readAccess: readAccessOver(root) }).execute({}, ctx))._unsafeUnwrap();
        return result.outcome === "refused" ? result.refusal.reason : result.outcome;
    }

    it("refuses a scope with no thread, an absent thread, and a thread of another analysis", async () => {
        expect(await refusal(makeToolContext().ctx)).toBe("no-thread-scope");
        expect(await refusal(sessionContext("t2").ctx)).toBe("absent-state");
        expect(await refusal(sessionContext("t1", "analysis-002").ctx)).toBe("scope-analysis-mismatch");
    });
});

describe("the thread title", () => {
    async function titlesOf(title: string, fails = false): Promise<{ titles: string[]; outcome: string }> {
        const titles: string[] = [];
        const threads: Pick<ThreadStore, "setAutoTitle"> = {
            setAutoTitle: (_thread, next) => {
                titles.push(next);
                return fails ? errAsync({ type: "mutation_failed", op: "test", cause: new Error("down") }) : okAsync(null);
            },
        };
        return { titles, outcome: (await preview({ ...draft(METRIC), title }, { threads })).result.outcome };
    }

    it("takes the title of the document, and a blank title names nothing", async () => {
        expect(await titlesOf("  Tumor findings ")).toEqual({ titles: ["Tumor findings"], outcome: "rendered" });
        expect((await titlesOf("   ")).titles).toEqual([]);
    });

    it("keeps the preview when the title does not save", async () => {
        expect((await titlesOf("Findings", true)).outcome).toBe("rendered");
    });
});
