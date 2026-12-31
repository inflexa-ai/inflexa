import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Hono } from "hono";
import { err, errAsync, ok, okAsync, ResultAsync } from "neverthrow";
import type { AnalysisPurgeOutcome, DbError as PgError, LatestRunSummary } from "@inflexa-ai/harness";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { z } from "zod";

import type { BusyReason } from "../../../api/analyses.ts";
import type { ServerBootState } from "../../../api/server.ts";
import type { DbError } from "../../../db/errors.ts";
import { createProject, insertAnchor, recordAnalysisActivity, updateAnalysisProvenance, upsertLlmUsage } from "../../../db/primary_mutation.ts";
import {
    listAnalysesByAnchor,
    findProjectByRef,
    getAnalysis,
    getAnalysisProvenance,
    getAnchor,
    listAnalyses,
    listAnchors,
    listItemsOfSource,
} from "../../../db/primary_query.ts";
import { Bus } from "../../../lib/bus.ts";
import { env } from "../../../lib/env.ts";
import * as fs from "../../../lib/fs.ts";
import * as lock from "../../../lib/lock.ts";
import { instanceLockPath, processIdentity } from "../../../lib/lock.ts";
import { asStr256 } from "../../../lib/types.ts";
import { defaultOutputSubdir, disposeWorkspace, workspaceToRetire, type WorkspaceDisposal, type WorkspaceError } from "../../../modules/analysis/output.ts";
import { lockProjects } from "../../../modules/project/project.ts";
import { MARKER_READ_LIMIT_MS } from "../../../modules/anchor/anchor.ts";
import * as marker from "../../../modules/anchor/marker.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { analysisFarmPath } from "../../../modules/libs/composition.ts";
import { provLog, type AnalysisEraser } from "../../../modules/prov/log_store.ts";
import { initProvenanceRecording, resetProvenanceRecorderForTests, systemActor } from "../../../modules/prov/prov.ts";
import { loadOrGenerateKeypair, resetSigningForTests } from "../../../modules/prov/signing.ts";
import type { Analysis } from "../../../types/analysis.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { legacyReasonsOf } from "../../../test_support/legacy_export.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { shortenLimit, until } from "../../../test_support/until.ts";
import { stringContaining } from "../../../test_support/matchers.ts";
import { hungMarker, releaseHungMarker } from "../../../test_support/hung_marker.ts";
import { appendTestEntry } from "../../../test_support/prov_log.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleAppDeps, idleBoot } from "../../../test_support/server.ts";
import { buildApp } from "../../app.ts";
import type { ServerBoot } from "../../boot.ts";
import { MAX_BODY_BYTES, type PoolRuntime, type ServerEnv } from "../../http.ts";
import {
    analysisCollectionRoutes,
    analysisRoutes,
    DEFAULT_ANALYSIS_LIST_OPTS,
    DEFAULT_ANALYSIS_ROUTE_OPTS,
    type AnalysisListOpts,
    type AnalysisRouteOpts,
} from "../analyses.ts";
import { planTextCleanup } from "../../text_cleanup.ts";

// The routes under their mount paths, with no bearer check and no guard, except the guard tests, which drive
// the whole app. A test that computes on a body parses the fields that it reads. A key beyond them stays on the
// parsed value. The Postgres purge and the busy gate are fakes: the gate reads the turn registry, the profile
// queue, and Postgres.

const analysisList = z.looseObject({
    analyses: z.array(z.looseObject({ id: z.string(), lastActivityAt: z.string(), pendingAsks: z.number().nullable(), folderPresent: z.boolean() })),
    total: z.number(),
});
const analysisContext = z.looseObject({
    kind: z.literal("analysis"),
    analysis: z.looseObject({ id: z.string() }),
    others: z.array(z.looseObject({ id: z.string(), anchorPath: z.string().nullable() })),
});
const analysisDetail = z.looseObject({
    anchor: z.looseObject({ path: z.string().nullable() }).nullable(),
    outputDir: z.string().nullable(),
    project: z.looseObject({ id: z.string() }),
});
const outputDirView = z.looseObject({ path: z.string() });

const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;
// The delete only passes the pool to the injected purge, thus a stand-in that rejects each query is enough.
const standInPool: Querier = { query: () => Promise.reject(new Error("the route must not query the pool")) };
const runtime: PoolRuntime = { pool: standInPool, reads: { ...standInPool } };
const readyBoot: ServerBoot<PoolRuntime> = {
    state: (): ServerBootState => ({ ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } }),
    runtime: () => runtime,
    start: () => Promise.resolve(),
};

const unusedRead = { type: "query_failed", op: "test.unused", cause: "the test did not expect this read" } as const;

const IDLE: AnalysisRouteOpts<PoolRuntime> = {
    ...DEFAULT_ANALYSIS_ROUTE_OPTS,
    busyReasons: () => Promise.resolve([]),
    moveAnalysis: () => okAsync(false),
    purgeAnalysis: () => errAsync(unusedRead),
    planTextCleanup: () => undefined,
};

/** The sources whose pass a creation queued, with the cause. */
const queuedPasses: [string, string][] = [];

/** The production list reads, with the reads of Postgres replaced: a test that reaches one of them without a replacement fails. */
const LIST_DEFAULT: AnalysisListOpts<PoolRuntime> = {
    ...DEFAULT_ANALYSIS_LIST_OPTS,
    // A path below a file: a test that makes the folder of a project without its own `projectsDir` fails, and writes nothing.
    projectsDir: join(import.meta.path, "Inflexa"),
    work: {
        pass: (sourceId, cause) => {
            queuedPasses.push([sourceId, cause]);
            return Promise.resolve(ok({ kind: "gone" }));
        },
    },
    latestRuns: () => errAsync(unusedRead),
    liveWork: () => errAsync(unusedRead),
    pendingAsks: () => Promise.reject(new Error("the test did not expect this read")),
};

/** 14 000 paths under `dir`. Each file name alone has 97 bytes, thus the JSON of the set is above 1 MiB for each `dir`. */
function largeInputSet(dir: string): string[] {
    return Array.from({ length: 14_000 }, (_, i) => join(dir, `sample-${String(i).padStart(5, "0")}-${"x".repeat(80)}.csv`));
}

function appWith(
    boot: ServerBoot<PoolRuntime>,
    opts: AnalysisRouteOpts<PoolRuntime> = IDLE,
    listOpts: AnalysisListOpts<PoolRuntime> = LIST_DEFAULT,
): Hono<ServerEnv> {
    const app = new Hono<ServerEnv>();
    app.route("/api/v1/analyses", analysisCollectionRoutes(boot, listOpts));
    app.route("/api/v1/analyses/:analysisId", analysisRoutes(boot, opts));
    return app;
}

/** Whether the lock of `projectId` is free now: a free lock is taken before a timer of 1 ms ends, and a held one waits for its release. */
async function lockIsFree(projectId: string): Promise<boolean> {
    let taken = false;
    void lockProjects([projectId]).then((release) => {
        taken = true;
        release();
    });
    await Bun.sleep(1);
    return taken;
}

function json(method: string, body: unknown): RequestInit {
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

const created: string[] = [];

/** A real folder under its physical path, so its canonical form equals the stored anchor path. */
function tmp(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-routes-")));
    created.push(dir);
    return dir;
}

/** A tracked folder with its marker and an analysis homed in it. */
async function seedAnalysis(dir: string, name = "Alpha", over: Partial<Analysis> = {}): Promise<Analysis> {
    const anchorId = randomUUIDv7();
    (await writeMarker(dir, anchorId))._unsafeUnwrap();
    insertAnchor({ id: anchorId, createdAt: 1, updatedAt: 1, cachedPath: dir, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    return insertTestAnalysis({
        id: randomUUIDv7(),
        createdAt: 1,
        updatedAt: 1,
        name: asStr256(name),
        slug: name.toLowerCase(),
        anchorId,
        projectId: "p1",
        ...over,
    });
}

let conn: Database;
beforeEach(() => {
    conn = freshDb();
    queuedPasses.length = 0;
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

describe("POST /api/v1/analyses/resolve", () => {
    test("a tracked folder with one analysis resolves to it, with the folder and the loud context line", async () => {
        const dir = tmp();
        const a = await seedAnalysis(dir);
        const response = await appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: dir }));
        expect(response.status).toBe(200);
        const view = await jsonBody(response);
        expect(view).toMatchObject({ kind: "analysis", anchorPath: dir, others: [], analysis: { id: a.id, name: "Alpha" } });
        expect(view).toHaveProperty("describe", `context: analysis "Alpha" — ${dir}`);
    });

    test("a reference by name names the other analyses that share the name", async () => {
        const firstDir = tmp();
        const first = await seedAnalysis(firstDir, "Same");
        const second = await seedAnalysis(tmp(), "Same", { createdAt: 2 });
        const view = analysisContext.parse(await jsonBody(appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: tmp(), ref: "Same" }))));
        expect(view.kind).toBe("analysis");
        expect(view.analysis.id).toBe(second.id);
        expect(view.others.map((a) => [a.id, a.anchorPath])).toEqual([[first.id, firstDir]]);
    });

    test("`touch: false` records no sighting of the anchor folder; the default does", async () => {
        const a = await seedAnalysis(tmp());
        await appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: tmp(), ref: a.id, touch: false }));
        expect(getAnchor(a.anchorId)._unsafeUnwrap()?.lastSeen).toBe(1);

        await appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: tmp(), ref: a.id }));
        expect(getAnchor(a.anchorId)._unsafeUnwrap()?.lastSeen).toBeGreaterThan(1);
    });

    test("a launch answers before the recovery of the other anchors, thus a folder on a hung share cannot hold it", async () => {
        const dir = tmp();
        const a = await seedAnalysis(dir);
        const hung = tmp();
        const pipe = hungMarker(hung);
        insertAnchor({ id: "HUNG", createdAt: 1, updatedAt: 1, cachedPath: hung, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        try {
            const started = Date.now();
            const view = await jsonBody(appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: dir, recover: true })));
            expect(view).toMatchObject({ kind: "analysis", analysis: { id: a.id } });
            expect(Date.now() - started).toBeLessThan(1_000);
        } finally {
            releaseHungMarker(pipe);
        }
    });

    test("a copied folder resolves to `copy`, with the folder of the copy and its original", async () => {
        const original = tmp();
        const a = await seedAnalysis(original);
        const copy = tmp();
        (await writeMarker(copy, a.anchorId))._unsafeUnwrap();
        const view = await jsonBody(appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: copy })));
        expect(view).toEqual({
            kind: "copy",
            cwd: copy,
            dir: copy,
            original,
            describe: `context: ${copy} is a copy of ${original} — give it a new identity before use`,
        });
    });

    test("a folder whose original does not answer resolves to `unverified`, and the row stays at the original", async () => {
        shortenLimit(MARKER_READ_LIMIT_MS);
        const original = tmp();
        const pipe = hungMarker(original);
        const anchorId = randomUUIDv7();
        insertAnchor({ id: anchorId, createdAt: 1, updatedAt: 1, cachedPath: original, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const copy = tmp();
        (await writeMarker(copy, anchorId))._unsafeUnwrap();
        try {
            const view = await jsonBody(appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: copy })));
            expect(view).toMatchObject({ kind: "unverified", cwd: copy, dir: copy, original });
            expect(getAnchor(anchorId)._unsafeUnwrap()?.cachedPath).toBe(original);
        } finally {
            releaseHungMarker(pipe);
        }
    }, 10_000);

    test("a copy of a folder on a drive that is not connected resolves to `unverified`, and gets no analysis (scenario: The drive of the original is not connected)", async () => {
        const drive = join(tmp(), "drive");
        symlinkSync(join(tmp(), "gone"), drive);
        const original = join(drive, "study");
        const anchorId = randomUUIDv7();
        insertAnchor({ id: anchorId, createdAt: 1, updatedAt: 1, cachedPath: original, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const copy = tmp();
        (await writeMarker(copy, anchorId))._unsafeUnwrap();

        const view = await jsonBody(appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: copy })));
        expect(view).toMatchObject({ kind: "unverified", cwd: copy, dir: copy, original });

        const refused = await appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "QC", folder: copy }));
        expect(refused.status).toBe(400);
        expect((await errorBody(refused)).message).toContain("`inflexa relocate --from <old> --to <new>`");
        expect(getAnchor(anchorId)._unsafeUnwrap()?.cachedPath).toBe(original);
        expect(listAnalysesByAnchor(anchorId)._unsafeUnwrap()).toEqual([]);
    });

    test("an untracked folder resolves to `empty`, and a relative cwd is a 400", async () => {
        const dir = tmp();
        const empty = await jsonBody(appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: dir })));
        expect(empty).toEqual({ kind: "empty", cwd: dir, describe: `context: empty — ${dir} (no analysis here; start one?)` });

        const relative = await appWith(idleBoot()).request("/api/v1/analyses/resolve", json("POST", { cwd: "here" }));
        expect(relative.status).toBe(400);
        expect((await errorBody(relative)).error).toBe("validation_error");
    });
});

