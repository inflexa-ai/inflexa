import { MAX_BRIEF_ITEM_CHARS } from "../../contracts/report-brief.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import type { Scope } from "../../auth/types.js";
import { reportSessionSeeds } from "../../app/__fixtures__/report-session-seeds.js";
import { createThreadStore, type ThreadStore } from "../../memory/thread-store.js";
import { makeToolContext } from "../__fixtures__/tool-context.js";
import type { Tool, ToolContext } from "../define-tool.js";
import { createStartReportSessionTool, type StartReportSessionInput, type StartReportSessionResult } from "../start-report-session.js";
import { presentAt } from "../../lib/present.js";

const ANALYSIS = "analysis-a";

/** The brief of one call. Each field is present, thus the seed of the child shows each label. */
const INPUT: StartReportSessionInput = {
    title: "Sample quality for the lab lead",
    objective: "Explain the sample quality outcome",
    audience: ["The lab lead"],
    findings: ["The samples that the study keeps"],
    exclusions: ["The raw alignment logs"],
    openQuestions: ["The threshold of the batch correction"],
};

let pool: Pool;
let drop: () => Promise<void>;
let store: ThreadStore;
let tool: Tool<StartReportSessionInput, StartReportSessionResult>;
let appendTurn: ReturnType<typeof reportSessionSeeds>["appendTurn"];
let appendRecord: ReturnType<typeof reportSessionSeeds>["appendRecord"];
let seeds: ReturnType<typeof reportSessionSeeds>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("start-report-session"));
    store = createThreadStore(pool);
    tool = createStartReportSessionTool({ pool });
    seeds = reportSessionSeeds(pool, store);
    ({ appendTurn, appendRecord } = seeds);
});

afterEach(async () => {
    await drop();
});

// --- seeding ----------------------------------------------------------------

/** A live conversation parent with a first turn — the shape a legal start needs. */
async function seedConversation(threadId: string, title: string | null): Promise<void> {
    await seeds.seedConversation(threadId, ANALYSIS, title);
}

/** A tool context whose scope names one conversation thread of the analysis. */
function ctxForThread(threadId: string): ToolContext {
    const { ctx } = makeToolContext();
    const scope: Scope = { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId };
    return { ...ctx, session: { ...ctx.session, scope } };
}

/** The count of `report` rows in the schema — 0 says that a refusal wrote nothing. */
async function reportThreadCount(): Promise<number> {
    const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_analysis_threads WHERE thread_type = 'report'");
    return Number(presentAt(rows, 0).count);
}

/**
 * Make each later insert into `messages` fail. The trigger is real database
 * state, thus the seed write of the spawn fails the same way that a driver fault
 * fails it.
 */
async function refuseMessageInserts(): Promise<void> {
    await pool.query("CREATE FUNCTION refuse_message_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'seed write refused'; END; $$");
    await pool.query("CREATE TRIGGER refuse_message_insert BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION refuse_message_insert()");
}

/** Run the tool and unwrap the ok channel, which each degraded condition also rides. */
async function run(input: StartReportSessionInput, ctx: ToolContext): Promise<StartReportSessionResult> {
    return (await tool.execute(input, ctx))._unsafeUnwrap();
}

describe("the started arm", () => {
    it("starts a child session and gives its thread id and its title", async () => {
        await seedConversation("p1", "RNA-seq QC");

        const result = await run(INPUT, ctxForThread("p1"));

        expect(result.outcome).toBe("started");
        if (result.outcome !== "started") return;
        expect(result.title).toBe(INPUT.title);
        // The row is on disk, not only in the returned value.
        const child = (await store.getThread(result.threadId))._unsafeUnwrap();
        expect(child?.threadType).toBe("report");
        expect(child?.parentThreadId).toBe("p1");
        expect(await reportThreadCount()).toBe(1);
    });

    it("gives the child the user of the calling session", async () => {
        await seedConversation("p1", "Parent");
        const ctx = ctxForThread("p1");

        const result = await run(INPUT, { ...ctx, session: { ...ctx.session, identity: { user: "u-caller", org: "org-1" } } });

        if (result.outcome !== "started") throw new Error("the session did not start");
        expect((await store.getThread(result.threadId))._unsafeUnwrap()?.userId).toBe("u-caller");
    });

    it("starts a session for a parent that holds no report child", async () => {
        await seedConversation("p1", "Parent");
        // A brief with empty sections, and no findings, also starts a session.
        const brief: StartReportSessionInput = {
            title: INPUT.title,
            objective: INPUT.objective,
            audience: INPUT.audience,
            findings: [],
            exclusions: [],
            openQuestions: [],
        };

        const result = await run(brief, ctxForThread("p1"));

        expect(result.outcome).toBe("started");
        expect(await reportThreadCount()).toBe(1);
    });
});

