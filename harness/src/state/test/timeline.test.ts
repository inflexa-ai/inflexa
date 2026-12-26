import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../analyses.js";
import type { Querier } from "../db.js";
import { seedSessionItem } from "../__fixtures__/items.js";
import { upsertStepItems } from "../items.js";
import type { RunStatus } from "../schema.js";
import { queryAnalysisTimeline, TIMELINE_KINDS, type TimelineKind, type TimelinePage } from "../timeline.js";

const ANALYSIS = "ana-a";
const OTHER_ANALYSIS = "ana-b";
const ALL_KINDS: ReadonlySet<TimelineKind> = new Set(TIMELINE_KINDS);

const ids = (page: TimelinePage): string[] => page.events.map((event) => event.id);

const microsOf = (isoMillis: string): bigint => BigInt(Date.parse(isoMillis)) * 1000n;

const cursorOf = (micros: bigint | string, id: string): string => Buffer.from(`${micros}:${id}`).toString("base64url");

function failingQuerier(cause: Error): { querier: Querier; calls: () => number } {
    let calls = 0;
    const querier: Querier = {
        query: () => {
            calls += 1;
            return Promise.reject(cause);
        },
    };
    return { querier, calls: () => calls };
}

describe("queryAnalysisTimeline without a database", () => {
    const badCursors: [name: string, cursor: string][] = [
        ["an empty text", ""],
        ["a character outside base64url", `${cursorOf("1", "findingAdded:f-1")}!`],
        ["base64 padding", `${cursorOf("1", "ab")}==`],
        ["no separator", Buffer.from("123").toString("base64url")],
        ["a time that is not a number", cursorOf("soon", "findingAdded:f-1")],
        ["a time with a leading zero", cursorOf("01", "findingAdded:f-1")],
        ["a time above the bigint range", cursorOf(2n ** 63n, "findingAdded:f-1")],
        ["a time below the bigint range", cursorOf(-(2n ** 63n) - 1n, "findingAdded:f-1")],
        ["an empty id", cursorOf("1", "")],
        ["a NUL in the id", cursorOf("1", "findingAdded:\u0000")],
        ["invalid UTF-8", Buffer.concat([Buffer.from("1:"), Buffer.from([0xff])]).toString("base64url")],
        ["more than 2048 characters", cursorOf("1", "a".repeat(1535))],
    ];

    it.each(badCursors)("A bad cursor: %s", async (_name, cursor) => {
        const { querier, calls } = failingQuerier(new Error("the read reached the database"));

        const result = await queryAnalysisTimeline(querier, ANALYSIS, { limit: 3, kinds: ALL_KINDS, cursor });

        expect(result._unsafeUnwrapErr()).toEqual({ type: "invalid_cursor" });
        expect(calls()).toBe(0);
    });

    it("gives a database failure as a DbError", async () => {
        const cause = new Error("down");

        const result = await queryAnalysisTimeline(failingQuerier(cause).querier, ANALYSIS, { limit: 3, kinds: ALL_KINDS });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "timeline.queryAnalysisTimeline", cause });
    });
});