describe("GET /api/v1/analyses", () => {
    test("pages the analyses newest first, with the cached folder and the usage of each one", async () => {
        const dir = tmp();
        const older = await seedAnalysis(dir, "Older", { createdAt: 1 });
        const newer = await seedAnalysis(tmp(), "Newer", { createdAt: 2 });
        upsertLlmUsage({
            recordKey: "k1",
            recordedAt: 1,
            agentId: "conversation",
            callPath: "conversation",
            scopeKind: "analysis",
            scopeId: older.id,
            usage: { inputTokens: 10, outputTokens: 5 },
        })._unsafeUnwrap();

        const first = analysisList.parse(await jsonBody(appWith(idleBoot()).request("/api/v1/analyses?perPage=1")));
        expect(first.analyses.map((a) => a.id)).toEqual([newer.id]);
        expect(first).toMatchObject({ total: 2, page: 0, perPage: 1, hasMore: true });

        const second = analysisList.parse(await jsonBody(appWith(idleBoot()).request("/api/v1/analyses?page=1&perPage=1")));
        expect(second.analyses[0]).toMatchObject({ id: older.id, anchorPath: dir, usage: { calls: 1, inputTokens: 10 } });
    });

    test("narrows to a project by name, and an unknown project is a 404", async () => {
        const project = createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const inProject = await seedAnalysis(tmp(), "In", { projectId: project.id });
        await seedAnalysis(tmp(), "Out");

        const list = analysisList.parse(await jsonBody(appWith(idleBoot()).request("/api/v1/analyses?project=Liver")));
        expect(list.analyses.map((a) => a.id)).toEqual([inProject.id]);

        const unknown = await appWith(idleBoot()).request("/api/v1/analyses?project=nope");
        expect(unknown.status).toBe(404);
        expect((await errorBody(unknown)).message).toBe('No project found matching "nope".');
    });
});

/** The list reads with no work to report. A test replaces the reads that it is about. */
function listOptsOf(over: Partial<AnalysisListOpts<PoolRuntime>> = {}): AnalysisListOpts<PoolRuntime> {
    return {
        ...DEFAULT_ANALYSIS_LIST_OPTS,
        latestRuns: () => okAsync([]),
        liveWork: () => okAsync(new Map()),
        pendingAsks: () => Promise.resolve([]),
        hasRunningTurn: () => false,
        ...over,
    };
}

async function listOf(
    boot: ServerBoot<PoolRuntime>,
    listOpts: AnalysisListOpts<PoolRuntime>,
    query = "",
): Promise<{ status: number; list: z.infer<typeof analysisList> }> {
    const response = await appWith(boot, IDLE, listOpts).request(`/api/v1/analyses${query}`);
    return { status: response.status, list: analysisList.parse(await jsonBody(response)) };
}

function runOf(analysisId: string, over: Partial<LatestRunSummary> = {}): LatestRunSummary {
    return {
        analysisId,
        runId: `run-${analysisId}`,
        status: "running",
        planTitle: "Differential expression",
        doneSteps: 2,
        totalSteps: 5,
        startedAt: "2026-10-05T10:00:00.000Z",
        completedAt: null,
        usage: null,
        ...over,
    };
}

describe("GET /api/v1/analyses: the summary of each analysis", () => {
    test("`sort=activity` puts the analysis with the newest activity first, and the default stays the created order", async () => {
        const older = await seedAnalysis(tmp(), "Older", { createdAt: 1_000, updatedAt: 1_000 });
        const newer = await seedAnalysis(tmp(), "Newer", { createdAt: 2_000, updatedAt: 2_000 });
        recordAnalysisActivity(older.id, 9_000)._unsafeUnwrap();

        const byActivity = await listOf(idleBoot(), listOptsOf(), "?sort=activity");
        expect(byActivity.list.analyses.map((a) => a.id)).toEqual([older.id, newer.id]);
        expect(byActivity.list.analyses.map((a) => a.lastActivityAt)).toEqual([new Date(9_000).toISOString(), new Date(2_000).toISOString()]);

        for (const query of ["", "?sort=created", "?sort="]) {
            expect((await listOf(idleBoot(), listOptsOf(), query)).list.analyses.map((a) => a.id)).toEqual([newer.id, older.id]);
        }
    });

    test("a `sort` value that is not activity or created is a 400 with a field error under `sort`", async () => {
        const response = await appWith(idleBoot()).request("/api/v1/analyses?sort=name");

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "validation_error", details: { fieldErrors: { sort: [expect.any(String)] } } });
    });

    test("`sort=activity` keeps the project filter", async () => {
        const project = createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const inProject = await seedAnalysis(tmp(), "In", { projectId: project.id });
        await seedAnalysis(tmp(), "Out");

        const { list } = await listOf(idleBoot(), listOptsOf(), "?sort=activity&project=Liver");

        expect(list.analyses.map((a) => a.id)).toEqual([inProject.id]);
    });

    test("until the phase is ready, the runtime fields are null, the SQLite fields stay, and the busy rule keeps what it knows", async () => {
        const a = await seedAnalysis(tmp(), "Alpha");
        let runtimeReads = 0;
        const count = () => {
            runtimeReads += 1;
            return okAsync([]);
        };
        const listOpts = listOptsOf({ latestRuns: count, hasRunningTurn: () => true });

        const { status, list } = await listOf(idleBoot(), listOpts);

        expect(status).toBe(200);
        expect(list.analyses[0]).toMatchObject({
            id: a.id,
            lastActivityAt: new Date(1).toISOString(),
            folderPresent: true,
            latestRun: null,
            pendingAsks: null,
            busy: ["chat_turn"],
        });
        expect(runtimeReads).toBe(0);
    });

    test("a ready server gives the newest run, the asks, and the busy reasons of each analysis", async () => {
        const live = await seedAnalysis(tmp(), "Live", { createdAt: 2 });
        const idle = await seedAnalysis(tmp(), "Idle", { createdAt: 1 });
        const listOpts = listOptsOf({
            latestRuns: (handle) => {
                expect(handle).toBe(runtime.reads);
                return okAsync([runOf(live.id)]);
            },
            liveWork: (handle) => {
                expect(handle).toBe(runtime.reads);
                return okAsync(new Map([[live.id, { runs: 1, turns: 0 }]]));
            },
            pendingAsks: () => Promise.resolve([{ analysisId: live.id }, { analysisId: live.id }, { analysisId: "someone-else" }]),
        });

        const { list } = await listOf(readyBoot, listOpts);

        const [first, second] = list.analyses;
        expect(first).toMatchObject({
            id: live.id,
            latestRun: {
                runId: `run-${live.id}`,
                status: "running",
                planTitle: "Differential expression",
                doneSteps: 2,
                totalSteps: 5,
                startedAt: "2026-10-05T10:00:00.000Z",
                completedAt: null,
            },
            pendingAsks: 2,
            busy: ["run"],
        });
        expect(second).toMatchObject({ id: idle.id, latestRun: null, pendingAsks: 0, busy: [] });
    });

    test("a failed newest-run read leaves `latestRun` null and fails nothing", async () => {
        await seedAnalysis(tmp(), "Alpha");

        const { status, list } = await listOf(readyBoot, listOptsOf({ latestRuns: () => errAsync(new Error("boom")) }));

        expect(status).toBe(200);
        expect(list.analyses[0]).toMatchObject({ latestRun: null, busy: [] });
    });

    test("a failed live-work read adds `run_state_unreadable`", async () => {
        await seedAnalysis(tmp(), "Alpha");

        const { status, list } = await listOf(readyBoot, listOptsOf({ liveWork: () => errAsync(new Error("boom")) }));

        expect(status).toBe(200);
        expect(list.analyses[0]).toMatchObject({ busy: ["run_state_unreadable"] });
    });

    test("a rejected `askGateway.pending()` gives 200 with `pendingAsks` null on each item", async () => {
        await seedAnalysis(tmp(), "One", { createdAt: 1 });
        await seedAnalysis(tmp(), "Two", { createdAt: 2 });

        const { status, list } = await listOf(
            readyBoot,
            listOptsOf({
                pendingAsks: () => Promise.reject(new Error("the ask ledger is down")),
            }),
        );

        expect(status).toBe(200);
        expect(list.analyses.map((a) => a.pendingAsks)).toEqual([null, null]);
    });

    test("`folderPresent` is true for a folder on disk and false for a missing path", async () => {
        const present = await seedAnalysis(tmp(), "Here", { createdAt: 2 });
        const gone = tmp();
        const missing = await seedAnalysis(gone, "Gone", { createdAt: 1 });
        rmSync(gone, { recursive: true, force: true });

        const { list } = await listOf(idleBoot(), listOptsOf());

        expect(list.analyses.map((a) => [a.id, a.folderPresent])).toEqual([
            [present.id, true],
            [missing.id, false],
        ]);
    });

    test("the count of the reads does not depend on the page size", async () => {
        // Distinct activity times in an order that differs from the creation order: 7 and 25 share no factor.
        const activity = new Map<string, number>();
        for (let i = 0; i < 25; i++) {
            const a = await seedAnalysis(tmp(), `A${i}`, { createdAt: i + 1 });
            const at = 10_000 + ((i * 7) % 25);
            recordAnalysisActivity(a.id, at)._unsafeUnwrap();
            activity.set(a.id, at);
        }
        const newestByActivity = [...activity].sort((x, y) => y[1] - x[1]).map(([id]) => id);
        const reads = { runs: 0, live: 0, asks: 0, paths: 0 };
        const listOpts = listOptsOf({
            latestRuns: () => {
                reads.runs += 1;
                return okAsync([]);
            },
            liveWork: () => {
                reads.live += 1;
                return okAsync(new Map());
            },
            pendingAsks: () => {
                reads.asks += 1;
                return Promise.resolve([]);
            },
            pathsExist: (paths, width) => {
                reads.paths += 1;
                return DEFAULT_ANALYSIS_LIST_OPTS.pathsExist(paths, width);
            },
        });

        const one = await listOf(readyBoot, listOpts, "?sort=activity&perPage=1");
        const afterOne = { ...reads };
        const twenty = await listOf(readyBoot, listOpts, "?sort=activity&perPage=20");

        expect(one.list.analyses).toHaveLength(1);
        expect(one.list.analyses.map((a) => a.id)).toEqual(newestByActivity.slice(0, 1));
        expect(twenty.list.analyses.map((a) => a.id)).toEqual(newestByActivity.slice(0, 20));
        expect(afterOne).toEqual({ runs: 1, live: 1, asks: 1, paths: 1 });
        expect({ runs: reads.runs - 1, live: reads.live - 1, asks: reads.asks - 1, paths: reads.paths - 1 }).toEqual(afterOne);
    });
});