describe("the started part", () => {
    /** A tool context for one conversation thread, plus the record of its emitted events. */
    function watchedCtxForThread(threadId: string): { ctx: ToolContext; emitted: unknown[] } {
        const { ctx, emitted } = makeToolContext();
        const scope: Scope = { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId };
        return { ctx: { ...ctx, session: { ...ctx.session, scope } }, emitted };
    }

    it("emits one data-child-session-started part on the started arm", async () => {
        await seedConversation("p1", "Parent");
        const { ctx, emitted } = watchedCtxForThread("p1");

        const result = (await tool.execute(INPUT, ctx))._unsafeUnwrap();

        expect(result.outcome).toBe("started");
        if (result.outcome !== "started") return;
        expect(emitted).toEqual([{ type: "data-child-session-started", data: { threadId: result.threadId, parentThreadId: "p1", threadType: "report" } }]);
    });

    it("emits nothing on the existing-session arm", async () => {
        await seedConversation("p1", "Parent");
        expect((await run(INPUT, ctxForThread("p1"))).outcome).toBe("started");
        const { ctx, emitted } = watchedCtxForThread("p1");

        const result = (await tool.execute(INPUT, ctx))._unsafeUnwrap();

        // The arm names a session that an earlier turn announced, thus a second
        // part would put a second entry into the transcript.
        expect(result.outcome).toBe("existing-session");
        expect(emitted).toEqual([]);
    });

    it("emits nothing on a refusal", async () => {
        const { ctx, emitted } = watchedCtxForThread("ghost");

        const result = (await tool.execute(INPUT, ctx))._unsafeUnwrap();

        expect(result.outcome).toBe("parent_not_found");
        expect(emitted).toEqual([]);
    });
});

describe("a rerun of the call in its turn", () => {
    /** A tool context for one conversation thread, plus the record of its emitted events. */
    function watchedCtxForThread(threadId: string): { ctx: ToolContext; emitted: unknown[] } {
        const { ctx, emitted } = makeToolContext();
        const scope: Scope = { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId };
        return { ctx: { ...ctx, session: { ...ctx.session, scope } }, emitted };
    }

    const inTurn = (turnId: string, ctx: ToolContext): ToolContext => ({ ...ctx, turn: { turnId, atMs: 0 } });

    /** The count of the rows of one thread. */
    async function messageCount(threadId: string): Promise<number> {
        const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM messages WHERE thread_id = $1", [threadId]);
        return Number(presentAt(rows, 0).count);
    }

    it("gives the same session and the same part, and writes no second row and no second seed", async () => {
        await seedConversation("p1", "Parent");
        const tool = createStartReportSessionTool({ pool });
        const firstRun = watchedCtxForThread("p1");
        const secondRun = watchedCtxForThread("p1");

        const first = (await tool.execute(INPUT, inTurn("turn-1", firstRun.ctx)))._unsafeUnwrap();
        const second = (await tool.execute(INPUT, inTurn("turn-1", secondRun.ctx)))._unsafeUnwrap();

        expect(first.outcome).toBe("started");
        expect(second).toEqual(first);
        expect(secondRun.emitted).toEqual(firstRun.emitted);
        expect(await reportThreadCount()).toBe(1);
        if (first.outcome !== "started") return;
        expect(await messageCount(first.threadId)).toBe(1);
    });

    it("keeps the advice for a new call after the spawn", async () => {
        await seedConversation("p1", "Parent");
        const first = await createStartReportSessionTool({ pool }).execute(INPUT, inTurn("turn-1", ctxForThread("p1")));
        const next = await createStartReportSessionTool({ pool }).execute(INPUT, inTurn("turn-2", ctxForThread("p1")));

        const started = first._unsafeUnwrap();
        expect(started.outcome).toBe("started");
        if (started.outcome !== "started") return;
        expect(next._unsafeUnwrap()).toEqual({ outcome: "existing-session", threadId: started.threadId, title: started.title });
        expect(await reportThreadCount()).toBe(1);
    });
});