describe("queryAnalysisTimeline", () => {
    let pool: Pool;
    let drop: (() => Promise<void>) | undefined;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("timeline"));
        for (const analysisId of [ANALYSIS, OTHER_ANALYSIS]) (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
    });

    afterEach(async () => {
        await drop?.();
        drop = undefined;
    });

    async function read(
        opts: { limit?: number; kinds?: ReadonlySet<TimelineKind>; cursor?: string; analysisId?: string; querier?: Querier } = {},
    ): Promise<TimelinePage> {
        const { limit = 50, kinds = ALL_KINDS, cursor, analysisId = ANALYSIS, querier = pool } = opts;
        return (await queryAnalysisTimeline(querier, analysisId, { limit, kinds, cursor }))._unsafeUnwrap();
    }

    /** Each page from the newest to the last. `maxPages` ends a read whose cursor does not advance. */
    async function readPages(limit: number, maxPages: number): Promise<string[][]> {
        const pages: string[][] = [];
        let cursor: string | undefined;
        while (pages.length < maxPages) {
            const page = await read({ limit, cursor });
            pages.push(ids(page));
            if (page.nextCursor === null) return pages;
            cursor = page.nextCursor;
        }
        throw new Error(`the timeline did not end after ${maxPages} pages: ${JSON.stringify(pages)}`);
    }

    async function seedRun(run: {
        runId: string;
        startedAt: string;
        completedAt?: string;
        status?: RunStatus;
        userId?: string | null;
        planId?: string;
        analysisId?: string;
    }): Promise<void> {
        await pool.query({
            text: `INSERT INTO cortex_runs (run_id, analysis_id, plan_id, workflow_name, status, started_at, completed_at, user_id)
                   VALUES ($1, $2, $3, 'executeAnalysis', $4, $5, $6, $7)`,
            values: [
                run.runId,
                run.analysisId ?? ANALYSIS,
                run.planId ?? null,
                run.status ?? "running",
                run.startedAt,
                run.completedAt ?? null,
                run.userId === undefined ? "user-1" : run.userId,
            ],
        });
    }

    async function seedPlan(planId: string, plan: unknown): Promise<void> {
        await pool.query({
            text: "INSERT INTO cortex_plans (plan_id, analysis_id, plan, created_at) VALUES ($1, $2, $3::jsonb, $4)",
            values: [planId, ANALYSIS, JSON.stringify(plan), "2026-12-01T00:00:00.000Z"],
        });
    }

    async function seedReport(report: {
        versionId: string;
        threadId: string;
        createdAt: string;
        userId?: string;
        title?: string;
        deleted?: boolean;
        analysisId?: string;
    }): Promise<void> {
        const analysisId = report.analysisId ?? ANALYSIS;
        await pool.query({
            text: `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id, title, thread_type, deleted_at)
                   VALUES ($1, $2, $3, $4, 'report', CASE WHEN $5::boolean THEN now() END)`,
            values: [report.threadId, analysisId, report.userId ?? "user-1", report.title ?? null, report.deleted ?? false],
        });
        await pool.query({
            text: `INSERT INTO cortex_report_versions (version_id, analysis_id, thread_id, document, snapshot, created_at)
                   VALUES ($1, $2, $3, '{}'::jsonb, '{}'::jsonb, $4)`,
            values: [report.versionId, analysisId, report.threadId, report.createdAt],
        });
    }

    async function seedFinding(entry: {
        id: string;
        createdAt: string;
        type?: "finding" | "question";
        confidence?: "high" | "medium" | "low";
        author?: { kind: "person" | "agent"; id: string; runId?: string };
        verdict?: "supported" | "not_supported";
        title?: string;
        analysisId?: string;
    }): Promise<void> {
        const author = entry.author ?? { kind: "person", id: "user-1" };
        await pool.query({
            text: `INSERT INTO cortex_memory_entries
                       (id, analysis_id, type, title, text, verdict, confidence, origin, author_kind, author_id, author_run_id, created_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 'chat', $8, $9, $10, $11)`,
            values: [
                entry.id,
                entry.analysisId ?? ANALYSIS,
                entry.type ?? "finding",
                entry.title ?? null,
                `text of ${entry.id}`,
                entry.verdict ?? null,
                entry.confidence ?? "high",
                author.kind,
                author.id,
                author.runId ?? null,
                entry.createdAt,
            ],
        });
    }

    async function seedStepItem(item: {
        path: string;
        createdAt: string;
        artifactType?: string;
        role?: "output" | "summary";
        runId?: string;
        stepId?: string;
        analysisId?: string;
    }): Promise<void> {
        const analysisId = item.analysisId ?? ANALYSIS;
        const written = await upsertStepItems(pool, { kind: "analysis", analysisId, projectId: "project-1" }, [
            {
                kind: "file",
                path: item.path,
                sizeBytes: 1,
                format: null,
                columns: null,
                origin: {
                    by: "step",
                    runId: item.runId ?? "run-1",
                    stepId: item.stepId ?? "step-1",
                    stepTitle: "Step",
                    role: item.role ?? "output",
                    hash: "h",
                    artifactType: item.artifactType ?? "figure",
                    template: null,
                    linkTarget: null,
                },
            },
        ]);
        expect(written._unsafeUnwrap().written).toBe(1);
        await pool.query({
            text: "UPDATE cortex_items SET created_at = $3 WHERE owner_id = $1 AND owner_kind = 'analysis' AND path = $2",
            values: [analysisId, item.path, item.createdAt],
        });
    }

    /** Seed seven events with distinct times, and give their ids from the newest to the oldest. */
    async function seedSevenEvents(): Promise<string[]> {
        await seedRun({ runId: "run-1", status: "completed", startedAt: "2026-12-01T10:00:00.000Z", completedAt: "2026-12-01T10:05:00.000Z" });
        await seedFinding({ id: "f-1", createdAt: "2026-12-01T10:01:00.000Z" });
        await seedStepItem({ path: "fig/a.png", createdAt: "2026-12-01T10:02:00.000Z" });
        await seedReport({ versionId: "v-1", threadId: "thread-1", createdAt: "2026-12-01T10:06:00.000Z" });
        await seedFinding({ id: "f-2", createdAt: "2026-12-01T10:07:00.000Z" });
        await seedStepItem({ path: "fig/b.png", createdAt: "2026-12-01T10:08:00.000Z" });
        return [
            "figureSaved:fig/b.png",
            "findingAdded:f-2",
            "reportDrafted:v-1",
            "runEnded:run-1",
            "figureSaved:fig/a.png",
            "findingAdded:f-1",
            "runStarted:run-1",
        ];
    }

    describe("the page", () => {
        it("Events of each source in one order", async () => {
            const expected = await seedSevenEvents();

            const page = await read({ limit: expected.length });

            expect(ids(page)).toEqual(expected);
            expect(page.nextCursor).toBeNull();
        });

        it("Only the selected kinds", async () => {
            await seedSevenEvents();
            const kinds = new Set<TimelineKind>(["figureSaved", "reportDrafted"]);

            const first = await read({ kinds, limit: 2 });
            expect(ids(first)).toEqual(["figureSaved:fig/b.png", "reportDrafted:v-1"]);

            const second = await read({ kinds, limit: 2, cursor: first.nextCursor ?? undefined });
            expect(ids(second)).toEqual(["figureSaved:fig/a.png"]);
            expect(second.nextCursor).toBeNull();
        });

        it("gives an empty page for an empty set of kinds", async () => {
            await seedSevenEvents();

            expect(await read({ kinds: new Set() })).toEqual({ events: [], nextCursor: null });
        });

        it("Another analysis", async () => {
            const expected = await seedSevenEvents();
            const analysisId = OTHER_ANALYSIS;
            await seedRun({ runId: "run-x", analysisId, startedAt: "2026-12-02T10:00:00.000Z" });
            await seedReport({ versionId: "v-x", threadId: "thread-x", analysisId, createdAt: "2026-12-02T10:01:00.000Z" });
            await seedFinding({ id: "f-x", analysisId, createdAt: "2026-12-02T10:02:00.000Z" });
            await seedStepItem({ path: "fig/x.png", analysisId, runId: "run-x", createdAt: "2026-12-02T10:03:00.000Z" });

            expect(ids(await read())).toEqual(expected);
            expect(ids(await read({ analysisId }))).toEqual(["figureSaved:fig/x.png", "findingAdded:f-x", "reportDrafted:v-x", "runStarted:run-x"]);
        });

        it("No activity", async () => {
            expect(await read()).toEqual({ events: [], nextCursor: null });
        });

        it("An analysis with many figures", async () => {
            await seedRun({ runId: "run-1", startedAt: "2026-12-01T09:00:00.000Z" });
            await pool.query({
                text: `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, run_id, step_id, step_title,
                                                 role, artifact_type, created_at)
                       SELECT 'analysis', $1, 'fig/' || lpad(g::text, 5, '0') || '.png', 'step', 'file', 1, 'h', 'run-1', 'step-1', 'Step',
                              'output', 'figure', timestamptz '2026-12-01T10:00:00Z' + g * interval '1 second'
                         FROM generate_series(1, 5000) g`,
                values: [ANALYSIS],
            });
            const rowCounts: number[] = [];
            const querier: Querier = {
                query: async (...args) => {
                    const result = await pool.query(...args);
                    rowCounts.push(result.rows.length);
                    return result;
                },
            };

            const page = await read({ limit: 50, querier });

            expect(ids(page)).toEqual(Array.from({ length: 50 }, (_, i) => `figureSaved:fig/0${5000 - i}.png`));
            expect(page.nextCursor).toBe(cursorOf(microsOf("2026-12-01T10:00:00.000Z") + 4951n * 1_000_000n, "figureSaved:fig/04951.png"));
            expect(rowCounts).toEqual([51]);
        });
    });

    describe("the cursor", () => {
        it("The pages hold each event one time", async () => {
            const expected = await seedSevenEvents();

            expect(await readPages(3, 4)).toEqual([expected.slice(0, 3), expected.slice(3, 6), expected.slice(6)]);
        });

        it("Events with the same time", async () => {
            const same = "2026-12-01T10:00:00.000Z";
            await seedRun({ runId: "run-1", startedAt: same });
            // Byte order puts `a` after `B`, and a language locale puts it before.
            await seedFinding({ id: "f-B", createdAt: same });
            await seedFinding({ id: "f-a", createdAt: same });
            await seedStepItem({ path: "fig/a.png", createdAt: same });

            expect(await readPages(1, 5)).toEqual([["runStarted:run-1"], ["findingAdded:f-a"], ["findingAdded:f-B"], ["figureSaved:fig/a.png"]]);
        });

        it("A new event between two reads", async () => {
            const expected = await seedSevenEvents();
            const cursor = (await read({ limit: 3 })).nextCursor ?? undefined;
            const before = await read({ limit: 3, cursor });
            expect(ids(before)).toEqual(expected.slice(3, 6));

            await seedRun({ runId: "run-new", startedAt: "2026-12-01T11:00:00.000Z" });

            expect(ids(await read({ limit: 1 }))).toEqual(["runStarted:run-new"]);
            expect(await read({ limit: 3, cursor })).toEqual(before);
        });

        it("keeps the microseconds in the time of an event and in the cursor", async () => {
            await seedFinding({ id: "f-1", createdAt: "2026-12-01T10:00:00.123456Z" });
            await seedStepItem({ path: "fig/é.png", createdAt: "2026-12-01T10:00:00.123457Z" });

            const first = await read({ limit: 1 });
            expect(first).toEqual({
                events: [
                    {
                        id: "figureSaved:fig/é.png",
                        kind: "figureSaved",
                        at: "2026-12-01T10:00:00.123457Z",
                        userId: null,
                        path: "fig/é.png",
                        runId: "run-1",
                        stepId: "step-1",
                    },
                ],
                nextCursor: cursorOf(microsOf("2026-12-01T10:00:00.123Z") + 457n, "figureSaved:fig/é.png"),
            });

            const second = await read({ limit: 1, cursor: first.nextCursor ?? undefined });
            expect(second.events).toMatchObject([{ id: "findingAdded:f-1", at: "2026-12-01T10:00:00.123456Z" }]);
            expect(second.nextCursor).toBeNull();
        });

        it("accepts a cursor that names a position with no event", async () => {
            const expected = await seedSevenEvents();

            const page = await read({ cursor: cursorOf(microsOf("2026-12-01T10:03:00.000Z"), "zzz") });

            expect(ids(page)).toEqual(expected.slice(-3));
        });
    });

    describe("the sources", () => {
        it("A run that runs", async () => {
            await seedRun({ runId: "run-1", startedAt: "2026-12-01T10:00:00.000Z", status: "running" });

            expect(ids(await read())).toEqual(["runStarted:run-1"]);
        });

        it.each(["completed", "partial", "failed", "canceled"] as const)("gives the start and the end of a %s run", async (status) => {
            await seedPlan("plan-1", { title: "  Compare groups  " });
            await seedRun({
                runId: "run-1",
                planId: "plan-1",
                status,
                startedAt: "2026-12-01T10:00:00.000Z",
                completedAt: "2026-12-01T10:05:00.000Z",
                userId: "user-7",
            });

            const run = { runId: "run-1", planId: "plan-1", title: "Compare groups", userId: "user-7" };
            expect((await read()).events).toEqual([
                { ...run, id: "runEnded:run-1", kind: "runEnded", at: "2026-12-01T10:05:00.000000Z", status },
                { ...run, id: "runStarted:run-1", kind: "runStarted", at: "2026-12-01T10:00:00.000000Z" },
            ]);
        });

        it("gives a null title for a run with no plan, a blank title, or a title that is not text", async () => {
            await seedPlan("plan-blank", { title: "   " });
            await seedPlan("plan-number", { title: 7 });
            await seedRun({ runId: "run-none", startedAt: "2026-12-01T10:00:00.000Z" });
            await seedRun({ runId: "run-blank", planId: "plan-blank", startedAt: "2026-12-01T10:01:00.000Z" });
            await seedRun({ runId: "run-number", planId: "plan-number", startedAt: "2026-12-01T10:02:00.000Z" });

            expect((await read()).events).toMatchObject([
                { runId: "run-number", planId: "plan-number", title: null },
                { runId: "run-blank", planId: "plan-blank", title: null },
                { runId: "run-none", planId: null, title: null },
            ]);
        });

        it("gives a null user id for a run with no person", async () => {
            await seedRun({ runId: "run-1", startedAt: "2026-12-01T10:00:00.000Z", userId: null });

            expect((await read()).events).toMatchObject([{ kind: "runStarted", userId: null }]);
        });

        it("gives a report with the title and the owner of its thread", async () => {
            await seedReport({ versionId: "v-1", threadId: "thread-1", userId: "user-3", title: "Draft one", createdAt: "2026-12-01T10:00:00.000Z" });
            await seedReport({ versionId: "v-2", threadId: "thread-2", userId: "user-4", createdAt: "2026-12-01T10:01:00.000Z" });

            expect((await read()).events).toMatchObject([
                { kind: "reportDrafted", versionId: "v-2", threadId: "thread-2", title: null, userId: "user-4" },
                { kind: "reportDrafted", versionId: "v-1", threadId: "thread-1", title: "Draft one", userId: "user-3" },
            ]);
        });

        it("keeps a report at its first record when the thread records again", async () => {
            await seedReport({ versionId: "v-1", threadId: "thread-1", createdAt: "2026-12-01T10:00:00.000Z" });
            await pool.query("UPDATE cortex_report_versions SET recorded_at = '2026-12-01T12:00:00.000Z' WHERE version_id = 'v-1'");

            expect((await read()).events).toMatchObject([{ id: "reportDrafted:v-1", at: "2026-12-01T10:00:00.000000Z" }]);
        });

        it("A report whose thread is deleted", async () => {
            await seedReport({ versionId: "v-live", threadId: "thread-1", createdAt: "2026-12-01T10:00:00.000Z" });
            for (const n of [2, 3]) {
                await seedReport({ versionId: `v-${n}`, threadId: `thread-${n}`, deleted: true, createdAt: `2026-12-01T10:0${n}:00.000Z` });
            }

            expect(await read({ limit: 1 })).toMatchObject({ events: [{ id: "reportDrafted:v-live" }], nextCursor: null });
        });

        it("A finding of low confidence", async () => {
            await seedFinding({ id: "f-medium", confidence: "medium", createdAt: "2026-12-01T10:00:00.000Z" });
            await seedFinding({ id: "f-low", confidence: "low", createdAt: "2026-12-01T10:01:00.000Z" });
            await seedFinding({ id: "q-1", type: "question", createdAt: "2026-12-01T10:02:00.000Z" });

            expect(await read({ limit: 1 })).toMatchObject({ events: [{ id: "findingAdded:f-medium" }], nextCursor: null });
        });

        it("A plan that a person approved", async () => {
            await seedPlan("plan-1", { title: " Compare " });
            await seedRun({ runId: "run-approved", planId: "plan-1", userId: "u1", startedAt: "2026-12-01T10:00:00.000Z" });
            await seedRun({ runId: "run-agent", startedAt: "2026-12-01T09:00:00.000Z" });
            await pool.query("UPDATE cortex_runs SET approved_at = '2026-12-01T09:59:59.000Z' WHERE run_id = 'run-approved'");

            const page = await read();

            expect(ids(page)).toEqual(["runStarted:run-approved", "planApproved:run-approved", "runStarted:run-agent"]);
            expect(page.events[1]).toEqual({
                id: "planApproved:run-approved",
                kind: "planApproved",
                at: "2026-12-01T09:59:59.000000Z",
                userId: "u1",
                runId: "run-approved",
                planId: "plan-1",
                title: "Compare",
            });
        });

        it("A run that waited for a person", async () => {
            await seedPlan("plan-1", { title: "Compare" });
            await seedRun({ runId: "run-1", planId: "plan-1", userId: "u1", startedAt: "2026-12-01T10:00:00.000Z" });
            await seedRun({ runId: "run-x", analysisId: OTHER_ANALYSIS, startedAt: "2026-12-01T10:00:00.000Z" });
            await pool.query(
                `INSERT INTO cortex_run_pauses (pause_id, run_id, analysis_id, cause, paused_at)
                 VALUES ('pause:p1', 'run-1', $1, 'host', '2026-12-01T10:01:00.000Z'),
                        ('pause:px', 'run-x', $2, 'credential', '2026-12-01T10:02:00.000Z')`,
                [ANALYSIS, OTHER_ANALYSIS],
            );

            expect((await read({ kinds: new Set(["runPaused"]) })).events).toEqual([
                {
                    id: "runPaused:pause:p1",
                    kind: "runPaused",
                    at: "2026-12-01T10:01:00.000000Z",
                    userId: "u1",
                    runId: "run-1",
                    planId: "plan-1",
                    title: "Compare",
                    cause: "host",
                },
            ]);
        });

        it("A pause of a run with no plan", async () => {
            await seedRun({ runId: "run-1", startedAt: "2026-12-01T10:00:00.000Z" });
            await pool.query("INSERT INTO cortex_run_pauses (pause_id, run_id, analysis_id, cause) VALUES ('pause:p1', 'run-1', $1, 'outage')", [ANALYSIS]);

            expect((await read({ kinds: new Set(["runPaused"]) })).events).toMatchObject([{ runId: "run-1", planId: null, title: null, cause: "outage" }]);
        });

        it("The pages of one event over the approvals, the pauses, and the files hold each event one time", async () => {
            await seedRun({ runId: "run-1", startedAt: "2026-12-01T09:00:00.000Z" });
            await pool.query("UPDATE cortex_runs SET approved_at = '2026-12-01T10:00:00.000Z' WHERE run_id = 'run-1'");
            await pool.query(
                `INSERT INTO cortex_run_pauses (pause_id, run_id, analysis_id, cause, paused_at)
                 VALUES ('pause:p1', 'run-1', $1, 'host', '2026-12-01T10:00:00.000Z'),
                        ('pause:p2', 'run-1', $1, 'outage', '2026-12-01T10:02:00.000Z')`,
                [ANALYSIS],
            );
            await seedChat("t1", "u1");
            await seedSessionItem(pool, ANALYSIS, "notes/a.md", "t1");
            await pool.query("UPDATE cortex_items SET created_at = '2026-12-01T10:00:00.000Z' WHERE owner_id = $1", [ANALYSIS]);
            const kinds = new Set<TimelineKind>(["planApproved", "runPaused", "fileWritten"]);

            const seen: string[] = [];
            let cursor: string | undefined;
            do {
                const page = await read({ kinds, limit: 1, cursor });
                seen.push(...ids(page));
                cursor = page.nextCursor ?? undefined;
            } while (cursor !== undefined && seen.length < 5);

            expect(seen).toEqual(["runPaused:pause:p2", "runPaused:pause:p1", "planApproved:run-1", "fileWritten:notes/a.md"]);
        });

        async function seedChat(threadId: string, userId: string, type = "conversation"): Promise<void> {
            await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id, thread_type) VALUES ($1, $2, $3, $4)", [
                threadId,
                ANALYSIS,
                userId,
                type,
            ]);
        }

        it("A file that two chats wrote", async () => {
            await seedChat("t1", "u1");
            await seedChat("t2", "u2");
            await seedSessionItem(pool, ANALYSIS, "notes/a.md", "t1", "sha256:one");
            await pool.query("UPDATE cortex_items SET created_at = '2026-12-01T10:00:00.000Z' WHERE owner_id = $1", [ANALYSIS]);
            await seedSessionItem(pool, ANALYSIS, "notes/a.md", "t2", "sha256:two");

            expect((await read()).events).toEqual([
                { id: "fileWritten:notes/a.md", kind: "fileWritten", at: "2026-12-01T10:00:00.000000Z", userId: "u1", path: "notes/a.md", threadId: "t1" },
            ]);
        });

        it("The scripts of a chat and the files of a report session", async () => {
            await seedChat("t1", "u1");
            await seedChat("t-report", "u1", "report");
            await seedSessionItem(pool, ANALYSIS, "conversation-sessions/t1/scripts/c1.js", "t1");
            await seedSessionItem(pool, ANALYSIS, "conversation-sessions/t1/derived/de.csv", "t1");
            await seedSessionItem(pool, ANALYSIS, "report-sessions/t-report/derived/b.csv", "t-report");

            expect(ids(await read())).toEqual(["fileWritten:conversation-sessions/t1/derived/de.csv"]);
            expect(await read({ limit: 1 })).toMatchObject({ nextCursor: null });
        });

        it("An item with no first thread gives no event", async () => {
            await seedChat("t1", "u1");
            await seedSessionItem(pool, ANALYSIS, "notes/a.md", "t1");
            await pool.query("UPDATE cortex_items SET first_thread_id = NULL WHERE owner_id = $1", [ANALYSIS]);

            expect((await read()).events).toEqual([]);
        });

        it("A finding of an agent", async () => {
            await seedFinding({ id: "f-1", author: { kind: "agent", id: "agent-1", runId: "r-1" }, createdAt: "2026-12-01T10:00:00.000Z" });

            expect((await read()).events).toMatchObject([
                { kind: "findingAdded", entryId: "f-1", title: null, text: "text of f-1", verdict: null, runId: "r-1", userId: null },
            ]);
        });

        it("gives a finding of a person with its verdict and its author", async () => {
            await seedFinding({
                id: "f-1",
                author: { kind: "person", id: "user-3" },
                verdict: "supported",
                title: "Effect found",
                createdAt: "2026-12-01T10:00:00.000Z",
            });

            expect((await read()).events).toMatchObject([
                { kind: "findingAdded", entryId: "f-1", title: "Effect found", verdict: "supported", runId: null, userId: "user-3" },
            ]);
        });

        it("gives a figure with the person of its run, and a null user id when the run has no row", async () => {
            await seedRun({ runId: "run-1", startedAt: "2026-12-01T09:00:00.000Z", userId: "user-9" });
            await seedStepItem({ path: "fig/a.png", runId: "run-1", stepId: "step-4", createdAt: "2026-12-01T10:00:00.000Z" });
            await seedStepItem({ path: "fig/b.png", runId: "run-gone", createdAt: "2026-12-01T10:01:00.000Z" });

            expect((await read({ kinds: new Set(["figureSaved"]) })).events).toMatchObject([
                { path: "fig/b.png", runId: "run-gone", userId: null },
                { path: "fig/a.png", runId: "run-1", stepId: "step-4", userId: "user-9" },
            ]);
        });

        it("gives no person of a run of another analysis", async () => {
            await seedRun({ runId: "run-x", analysisId: OTHER_ANALYSIS, startedAt: "2026-12-01T09:00:00.000Z", userId: "user-9" });
            await seedStepItem({ path: "fig/a.png", runId: "run-x", createdAt: "2026-12-01T10:00:00.000Z" });

            expect((await read()).events).toMatchObject([{ kind: "figureSaved", runId: "run-x", userId: null }]);
        });

        it("gives no end for a terminal run with no end time, or for a running run with one", async () => {
            await seedRun({ runId: "run-1", status: "failed", startedAt: "2026-12-01T10:00:00.000Z" });
            await seedRun({ runId: "run-2", status: "running", startedAt: "2026-12-01T10:01:00.000Z", completedAt: "2026-12-01T10:02:00.000Z" });

            expect(ids(await read())).toEqual(["runStarted:run-2", "runStarted:run-1"]);
        });

        it("An item that is not a figure of a step", async () => {
            const createdAt = "2026-12-01T10:00:00.000Z";
            await pool.query({
                text: `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, thread_id, created_at)
                       VALUES ('analysis', $1, 'session.png', 'thread', 'file', 1, 'h', 'thread-1', $2)`,
                values: [ANALYSIS, createdAt],
            });
            await pool.query({
                text: `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, version, modified_at, created_at)
                       VALUES ('analysis', $1, 'input.png', 'listed', 'file', 1, 'v1', $2, $2)`,
                values: [ANALYSIS, createdAt],
            });
            await seedStepItem({ path: "table.csv", createdAt, artifactType: "table" });
            await seedStepItem({ path: "summary.png", createdAt, role: "summary" });
            await seedStepItem({ path: "fig/ok.png", createdAt });

            expect(ids(await read())).toEqual(["figureSaved:fig/ok.png"]);
        });
    });
});