describe("POST /api/v1/analyses", () => {
    test("201 with the new analysis: its anchor, its workspace folder, its new folder project, and its first items", async () => {
        const dir = tmp();
        writeFileSync(join(dir, "a.csv"), "x");
        const response = await appWith(idleBoot()).request(
            "/api/v1/analyses",
            json("POST", { name: " Liver RNA ", folder: dir, sources: [join(dir, "a.csv")] }),
        );
        expect(response.status).toBe(201);
        const body = await jsonBody(response);
        const detail = analysisDetail.parse(body);
        expect(body).toMatchObject({ name: "Liver RNA", slug: "liver-rna", itemCount: 1, busy: [], projectCreated: true });
        expect(body).toMatchObject({ items: [{ path: join(dir, "a.csv"), entry: `${basename(dir)}/a.csv`, isDir: false }] });
        // The creation queues the pass of the Local files source, as an add does.
        expect(queuedPasses.map(([, cause]) => cause)).toEqual(["add"]);
        expect(detail.project).toMatchObject({ name: basename(dir) });
        expect(detail.anchor?.path).toBe(dir);
        expect(detail.outputDir).toBe(join(dir, ".inflexa", "analyses", "liver-rna"));
    });

    test("the second analysis of a folder joins its project, and names it", async () => {
        const dir = tmp();
        const first = analysisDetail.parse(await jsonBody(appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "QC", folder: dir }))));
        const second = await jsonBody(appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "DE", folder: dir })));
        expect(second).toMatchObject({ projectCreated: false, project: { id: first.project.id } });
    });

    test("a path that a source rule refuses is a 400 that names the path and the rule, and no analysis is made", async () => {
        const dir = tmp();
        mkdirSync(join(dir, ".ssh"));
        const response = await appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "x", folder: dir, sources: [join(dir, ".ssh")] }));
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ error: "validation_error", details: { path: join(dir, ".ssh"), rule: "dot_segment" } });
        const list = analysisList.parse(await jsonBody(appWith(idleBoot()).request("/api/v1/analyses")));
        expect(list.total).toBe(0);
    });

    test("scenario: A creation with a warning and no consent makes nothing; with `copy` that names the warned path the item has the consent", async () => {
        const dir = tmp();
        writeFileSync(join(dir, "a.csv"), "x");
        const copying: AnalysisListOpts<PoolRuntime> = {
            ...LIST_DEFAULT,
            copyProbe: { sourcesDir: "/sources", links: () => Promise.resolve(false), deviceOf: () => Promise.resolve(1) },
        };
        const app = appWith(idleBoot(), IDLE, copying);

        const refused = await app.request("/api/v1/analyses", json("POST", { name: "x", folder: dir, sources: [join(dir, "a.csv")] }));

        expect(refused.status).toBe(409);
        expect(await errorBody(refused)).toMatchObject({
            error: "conflict",
            details: { copyWarning: stringContaining("cannot link"), copyPaths: [join(dir, "a.csv")] },
        });
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
        expect(existsSync(join(dir, ".inflexa"))).toBe(false);
        expect(queuedPasses).toEqual([]);

        const created = await app.request(
            "/api/v1/analyses",
            json("POST", { name: "x", folder: dir, sources: [join(dir, "a.csv")], copy: [join(dir, "a.csv")] }),
        );

        expect(created.status).toBe(201);
        const body = z.looseObject({ sourceId: z.string(), copyWarning: z.string() }).parse(await jsonBody(created));
        expect(body.copyWarning).toContain("cannot link");
        expect(
            listItemsOfSource(body.sourceId, "", 10)
                ._unsafeUnwrap()
                .map((item) => item.copyAllowed),
        ).toEqual([true]);
    });

    test("a path that does not exist is a 400 with the rule `unresolved`", async () => {
        const dir = tmp();
        const response = await appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "x", folder: dir, sources: [join(dir, "gone.csv")] }));
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ details: { path: join(dir, "gone.csv"), rule: "unresolved" } });
    });

    test("65 file paths make 65 items: a source has no limit of items", async () => {
        const dir = tmp();
        const paths = Array.from({ length: 65 }, (_, index) => {
            const path = join(dir, `s${index}.csv`);
            writeFileSync(path, "x");
            return path;
        });
        const response = await appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "qc", folder: dir, sources: paths }));
        expect(response.status).toBe(201);
        expect(await jsonBody(response)).toMatchObject({ itemCount: 65 });
    });

    test("a source set above the default body limit reaches the route, which bounds the count of its paths (scenario: A large input set)", async () => {
        const dir = tmp();
        const sources = largeInputSet(dir);
        const body = { name: "x", folder: dir, sources };
        expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(MAX_BODY_BYTES);

        const response = await appWith(idleBoot()).request("/api/v1/analyses", json("POST", body));

        // The route read the body: its schema names the field. A 413 would name the size of the body.
        expect(response.status).toBe(400);
        expect(JSON.stringify(await errorBody(response))).toContain("sources");
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
    });

    test("a blank name is a 400, and an unknown project is a 404", async () => {
        const blank = await appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "  ", folder: tmp() }));
        expect(blank.status).toBe(400);
        expect((await errorBody(blank)).message).toBe("Invalid analysis name: must not be blank.");

        const unknown = await appWith(idleBoot()).request("/api/v1/analyses", json("POST", { name: "x", folder: tmp(), project: "nope" }));
        expect(unknown.status).toBe(404);
    });

    test("a join of a project on another file system is a 409 `other_file_system` that names the folder", async () => {
        const project = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        const lab = tmp();
        const qc = tmp();
        const devices: Record<string, number> = { [lab]: 1, [qc]: 2 };
        const listOpts: AnalysisListOpts<PoolRuntime> = {
            ...LIST_DEFAULT,
            joinCheck: { deviceOf: (path) => Promise.resolve(devices[path] ?? null), deadlineMs: 2_000 },
        };
        const app = appWith(idleBoot(), IDLE, listOpts);
        expect((await app.request("/api/v1/analyses", json("POST", { name: "A", folder: lab, project: "cohort" }))).status).toBe(201);

        const response = await app.request("/api/v1/analyses", json("POST", { name: "B", folder: qc, project: project.id }));

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ error: "other_file_system", details: { folder: lab } });
    });
});

describe("POST /api/v1/analyses with no name and no folder", () => {
    const createdAnalysis = z.looseObject({
        id: z.string(),
        name: z.string(),
        slug: z.string(),
        outputDir: z.string(),
        anchor: z.looseObject({ path: z.string() }),
        project: z.looseObject({ id: z.string() }),
    });

    let projectsDir = "";
    beforeEach(() => {
        projectsDir = join(tmp(), "Inflexa");
    });

    const send = (body: unknown): Promise<Response> =>
        Promise.resolve(appWith(idleBoot(), IDLE, { ...LIST_DEFAULT, projectsDir }).request("/api/v1/analyses", json("POST", body)));

    /** A project that a person made by name: it has no folder. */
    const named = (name: string): string => createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;

    async function create(body: unknown): Promise<z.infer<typeof createdAnalysis>> {
        const response = await send(body);
        expect(response.status).toBe(201);
        return createdAnalysis.parse(await jsonBody(response));
    }

    /** The message of the error on `folder` of a refused creation, which made no analysis. */
    async function folderError(body: unknown): Promise<string> {
        const count = listAnalyses()._unsafeUnwrap().length;
        const response = await send(body);
        expect(response.status).toBe(400);
        const refused = z
            .looseObject({ error: z.literal("validation_error"), details: z.looseObject({ fieldErrors: z.looseObject({ folder: z.tuple([z.string()]) }) }) })
            .parse(await jsonBody(response));
        expect(listAnalyses()._unsafeUnwrap()).toHaveLength(count);
        return refused.details.fieldErrors.folder[0];
    }

    /** Run `meanwhile` when a creation with only `project` made its new folder and its anchor, and before it writes its analysis. */
    async function createWith(project: string, meanwhile: () => Promise<void>, listOpts: Partial<AnalysisListOpts<PoolRuntime>> = {}): Promise<Response> {
        const app = appWith(idleBoot(), IDLE, { ...LIST_DEFAULT, projectsDir, ...listOpts });
        const before = listAnchors()._unsafeUnwrap().length;
        const release = await lockProjects([project]);
        try {
            const waiting = Promise.resolve(app.request("/api/v1/analyses", json("POST", { project })));
            await until(() => listAnchors()._unsafeUnwrap().length > before);
            await meanwhile();
            release();
            return await waiting;
        } finally {
            release();
        }
    }

    test("scenario: Only a project", async () => {
        const dir = tmp();
        const { project } = await create({ name: "First", folder: dir });
        await create({ name: "Newer, in another folder", folder: tmp(), project: project.id });
        const analysis = await create({ project: project.id });
        expect(analysis).toMatchObject({ name: "Untitled analysis", slug: "untitled-analysis", project: { id: project.id } });
        expect(analysis.outputDir).toBe(join(dir, defaultOutputSubdir("untitled-analysis")));
    });

    test("scenario: The first free number", async () => {
        const { project } = await create({ name: "untitled analysis", folder: tmp() });
        await create({ name: "Untitled analysis 3", project: project.id });
        expect(await create({ project: project.id })).toMatchObject({ name: "Untitled analysis 2" });
    });

    test("scenario: Two creations at the same time", async () => {
        const { project } = await create({ name: "First", folder: tmp() });
        const made = await Promise.all(Array.from({ length: 5 }, () => create({ project: project.id })));
        expect(made.map((a) => a.name).sort()).toEqual([
            "Untitled analysis",
            "Untitled analysis 2",
            "Untitled analysis 3",
            "Untitled analysis 4",
            "Untitled analysis 5",
        ]);
        expect(new Set(made.map((a) => a.outputDir)).size).toBe(5);
    });

    test("scenario: Two projects that share a folder", async () => {
        const dir = tmp();
        const projects = ["One", "Two", "Three"].map((name) => createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id);
        const made = await Promise.all(projects.map((project) => create({ project, folder: dir })));
        expect(new Set(made.map((a) => a.outputDir)).size).toBe(3);
        expect(made.map((a) => a.name)).toEqual(["Untitled analysis", "Untitled analysis", "Untitled analysis"]);
    });

    test("scenario: A project with no home folder", async () => {
        const project = createProject({ name: asStr256("Cohort"), description: null, tags: [] })._unsafeUnwrap();
        const [a, b] = [tmp(), tmp()];
        await seedAnalysis(a, "Old", { projectId: project.id, createdAt: 1 });
        await seedAnalysis(b, "New", { projectId: project.id, createdAt: 2 });
        expect((await create({ project: project.id })).outputDir).toBe(join(b, defaultOutputSubdir("untitled-analysis")));
    });

    test("scenario: The first analysis of a project with no folder", async () => {
        const project = named("Melanoma cohort");
        const first = await create({ project });
        const folder = join(projectsDir, "Melanoma cohort");
        expect(first.anchor.path).toBe(folder);
        expect(first.outputDir).toBe(join(folder, defaultOutputSubdir("untitled-analysis")));
        expect(getAnchor(findProjectByRef(project)._unsafeUnwrap()?.anchorId ?? "")._unsafeUnwrap()?.cachedPath).toBe(folder);

        expect((await create({ project })).outputDir).toBe(join(folder, defaultOutputSubdir("untitled-analysis-2")));
        expect(readdirSync(projectsDir)).toEqual(["Melanoma cohort"]);
    });

    test("scenario: Two first analyses at the same time", async () => {
        const project = named("Melanoma cohort");
        const made = await Promise.all(Array.from({ length: 5 }, () => create({ project })));
        expect(new Set(made.map((a) => dirname(a.outputDir)))).toEqual(new Set([join(projectsDir, "Melanoma cohort", ".inflexa", "analyses")]));
        expect(new Set(made.map((a) => a.outputDir)).size).toBe(5);
        expect(readdirSync(projectsDir)).toEqual(["Melanoma cohort"]);
    });

    test("scenario: Two first analyses at the same time, and `~/Inflexa` is new below a link", async () => {
        const real = tmp();
        const link = join(tmp(), "home");
        symlinkSync(real, link);
        projectsDir = join(link, "Inflexa");
        const project = named("Melanoma cohort");

        const others: Promise<z.infer<typeof createdAnalysis>>[] = [];
        const first = await createWith(project, async () => {
            others.push(...Array.from({ length: 4 }, () => create({ project })));
            // Time for the others to reach the lock. A shorter time can hide a second folder, and it can fail no correct server.
            await Bun.sleep(50);
        });
        const made = [createdAnalysis.parse(await jsonBody(first)), ...(await Promise.all(others))];

        expect(readdirSync(join(real, "Inflexa"))).toEqual(["Melanoma cohort"]);
        expect(new Set(made.map((a) => dirname(a.outputDir)))).toEqual(new Set([join(real, "Inflexa", "Melanoma cohort", ".inflexa", "analyses")]));
    });

    test("scenario: A folder of that name exists, with files or empty, or a file or a link has the name", async () => {
        mkdirSync(join(projectsDir, "Cohort"), { recursive: true });
        writeFileSync(join(projectsDir, "Cohort", "counts.csv"), "mine");
        mkdirSync(join(projectsDir, "Cohort 2"));
        writeFileSync(join(projectsDir, "Cohort 3"), "a file");
        symlinkSync(join(projectsDir, "gone"), join(projectsDir, "Cohort 4"));

        const first = await create({ project: named("Cohort") });

        expect(first.outputDir).toBe(join(projectsDir, "Cohort 5", defaultOutputSubdir("untitled-analysis")));
        expect(readdirSync(join(projectsDir, "Cohort"))).toEqual(["counts.csv"]);
        expect(readdirSync(join(projectsDir, "Cohort 2"))).toEqual([]);
        expect(readFileSync(join(projectsDir, "Cohort 3"), "utf8")).toBe("a file");
        expect(readlinkSync(join(projectsDir, "Cohort 4"))).toBe(join(projectsDir, "gone"));
        expect(existsSync(join(projectsDir, "gone"))).toBe(false);
    });

    test("a folder whose name differs only in its case is not taken", async () => {
        mkdirSync(join(projectsDir, "COHORT"), { recursive: true });
        // The disk decides if the two names are one path.
        const folder = existsSync(join(projectsDir, "cohort")) ? "cohort 2" : "cohort";
        expect((await create({ project: named("cohort") })).anchor.path).toBe(join(projectsDir, folder));
        expect(readdirSync(join(projectsDir, "COHORT"))).toEqual([]);
    });

    test("99 folders of that name leave the number 100, and 100 folders leave none", async () => {
        for (let n = 1; n <= 99; n += 1) mkdirSync(join(projectsDir, n === 1 ? "Cohort" : `Cohort ${n}`), { recursive: true });
        expect((await create({ project: named("Cohort") })).anchor.path).toBe(join(projectsDir, "Cohort 100"));

        expect(await folderError({ project: named("Cohort.") })).toContain(`could not be made in ${projectsDir}`);
        expect(readdirSync(projectsDir)).toHaveLength(100);
    });

    test("two projects whose names give one folder name get two folders", async () => {
        const made = await Promise.all([create({ project: named("IL6/IL8") }), create({ project: named("IL6:IL8") })]);
        expect(new Set(made.map((a) => a.outputDir)).size).toBe(2);
        expect(readdirSync(projectsDir).sort()).toEqual(["IL6-IL8", "IL6-IL8 2"]);
    });

    test("scenario: A failed creation", async () => {
        const response = await send({ project: named("Cohort"), sources: [join(tmp(), "gone.csv")] });
        expect(response.status).toBe(400);
        expect(existsSync(projectsDir)).toBe(false);
    });

    test("a copy with no consent makes no folder", async () => {
        const source = join(tmp(), "a.csv");
        writeFileSync(source, "x");
        const copyProbe = { sourcesDir: "/sources", links: () => Promise.resolve(false), deviceOf: () => Promise.resolve(1) };
        const app = appWith(idleBoot(), IDLE, { ...LIST_DEFAULT, projectsDir, copyProbe });
        const response = await app.request("/api/v1/analyses", json("POST", { project: named("Cohort"), sources: [source] }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ details: { copyPaths: [source] } });
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
        expect(existsSync(projectsDir)).toBe(false);
    });

    test("scenario: A failure after the folder is made", async () => {
        const project = named("Cohort");
        // A file at the path of the farms fails the creation after the marker and the anchor row.
        const farms = dirname(analysisFarmPath(env.packageStoreDir, "x"));
        rmSync(farms, { recursive: true, force: true });
        mkdirSync(dirname(farms), { recursive: true });
        writeFileSync(farms, "a file");
        try {
            expect(await folderError({ project })).toContain("package farm");
        } finally {
            rmSync(farms);
        }
        expect(readdirSync(projectsDir)).toEqual([]);
        expect(listAnchors()._unsafeUnwrap()).toEqual([]);

        expect((await create({ project })).anchor.path).toBe(join(projectsDir, "Cohort"));
    });

    test("scenario: Another creation gives the project its folder first, also on another volume", async () => {
        const project = named("Cohort");
        const other = tmp();
        const joinCheck = { deviceOf: (path: string) => Promise.resolve(path === other ? 1 : 2), deadlineMs: 2_000 };

        const response = await createWith(project, async () => void (await seedAnalysis(other, "With a folder", { projectId: project })), { joinCheck });

        expect(response.status).toBe(201);
        expect(createdAnalysis.parse(await jsonBody(response)).anchor.path).toBe(other);
        expect(readdirSync(projectsDir)).toEqual([]);
        expect(listAnchors()._unsafeUnwrap()).toHaveLength(1);
    });

    test("scenario: The folder of the other creation is gone again", async () => {
        const project = named("Cohort");
        const response = await createWith(project, async () => {
            await seedAnalysis(tmp(), "With a folder", { projectId: project });
            // The delete of the anchor of the new folder is the step before the project is read again.
            conn.run("CREATE TRIGGER gone AFTER DELETE ON anchors BEGIN DELETE FROM analyses; END");
        });
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ error: "conflict" });
        expect(readdirSync(projectsDir)).toEqual([]);
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
    });

    test("scenario: The new folder holds something else", async () => {
        const project = named("Cohort");
        const folder = join(projectsDir, "Cohort");
        await createWith(project, async () => {
            writeFileSync(join(folder, "counts.csv"), "mine");
            await seedAnalysis(tmp(), "With a folder", { projectId: project });
        });
        expect(readdirSync(folder)).toEqual(["counts.csv"]);
        expect(readFileSync(join(folder, "counts.csv"), "utf8")).toBe("mine");
    });

    test("scenario: The marker of the new folder is of another folder", async () => {
        const project = named("Cohort");
        const lab = tmp();
        const { project: labProject } = await create({ name: "Lab", folder: lab });
        const labAnchor = findProjectByRef(labProject.id)._unsafeUnwrap()?.anchorId;
        // With no analysis, no foreign key keeps the anchor of the other folder.
        conn.run("DELETE FROM analyses");
        const id = readFileSync(join(lab, ".inflexa", "id"), "utf8");
        const marker = join(projectsDir, "Cohort", ".inflexa", "id");
        await createWith(project, async () => {
            writeFileSync(marker, id);
            await seedAnalysis(tmp(), "With a folder", { projectId: project });
        });
        expect(readFileSync(marker, "utf8")).toBe(id);
        expect(findProjectByRef(labProject.id)._unsafeUnwrap()?.anchorId).toBe(labAnchor);
        expect(id).toContain(String(labAnchor));
    });

    test.skipIf(process.getuid?.() === 0)("a folder that is not writable is refused: the parent of a new folder, and the known folder", async () => {
        const known = tmp();
        const { project } = await create({ name: "First", folder: known });
        mkdirSync(projectsDir);
        for (const dir of [known, projectsDir]) chmodSync(dir, 0o555);
        try {
            expect(await folderError({ project: project.id })).toContain(`${known} is not writable`);
            expect(await folderError({ project: named("Cohort") })).toContain(`could not be made in ${projectsDir}`);
        } finally {
            for (const dir of [known, projectsDir]) chmodSync(dir, 0o755);
        }
    });

    test("scenario: The new folder cannot be made", async () => {
        writeFileSync(projectsDir, "a file");
        expect(await folderError({ project: named("Cohort") })).toContain(`could not be made in ${projectsDir}`);
        expect(readFileSync(projectsDir, "utf8")).toBe("a file");
    });

    test("scenario: No folder is known", async () => {
        expect(await folderError({})).toBe("Name a folder or a project for the analysis.");
        expect(existsSync(projectsDir)).toBe(false);
    });

    test("scenario: The folder is not on the disk", async () => {
        const dir = tmp();
        const { project } = await create({ name: "First", folder: dir });
        rmSync(dir, { recursive: true });
        expect(await folderError({ project: project.id })).toContain("is not on the disk now");
        expect(existsSync(dir)).toBe(false);
    });
});

