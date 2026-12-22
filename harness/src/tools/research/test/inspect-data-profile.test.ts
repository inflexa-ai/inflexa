import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { fileItem, groupItem, overview, partitionOf, profileResult } from "../../../contracts/__fixtures__/data-profile.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { completeDataProfile, failDataProfile, tryRerunDataProfile, tryStartDataProfile, type DataProfileResult } from "../../../state/index.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createInspectDataProfileTool, MAX_LISTED_INDEX_ROOTS, MAX_OVERVIEW_INDEX_ROOTS, type InspectDataProfileOutput } from "../inspect-data-profile.js";
import { completeProfileOfSource, sourceProfileResult, startSourceProfile, viewOfSources } from "../../../app/__fixtures__/session-profiles.js";
import type { Scope } from "../../../auth/types.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../workspace/project-view.js";
import { createReadAccess } from "../../../workspace/read-access.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

// `makeToolContext` builds a session scoped to this analysis.
const ANALYSIS = "analysis-001";

let pool: Pool;
let drop: () => Promise<void>;
let tool: ReturnType<typeof createInspectDataProfileTool>;
/** The view that the port gives each session. A test of the source profiles sets it, and resets it after. */
let view: ProjectView = EMPTY_PROJECT_VIEW;

/** Insert the analysis-state row the profile ledger hangs off. */
async function seedAnalysis(seed: string[] = ["file-aaa", "file-bbb"], status: string | null = "pending"): Promise<void> {
    const now = new Date().toISOString();
    await pool.query({
        text: `INSERT INTO cortex_analysis_state
           (analysis_id, status, context, data_profile_status, seed_input_count, created_at, updated_at)
           VALUES ($1, 'active', NULL, $2, $3, $4, $5)`,
        values: [ANALYSIS, status, seed.length, now, now],
    });
}

