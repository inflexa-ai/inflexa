import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import {
    countArtifactsByRuns,
    deleteSessionArtifacts,
    deleteSessionArtifactsUnder,
    queryArtifactOrigins,
    queryArtifactPage,
    upsertArtifacts,
    upsertSessionArtifact,
    type ArtifactPageQuery,
    type RegisterArtifactInput,
} from "../artifacts.js";
import type { Querier } from "../db.js";

type SeedRow = {
    analysisId: string;
    path: string;
    role?: "input" | "step_output";
    runId?: string | null;
    stepId?: string | null;
    fileType?: string | null;
    createdAt?: string;
    size?: number;
    unrecoverableAt?: string | null;
    template?: unknown;
};

async function seed(pool: Pool, row: SeedRow): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, source_step, source_run, owner_kind, file_type, created_at, unrecoverable_at, template)
               VALUES ($1, $2, 'h', $3, $4, $5, $6, CASE WHEN $6::text IS NULL THEN 'analysis' ELSE 'run' END, $7, $8, $9, $10)`,
        values: [
            row.analysisId,
            row.path,
            row.size ?? 1,
            row.role ?? "step_output",
            row.stepId ?? null,
            row.runId ?? null,
            row.fileType ?? null,
            row.createdAt ?? "2026-10-01T00:00:00.000Z",
            row.unrecoverableAt ?? null,
            row.template === undefined ? null : JSON.stringify(row.template),
        ],
    });
}

const PATH_SORT: Pick<ArtifactPageQuery, "sort" | "limit" | "offset"> = { sort: "path", limit: 50, offset: 0 };

describe("queryArtifactPage", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("artifact_page"));
    });
    afterAll(async () => {
        await drop();
    });

    it("gives the figures that match a text, with no regard to case, in path order", async () => {
        const analysisId = "match-a1";
        await seed(pool, { analysisId, path: "runs/r2/s3/figures/volcano_up.png", runId: "r2", stepId: "s3", fileType: "figure" });
        await seed(pool, { analysisId, path: "runs/r1/s1/figures/Volcano.png", runId: "r1", stepId: "s1", fileType: "figure", size: 2048 });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/volcano.csv", runId: "r1", stepId: "s1", fileType: "output" });

        const page = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, fileType: "figure", q: "VOLCANO" }))._unsafeUnwrap();

        expect(page.total).toBe(2);
        expect(page.entries).toEqual([
            {
                path: "runs/r1/s1/figures/Volcano.png",
                size: 2048,
                fileType: "figure",
                role: "step_output",
                ownerKind: "run",
                runId: "r1",
                stepId: "s1",
                threadId: null,
                createdAt: "2026-10-01T00:00:00.000Z",
                template: null,
            },
            {
                path: "runs/r2/s3/figures/volcano_up.png",
                size: 1,
                fileType: "figure",
                role: "step_output",
                ownerKind: "run",
                runId: "r2",
                stepId: "s3",
                threadId: null,
                createdAt: "2026-10-01T00:00:00.000Z",
                template: null,
            },
        ]);
    });

    it("gives the template of a rendered script, with no snapshot for a source that has none, and null for each other file", async () => {
        const analysisId = "template-a1";
        const rendered = { template: "tpl-qc-eda@1.4.0", label: "QC", method: { id: "M-0001", label: "VST and PCA" }, environmentMatch: "exact" };
        await seed(pool, { analysisId, path: "runs/r1/s1/work/qc.R", runId: "r1", stepId: "s1", template: rendered });
        await seed(pool, { analysisId, path: "runs/r1/s1/work/pca.csv", runId: "r1", stepId: "s1" });
        await seed(pool, { analysisId, path: "runs/r1/s1/work/odd.R", runId: "r1", stepId: "s1", template: { template: 3 } });

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();

        expect(page.entries.map((entry) => [entry.path, entry.template])).toEqual([
            ["runs/r1/s1/work/odd.R", null],
            ["runs/r1/s1/work/pca.csv", null],
            ["runs/r1/s1/work/qc.R", rendered],
        ]);
    });

    it("matches a wildcard character only as itself", async () => {
        const analysisId = "wild-a1";
        await seed(pool, { analysisId, path: "runs/r1/s1/output/a_b.csv" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/axb.csv" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/100%.csv" });

        const underscore = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, q: "a_b" }))._unsafeUnwrap();
        const percent = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, q: "%" }))._unsafeUnwrap();

        expect(underscore.entries.map((e) => e.path)).toEqual(["runs/r1/s1/output/a_b.csv"]);
        expect(percent.entries.map((e) => e.path)).toEqual(["runs/r1/s1/output/100%.csv"]);
        expect(percent.total).toBe(1);
    });

    it("combines the run, the step, and the file type filters with AND", async () => {
        const analysisId = "and-a1";
        await seed(pool, { analysisId, path: "runs/r1/s1/output/a.csv", runId: "r1", stepId: "s1", fileType: "output" });
        await seed(pool, { analysisId, path: "runs/r1/s2/output/b.csv", runId: "r1", stepId: "s2", fileType: "output" });
        await seed(pool, { analysisId, path: "runs/r2/s1/output/c.csv", runId: "r2", stepId: "s1", fileType: "output" });
        await seed(pool, { analysisId, path: "runs/r1/s1/figures/d.png", runId: "r1", stepId: "s1", fileType: "figure" });

        const page = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, runId: "r1", stepId: "s1", fileType: "output" }))._unsafeUnwrap();

        expect(page.entries.map((e) => e.path)).toEqual(["runs/r1/s1/output/a.csv"]);
        expect(page.total).toBe(1);
    });

    it("gives an input row and a row with unrecoverable_at, with null run, step, and type", async () => {
        const analysisId = "members-a1";
        await seed(pool, { analysisId, path: "data/inputs/f1/counts.csv", role: "input" });
        await seed(pool, {
            analysisId,
            path: "runs/r1/s1/output/gone.csv",
            runId: "r1",
            stepId: "s1",
            fileType: "output",
            unrecoverableAt: "2026-10-02T00:00:00.000Z",
        });

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();

        expect(page.total).toBe(2);
        expect(page.entries[0]).toMatchObject({ path: "data/inputs/f1/counts.csv", role: "input", fileType: null, runId: null, stepId: null });
        expect(page.entries[1]).toMatchObject({ path: "runs/r1/s1/output/gone.csv", role: "step_output" });
    });

    it("orders the sort recent by the newest registration, and breaks a tie with the path", async () => {
        const analysisId = "recent-a1";
        await seed(pool, { analysisId, path: "b-old", createdAt: "2026-10-01T00:00:00.000Z" });
        await seed(pool, { analysisId, path: "a-new", createdAt: "2026-10-03T00:00:00.000Z" });
        await seed(pool, { analysisId, path: "c-new", createdAt: "2026-10-03T00:00:00.000Z" });
        await seed(pool, { analysisId, path: "d-mid", createdAt: "2026-10-02T00:00:00.000Z" });

        const page = (await queryArtifactPage(pool, analysisId, { sort: "recent", limit: 50, offset: 0 }))._unsafeUnwrap();

        expect(page.entries.map((e) => e.path)).toEqual(["a-new", "c-new", "d-mid", "b-old"]);
    });

    it("gives disjoint pages that cover the filtered rows, and an empty page past the end with the total", async () => {
        const analysisId = "paging-a1";
        for (const path of ["p1", "p2", "p3"]) await seed(pool, { analysisId, path });

        const first = (await queryArtifactPage(pool, analysisId, { sort: "path", limit: 2, offset: 0 }))._unsafeUnwrap();
        const second = (await queryArtifactPage(pool, analysisId, { sort: "path", limit: 2, offset: 2 }))._unsafeUnwrap();
        const past = (await queryArtifactPage(pool, analysisId, { sort: "path", limit: 2, offset: 4 }))._unsafeUnwrap();

        expect(first.entries.map((e) => e.path)).toEqual(["p1", "p2"]);
        expect(second.entries.map((e) => e.path)).toEqual(["p3"]);
        expect(past.entries).toEqual([]);
        expect([first.total, second.total, past.total]).toEqual([3, 3, 3]);
    });

    it("leaves the rows of a different analysis out", async () => {
        await seed(pool, { analysisId: "iso-a1", path: "runs/r1/s1/output/x.csv" });
        await seed(pool, { analysisId: "iso-a2", path: "runs/r9/s1/output/x.csv" });

        const page = (await queryArtifactPage(pool, "iso-a1", { ...PATH_SORT, q: "x.csv" }))._unsafeUnwrap();

        expect(page.entries.map((e) => e.path)).toEqual(["runs/r1/s1/output/x.csv"]);
        expect(page.total).toBe(1);
    });

    it("selects the one row of an exact path, with its run, and treats the case of the path as significant", async () => {
        const analysisId = "path-a1";
        await seed(pool, { analysisId, path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", fileType: "output" });
        await seed(pool, { analysisId, path: "runs/r2/s1/output/de.csv.bak", runId: "r2", stepId: "s1", fileType: "output" });
        await seed(pool, { analysisId: "path-a2", path: "runs/r1/s1/output/de.csv", runId: "r9", stepId: "s1" });

        const exact = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, path: "runs/r1/s1/output/de.csv" }))._unsafeUnwrap();
        const wrongCase = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, path: "runs/r1/s1/output/DE.csv" }))._unsafeUnwrap();
        const wildcard = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, path: "runs/r1/s1/output/%" }))._unsafeUnwrap();

        expect(exact.total).toBe(1);
        expect(exact.entries).toMatchObject([{ path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1" }]);
        expect(wrongCase).toMatchObject({ entries: [], total: 0, extensionCounts: [] });
        expect(wildcard.total).toBe(0);
    });

    it("selects the rows of the extensions, with no regard to the case of the path, in path order", async () => {
        const analysisId = "ext-a1";
        await seed(pool, { analysisId, path: "runs/r1/s1/figures/a.PNG" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/b.svg" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/c.csv" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/README" });

        const page = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, extensions: ["png", "svg"] }))._unsafeUnwrap();
        const none = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, extensions: ["readme"] }))._unsafeUnwrap();
        const empty = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, extensions: [] }))._unsafeUnwrap();

        expect(page.entries.map((e) => e.path)).toEqual(["runs/r1/s1/figures/a.PNG", "runs/r1/s1/output/b.svg"]);
        expect(page.total).toBe(2);
        expect(none.total).toBe(0);
        expect(empty.total).toBe(4);
    });

    // The rule of the extension: the text after the last dot of the file name, in lower case.
    it.each([
        ["runs/r1/s1/figures/Volcano.PNG", "png"],
        ["runs/r1/s1/output/a.tar.gz", "gz"],
        ["a.tar.gz", "gz"],
        ["runs/r1/s1/output/.bashrc", null],
        [".bashrc", null],
        ["runs/r1/s1/output/notes.", null],
        ["runs/r1.v2/s1/output/README", null],
        ["runs/r1.v2/s1/output/data.csv", "csv"],
        ["runs/r1/s1/output/..x", "x"],
        ["runs/r1/s1/output/.hidden.txt", "txt"],
        ["runs/r1/s1/output/..", null],
        ["README", null],
    ])("gives the extension of %s as %p", async (path, extension) => {
        const analysisId = `rule-${path}`;
        await seed(pool, { analysisId, path });

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();

        expect(page.extensionCounts).toEqual([{ extension, count: 1 }]);
        if (extension !== null) {
            const filtered = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, extensions: [extension] }))._unsafeUnwrap();
            expect(filtered.total).toBe(1);
        }
    });

    it("counts the selected rows by extension, in extension order with null last, whatever the window", async () => {
        const analysisId = "counts-a1";
        await seed(pool, { analysisId, path: "runs/r1/s1/figures/a.png", runId: "r1" });
        await seed(pool, { analysisId, path: "runs/r1/s1/figures/b.PNG", runId: "r1" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/c.csv", runId: "r1" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/README", runId: "r1" });
        await seed(pool, { analysisId, path: "runs/r2/s1/output/d.csv", runId: "r2" });

        const page = (await queryArtifactPage(pool, analysisId, { sort: "path", limit: 1, offset: 0, runId: "r1" }))._unsafeUnwrap();
        const past = (await queryArtifactPage(pool, analysisId, { sort: "recent", limit: 1, offset: 40, runId: "r1" }))._unsafeUnwrap();

        const expected = [
            { extension: "csv", count: 1 },
            { extension: "png", count: 2 },
            { extension: null, count: 1 },
        ];
        expect(page.entries).toHaveLength(1);
        expect(page.total).toBe(4);
        expect(page.extensionCounts).toEqual(expected);
        expect(past.entries).toEqual([]);
        expect(past.total).toBe(4);
        expect(past.extensionCounts).toEqual(expected);
    });

    it("counts only the rows that the filters select", async () => {
        const analysisId = "counts-a2";
        await seed(pool, { analysisId, path: "runs/r1/s1/figures/a.png" });
        await seed(pool, { analysisId, path: "runs/r1/s1/output/c.csv" });

        const page = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, extensions: ["png"] }))._unsafeUnwrap();

        expect(page.extensionCounts).toEqual([{ extension: "png", count: 1 }]);
    });

    describe("the role filter", () => {
        const analysisId = "role-a1";

        beforeAll(async () => {
            await seed(pool, { analysisId, path: "data/inputs/f1/counts.csv", role: "input" });
            await seed(pool, { analysisId, path: "runs/r1/s1/output/a.csv", runId: "r1", stepId: "s1" });
            await seed(pool, { analysisId, path: "runs/r1/s1/figures/b.png", runId: "r1", stepId: "s1" });
            await seed(pool, { analysisId, path: "runs/r2/s1/output/c.csv", runId: "r2", stepId: "s1" });
            await seed(pool, { analysisId: "role-a2", path: "runs/r1/s1/output/other.csv", runId: "r1", stepId: "s1" });
        });

        it("gives only the run outputs for step_output, and a total equal to the grouped run counts", async () => {
            const page = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, role: "step_output" }))._unsafeUnwrap();
            const perRun = (await countArtifactsByRuns(pool, analysisId, ["r1", "r2"]))._unsafeUnwrap();

            expect(page.entries.map((e) => e.path)).toEqual(["runs/r1/s1/figures/b.png", "runs/r1/s1/output/a.csv", "runs/r2/s1/output/c.csv"]);
            expect(page.total).toBe(3);
            expect(page.extensionCounts).toEqual([
                { extension: "csv", count: 2 },
                { extension: "png", count: 1 },
            ]);
            expect(page.total).toBe(perRun.reduce((sum, r) => sum + r.count, 0));
        });

        it("gives only the input rows for input", async () => {
            const page = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, role: "input" }))._unsafeUnwrap();

            expect(page.entries.map((e) => e.path)).toEqual(["data/inputs/f1/counts.csv"]);
            expect(page.total).toBe(1);
            expect(page.extensionCounts).toEqual([{ extension: "csv", count: 1 }]);
        });

        it("combines with the other filters, and selects each row when absent", async () => {
            const combined = (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, role: "input", extensions: ["png"] }))._unsafeUnwrap();
            const all = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();

            expect(combined).toMatchObject({ entries: [], total: 0, extensionCounts: [] });
            expect(all.total).toBe(4);
        });

        it("sends two statements with the role filter", async () => {
            const counting = countingQuerier(pool);
            (await queryArtifactPage(counting.querier, analysisId, { sort: "recent", limit: 200, offset: 0, role: "step_output" }))._unsafeUnwrap();
            expect(counting.calls()).toBe(2);
        });
    });

    it("sends two statements with each filter, whatever the limit", async () => {
        const analysisId = "stmt-a1";
        for (let i = 0; i < 5; i += 1) await seed(pool, { analysisId, path: `runs/r1/s1/output/f${i}.csv`, runId: "r1", stepId: "s1", fileType: "output" });
        const queries: ArtifactPageQuery[] = [
            { sort: "path", limit: 1, offset: 0, path: "runs/r1/s1/output/f0.csv" },
            { sort: "path", limit: 1, offset: 0, extensions: ["csv"] },
            {
                sort: "recent",
                limit: 200,
                offset: 0,
                runId: "r1",
                stepId: "s1",
                fileType: "output",
                q: "f",
                path: "runs/r1/s1/output/f0.csv",
                extensions: ["csv", "png"],
            },
        ];

        for (const query of queries) {
            const counting = countingQuerier(pool);
            (await queryArtifactPage(counting.querier, analysisId, query))._unsafeUnwrap();
            expect(counting.calls()).toBe(2);
        }
    });

    it("sends two statements whatever the limit", async () => {
        const analysisId = "count-a1";
        for (let i = 0; i < 5; i += 1) await seed(pool, { analysisId, path: `f${i}` });

        const small = countingQuerier(pool);
        const large = countingQuerier(pool);
        (await queryArtifactPage(small.querier, analysisId, { sort: "path", limit: 1, offset: 0 }))._unsafeUnwrap();
        (await queryArtifactPage(large.querier, analysisId, { sort: "recent", limit: 200, offset: 0, q: "f" }))._unsafeUnwrap();

        expect(small.calls()).toBe(2);
        expect(large.calls()).toBe(2);
    });
});

describe("countArtifactsByRuns", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("artifact_counts"));
    });
    afterAll(async () => {
        await drop();
    });

    it("counts the step outputs of each run, gives no entry to a run with none, and skips the input rows", async () => {
        const analysisId = "cnt-a1";
        for (const path of ["o1", "o2", "o3"]) await seed(pool, { analysisId, path: `runs/r1/${path}`, runId: "r1", stepId: "s1" });
        await seed(pool, { analysisId, path: "data/inputs/f/in.csv", role: "input" });
        await seed(pool, { analysisId: "cnt-other", path: "runs/r1/x", runId: "r1", stepId: "s1" });

        const counts = (await countArtifactsByRuns(pool, analysisId, ["r1", "r2"]))._unsafeUnwrap();

        expect(counts).toEqual([{ runId: "r1", count: 3 }]);
    });

    it("sends one statement for a list of 20 runs", async () => {
        const counting = countingQuerier(pool);

        const counts = (
            await countArtifactsByRuns(
                counting.querier,
                "cnt-a1",
                Array.from({ length: 20 }, (_, i) => `r${i}`),
            )
        )._unsafeUnwrap();

        expect(counting.calls()).toBe(1);
        expect(counts).toEqual([{ runId: "r1", count: 3 }]);
    });

    it("sends no statement for an empty list", async () => {
        const counting = countingQuerier(pool);

        const counts = (await countArtifactsByRuns(counting.querier, "cnt-a1", []))._unsafeUnwrap();

        expect(counting.calls()).toBe(0);
        expect(counts).toEqual([]);
    });
});

describe("queryArtifactOrigins", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("artifact_origins"));
        await seed(pool, { analysisId: "org-a1", path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1" });
        await seed(pool, { analysisId: "org-a1", path: "data/inputs/f1/counts.csv", role: "input" });
        await seed(pool, { analysisId: "org-a2", path: "runs/r1/s1/output/de.csv", runId: "r9", stepId: "s9" });
    });
    afterAll(async () => {
        await drop();
    });

    it("gives the run and the step of a step output, null for an input row, and no entry for a path with no row", async () => {
        const origins = (
            await queryArtifactOrigins(pool, "org-a1", ["runs/r1/s1/output/de.csv", "data/inputs/f1/counts.csv", "runs/r1/s1/output/none.csv"])
        )._unsafeUnwrap();

        expect([...origins].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
            { path: "data/inputs/f1/counts.csv", runId: null, stepId: null },
            { path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1" },
        ]);
    });

    it("reads only the rows of the analysis that it names", async () => {
        const origins = (await queryArtifactOrigins(pool, "org-a2", ["runs/r1/s1/output/de.csv", "data/inputs/f1/counts.csv"]))._unsafeUnwrap();

        expect(origins).toEqual([{ path: "runs/r1/s1/output/de.csv", runId: "r9", stepId: "s9" }]);
    });

    it("sends one statement for a list of 200 paths", async () => {
        const counting = countingQuerier(pool);
        const paths = Array.from({ length: 200 }, (_, i) => `runs/r1/s1/output/f${i}.csv`);

        const origins = (await queryArtifactOrigins(counting.querier, "org-a1", [...paths, "runs/r1/s1/output/de.csv"]))._unsafeUnwrap();

        expect(counting.calls()).toBe(1);
        expect(origins).toEqual([{ path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1" }]);
    });

    it("sends no statement for an empty list", async () => {
        const counting = countingQuerier(pool);

        const origins = (await queryArtifactOrigins(counting.querier, "org-a1", []))._unsafeUnwrap();

        expect(counting.calls()).toBe(0);
        expect(origins).toEqual([]);
    });
});

describe("a driver failure of the artifact reads", () => {
    // The reads under test call only `query`, thus an object with a rejecting `query` stands for the whole interface.
    const rejecting: Querier = {
        query: () => Promise.reject(new Error("connection lost")),
    };

    it("rides the error channel of queryArtifactPage, with the op", async () => {
        const error = (await queryArtifactPage(rejecting, "a1", { sort: "path", limit: 10, offset: 0 })).match(
            () => null,
            (failure) => failure,
        );

        expect(error).toMatchObject({ type: "query_failed", op: "artifacts.queryArtifactPage" });
    });

    it("rides the error channel of queryArtifactOrigins, with the op", async () => {
        const error = (await queryArtifactOrigins(rejecting, "a1", ["p"])).match(
            () => null,
            (failure) => failure,
        );

        expect(error).toMatchObject({ type: "query_failed", op: "artifacts.queryArtifactOrigins" });
    });

    it("rides the error channel of countArtifactsByRuns, with the op", async () => {
        const error = (await countArtifactsByRuns(rejecting, "a1", ["r1"])).match(
            () => null,
            (failure) => failure,
        );

        expect(error).toMatchObject({ type: "query_failed", op: "artifacts.countArtifactsByRuns" });
    });
});

/** One thread row of a session under each folder `report-sessions/t-<n>` for n below `folders`, for each file. */
async function seedSessionFolders(pool: Pool, analysisId: string, folders: number, files: readonly string[]): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, owner_kind, owner_id, created_at)
         SELECT $1, 'report-sessions/t-' || n || '/' || file, 'sha256:x', 1, 'step_output', 'thread', 't', '2026-10-01T00:00:00.000Z'
           FROM generate_series(0, $2::int - 1) n, unnest($3::text[]) file`,
        [analysisId, folders, [...files]],
    );
}