describe("POST /api/v1/analyses/link-probe", () => {
    const probing = (links: boolean, devices: Record<string, number>): AnalysisListOpts<PoolRuntime> => ({
        ...LIST_DEFAULT,
        copyProbe: { sourcesDir: "/sources", links: () => Promise.resolve(links), deviceOf: (path) => Promise.resolve(devices[path] ?? null) },
    });

    test("no warning when the sources dir links and each path is on its device", async () => {
        const dir = tmp();
        writeFileSync(join(dir, "a.csv"), "x");
        const app = appWith(idleBoot(), IDLE, probing(true, { "/sources": 1, [join(dir, "a.csv")]: 1 }));
        expect(await jsonBody(app.request("/api/v1/analyses/link-probe", json("POST", { folder: dir, paths: [join(dir, "a.csv")] })))).toEqual({
            copyWarning: null,
            copyPaths: [],
        });
    });

    test("a warning for a path on another volume, and for a sources dir that cannot link", async () => {
        const dir = tmp();
        writeFileSync(join(dir, "a.csv"), "x");
        const other = await jsonBody(
            appWith(idleBoot(), IDLE, probing(true, { "/sources": 1, [join(dir, "a.csv")]: 2 })).request(
                "/api/v1/analyses/link-probe",
                json("POST", { folder: dir, paths: [join(dir, "a.csv")] }),
            ),
        );
        expect(other).toEqual({ copyWarning: stringContaining("another volume"), copyPaths: [join(dir, "a.csv")] });
        const noLink = await jsonBody(
            appWith(idleBoot(), IDLE, probing(false, {})).request("/api/v1/analyses/link-probe", json("POST", { folder: dir, paths: [join(dir, "a.csv")] })),
        );
        expect(noLink).toEqual({ copyWarning: stringContaining("cannot link"), copyPaths: [join(dir, "a.csv")] });
    });

    test("a refused path gets no probe: 400 `validation_error` (scenario: A refused path gets no probe)", async () => {
        const dir = tmp();
        mkdirSync(join(dir, ".git"));
        const probed: string[] = [];
        const listOpts: AnalysisListOpts<PoolRuntime> = {
            ...LIST_DEFAULT,
            copyProbe: {
                sourcesDir: "/sources",
                links: () => Promise.resolve(true),
                deviceOf: (path) => {
                    probed.push(path);
                    return Promise.resolve(1);
                },
            },
        };
        const response = await appWith(idleBoot(), IDLE, listOpts).request(
            "/api/v1/analyses/link-probe",
            json("POST", { folder: dir, paths: [join(dir, ".git")] }),
        );
        expect(response.status).toBe(400);
        expect(probed).toEqual([]);
    });
});

describe("the analysis guard", () => {
    const TOKEN = "t".repeat(64);
    const auth = { Authorization: `Bearer ${TOKEN}` };

    test("404 `not_found` for an unknown analysis, for each `{A}` route", async () => {
        const app = buildApp(idleAppDeps(TOKEN));
        for (const path of ["/api/v1/analyses/nope", "/api/v1/analyses/nope/inputs"]) {
            const response = await app.request(path, { headers: auth });
            expect(response.status).toBe(404);
            expect((await errorBody(response)).error).toBe("not_found");
        }
    });

    test("409 `locked` while a different live process holds the instance lock of the analysis", async () => {
        const a = await seedAnalysis(tmp());
        // The parent of the test process is alive for the whole run, thus its pid is a live foreign holder.
        mkdirSync(join(instanceLockPath(a.id), ".."), { recursive: true });
        writeFileSync(instanceLockPath(a.id), JSON.stringify(processIdentity(process.ppid)));
        try {
            const response = await buildApp(idleAppDeps(TOKEN)).request(`/api/v1/analyses/${a.id}`, {
                headers: auth,
            });
            expect(response.status).toBe(409);
            const body = await errorBody(response);
            expect(body).toMatchObject({ error: "locked", details: { holderPid: process.ppid } });
            expect(body.message).toContain('"Alpha" is already open in another instance');
        } finally {
            rmSync(instanceLockPath(a.id), { force: true });
        }
    });

    test("the resolve route has no analysis id, thus the guard does not answer it", async () => {
        const response = await buildApp(idleAppDeps(TOKEN)).request("/api/v1/analyses/resolve", {
            ...json("POST", { cwd: tmp() }),
            headers: { ...auth, "Content-Type": "application/json" },
        });
        expect(response.status).toBe(200);
    });
});

describe("GET {A}", () => {
    test("the analysis with its anchor, its project, the item count of the project, and the busy reasons of the gate", async () => {
        const dir = tmp();
        const a = await seedAnalysis(dir);
        attachTestSource(a.id, join(dir, "in.csv"), false);
        const busy: AnalysisRouteOpts<PoolRuntime> = { ...IDLE, busyReasons: () => Promise.resolve(["run"]) };

        const detail = await jsonBody(appWith(idleBoot(), busy).request(`/api/v1/analyses/${a.id}`));
        expect(detail).toMatchObject({
            id: a.id,
            projectId: a.projectId,
            project: { id: a.projectId },
            itemCount: 1,
            busy: ["run"],
            anchor: { id: a.anchorId, path: dir, cachedPath: dir, markerWritten: true },
        });
    });

    test("`cwd` reconciles a moved anchor folder from the folder of the client, not from the folder of the server", async () => {
        const before = tmp();
        const a = await seedAnalysis(before);
        const after = join(tmp(), "moved");
        renameSync(before, after);

        const detail = analysisDetail.parse(await jsonBody(appWith(idleBoot()).request(`/api/v1/analyses/${a.id}?cwd=${encodeURIComponent(after)}`)));
        expect(detail.anchor?.path).toBe(after);
    });

    test("a relative `cwd` is a 400", async () => {
        const a = await seedAnalysis(tmp());
        const response = await appWith(idleBoot()).request(`/api/v1/analyses/${a.id}?cwd=here`);
        expect(response.status).toBe(400);
        expect((await errorBody(response)).error).toBe("validation_error");
    });

    test("`touch=false` records no sighting of the anchor folder; the default does", async () => {
        // The poll of a chat reads the analysis at each tick. A read of a poll is not an open of the folder.
        const a = await seedAnalysis(tmp());
        expect((await appWith(idleBoot()).request(`/api/v1/analyses/${a.id}?touch=false`)).status).toBe(200);
        expect(getAnchor(a.anchorId)._unsafeUnwrap()?.lastSeen).toBe(1);

        expect((await appWith(idleBoot()).request(`/api/v1/analyses/${a.id}`)).status).toBe(200);
        expect(getAnchor(a.anchorId)._unsafeUnwrap()?.lastSeen).toBeGreaterThan(1);
    });

    test("a `touch` that is not `true` or `false` is a 400", async () => {
        const a = await seedAnalysis(tmp());
        const response = await appWith(idleBoot()).request(`/api/v1/analyses/${a.id}?touch=no`);
        expect(response.status).toBe(400);
        expect((await errorBody(response)).error).toBe("validation_error");
    });
});