describe("the refused arm", () => {
    it("refuses a scope that carries no thread id, and writes no row", async () => {
        await seedConversation("p1", "Parent");
        const { ctx } = makeToolContext();

        const result = await run(INPUT, { ...ctx, session: { ...ctx.session, scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1" } } });

        expect(result.outcome).toBe("refused");
        if (result.outcome !== "refused") return;
        expect(result.detail.length).toBeGreaterThan(0);
        expect(await reportThreadCount()).toBe(0);
    });
});

describe("the existing-session arm", () => {
    it("names the newest child when no user turn follows the anchor, and starts no second session", async () => {
        await seedConversation("p1", "Parent");
        const started = await run(INPUT, ctxForThread("p1"));
        expect(started.outcome).toBe("started");
        if (started.outcome !== "started") return;

        const result = await run(INPUT, ctxForThread("p1"));

        expect(result.outcome).toBe("existing-session");
        if (result.outcome !== "existing-session") return;
        expect(result.threadId).toBe(started.threadId);
        expect(result.title).toBe(started.title);
        expect(await reportThreadCount()).toBe(1);
    });

    it("keeps the advice when the turn of the ask that started the session lands past the anchor", async () => {
        await seedConversation("p1", "Parent");
        const started = await run(INPUT, ctxForThread("p1"));
        expect(started.outcome).toBe("started");
        if (started.outcome !== "started") return;
        // The caller appends the whole turn after the loop of that turn runs, thus
        // the ask that started the session lands one user turn past the anchor.
        (await appendTurn("p1"))._unsafeUnwrap();

        const result = await run(INPUT, ctxForThread("p1"));

        expect(result.outcome).toBe("existing-session");
        if (result.outcome !== "existing-session") return;
        expect(result.threadId).toBe(started.threadId);
        expect(await reportThreadCount()).toBe(1);
    });

    it("keeps the advice when a record of the host lands past the anchor", async () => {
        await seedConversation("p1", "Parent");
        expect((await run(INPUT, ctxForThread("p1"))).outcome).toBe("started");
        // The turn of the ask, and then one record of out-of-band work. A record
        // opens no turn, thus it never clears the advice on its own.
        (await appendTurn("p1"))._unsafeUnwrap();
        (await appendRecord("p1", "Run GSEA cross-species comparison completed: 3/3 steps."))._unsafeUnwrap();

        const result = await run(INPUT, ctxForThread("p1"));

        expect(result.outcome).toBe("existing-session");
        expect(await reportThreadCount()).toBe(1);
    });

    it("starts a session again after a second user turn on the parent", async () => {
        await seedConversation("p1", "Parent");
        expect((await run(INPUT, ctxForThread("p1"))).outcome).toBe("started");
        // The turn of the ask, and then one turn of real work past the anchor.
        (await appendTurn("p1"))._unsafeUnwrap();
        (await appendTurn("p1"))._unsafeUnwrap();

        const result = await run(INPUT, ctxForThread("p1"));

        expect(result.outcome).toBe("started");
        expect(await reportThreadCount()).toBe(2);
    });
});

describe("the override", () => {
    it("starts a second session on an advised parent when newSessionAnyway is true", async () => {
        await seedConversation("p1", "Parent");
        const started = await run(INPUT, ctxForThread("p1"));
        expect(started.outcome).toBe("started");

        const result = await run({ ...INPUT, newSessionAnyway: true }, ctxForThread("p1"));

        expect(result.outcome).toBe("started");
        if (result.outcome !== "started") return;
        expect(result.title).toBe(INPUT.title);
        expect(await reportThreadCount()).toBe(2);
    });

    it("keeps the advice when newSessionAnyway is false", async () => {
        await seedConversation("p1", "Parent");
        expect((await run(INPUT, ctxForThread("p1"))).outcome).toBe("started");

        const result = await run({ ...INPUT, newSessionAnyway: false }, ctxForThread("p1"));

        expect(result.outcome).toBe("existing-session");
        expect(await reportThreadCount()).toBe(1);
    });
});

describe("the refusals of the spawn", () => {
    it("passes parent_not_found through, and writes no row", async () => {
        const result = await run(INPUT, ctxForThread("ghost"));

        expect(result.outcome).toBe("parent_not_found");
        expect(await reportThreadCount()).toBe(0);
    });

    it("passes parent_not_a_conversation through, and names the type of the thread", async () => {
        (await store.createThread({ userId: "u-1", threadId: "r1", analysisId: ANALYSIS, title: "A report", type: "report" }))._unsafeUnwrap();

        const result = await run(INPUT, ctxForThread("r1"));

        expect(result.outcome).toBe("parent_not_a_conversation");
        if (result.outcome !== "parent_not_a_conversation") return;
        expect(result.threadType).toBe("report");
        // Only the seed report exists — the tool added none.
        expect(await reportThreadCount()).toBe(1);
    });

    it("starts a session on a conversation that holds no messages", async () => {
        (await store.createThread({ userId: "u-1", threadId: "p1", analysisId: ANALYSIS, title: "Empty" }))._unsafeUnwrap();

        const result = await run(INPUT, ctxForThread("p1"));

        expect(result.outcome).toBe("started");
        expect(await reportThreadCount()).toBe(1);
    });
});

describe("the bounds of the brief", () => {
    it("refuses a field past its bound, and accepts the same field at the bound", async () => {
        const atBound = { ...INPUT, audience: ["x".repeat(MAX_BRIEF_ITEM_CHARS)] };
        const pastBound = { ...INPUT, audience: ["x".repeat(MAX_BRIEF_ITEM_CHARS + 1)] };

        expect(tool.inputSchema.safeParse(atBound).success).toBe(true);
        expect(tool.inputSchema.safeParse(pastBound).success).toBe(false);
        // The bound is a schema rule, thus the registry refuses the call before the
        // brief can reach the durable message row.
        expect(await reportThreadCount()).toBe(0);
    });
});

describe("the failed arm", () => {
    it("gives a short detail when the seed write fails, and no child survives", async () => {
        await seedConversation("p1", "Parent");
        // The parent transcript is complete before the refusal, thus only the seed
        // write of the spawn fails, and it fails after the thread insert.
        await refuseMessageInserts();

        const result = await run(INPUT, ctxForThread("p1"));

        expect(result.outcome).toBe("failed");
        if (result.outcome !== "failed") return;
        expect(result.detail).toContain("database write failed");
        expect(await reportThreadCount()).toBe(0);
    });
});