/** Drive the ledger to `completed` with a stored result, the way the workflow does. */
async function completeWith(result: DataProfileResult): Promise<void> {
    (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
    (await completeDataProfile(pool, ANALYSIS, result))._unsafeUnwrap();
}

/** The serialized wire view of one tool answer: the record the model reads. */
function wireOf(value: unknown): Record<string, unknown> {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the round trip of a value in hand simulates the storage write and read; a schema proves nothing there.
    const wire = parseUnknownRecord(JSON.parse(JSON.stringify(value)));
    if (!wire) throw new Error("expected a serializable wire object");
    return wire;
}

async function run(input: { scope?: "overview" | "items"; page?: number; pageSize?: number } = {}): Promise<InspectDataProfileOutput> {
    const { ctx } = makeToolContext();
    return (await tool.execute(input, ctx))._unsafeUnwrap();
}

const SUMMARY = "Bulk RNA-seq of rectal biopsies, 24 samples.";

function makeResult(): DataProfileResult {
    return profileResult(
        [
            groupItem("reads", "data/inputs/raw/<id>.fastq", { description: "The reads of one sample.", kind: "reads" }, { members: 3000, files: 3000 }),
            fileItem(
                "data/inputs/f2/metadata.csv",
                { description: "Sample metadata", kind: "sample-sheet", watchOut: "Batch is confounded with the group." },
                { header: { path: "data/inputs/f2/metadata.csv", fields: { columns: "sample, arm" } } },
            ),
        ],
        {
            overview: overview({
                summary: SUMMARY,
                varies: [
                    {
                        name: "arm",
                        seenIn: [
                            {
                                kind: "column",
                                path: "data/inputs/f2/metadata.csv",
                                column: "arm",
                                values: { distinct: 2, sample: ["UC", "healthy"], wholeFile: true },
                            },
                        ],
                    },
                ],
            }),
            profiledAt: "2026-06-09T10:00:00.000Z",
        },
    );
}

/** A profile of `count` files, each with its own note and path. */
function filesResult(count: number): DataProfileResult {
    return profileResult(
        Array.from({ length: count }, (_, i) => fileItem(`data/inputs/f${i}/counts.csv`, { description: `Matrix ${i}`, kind: "count-matrix" })),
    );
}

beforeAll(async () => {
    ({ pool, drop } = await withSchema("inspect_data_profile"));
    tool = createInspectDataProfileTool(
        pool,
        createReadAccess(
            diskReads({ resolveWorkspaceRoot: () => Promise.reject(new Error("no tree is read")), resolveProjectView: () => Promise.resolve(view) }),
        ),
    );
});

afterAll(async () => {
    await drop();
});

/** Each test owns the single analysis row; wipe it between them. */
async function resetLedger(): Promise<void> {
    await pool.query("DELETE FROM cortex_analysis_state");
}

describe("the tool contract", () => {
    it("declares a bounded, paged input surface", () => {
        const schema = parseUnknownRecord(tool.jsonSchema.properties) ?? {};
        expect(tool.id).toBe("inspect_data_profile");
        expect(Object.keys(schema).sort()).toEqual(["indexRootId", "page", "pageSize", "scope"]);
        // The description must say where the profile lives, because nothing else will.
        expect(tool.description).toContain("authoritative record");
        expect(tool.description).toContain("No data-profile file");
        // The result of each state carries its own guidance, thus the description only points at `state`.
        expect(tool.description).toContain("`state`");
    });
});

describe("lifecycle variants — every one is data, not an error", () => {
    it("absent: no analysis row at all", async () => {
        await resetLedger();
        const out = await run();
        expect(out.state).toBe("absent");
    });

    it("absent: profiling completed with no result — the analysis has no input files", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await completeDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("absent");
        expect(out).toHaveProperty("message");
    });

    it("pending: profiling is running and nothing has been stored yet", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("pending");
        expect(out).toMatchObject({ status: "running" });
    });

    it("failed: reports a past attempt with its time, not a verdict on the current inputs", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "sandbox crashed"))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("failed");
        expect(out).toMatchObject({ error: "sandbox crashed" });
        if (!("failedAt" in out) || !("message" in out)) throw new Error("the failed output carries its reason fields");
        expect(typeof out.failedAt).toBe("string");
        expect(out.message).toContain("earlier attempt");
        expect(out.message).toContain("cannot establish");
    });

    it("failed: a row recording no completion time answers failedAt: null, not a fabricated one", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "sandbox crashed"))._unsafeUnwrap();
        await pool.query({
            text: "UPDATE cortex_analysis_state SET data_profile_completed_at = NULL WHERE analysis_id = $1",
            values: [ANALYSIS],
        });

        const wire = wireOf(await run());
        expect(wire.state).toBe("failed");
        expect(wire).toHaveProperty("failedAt");
        expect(wire.failedAt).toBeNull();
    });

    it("failed: exposes no staleness verdict, because the row cannot support one", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "Provider call failed for analysis:001 (HTTP 400): Bad Request"))._unsafeUnwrap();

        // The tool reads one ledger row; the analysis's current input set is the
        // embedder's knowledge. A field claiming that comparison would be constant.
        const wire = wireOf(await run());
        expect(Object.keys(wire).sort()).toEqual(["error", "failedAt", "message", "state"]);
        expect(tool.description).not.toContain("inputSetSinceFailure");
    });

    it("absent: carries no staleness verdict either — no producer keeps a comparand", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await completeDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("absent");
        expect(Object.keys(out).sort()).toEqual(["message", "state"]);
    });

    it("ready: a completed profile covering exactly the seeded inputs", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa", "file-bbb"]);
        await completeWith(makeResult());

        const out = await run();
        expect(out.state).toBe("ready");
        expect(out).not.toHaveProperty("staleReason");
    });

    it("ready: a changed input set is not re-derived as stale — the embedder owns re-profiling", async () => {
        await resetLedger();
        // The seed names a third file the stored profile never covered. The tool reports
        // only what the row states, and a row still reading `completed` states that
        // nothing has superseded this profile.
        await seedAnalysis(["file-aaa", "file-bbb", "file-ccc"]);
        await completeWith(makeResult());

        const out = await run();
        expect(out.state).toBe("ready");
        expect(out).not.toHaveProperty("staleReason");
        expect(out).toMatchObject({ itemCount: 2 });
    });

    it("stale: a re-profile is in flight over the prior result", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa", "file-bbb"]);
        await completeWith(makeResult());
        // `tryRerun` preserves data_profile_result on purpose — the prior profile stays servable.
        (await tryRerunDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        if (out.state !== "stale") throw new Error("expected a stale result");
        expect(out.staleReason).toContain("re-profile is in progress");
        expect(out).toMatchObject({ overview: { summary: SUMMARY } });
    });

    it("stale: the last attempt failed, but the prior profile survives and is served", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa", "file-bbb"]);
        await completeWith(makeResult());
        (await tryRerunDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "timeout"))._unsafeUnwrap();

        const out = await run();
        if (out.state !== "stale") throw new Error("expected a stale result");
        expect(out.staleReason).toContain("timeout");
        expect(out).toMatchObject({ itemCount: 2 });
        // A surviving result is served as `stale`, never as `failed` — which is why
        // the `failed` variant never has an input set to compare against.
        expect(out).not.toHaveProperty("failedAt");
    });
});