describe("PATCH {A}", () => {
    test("a rename during work renames, and keeps the slug and the workspace folder (scenario: A rename during a turn) (scenario: A rename during a run)", async () => {
        const dir = tmp();
        const a = await seedAnalysis(dir);
        mkdirSync(join(dir, ".inflexa", "analyses", "alpha", "runs"), { recursive: true });
        const busy: AnalysisRouteOpts<PoolRuntime> = { ...IDLE, busyReasons: () => Promise.resolve(["chat_turn", "run"]) };

        const updated = await jsonBody(appWith(idleBoot(), busy).request(`/api/v1/analyses/${a.id}`, json("PATCH", { name: "Batch 43" })));

        expect(updated).toMatchObject({ name: "Batch 43", slug: "alpha" });
        expect(existsSync(join(dir, ".inflexa", "analyses", "alpha", "runs"))).toBe(true);
        expect(existsSync(join(dir, ".inflexa", "analyses", "batch-43"))).toBe(false);
    });

    test("moves the analysis into a project by name, and an unknown project changes nothing (scenario: Move an analysis to a project)", async () => {
        const project = createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const a = await seedAnalysis(tmp());
        const set = analysisDetail.parse(await jsonBody(appWith(idleBoot()).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: "Liver" }))));
        expect(set.project.id).toBe(project.id);

        const unknown = await appWith(idleBoot()).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: "nope" }));
        expect(unknown.status).toBe(404);
        expect(getAnalysis(a.id)._unsafeUnwrap()?.projectId).toBe(project.id);
    });

    test("`project: null` is a 400 `validation_error`, and the analysis keeps its project (scenario: A null project is refused)", async () => {
        const a = await seedAnalysis(tmp());
        const response = await appWith(idleBoot()).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: null }));
        expect(response.status).toBe(400);
        expect((await errorBody(response)).error).toBe("validation_error");
        expect(getAnalysis(a.id)._unsafeUnwrap()?.projectId).toBe(a.projectId);
    });

    test("a move while the analysis has work is a 409 `busy` that names the work, and the analysis keeps its project (scenario: A move during a run)", async () => {
        createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const a = await seedAnalysis(tmp());
        const asked: (readonly string[])[] = [];
        const busy: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            busyReasons: (ids) => {
                asked.push(ids);
                return Promise.resolve(["run"]);
            },
        };
        const response = await appWith(idleBoot(), busy).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: "Liver", name: "Beta" }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({
            error: "busy",
            message: "Cannot move the analysis while a run is in flight.",
            details: { reasons: ["run"] },
        });
        expect(asked).toEqual([[a.id]]);
        expect(getAnalysis(a.id)._unsafeUnwrap()).toMatchObject({ projectId: a.projectId, name: "Alpha" });
    });

    test("a move into a project on another volume is a 409 `other_file_system` that names its folder (scenario: A move to a project on another volume is refused)", async () => {
        const lab = tmp();
        const qc = tmp();
        const p2 = createProject({ name: asStr256("p2"), description: null, tags: [] })._unsafeUnwrap();
        await seedAnalysis(lab, "Lab", { projectId: p2.id });
        const x = await seedAnalysis(qc, "X", { projectId: "p-x" });
        const devices: Record<string, number> = { [lab]: 1, [qc]: 2 };
        const opts: AnalysisRouteOpts<PoolRuntime> = { ...IDLE, joinCheck: { deviceOf: (path) => Promise.resolve(devices[path] ?? null), deadlineMs: 2_000 } };

        const response = await appWith(idleBoot(), opts).request(`/api/v1/analyses/${x.id}`, json("PATCH", { project: p2.id }));

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ error: "other_file_system", details: { folder: lab } });
        expect(getAnalysis(x.id)._unsafeUnwrap()?.projectId).toBe("p-x");
    });

    test("a move gives the files of the analysis its new project, after the write and under the locks of both projects (scenario: A move takes the files along)", async () => {
        const target = createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const a = await seedAnalysis(tmp());
        const moves: { analysisId: string; projectId: string; projectInSqlite: string | undefined; aLockFree: boolean }[] = [];
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            moveAnalysis: (_runtime, move) =>
                ResultAsync.fromSafePromise(
                    Promise.all([lockIsFree(a.projectId), lockIsFree(move.projectId)]).then(([oldFree, newFree]) => {
                        moves.push({ ...move, projectInSqlite: getAnalysis(move.analysisId)._unsafeUnwrap()?.projectId, aLockFree: oldFree || newFree });
                        return true;
                    }),
                ),
        };

        expect((await appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: "Liver" }))).status).toBe(200);

        expect(moves).toEqual([{ analysisId: a.id, projectId: target.id, projectInSqlite: target.id, aLockFree: false }]);
    });

    test("a failed move of the files keeps the move, and a move into its own project moves the files again (scenario: A failed move of the files keeps the move) (scenario: A move into its own project moves the files again)", async () => {
        const target = createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const a = await seedAnalysis(tmp());
        const moves: string[] = [];
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            moveAnalysis: (_runtime, move) => {
                moves.push(move.projectId);
                return moves.length === 1 ? errAsync({ kind: "store_failed", cause: unusedRead }) : okAsync(true);
            },
        };

        expect((await appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: target.id }))).status).toBe(200);
        expect(getAnalysis(a.id)._unsafeUnwrap()?.projectId).toBe(target.id);
        expect((await appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: target.id }))).status).toBe(200);

        expect(moves).toEqual([target.id, target.id]);
    });

    test("a move into its own project while the analysis has work moves no files (scenario: A move into its own project during work moves no files)", async () => {
        const a = await seedAnalysis(tmp());
        const moves: string[] = [];
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            busyReasons: () => Promise.resolve(["chat_turn"]),
            moveAnalysis: (_runtime, move) => {
                moves.push(move.projectId);
                return okAsync(false);
            },
        };

        expect((await appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: a.projectId }))).status).toBe(200);

        expect(moves).toEqual([]);
    });

    test("a server with no runtime moves the analysis and no files (scenario: A server with no runtime moves no files)", async () => {
        const target = createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const a = await seedAnalysis(tmp());
        let calls = 0;
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            moveAnalysis: () => {
                calls += 1;
                return okAsync(false);
            },
        };

        expect((await appWith(idleBoot(), opts).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: target.id }))).status).toBe(200);

        expect(getAnalysis(a.id)._unsafeUnwrap()?.projectId).toBe(target.id);
        expect(calls).toBe(0);
    });

    test("a move waits for the locks of the old and the new project", async () => {
        const target = createProject({ name: asStr256("Liver"), description: null, tags: [] })._unsafeUnwrap();
        const a = await seedAnalysis(tmp());
        const release = await lockProjects([target.id]);
        const response = Promise.resolve(appWith(idleBoot()).request(`/api/v1/analyses/${a.id}`, json("PATCH", { project: target.id })));
        for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(1);
        expect(getAnalysis(a.id)._unsafeUnwrap()?.projectId).toBe(a.projectId);
        release();
        expect((await response).status).toBe(200);
        expect(getAnalysis(a.id)._unsafeUnwrap()?.projectId).toBe(target.id);
    });
});