type PlanNode = { readonly "Total Cost": number; readonly "Parent Relationship"?: string; readonly Plans?: readonly PlanNode[] };

/**
 * A querier that plans each statement with `EXPLAIN`, keeps the total cost of the scan of the ledger rows, and runs
 * nothing. The scan is the outer child of the delete: the top node also carries the cost of the delete of the file index
 * in the `WITH` of the statement.
 */
function explainingQuerier(pool: Pool): { querier: Querier; costs: number[] } {
    const costs: number[] = [];
    const querier: Querier = {
        query: async (config) => {
            const statement = typeof config === "string" ? { text: config, values: [] } : config;
            const { rows } = await pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>({
                text: `EXPLAIN (FORMAT JSON) ${statement.text}`,
                values: statement.values,
            });
            const scan = rows[0]?.["QUERY PLAN"][0].Plan.Plans?.find((plan) => plan["Parent Relationship"] === "Outer");
            costs.push(scan?.["Total Cost"] ?? Number.NaN);
            return { rows: [], rowCount: 0 };
        },
    };
    return { querier, costs };
}

describe("the session rows of the ledger", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("artifact_session_rows"));
    });
    afterAll(async () => {
        await drop();
    });

    it("gives the owner of each row: a step output with no run for a session file, and the thread only for a thread owner", async () => {
        const analysisId = "session-a1";
        (
            await upsertSessionArtifact(pool, {
                analysisId,
                path: "report-sessions/t-1/derived/by_group.csv",
                hash: "sha256:g",
                size: 7,
                owner: { kind: "thread", threadId: "t-1" },
            })
        )._unsafeUnwrap();
        (await upsertSessionArtifact(pool, { analysisId, path: "notes/summary.md", hash: "sha256:n", size: 3, owner: { kind: "analysis" } }))._unsafeUnwrap();
        await seed(pool, { analysisId, path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1" });

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();

        expect(page.entries).toMatchObject([
            { path: "notes/summary.md", role: "step_output", ownerKind: "analysis", runId: null, stepId: null, threadId: null, size: 3 },
            { path: "report-sessions/t-1/derived/by_group.csv", role: "step_output", ownerKind: "thread", runId: null, stepId: null, threadId: "t-1", size: 7 },
            { path: "runs/r1/s1/output/de.csv", role: "step_output", ownerKind: "run", runId: "r1", stepId: "s1", threadId: null },
        ]);
    });

    it("lets a step registration take over a session row whole", async () => {
        const analysisId = "session-a2";
        const path = "runs/r1/s1/output/a.csv";
        (await upsertSessionArtifact(pool, { analysisId, path, hash: "sha256:session", size: 1, owner: { kind: "thread", threadId: "t-1" } }))._unsafeUnwrap();

        (
            await upsertArtifacts(pool, [
                {
                    resourceId: analysisId,
                    path,
                    hash: "sha256:step",
                    size: 2,
                    role: "step_output",
                    sourceStep: "s1",
                    sourceRun: "r1",
                    fileType: null,
                    template: null,
                },
            ])
        )._unsafeUnwrap();

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();
        expect(page.entries).toMatchObject([{ path, role: "step_output", ownerKind: "run", runId: "r1", stepId: "s1", threadId: null, size: 2 }]);
    });

    it("keeps a run row whole when a session writes its path", async () => {
        const analysisId = "session-a7";
        const path = "runs/r1/s1/output/a.csv";
        (
            await upsertArtifacts(pool, [
                { resourceId: analysisId, path, hash: "sha256:step", size: 2, role: "step_output", sourceStep: "s1", sourceRun: "r1" },
            ])
        )._unsafeUnwrap();

        (await upsertSessionArtifact(pool, { analysisId, path, hash: "sha256:session", size: 9, owner: { kind: "thread", threadId: "t-1" } }))._unsafeUnwrap();

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();
        expect(page.entries).toMatchObject([{ path, ownerKind: "run", runId: "r1", threadId: null, size: 2 }]);
    });

    it("gives the analysis as the owner of an entry of a registration with no run", async () => {
        const analysisId = "session-a9";
        const path = "data/inputs/f1/counts.csv";

        (await upsertArtifacts(pool, [{ resourceId: analysisId, path, hash: "sha256:in", size: 4, role: "input" }]))._unsafeUnwrap();

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();
        expect(page.entries).toMatchObject([{ path, role: "input", ownerKind: "analysis", runId: null, threadId: null }]);
    });

    it("admits a run and a step only on a row of a step, and requires them there", () => {
        const step: RegisterArtifactInput = {
            resourceId: "a1",
            path: "runs/r1/s1/output/a.csv",
            hash: "h",
            size: 1,
            role: "step_output",
            sourceRun: "r1",
            sourceStep: "s1",
        };
        const input: RegisterArtifactInput = { resourceId: "a1", path: "data/inputs/f1/counts.csv", hash: "h", size: 1, role: "input" };
        // @ts-expect-error -- a row of a step names its run and its step, else it becomes a row that no run owns.
        const stepWithNoRun: RegisterArtifactInput = { resourceId: "a1", path: "notes/a.csv", hash: "h", size: 1, role: "step_summary" };
        // @ts-expect-error -- an input row has no run.
        const inputWithARun: RegisterArtifactInput = { resourceId: "a1", path: "data/b.csv", hash: "h", size: 1, role: "input", sourceRun: "r1" };

        expect([step, input, stepWithNoRun, inputWithARun].map((row) => row.role)).toEqual(["step_output", "input", "step_summary", "input"]);
    });

    it("gives a session row the hash, the size, and the owner of the newest session write", async () => {
        const analysisId = "session-a8";
        const path = "notes/summary.md";
        (await upsertSessionArtifact(pool, { analysisId, path, hash: "sha256:first", size: 1, owner: { kind: "thread", threadId: "t-1" } }))._unsafeUnwrap();

        (await upsertSessionArtifact(pool, { analysisId, path, hash: "sha256:second", size: 2, owner: { kind: "analysis" } }))._unsafeUnwrap();

        const { rows } = await pool.query("SELECT hash, size::int AS size, owner_kind, owner_id FROM cortex_artifacts WHERE analysis_id = $1", [analysisId]);
        expect(rows).toEqual([{ hash: "sha256:second", size: 2, owner_kind: "analysis", owner_id: null }]);
    });

    it("deletes the session rows under the removed folders only, with no wildcard and no run row", async () => {
        const analysisId = "session-a5";
        for (const path of [
            "report-sessions/t_1/derived/a.csv",
            "report-sessions/t%1/derived/b.csv",
            "report-sessions/t_10/derived/c.csv",
            "report-sessions/t-2/x.js",
        ]) {
            (await upsertSessionArtifact(pool, { analysisId, path, hash: "sha256:x", size: 1, owner: { kind: "thread", threadId: "t" } }))._unsafeUnwrap();
        }
        (
            await upsertSessionArtifact(pool, {
                analysisId,
                path: "report-sessions/t_1/derived/orphan.csv",
                hash: "sha256:x",
                size: 1,
                owner: { kind: "analysis" },
            })
        )._unsafeUnwrap();
        (
            await upsertSessionArtifact(pool, {
                analysisId: "session-other",
                path: "report-sessions/t_1/derived/a.csv",
                hash: "sha256:x",
                size: 1,
                owner: { kind: "thread", threadId: "t" },
            })
        )._unsafeUnwrap();
        await seed(pool, { analysisId, path: "report-sessions/t_1/step.csv", runId: "r1", stepId: "s1" });

        (await deleteSessionArtifactsUnder(pool, analysisId, ["report-sessions/t_1"]))._unsafeUnwrap();

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();
        // The order of the paths follows the collation of the database, thus the test compares the set.
        expect(page.entries.map((entry) => entry.path).sort()).toEqual([
            "report-sessions/t%1/derived/b.csv",
            "report-sessions/t-2/x.js",
            "report-sessions/t_1/step.csv",
            "report-sessions/t_10/derived/c.csv",
        ]);
        const other = (await queryArtifactPage(pool, "session-other", PATH_SORT))._unsafeUnwrap();
        expect(other.total).toBe(1);
    });

    it("deletes the session rows under each of 300 folders, and keeps the rows of the other folders", async () => {
        const analysisId = "session-a10";
        const folders = Array.from({ length: 400 }, (_, i) => `report-sessions/t-${i}`);
        await seedSessionFolders(pool, analysisId, folders.length, ["derived/a.csv", "scripts/b.js"]);
        await seed(pool, { analysisId, path: "report-sessions/t-0/run.csv", runId: "r1", stepId: "s1" });
        (
            await upsertSessionArtifact(pool, { analysisId, path: "report-sessions/t-0", hash: "sha256:x", size: 1, owner: { kind: "analysis" } })
        )._unsafeUnwrap();
        const removed = folders.slice(0, 300);

        (await deleteSessionArtifactsUnder(pool, analysisId, removed))._unsafeUnwrap();

        const { rows } = await pool.query<{ folder: string; n: number }>(
            `SELECT split_part(path, '/', 2) AS folder, COUNT(*)::int AS n FROM cortex_artifacts WHERE analysis_id = $1 GROUP BY 1`,
            [analysisId],
        );
        const kept = new Map(rows.map((row) => [row.folder, row.n]));
        // The run row and the file that has the name of the folder stay.
        expect(kept.get("t-0")).toBe(2);
        expect(kept.size).toBe(101);
        expect(folders.slice(300).every((folder) => kept.get(folder.split("/")[1] ?? "") === 2)).toBe(true);
    });

    it("plans the scan of the ledger under 1,000 folders at less than two times the cost of one folder", async () => {
        const analysisId = "session-a11";
        await seedSessionFolders(pool, analysisId, 200, ["derived/a.csv"]);
        await pool.query("ANALYZE cortex_artifacts");
        const explained = explainingQuerier(pool);

        (await deleteSessionArtifactsUnder(explained.querier, analysisId, ["report-sessions/t-0"]))._unsafeUnwrap();
        (
            await deleteSessionArtifactsUnder(
                explained.querier,
                analysisId,
                Array.from({ length: 1000 }, (_, i) => `report-sessions/t-${i}`),
            )
        )._unsafeUnwrap();

        expect(explained.costs).toHaveLength(2);
        const [one, many] = explained.costs;
        expect(many).toBeLessThan(2 * (one ?? 0));
    });

    it("refuses a folder that is not two segments with no trailing slash, and deletes nothing, also under a valid folder of the list", async () => {
        const analysisId = "session-a12";
        const path = "report-sessions/t-1/derived/a.csv";
        (await upsertSessionArtifact(pool, { analysisId, path, hash: "sha256:x", size: 1, owner: { kind: "thread", threadId: "t-1" } }))._unsafeUnwrap();

        for (const dir of ["report-sessions", "report-sessions/t-1/", "report-sessions/t-1/derived"]) {
            const error = (await deleteSessionArtifactsUnder(pool, analysisId, ["report-sessions/t-1", dir]))._unsafeUnwrapErr();
            expect(error).toMatchObject({ type: "mutation_failed", op: "artifacts.deleteSessionArtifactsUnder" });
            expect(error.cause).toMatchObject({ message: `a folder of a session has two segments and no trailing slash: ${JSON.stringify(dir)}` });
        }

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();
        expect(page.entries.map((entry) => entry.path)).toEqual([path]);
    });

    it("sends no statement for an empty list of folders", async () => {
        const counted = countingQuerier(pool);

        (await deleteSessionArtifactsUnder(counted.querier, "session-a6", []))._unsafeUnwrap();

        expect(counted.calls()).toBe(0);
    });

    it("deletes only the session rows of the named paths", async () => {
        const analysisId = "session-a3";
        for (const path of ["report-sessions/t-1/derived/unused.csv", "report-sessions/t-1/derived/kept.csv"]) {
            (await upsertSessionArtifact(pool, { analysisId, path, hash: "sha256:x", size: 1, owner: { kind: "thread", threadId: "t-1" } }))._unsafeUnwrap();
        }
        (await upsertSessionArtifact(pool, { analysisId, path: "notes/unused.md", hash: "sha256:x", size: 1, owner: { kind: "analysis" } }))._unsafeUnwrap();
        await seed(pool, { analysisId, path: "runs/r1/s1/output/a.csv", runId: "r1", stepId: "s1" });

        (
            await deleteSessionArtifacts(pool, analysisId, ["report-sessions/t-1/derived/unused.csv", "notes/unused.md", "runs/r1/s1/output/a.csv"])
        )._unsafeUnwrap();

        const page = (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap();
        expect(page.entries.map((entry) => entry.path)).toEqual(["report-sessions/t-1/derived/kept.csv", "runs/r1/s1/output/a.csv"]);
    });
});