/** The absolute form of a stored path, which each agent can open. */
const at = (path: string): string => `/${ANALYSIS}/${path}`;

describe("inspect_data_profile gives the profile in two scopes", () => {
    beforeEach(async () => {
        await resetLedger();
        await seedAnalysis();
    });

    it("the overview is the default, with the words of the profiler, what varies, and the accounting", async () => {
        await completeWith(makeResult());

        const out = await run();

        expect(out).toMatchObject({
            state: "ready",
            scope: "overview",
            profiledAt: "2026-06-09T10:00:00.000Z",
            overview: {
                summary: SUMMARY,
                organism: { taxonId: "9606" },
                varies: [{ name: "arm", seenIn: [{ path: at("data/inputs/f2/metadata.csv"), values: { distinct: 2 } }] }],
            },
        });
        expect(out).not.toHaveProperty("items");
        expect(await run({ scope: "overview" })).toEqual(out);
    });

    it("gives the count of the items apart from the count of the files", async () => {
        await completeWith(makeResult());
        expect(await run()).toMatchObject({ itemCount: 2, partition: { keptFiles: 3001 } });
    });

    it("the items carry facts and notes, with each path in the absolute form", async () => {
        await completeWith(makeResult());

        const out = await run({ scope: "items" });

        if (!("scope" in out) || out.scope !== "items" || !("items" in out)) throw new Error("expected the items");
        const [reads, sheet] = out.items;
        expect(reads).toMatchObject({ facts: { members: 3000, pattern: at("data/inputs/raw/<id>.fastq") }, note: { kind: "reads" } });
        expect(sheet).toMatchObject({
            target: { kind: "file", path: at("data/inputs/f2/metadata.csv") },
            facts: { header: { path: at("data/inputs/f2/metadata.csv"), fields: { columns: "sample, arm" } } },
            note: { description: "Sample metadata", watchOut: "Batch is confounded with the group." },
        });
    });

    it("states the total and what remains on each page", async () => {
        await completeWith(filesResult(45));

        const last = await run({ scope: "items", page: 3 });
        expect(await run({ scope: "items" })).toMatchObject({ page: 1, pageSize: 20, total: 45, hasMore: true });
        expect(last).toMatchObject({ page: 3, total: 45, hasMore: false });
        expect("items" in last && last.items.map((item) => item.id)).toEqual([40, 41, 42, 43, 44].map((n) => `data/inputs/f${n}/counts.csv`));
        expect(await run({ scope: "items", page: 9 })).toMatchObject({ total: 45, hasMore: false, items: [] });
        expect(await run({ scope: "items", pageSize: 45 })).toMatchObject({ hasMore: false });
    });

    it("serves a tree that the scan kept nothing of as zero items with its quarantine", async () => {
        const quarantine = { count: 2, totalBytes: 10, reasons: [{ reason: "os-junk", count: 2 }], sample: ["data/inputs/.DS_Store"] };
        await completeWith(profileResult([], { overview: null, partition: partitionOf([], { scannedFiles: 2, quarantine }) }));

        expect(await run()).toMatchObject({ state: "ready", overview: null, itemCount: 0, partition: { keptFiles: 0, quarantine } });
        expect(await run({ scope: "items" })).toMatchObject({ state: "ready", total: 0, items: [] });
    });

    it("carries the staleness verdict onto the items", async () => {
        await completeWith(makeResult());
        (await tryRerunDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        expect(await run({ scope: "items" })).toMatchObject({ state: "stale", scope: "items", total: 2 });
    });
});

describe("the profiles of the sources of the view", () => {
    const ANALYSIS_OF_Q: Scope = { kind: "analysis", analysisId: "analysis-002", projectId: "Q" };

    beforeEach(async () => {
        await resetLedger();
        await pool.query("DELETE FROM cortex_index_root_profiles");
        view = EMPTY_PROJECT_VIEW;
    });

    afterEach(() => {
        view = EMPTY_PROJECT_VIEW;
    });

    /** Call the tool in a session of `scope`. */
    async function runAs(scope: Scope, input: { scope?: "overview" | "items"; indexRootId?: string } = {}): Promise<InspectDataProfileOutput> {
        const { ctx } = makeToolContext();
        return (await tool.execute(input, { ...ctx, session: makeSession({ scope }) }))._unsafeUnwrap();
    }

    const OWN: Scope = { kind: "analysis", analysisId: ANALYSIS, projectId: "P" };

    it("gives two analyses, also of a second project that attaches the source, the one profile of the source", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const ofP = await runAs(OWN);
        const ofQ = await runAs(ANALYSIS_OF_Q);

        expect(ofP).toMatchObject({
            state: "index_roots",
            scope: "overview",
            indexRoots: [
                {
                    indexRoot: { indexRootId: "src1", name: "Counts" },
                    state: "ready",
                    overview: { summary: "The study of src1." },
                    partition: { keptFiles: 3 },
                },
            ],
        });
        expect(ofQ).toEqual(ofP);
    });

    it("gives the source rows and not the analysis row when a source of the view holds a profile", async () => {
        await seedAnalysis();
        await completeWith(makeResult());
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const out = await runAs(OWN);

        expect(out).toMatchObject({ state: "index_roots", indexRoots: [{ indexRoot: { indexRootId: "src1" } }] });
        expect(JSON.stringify(out)).not.toContain(SUMMARY);
    });

    it("gives one overview entry for each source, in the order of the view, with its source id and its cleaned name", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([
            { indexRootId: "src2", name: "Clinical\u2028 tables\u0007" },
            { indexRootId: "src1", name: "Counts" },
        ]);

        const out = await runAs(OWN, { scope: "overview" });

        if (out.state !== "index_roots") throw new Error("the overview of the index roots is a list");
        expect(out.indexRoots.map((entry) => entry.indexRoot)).toEqual([
            { indexRootId: "src2", name: "Clinical tables" },
            { indexRootId: "src1", name: "Counts" },
        ]);
    });

    it("gives the items of one index root, with its patterns under the path of the index root", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([
            { indexRootId: "src1", name: "Counts" },
            { indexRootId: "src2", name: "Clinical" },
        ]);

        const out = await runAs(OWN, { scope: "items", indexRootId: "src2" });

        expect(out).toMatchObject({
            state: "ready",
            scope: "items",
            indexRoot: { indexRootId: "src2", name: "Clinical" },
            items: [{ id: "group/reads of src2", facts: { pattern: "/project/src2/raw/<id>.fastq" } }, { target: { path: "/project/src2/raw/s1.fastq" } }],
        });
        expect(JSON.stringify(out)).not.toContain("src1");
    });

    it("gives nothing of an index root of another project, also when the agent names it", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const overview = await runAs(OWN);
        expect(JSON.stringify(overview)).not.toContain("src2");

        for (const scope of ["overview", "items"] as const) {
            const named = await runAs(OWN, { scope, indexRootId: "src2" });
            expect(Object.keys(named).sort()).toEqual(["message", "state"]);
            expect(named.state).toBe("absent");
            expect(JSON.stringify(named)).toContain("No profile of this index root is readable here");
            expect(JSON.stringify(named)).not.toContain("src2");
        }
    });

    it("gives no content of an index root profile when the view holds no index roots", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        view = { project: { indexRoots: [] }, output: null, siblings: [] };

        const unprofiled = await runAs(OWN);
        expect(unprofiled.state).toBe("absent");
        expect(JSON.stringify(unprofiled)).toContain("No data profile exists for this analysis");
        expect(JSON.stringify(unprofiled)).not.toContain("src1");

        const named = await runAs(OWN, { scope: "items", indexRootId: "src1" });
        expect(named.state).toBe("absent");
        expect(JSON.stringify(named)).not.toContain("src1");

        await seedAnalysis();
        await completeWith(makeResult());
        const analysis = await runAs(OWN);
        expect(analysis).toMatchObject({ state: "ready", scope: "overview", overview: { summary: SUMMARY } });
        expect(analysis).not.toHaveProperty("indexRoot");
    });

    it("gives the analysis profile while the first profile of an index root of the view runs", async () => {
        await seedAnalysis();
        await completeWith(makeResult());
        await startSourceProfile(pool, "src1");
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const out = await runAs(OWN);

        expect(out).toMatchObject({ state: "ready", scope: "overview", overview: { summary: SUMMARY } });
        expect(out).not.toHaveProperty("indexRoot");
    });

    it("gives the profiler of an index root the row of its own index root only, and no analysis profile", async () => {
        await startSourceProfile(pool, "src1");
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([
            { indexRootId: "src1", name: "src1" },
            { indexRootId: "src2", name: "src2" },
        ]);

        const out = await runAs({ kind: "index_root", indexRootId: "src1" });

        if (out.state !== "index_roots") throw new Error("the overview of the index roots is a list");
        expect(out.scope).toBe("overview");
        expect(out.indexRoots).toHaveLength(1);
        expect(out.indexRoots[0]).toMatchObject({ indexRoot: { indexRootId: "src1", name: "src1" }, state: "pending", status: "running" });
        expect(JSON.stringify(out)).not.toContain("src2");
        expect((await runAs({ kind: "index_root", indexRootId: "src1" }, { scope: "items", indexRootId: "src2" })).state).toBe("absent");
    });

    it("serves the items of the one profiled index root, and asks for an index root id when two index roots hold a profile", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await startSourceProfile(pool, "src2");
        view = viewOfSources([
            { indexRootId: "src1", name: "Counts" },
            { indexRootId: "src2", name: "Clinical" },
        ]);

        expect(await runAs(OWN, { scope: "items" })).toMatchObject({
            scope: "items",
            indexRoot: { indexRootId: "src1" },
            total: 2,
            items: [{ id: "group/reads of src1" }, {}],
        });

        // The claim finds the row of src2 running, thus only the terminal write of its attempt settles it.
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        const ask = await runAs(OWN, { scope: "items" });
        if (ask.state !== "index_roots") throw new Error("two profiled index roots give a list");
        expect(ask.message).toContain("indexRootId");
        expect(ask).toMatchObject({
            state: "index_roots",
            scope: "items",
            indexRoots: [
                { indexRoot: { indexRootId: "src1" }, fileCount: 3 },
                { indexRoot: { indexRootId: "src2" }, fileCount: 5 },
            ],
        });
        expect(JSON.stringify(ask)).not.toContain("raw/s1.fastq");
    });

    it("gives the overview of the first index roots, and the file count of each other index root", async () => {
        const ids = Array.from({ length: MAX_OVERVIEW_INDEX_ROOTS + 2 }, (_, index) => `s${index}`);
        for (const [index, id] of ids.entries()) await completeProfileOfSource(pool, id, sourceProfileResult(id, index + 1));
        view = viewOfSources(ids.map((indexRootId) => ({ indexRootId, name: indexRootId })));

        const out = await runAs(OWN);

        if (out.state !== "index_roots") throw new Error("the overview of the index roots is a list");
        expect(out.indexRoots.filter((entry) => "overview" in entry).map((entry) => entry.indexRoot.indexRootId)).toEqual(
            ids.slice(0, MAX_OVERVIEW_INDEX_ROOTS),
        );
        const listed = out.indexRoots.slice(MAX_OVERVIEW_INDEX_ROOTS);
        expect(listed.map((entry) => ({ ...entry, message: undefined }))).toEqual(
            ids.slice(MAX_OVERVIEW_INDEX_ROOTS).map((indexRootId, index) => ({
                indexRoot: { indexRootId, name: indexRootId },
                state: "ready",
                fileCount: MAX_OVERVIEW_INDEX_ROOTS + index + 1,
                message: undefined,
            })),
        );
        for (const entry of listed) expect(JSON.stringify(entry)).toContain("with this indexRootId");
    });

    it("names at most 64 sources in one answer, and counts the others", async () => {
        const ids = Array.from({ length: MAX_LISTED_INDEX_ROOTS + 3 }, (_, index) => `s${index}`);
        for (const [index, id] of ids.entries()) await completeProfileOfSource(pool, id, sourceProfileResult(id, index + 1));
        view = viewOfSources(ids.map((indexRootId) => ({ indexRootId, name: indexRootId })));

        const out = await runAs(OWN);

        if (out.state !== "index_roots") throw new Error("the overview of the sources is a list");
        expect(out.indexRoots).toHaveLength(MAX_LISTED_INDEX_ROOTS);
        expect(out.message).toContain("3 more index roots hold a profile");
    });

    it("gives no item of a source emptied of its files", async () => {
        await completeProfileOfSource(pool, "src1", null);
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        expect(await runAs(OWN, { scope: "items", indexRootId: "src1" })).toMatchObject({ state: "absent", indexRoot: { indexRootId: "src1" } });
    });
});