describe("DELETE {A} — the ordered delete", () => {
    const PURGED: AnalysisPurgeOutcome = { threads: 1, messages: 2, workflows: 0 };
    const ARCHIVE = "/work/.inflexa/analyses_archived/alpha";

    /** The steps of the delete as fakes that record their order. */
    function ladder(
        out: {
            onDisk?: boolean;
            kept?: () => ReturnType<AnalysisRouteOpts["keepHistory"]>;
            folderError?: WorkspaceError;
            disposalError?: DbError;
            purgeError?: PgError;
            busy?: (analysisIds: readonly string[]) => BusyReason[];
        } = {},
    ): {
        opts: AnalysisRouteOpts<PoolRuntime>;
        steps: string[];
    } {
        const steps: string[] = [];
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            busyReasons: (analysisIds) => Promise.resolve(out.busy?.(analysisIds) ?? []),
            joinCheck: DEFAULT_ANALYSIS_ROUTE_OPTS.joinCheck,
            moveAnalysis: () => okAsync(false),
            workspaceToRetire: () => {
                if (out.folderError) return errAsync(out.folderError);
                return okAsync(out.onDisk === false ? null : { home: "/work", root: "/work/.inflexa/analyses/alpha" });
            },
            keepHistory: (_a, place) => {
                steps.push(`keep-history:${place === null ? "data" : `workspace:${place.format}`}`);
                return out.kept?.() ?? okAsync({ outcome: "written", exportedHead: null, chainHash: null });
            },
            removeExports: (_a, trial) => {
                steps.push(trial?.isTrial === true ? "try-remove-exports" : "remove-exports");
                return okAsync(undefined);
            },
            disposeWorkspace: (_a, _found, mode) => {
                steps.push(`dispose:${mode}`);
                if (out.disposalError) return errAsync<WorkspaceDisposal, DbError>(out.disposalError);
                return okAsync<WorkspaceDisposal, DbError>(mode === "archive" ? { kind: "archived", path: ARCHIVE } : { kind: "deleted", path: "/work/x" });
            },
            purgeAnalysis: (handle) => {
                expect(handle).toBe(runtime.pool);
                steps.push("purge");
                return out.purgeError ? errAsync(out.purgeError) : okAsync(PURGED);
            },
            provLog: {
                checkErase: (id) => provLog.checkErase(id),
                deleteAnalysis: (id, history) => {
                    steps.push("delete-row");
                    return provLog.deleteAnalysis(id, history);
                },
            },
            planTextCleanup: () => undefined,
            removeFarm: () => {
                steps.push("remove-farm");
                return Promise.resolve();
            },
        };
        return { opts, steps };
    }

    test("keep: the history, archive, purge, then the row, then the farm", async () => {
        const a = await seedAnalysis(tmp());
        const l = ladder();
        const response = await appWith(readyBoot, l.opts).request(`/api/v1/analyses/${a.id}?workspace=keep&export=prov-json`, { method: "DELETE" });
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ deleted: true, workspace: { kind: "archived", path: ARCHIVE }, export: "written" });
        expect(l.steps).toEqual(["keep-history:workspace:prov-json", "dispose:archive", "purge", "delete-row", "remove-farm"]);
        expect(getAnalysis(a.id)._unsafeUnwrap()).toBeNull();
    });

    test("delete: no export, and the earlier ones go away before the row", async () => {
        const l = ladder();
        const a = await seedAnalysis(tmp());
        await appWith(readyBoot, l.opts).request(`/api/v1/analyses/${a.id}?workspace=delete&export=prov-json`, { method: "DELETE" });
        expect(l.steps).toEqual(["try-remove-exports", "dispose:delete", "purge", "remove-exports", "delete-row", "remove-farm"]);
    });

    test("a history that is not kept stops the delete before any step, and an export that is not removed stops it before the row", async () => {
        const reason = "The disk did not take it: the disk is full";
        const a = await seedAnalysis(tmp());
        const refuse = () => errAsync({ type: "history_not_kept", reason } as const);
        const l = ladder({ kept: refuse });
        let isLink = false;
        const app = appWith(readyBoot, { ...l.opts, removeExports: (_a, trial) => (trial?.isTrial === true && !isLink ? okAsync(undefined) : refuse()) });
        const send = async (mode: string) => errorBody(await app.request(`/api/v1/analyses/${a.id}?workspace=${mode}`, { method: "DELETE" }));

        expect(await send("keep")).toMatchObject({
            error: "conflict",
            message: `The analysis was NOT deleted, because its provenance could not be exported. ${reason} To delete the analysis anyway, delete its files too.`,
        });
        expect(l.steps).toEqual(["keep-history:workspace:none"]);
        expect(await send("delete")).toMatchObject({
            error: "internal_error",
            message: `Workspace and stored data were retired. ${reason} Then delete the analysis again.`,
        });
        expect(l.steps.slice(1)).toEqual(["dispose:delete", "purge"]);
        isLink = true;
        expect(await send("delete")).toMatchObject({
            error: "conflict",
            message: `The analysis was NOT deleted. ${reason} Then delete the analysis again.`,
        });
        expect(l.steps).toHaveLength(3);
        expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();
    });

    test("an analysis that another process deleted before its history gives 404, and no step runs", async () => {
        const a = await seedAnalysis(tmp());
        const l = ladder({ kept: () => okAsync("absent") });
        const response = await appWith(readyBoot, l.opts).request(`/api/v1/analyses/${a.id}?workspace=keep`, { method: "DELETE" });
        expect([response.status, l.steps]).toEqual([404, ["keep-history:workspace:none"]]);
    });

    test("scenario: An export that PROV-N cannot hold refuses a delete that keeps the files", async () => {
        const a = await seedAnalysis(tmp());
        const activity = { "inflexa:run-r1": { "prov:type": "inflexa:Run", "inflexa:planSummary": "plan \ud83d" } };
        const document = JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" }, activity });
        updateAnalysisProvenance(a.id, document, "chain", "signature")._unsafeUnwrap();
        const root = tmp();
        const l = ladder();
        const opts = {
            ...l.opts,
            workspaceToRetire: () => okAsync({ home: root, root }),
            keepHistory: DEFAULT_ANALYSIS_ROUTE_OPTS.keepHistory,
        };
        const send = (format: string) => appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}?workspace=keep&export=${format}`, { method: "DELETE" });

        resetSigningForTests(join(tmp(), "prov_key.json"));
        try {
            const refused = await send("prov-n");
            expect([refused.status, l.steps]).toEqual([409, []]);
            expect((await errorBody(refused)).message).toContain("Try again with a PROV-JSON export");
            expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();

            expect(await jsonBody(send("prov-json"))).toMatchObject({ deleted: true, export: "written" });
            expect(readFileSync(join(root, "provenance.json"), "utf8")).toBe(document);
        } finally {
            resetSigningForTests(null);
        }
    });

    test("scenario: An export that cannot be signed refuses the delete (and the log has the reason)", async () => {
        const a = await seedAnalysis(tmp());
        const l = ladder();
        const opts = { ...l.opts, keepHistory: DEFAULT_ANALYSIS_ROUTE_OPTS.keepHistory };
        resetSigningForTests(join(tmp(), "prov_key.json"));
        const sync = spyOn(fs, "syncFolderResult").mockImplementation((_dir, op) => err({ type: "io_failed", op, cause: new Error("the drive is gone") }));
        const log = captureLog();
        try {
            const refused = await appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}?workspace=keep&export=prov-json`, { method: "DELETE" });
            expect(refused.status).toBe(409);
            expect((await errorBody(refused)).message).toEndWith("To delete the analysis anyway, delete its files too.");
            expect(l.steps).toEqual([]);
            expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();
        } finally {
            await log.stop();
            sync.mockRestore();
            resetSigningForTests(null);
        }
        const line = log.lines.find((text) => text.includes("could not export the provenance"));
        expect(line).toContain('"message":"the drive is gone"');
        expect(line).toContain(a.id);
    });

    test.each(["prov-json", "prov-n"])("scenario: A record that is only in memory refuses the delete (%s)", async (format) => {
        const a = await seedAnalysis(tmp());
        const l = ladder();
        const app = appWith(readyBoot, { ...l.opts, keepHistory: DEFAULT_ANALYSIS_ROUTE_OPTS.keepHistory });
        resetProvenanceRecorderForTests();
        resetSigningForTests(join(tmp(), "prov_key.json"));
        initProvenanceRecording();
        const sync = spyOn(fs, "syncFolderResult").mockImplementation((_dir, op) => err({ type: "io_failed", op, cause: new Error("the drive is gone") }));
        try {
            Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: a.id, actor: systemActor() });
            const refused = await app.request(`/api/v1/analyses/${a.id}?workspace=keep&export=${format}`, { method: "DELETE" });
            expect(refused.status).toBe(409);
            expect((await errorBody(refused)).message).toContain("Its newest records are only in memory");
            expect(l.steps).toEqual([]);
            expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();
        } finally {
            sync.mockRestore();
            resetProvenanceRecorderForTests();
            resetSigningForTests(null);
        }
    });

    test("scenario: A stored document that does not read refuses the delete", async () => {
        const a = await seedAnalysis(tmp());
        updateAnalysisProvenance(a.id, "noise", "chain", "signature")._unsafeUnwrap();
        const root = tmp();
        const l = ladder();
        const { keepHistory } = DEFAULT_ANALYSIS_ROUTE_OPTS;
        const opts = { ...l.opts, workspaceToRetire: () => okAsync({ home: root, root }), keepHistory };
        const send = (format: string) => appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}?workspace=keep&export=${format}`, { method: "DELETE" });
        resetProvenanceRecorderForTests();
        resetSigningForTests(join(tmp(), "prov_key.json"));
        initProvenanceRecording();
        try {
            Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: a.id, actor: systemActor() });
            expect([(await send("prov-n")).status, l.steps]).toEqual([409, []]);
            expect(getAnalysisProvenance(a.id)._unsafeUnwrap()).toBe("noise");

            expect(await jsonBody(send("prov-json"))).toMatchObject({ deleted: true, export: "written" });
            expect(readFileSync(join(root, "provenance.json"), "utf8")).toBe("noise");
        } finally {
            resetProvenanceRecorderForTests();
            resetSigningForTests(null);
        }
    });

    describe("with a damaged signing key", () => {
        let key: string;

        beforeEach(() => {
            key = join(tmp(), "prov_key.json");
            resetSigningForTests(key);
        });
        afterEach(() => resetSigningForTests(null));

        /** An analysis with a real workspace folder, and a delete that would really archive it. */
        async function onDisk(): Promise<{ analysis: Analysis; folder: string; opts: AnalysisRouteOpts<PoolRuntime>; steps: string[] }> {
            const dir = tmp();
            const analysis = await seedAnalysis(dir);
            const folder = join(dir, defaultOutputSubdir(analysis.slug));
            mkdirSync(folder, { recursive: true });
            const l = ladder();
            const { keepHistory } = DEFAULT_ANALYSIS_ROUTE_OPTS;
            return { analysis, folder, opts: { ...l.opts, workspaceToRetire, disposeWorkspace, keepHistory }, steps: l.steps };
        }

        test.each(["prov-json", "prov-n"])("a delete that keeps the files and exports %s refuses, and the row and the folder stay", async (format) => {
            writeFileSync(key, "not json");
            const { analysis, folder, opts, steps } = await onDisk();

            const response = await appWith(readyBoot, opts).request(`/api/v1/analyses/${analysis.id}?workspace=keep&export=${format}`, { method: "DELETE" });

            expect(response.status).toBe(409);
            const { message } = await errorBody(response);
            expect(message).toContain("The analysis was NOT deleted");
            expect(message).toContain(`${key} is damaged`);
            expect(message).toEndWith("To delete the analysis anyway, delete its files too.");
            expect(getAnalysis(analysis.id)._unsafeUnwrap()).not.toBeNull();
            expect(existsSync(folder)).toBe(true);
            expect(steps).toEqual([]);
        });

        test("a delete with no export continues", async () => {
            writeFileSync(key, "not json");
            const { analysis, folder, opts } = await onDisk();

            const response = await appWith(readyBoot, opts).request(`/api/v1/analyses/${analysis.id}?workspace=keep&export=none`, { method: "DELETE" });

            expect(response.status).toBe(200);
            expect(getAnalysis(analysis.id)._unsafeUnwrap()).toBeNull();
            expect(existsSync(folder)).toBe(false);
        });

        test.each(["workspace=keep&export=none", "workspace=delete"])(
            "an analysis with an entry in the provenance log refuses `%s`, and nothing changes (scenario: A damaged key and a delete with the files)",
            async (query) => {
                const { analysis, folder, opts, steps } = await onDisk();
                await appendTestEntry(analysis.id);
                resetSigningForTests(key);
                writeFileSync(key, "not json");

                const response = await appWith(readyBoot, opts).request(`/api/v1/analyses/${analysis.id}?${query}`, { method: "DELETE" });

                expect(response.status).toBe(409);
                const { message } = await errorBody(response);
                expect(message).toStartWith("The analysis was NOT deleted, because the provenance log cannot erase its entries now.");
                expect(message).toContain(`${key} is damaged`);
                expect([steps, existsSync(folder), getAnalysis(analysis.id)._unsafeUnwrap()?.id]).toEqual([[], true, analysis.id]);
            },
        );

        test("a good key in memory lets the delete export and continue", async () => {
            (await loadOrGenerateKeypair())._unsafeUnwrap();
            writeFileSync(key, "not json");
            const { analysis, opts, steps } = await onDisk();

            const response = await appWith(readyBoot, opts).request(`/api/v1/analyses/${analysis.id}?workspace=keep&export=prov-json`, { method: "DELETE" });

            expect(response.status).toBe(200);
            expect(steps).toEqual(["purge", "delete-row", "remove-farm"]);
        });
    });

    test("each delete plans the cleanup of the old text, also one whose last step fails", async () => {
        const plans: unknown[] = [];
        const l = ladder();
        const provLogThatFails = { ...l.opts.provLog, deleteAnalysis: () => errAsync({ type: "retry", cause: new Error("the disk is full") } as const) };
        const answers: number[] = [];
        for (const deleteLog of [l.opts.provLog, provLogThatFails]) {
            const a = await seedAnalysis(tmp());
            const app = appWith(readyBoot, { ...l.opts, provLog: deleteLog, planTextCleanup: (boot) => plans.push(boot) });
            answers.push((await app.request(`/api/v1/analyses/${a.id}`, { method: "DELETE" })).status);
        }

        expect(answers).toEqual([200, 500]);
        expect(plans).toEqual([readyBoot, readyBoot]);
        expect(DEFAULT_ANALYSIS_ROUTE_OPTS.planTextCleanup).toBe(planTextCleanup);
    });

    test("a delete that is committed and not on the disk says so, and the steps after a delete run", async () => {
        const a = await seedAnalysis(tmp());
        const l = ladder();
        const release = spyOn(lock, "releaseInstanceLock");
        onTestFinished(() => release.mockRestore());
        let plans = 0;
        const app = appWith(readyBoot, {
            ...l.opts,
            provLog: { ...l.opts.provLog, deleteAnalysis: () => okAsync({ unflushed: "the disk is full" }) },
            planTextCleanup: () => (plans += 1),
        });

        const response = await app.request(`/api/v1/analyses/${a.id}`, { method: "DELETE" });

        expect(response.status).toBe(500);
        expect(await response.text()).toContain(
            `The analysis is deleted. Its files are already at ${ARCHIVE}. A loss of power can bring it back, because the disk is full`,
        );
        expect([l.steps.at(-1), release.mock.calls, plans]).toEqual(["remove-farm", [[a.id]], 1]);
    });

    test("a failed erase of the last step names its reason, and the row stays", async () => {
        const a = await seedAnalysis(tmp());
        const l = ladder();
        const provLogThatFails = { ...l.opts.provLog, deleteAnalysis: () => errAsync({ type: "retry", cause: new Error("the disk is full") } as const) };

        const response = await appWith(readyBoot, { ...l.opts, provLog: provLogThatFails }).request(`/api/v1/analyses/${a.id}`, { method: "DELETE" });

        expect(response.status).toBe(500);
        expect((await errorBody(response)).message).toBe(
            `Workspace and stored data were retired. Its files are already at ${ARCHIVE}. The last step of the delete failed: the disk is full.`,
        );
        expect(l.steps).toEqual(["keep-history:workspace:none", "dispose:archive", "purge"]);
        expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();
    });

    test("a failed purge keeps the row, and the message names the archive path", async () => {
        const a = await seedAnalysis(tmp());
        const l = ladder({ purgeError: { type: "query_failed", op: "purgeAnalysis", cause: new Error("boom") } });
        const response = await appWith(readyBoot, l.opts).request(`/api/v1/analyses/${a.id}`, { method: "DELETE" });
        expect(response.status).toBe(500);
        const message = (await errorBody(response)).message;
        expect(message).toContain("the analysis was NOT deleted");
        expect(message).toContain(ARCHIVE);
        expect(l.steps).toEqual(["keep-history:workspace:none", "dispose:archive", "purge"]);
        expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();
    });

    test("a failed disposal stops the delete before any store changes", async () => {
        const a = await seedAnalysis(tmp());
        const l = ladder({ disposalError: { type: "mutation_failed", op: "disposeWorkspace", cause: new Error("EACCES") } });
        const response = await appWith(readyBoot, l.opts).request(`/api/v1/analyses/${a.id}`, { method: "DELETE" });
        expect(response.status).toBe(500);
        expect((await errorBody(response)).message).toContain("the analysis was NOT deleted");
        expect(l.steps).toEqual(["keep-history:workspace:none", "dispose:archive"]);
        expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();
    });

    test("a lost folder has no place for the history, and its delete with the files writes none", async () => {
        const a = await seedAnalysis(tmp());
        const lost = { type: "workspace_unavailable", message: "gone" } as const;
        const l = ladder({ folderError: lost, kept: () => errAsync({ type: "history_not_kept", reason: "the disk is full" }) });
        const app = appWith(readyBoot, l.opts);
        expect((await app.request(`/api/v1/analyses/${a.id}?workspace=keep&export=none&folder=lost`, { method: "DELETE" })).status).toBe(409);
        expect(l.steps).toEqual(["keep-history:data"]);
        expect(getAnalysis(a.id)._unsafeUnwrap()).not.toBeNull();

        const deleted = await jsonBody(app.request(`/api/v1/analyses/${a.id}?workspace=delete&export=prov-json&folder=lost`, { method: "DELETE" }));
        expect(deleted).toEqual({ deleted: true, workspace: { kind: "left" }, export: "none" });
    });

    describe("with the real folder of the analysis", () => {
        const UNREACHABLE = "The folder of this analysis cannot be reached now. Connect the drive, then delete it again.";
        const HISTORY = JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" }, activity: { "inflexa:run-r1": { "prov:type": "inflexa:Run" } } });
        const KEEP = "workspace=keep&export=prov-json";
        /** The exports of the analysis in the data folder. */
        const exportsOf = ({ slug, id }: Analysis): string[] => {
            const root = join(env.dataDir, "deleted-analyses");
            const names = existsSync(root) ? readdirSync(root) : [];
            return names.filter((name) => name.startsWith(`${slug.slice(0, 80)}-${id}.`)).map((name) => join(root, name));
        };
        const QUERIES = [KEEP, "workspace=keep&export=none", "workspace=delete"];
        type Target = { analysis: Analysis; dir: string; folder: string; send: (query: string) => Promise<Response>; steps: string[] };

        /** An analysis with a file in its workspace folder and a stored history, and a delete that would really retire it. */
        async function onDisk(dir = tmp()): Promise<Target> {
            const analysis = await seedAnalysis(dir);
            updateAnalysisProvenance(analysis.id, HISTORY, "chain", "signature")._unsafeUnwrap();
            const folder = join(dir, defaultOutputSubdir(analysis.slug));
            mkdirSync(folder, { recursive: true });
            writeFileSync(join(folder, "result.csv"), "gene,count");
            const { opts, steps } = ladder();
            const { keepHistory, removeExports } = DEFAULT_ANALYSIS_ROUTE_OPTS;
            const app = appWith(readyBoot, { ...opts, workspaceToRetire, keepHistory, removeExports, disposeWorkspace });
            return { analysis, dir, folder, steps, send: async (query) => app.request(`/api/v1/analyses/${analysis.id}?${query}`, { method: "DELETE" }) };
        }

        /** An analysis on a drive, and the two states of the drive. A link to nothing stands for a drive that is not connected on each system. */
        async function onDrive(): Promise<Target & { unplug: () => void; plugIn: () => void }> {
            const disk = tmp();
            const away = `${disk}-away`;
            const link = join(tmp(), "drive");
            symlinkSync(disk, link);
            const dir = join(link, "study");
            mkdirSync(dir);
            return { ...(await onDisk(dir)), unplug: () => renameSync(disk, away), plugIn: () => renameSync(away, disk) };
        }

        async function expectRefusal(response: Response, message: unknown = UNREACHABLE): Promise<void> {
            expect(response.status).toBe(409);
            expect(await jsonBody(response)).toEqual({ error: "conflict", message, details: { reason: "folder_unreachable" } });
        }

        /** No step ran, and the row, its history, and its file are there. The folder must be reachable again. */
        function expectUntouched({ analysis, folder, steps }: Target): void {
            expect(steps).toEqual([]);
            expect(getAnalysis(analysis.id)._unsafeUnwrap()).not.toBeNull();
            expect(getAnalysisProvenance(analysis.id)._unsafeUnwrap()).toBe(HISTORY);
            expect(readdirSync(folder)).toEqual(["result.csv"]);
        }

        test.each(QUERIES)("a folder that gives an error refuses the delete %s, and nothing changes", async (query) => {
            const target = await onDisk();
            chmodSync(target.dir, 0o000);
            const response = await target.send(query);
            chmodSync(target.dir, 0o755);
            await expectRefusal(response);
            expectUntouched(target);
        });

        test.each(QUERIES)("a folder on a drive that is not connected refuses the delete %s, and nothing changes", async (query) => {
            const target = await onDrive();
            target.unplug();
            await expectRefusal(await target.send(query));
            target.plugIn();
            expectUntouched(target);

            expect((await target.send(query)).status).toBe(200);
            expect(getAnalysis(target.analysis.id)._unsafeUnwrap()).toBeNull();
        });

        test("an export of a lost folder that does not sync stops the delete, and a folder of the person gets no sync", async () => {
            (await loadOrGenerateKeypair())._unsafeUnwrap();
            const target = await onDisk();
            const { opts, steps } = ladder({ folderError: { type: "workspace_unavailable", message: "gone" } });
            const lost = { ...opts, keepHistory: DEFAULT_ANALYSIS_ROUTE_OPTS.keepHistory };
            const sync = spyOn(fs, "syncFolderResult").mockImplementation((_dir, op) => err({ type: "io_failed", op, cause: new Error("no sync") }));
            try {
                const url = `/api/v1/analyses/${target.analysis.id}?workspace=keep&folder=lost`;
                const refused = await appWith(readyBoot, lost).request(url, { method: "DELETE" });
                expect(refused.status).toBe(409);
                expect((await errorBody(refused)).message).toStartWith(
                    "The analysis was NOT deleted, because its provenance could not be exported. The disk did not take it: no sync",
                );
                expect(steps).toEqual([]);
                expectUntouched(target);

                expect(await jsonBody(target.send(KEEP))).toMatchObject({ deleted: true, export: "written" });
            } finally {
                sync.mockRestore();
            }
        });

        test("a workspace folder that does not answer refuses the delete, and nothing changes", async () => {
            const target = await onDisk();
            const look = fs.lookAtPath;
            const never = new Promise<fs.PathLook>(() => {});
            const spy = spyOn(fs, "lookAtPath").mockImplementation((path) => (path === target.folder ? never : look(path)));
            const response = await target.send(KEEP);
            spy.mockRestore();
            await expectRefusal(response);
            expectUntouched(target);
        });

        test("a folder that answers after 3 s refuses the first delete, and a delete after the answer continues", async () => {
            const target = await onDisk();
            const read = marker.readMarkerStrict;
            const answered = Promise.sleep(3_000);
            const spy = spyOn(marker, "readMarkerStrict").mockImplementation((dir) => ResultAsync.fromSafePromise(answered).andThen(() => read(dir)));
            await expectRefusal(await target.send(KEEP));
            expectUntouched(target);

            await answered;
            spy.mockRestore();
            expect(await jsonBody(target.send(KEEP))).toMatchObject({ deleted: true, workspace: { kind: "archived" }, export: "written" });
            expect(getAnalysis(target.analysis.id)._unsafeUnwrap()).toBeNull();
            expect(existsSync(target.folder)).toBe(false);
        }, 10_000);

        test("a folder with no marker refuses the delete, and nothing changes", async () => {
            const target = await onDisk();
            rmSync(join(target.dir, ".inflexa", "id"));
            await expectRefusal(
                await target.send(KEEP),
                `The folder ${target.dir} has no .inflexa/id marker now. Restore the marker, then delete the analysis again.`,
            );
            expectUntouched(target);
        });

        test("a workspace folder of another anchor at the recorded path stays, and the delete continues", async () => {
            const target = await onDisk();
            rmSync(join(target.dir, ".inflexa", "id"));
            (await writeMarker(target.dir, "another"))._unsafeUnwrap();
            expect(await jsonBody(target.send("workspace=delete"))).toMatchObject({ deleted: true, workspace: { kind: "absent" } });
            expect(readdirSync(target.folder)).toEqual(["result.csv"]);
        });

        test.each(QUERIES)("a folder that the disk does not show lets the delete %s continue", async (query) => {
            const target = await onDisk();
            rmSync(target.dir, { recursive: true });
            const answer = await jsonBody(target.send(query));
            const [exported, ...more] = exportsOf(target.analysis);
            const kept = exported === undefined ? { export: "none" } : { export: "written", exportPath: join(exported, "provenance.json") };
            expect(answer).toEqual({ deleted: true, workspace: { kind: "absent" }, ...kept });
            expect([exported === undefined, more]).toEqual([query === "workspace=delete", []]);
            expect(target.steps).toEqual(["purge", "delete-row", "remove-farm"]);
            expect(getAnalysis(target.analysis.id)._unsafeUnwrap()).toBeNull();
        });

        test("the delete of the only project of a folder continues", async () => {
            const projects = tmp();
            const dir = join(projects, "study");
            mkdirSync(dir);
            const target = await onDisk(dir);
            rmSync(dir, { recursive: true });
            expect(readdirSync(projects)).toEqual([]);
            expect(await jsonBody(target.send(KEEP))).toMatchObject({ deleted: true, workspace: { kind: "absent" } });
        });

        test("a lost drive is deleted in two steps, and the signed history goes to a file", async () => {
            const target = await onDrive();
            target.unplug();
            await expectRefusal(await target.send(KEEP));
            expect(target.steps).toEqual([]);
            expect(getAnalysis(target.analysis.id)._unsafeUnwrap()).not.toBeNull();

            const answer = await jsonBody(target.send(`${KEEP}&folder=lost`));
            const exportPath = join(exportsOf(target.analysis)[0] ?? "", "provenance.json");
            expect(answer).toEqual({ deleted: true, workspace: { kind: "left" }, export: "written", exportPath });
            expect(target.steps).toEqual(["purge", "delete-row", "remove-farm"]);
            expect(getAnalysis(target.analysis.id)._unsafeUnwrap()).toBeNull();
            expect(readFileSync(exportPath, "utf8")).toBe(HISTORY);
            expect(await legacyReasonsOf(exportPath)).toEqual(["LEGACY_FORMAT"]);
            target.plugIn();
            expect(readdirSync(target.folder)).toEqual(["result.csv"]);
        });

        test("a delete of a lost folder that is not on the disk, or that stops after the export, names the place of a history that has no other copy", async () => {
            const analysis = await seedAnalysis(tmp());
            const folderError = { type: "workspace_unavailable", message: "gone" } as const;
            const purgeError = { type: "query_failed", op: "purgeAnalysis", cause: new Error("boom") } as const;
            const exportPath = join(env.dataDir, "deleted-analyses", `${analysis.slug}-${analysis.id}`);
            const kept = () => {
                mkdirSync(exportPath, { recursive: true });
                return okAsync({ outcome: "written", exportedHead: null, chainHash: null, path: exportPath } as const);
            };
            const messageOf = async (deleteAnalysis: AnalysisEraser["deleteAnalysis"], l = ladder({ folderError, kept })): Promise<string> => {
                const app = appWith(readyBoot, { ...l.opts, provLog: { ...l.opts.provLog, deleteAnalysis } });
                return (await errorBody(await app.request(`/api/v1/analyses/${analysis.id}?${KEEP}&folder=lost`, { method: "DELETE" }))).message;
            };

            expect(await messageOf(() => okAsync("deleted"), ladder({ folderError, kept, purgeError }))).toEndWith(
                "the analysis was NOT deleted, so nothing was lost. Try the delete again.",
            );
            // The analysis still has its history, thus a new try must not find one more copy.
            expect(existsSync(exportPath)).toBe(false);
            expect(await messageOf(() => errAsync({ type: "retry", cause: new Error("the disk is full") }))).toBe(
                `Workspace and stored data were retired. Its provenance is at ${join(exportPath, "provenance.json")}. The last step of the delete failed: the disk is full.`,
            );
            expect(await messageOf(() => okAsync({ unflushed: "the disk is full." }))).toBe(
                `The analysis is deleted. Its provenance is at ${join(exportPath, "provenance.json")}. A loss of power can bring it back, because the disk is full.`,
            );
        });

        test("the export of a lost folder is private, also for an analysis with a long name", async () => {
            const analysis = await seedAnalysis(tmp(), "Alpha", { slug: "a".repeat(210) });
            updateAnalysisProvenance(analysis.id, HISTORY, "chain", "signature")._unsafeUnwrap();
            const l = ladder({ folderError: { type: "workspace_unavailable", message: "gone" } });
            const app = appWith(readyBoot, { ...l.opts, keepHistory: DEFAULT_ANALYSIS_ROUTE_OPTS.keepHistory });
            const answer = await jsonBody(app.request(`/api/v1/analyses/${analysis.id}?${KEEP}&folder=lost`, { method: "DELETE" }));
            const exportPath = join(exportsOf(analysis)[0] ?? "", "provenance.json");
            expect(answer).toEqual({ deleted: true, workspace: { kind: "left" }, export: "written", exportPath });
            expect(await legacyReasonsOf(exportPath)).toEqual(["LEGACY_FORMAT"]);
            expect(statSync(dirname(dirname(exportPath))).mode & 0o777).toBe(0o700);
        });

        test("a drive that connects while the server looks for it refuses the delete, and nothing changes", async () => {
            const target = await onDrive();
            target.unplug();
            const isLink = fs.isLink;
            const spy = spyOn(fs, "isLink").mockImplementationOnce((path, op) => {
                target.plugIn();
                return isLink(path, op);
            });
            const response = await target.send(KEEP);
            spy.mockRestore();
            await expectRefusal(response);
            expectUntouched(target);
        });

        test.each(["workspace=keep", "workspace=delete"])(
            "a drive that comes back before the second step refuses `folder=lost` with %s, and nothing changes",
            async (query) => {
                const target = await onDrive();
                target.unplug();
                await expectRefusal(await target.send(query));
                target.plugIn();
                const response = await target.send(`${query}&folder=lost`);
                expect(response.status).toBe(409);
                expect((await errorBody(response)).message).toStartWith("The folder of this analysis can be reached again. Nothing was deleted.");
                expectUntouched(target);
            },
        );

        test.each(["none", "prov-json", "prov-n"])("scenario: Files kept (export=%s)", async (format) => {
            const target = await onDisk();
            await appendTestEntry(target.analysis.id);
            const answer = await jsonBody(target.send(`workspace=keep&export=${format}`));
            const path = join(target.dir, ".inflexa", "analyses_archived", target.analysis.slug);
            expect(answer).toEqual({ deleted: true, workspace: { kind: "archived", path }, export: "written" });
            expect(readdirSync(path).sort()).toEqual(["provenance-bundle", "result.csv"]);
            expect(existsSync(join(path, "provenance-bundle", "head.intoto.json"))).toBe(true);
            expect(await legacyReasonsOf(join(path, "provenance-bundle", "legacy", "provenance.json"))).toEqual(["LEGACY_FORMAT"]);
            expect(getAnalysis(target.analysis.id)._unsafeUnwrap()).toBeNull();
        });

        test("scenario: The bundle cannot be written, and then the move does not reach the disk", async () => {
            const target = await onDisk();
            await appendTestEntry(target.analysis.id);
            const real = fs.syncFolderResult;
            const refuseFrom = (isRefused: (dir: string) => boolean) =>
                spyOn(fs, "syncFolderResult").mockImplementation((dir, op) =>
                    isRefused(dir) ? err({ type: "io_failed", op, cause: new Error("the disk is full") }) : real(dir, op),
                );
            const bundle = refuseFrom(() => true);
            const refused = await target.send(KEEP);
            bundle.mockRestore();
            expect(refused.status).toBe(409);
            expectUntouched(target);

            const archive = join(target.dir, ".inflexa", "analyses_archived");
            const move = refuseFrom((dir) => dir === archive);
            const stopped = await target.send(KEEP);
            move.mockRestore();
            expect(stopped.status).toBe(500);
            expect((await errorBody(stopped)).message).toContain(`Its files are already at ${join(archive, target.analysis.slug)}.`);
            expect([target.steps, getAnalysis(target.analysis.id)._unsafeUnwrap()?.id]).toEqual([[], target.analysis.id]);

            // The folder is in the archive now, thus the next bundle has no workspace folder.
            const answer = await jsonBody(target.send(KEEP));
            expect(answer).toEqual({ deleted: true, workspace: { kind: "absent" }, export: "written", exportPath: exportsOf(target.analysis)[0] });
        });

        test("scenario: An entry after the bundle", async () => {
            const analysis = await seedAnalysis(tmp());
            const l = ladder({ folderError: { type: "workspace_unavailable", message: "gone" } });
            const purgeAnalysis: AnalysisRouteOpts<PoolRuntime>["purgeAnalysis"] = (pool, id) =>
                ResultAsync.fromSafePromise(appendTestEntry(id)).andThen(() => l.opts.purgeAnalysis(pool, id));
            const { keepHistory } = DEFAULT_ANALYSIS_ROUTE_OPTS;
            const url = `/api/v1/analyses/${analysis.id}?${KEEP}&folder=lost`;

            const stopped = await appWith(readyBoot, { ...l.opts, keepHistory, purgeAnalysis }).request(url, { method: "DELETE" });
            expect(stopped.status).toBe(500);
            expect((await errorBody(stopped)).message).toBe(
                "Workspace and stored data were retired. The analysis stays: a record of the analysis came after its export, thus the export does not have it. Delete the analysis again.",
            );
            expect(getAnalysis(analysis.id)._unsafeUnwrap()).not.toBeNull();

            expect(await jsonBody(appWith(readyBoot, { ...l.opts, keepHistory }).request(url, { method: "DELETE" }))).toMatchObject({
                deleted: true,
                export: "written",
            });

            const old = await seedAnalysis(tmp());
            updateAnalysisProvenance(old.id, HISTORY, "chain", "signature")._unsafeUnwrap();
            const purgeAndWrite: typeof purgeAnalysis = (pool, id) => {
                updateAnalysisProvenance(id, HISTORY, "newer", "signature")._unsafeUnwrap();
                return l.opts.purgeAnalysis(pool, id);
            };
            const app = appWith(readyBoot, { ...l.opts, keepHistory, purgeAnalysis: purgeAndWrite });
            expect((await app.request(`/api/v1/analyses/${old.id}?${KEEP}&folder=lost`, { method: "DELETE" })).status).toBe(500);
            expect(exportsOf(old)).toEqual([]);
        });

        test("scenario: The person changes the decision", async () => {
            const { keepHistory, removeExports } = DEFAULT_ANALYSIS_ROUTE_OPTS;
            const [first, second] = [await seedAnalysis(tmp()), await seedAnalysis(tmp())];
            const send = async (id: string, query: string, eraser?: Partial<AnalysisEraser>): Promise<Response> => {
                const { opts } = ladder({ onDisk: false });
                const app = appWith(readyBoot, { ...opts, provLog: { ...opts.provLog, ...eraser }, keepHistory, removeExports });
                return app.request(`/api/v1/analyses/${id}?${query}`, { method: "DELETE" });
            };
            for (const analysis of [first, second]) {
                await appendTestEntry(analysis.id);
                const stopped = await send(analysis.id, KEEP, { deleteAnalysis: () => errAsync({ type: "retry", cause: new Error("the disk is full") }) });
                expect((await errorBody(stopped)).message).toContain(` ${exportsOf(analysis)[0] ?? "no export"}. `);
            }

            expect(await jsonBody(send(first.id, "workspace=delete"))).toEqual({
                deleted: true,
                workspace: { kind: "deleted", path: "/work/x" },
                export: "none",
            });

            expect([exportsOf(first), exportsOf(second).length]).toEqual([[], 1]);
        });

        test("a folder that does not take the export refuses the delete", async () => {
            const target = await onDisk();
            mkdirSync(join(target.folder, "provenance.json"));
            const log = captureLog();
            const response = await target.send(KEEP);
            await log.stop();
            expect(log.lines.find((text) => text.includes("could not export the provenance"))).toContain("provenance.json");
            expect(response.status).toBe(409);
            expect((await errorBody(response)).message).toStartWith("The analysis was NOT deleted, because its provenance could not be exported.");
            expect(getAnalysis(target.analysis.id)._unsafeUnwrap()).not.toBeNull();
            expect(existsSync(join(target.folder, "result.csv"))).toBe(true);
            expect(target.steps).toEqual([]);
        });
    });

    test("a slow remove of the workspace folder holds no other request", async () => {
        const dir = tmp();
        const a = await seedAnalysis(dir);
        const b = await seedAnalysis(tmp(), "Beta");
        const root = join(dir, defaultOutputSubdir(a.slug));
        mkdirSync(root, { recursive: true });
        let release = (): void => undefined;
        const removing = new Promise<void>((resolve) => {
            release = resolve;
        });
        const removed: string[] = [];
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            purgeAnalysis: () => okAsync(PURGED),
            removeFarm: () => Promise.resolve(),
            disposeWorkspace: (analysis, found, mode) =>
                disposeWorkspace(analysis, found, mode, (path) => {
                    removed.push(path);
                    return ResultAsync.fromSafePromise(removing);
                }),
        };
        const app = appWith(readyBoot, opts);
        let deleted = false;
        const deleting = Promise.resolve(app.request(`/api/v1/analyses/${a.id}?workspace=delete`, { method: "DELETE" })).then((response) => {
            deleted = true;
            return response;
        });

        expect((await app.request(`/api/v1/analyses/${b.id}`)).status).toBe(200);
        await Promise.sleep(20);
        expect(deleted).toBe(false);
        expect(removed).toEqual([root]);

        release();
        expect((await deleting).status).toBe(200);
    });

    test("a read of the workspace folder that does not end stops only its own request", async () => {
        const a = await seedAnalysis(tmp());
        const b = await seedAnalysis(tmp(), "Beta");
        let release = (): void => undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const l = ladder();
        const app = appWith(readyBoot, {
            ...l.opts,
            workspaceToRetire: (analysis) => ResultAsync.fromSafePromise(held).andThen(() => workspaceToRetire(analysis)),
        });
        const pending = Promise.resolve(app.request(`/api/v1/analyses/${a.id}?workspace=keep&export=prov-json`, { method: "DELETE" }));

        expect((await app.request(`/api/v1/analyses/${b.id}`)).status).toBe(200);
        expect(l.steps).toEqual([]);

        release();
        expect((await pending).status).toBe(200);
        // The real read finds no workspace folder.
        expect(l.steps).toEqual(["keep-history:data", "dispose:archive", "purge", "delete-row", "remove-farm"]);
    });

    test("409 `busy` while work of the project holds the folder, and 503 `unavailable` with no runtime", async () => {
        const a = await seedAnalysis(tmp());
        const busy = ladder({ busy: () => ["run"] });
        const refused = await appWith(readyBoot, busy.opts).request(`/api/v1/analyses/${a.id}`, { method: "DELETE" });
        expect(refused.status).toBe(409);
        expect((await errorBody(refused)).message).toBe("Cannot delete while a run is in flight in the project of the analysis.");
        expect(busy.steps).toEqual([]);

        const cold = ladder();
        const unavailable = await appWith(idleBoot(), cold.opts).request(`/api/v1/analyses/${a.id}`, { method: "DELETE" });
        expect(unavailable.status).toBe(503);
        expect(cold.steps).toEqual([]);
    });
});

describe("DELETE {A} waits for the work of its project", () => {
    test("a run of a sibling refuses the delete with 409 `busy`, and the gate reads each analysis of the project (scenario: A sibling runs)", async () => {
        const a1 = await seedAnalysis(tmp(), "A1");
        const a2 = await seedAnalysis(tmp(), "A2");
        const asked: (readonly string[])[] = [];
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            busyReasons: (ids) => {
                asked.push(ids);
                return Promise.resolve(ids.includes(a2.id) ? ["run"] : []);
            },
        };
        const response = await appWith(readyBoot, opts).request(`/api/v1/analyses/${a1.id}`, { method: "DELETE" });
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ error: "busy", details: { reasons: ["run"] } });
        expect([...(asked[0] ?? [])].sort()).toEqual([a1.id, a2.id].sort());
        expect(getAnalysis(a1.id)._unsafeUnwrap()).not.toBeNull();
    });

    test("the delete waits for the lock of the project", async () => {
        const a = await seedAnalysis(tmp());
        const release = await lockProjects([a.projectId]);
        const steps: string[] = [];
        const opts: AnalysisRouteOpts<PoolRuntime> = {
            ...IDLE,
            disposeWorkspace: () => {
                steps.push("dispose");
                return okAsync<WorkspaceDisposal, DbError>({ kind: "absent" });
            },
            purgeAnalysis: () => okAsync({ threads: 0, messages: 0, workflows: 0 }),
        };
        const response = Promise.resolve(appWith(readyBoot, opts).request(`/api/v1/analyses/${a.id}`, { method: "DELETE" }));
        for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(1);
        expect(steps).toEqual([]);
        release();
        expect((await response).status).toBe(200);
        expect(steps).toEqual(["dispose"]);
    });
});

describe("POST {A}/output-dir", () => {
    test("makes the workspace folder and gives its path", async () => {
        const dir = tmp();
        const a = await seedAnalysis(dir);
        const view = outputDirView.parse(await jsonBody(appWith(idleBoot()).request(`/api/v1/analyses/${a.id}/output-dir`, { method: "POST" })));
        expect(view.path).toBe(join(dir, ".inflexa", "analyses", "alpha"));
        expect(existsSync(view.path)).toBe(true);
    });
});
