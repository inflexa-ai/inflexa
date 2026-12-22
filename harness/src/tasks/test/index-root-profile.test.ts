/**
 * The profile of a source inside its DBOS workflow (source-data-profile spec): the trigger, the body under a source
 * scope over the staged files of the source, the next attempt of a change during a profile, the empty source, the
 * removal of a set of sources, the refusals of the trigger, and a cause that needs a person.
 *
 * A test-registered workflow runs the body of a source profile, and a next attempt starts that same workflow.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync, ResultAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import { buildSetMenu } from "../../input-scan/menu.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import { scanInputTree } from "../../input-scan/scan.js";
import { presentAt, presentFind } from "../../lib/present.js";
import type { ChatProvider, EmbeddingProvider } from "../../providers/types.js";
import { fakeLeases, leaseOverClient, type FakeLeases } from "../../sandbox/__fixtures__/leases.js";
import type { Connectable } from "../../lib/db-result.js";
import type { Querier } from "../../state/db.js";
import { replaceFileIndexProfile, upsertFileIndexRows } from "../../state/file-index.js";
import { deleteIndexRootFiles, writeIndexRootFiles } from "../../state/index-root-files.js";
import {
    claimIndexRootProfile,
    completeIndexRootProfile,
    deleteIndexRootProfiles,
    readIndexRootProfiles,
    type IndexRootProfile,
} from "../../state/index-root-profiles.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../testing.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ProjectView, ResolveProjectView } from "../../workspace/project-view.js";
import {
    removeIndexRootProfiles,
    runIndexRootProfileBody,
    INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS,
    triggerIndexRootProfile,
    type IndexRootProfileDeps,
    type IndexRootProfileTriggerDeps,
    type IndexRootProfileWorkflowInput,
} from "../index-root-profile.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

/** The model and the sandbox module of one source: each test profiles its own source. */
type Case = { readonly provider: ChatProvider; readonly leases: FakeLeases };
const cases = new Map<string, Case>();
let shared: Omit<IndexRootProfileDeps, "provider" | "leases"> | undefined;

/** The end of the body of the next attempt of a source. The code of a cancelled body runs on until its next DBOS operation. */
const bodyEnds = new Map<string, () => void>();

function bodyEnd(indexRootId: string): Promise<void> {
    return new Promise((resolve) => bodyEnds.set(indexRootId, resolve));
}

const sourceWorkflow: (input: IndexRootProfileWorkflowInput) => Promise<void> = DBOS.registerWorkflow(
    async (input: IndexRootProfileWorkflowInput): Promise<void> => {
        try {
            const current = cases.get(input.indexRootId);
            if (current === undefined || shared === undefined) throw new Error(`no case for ${input.indexRootId}`);
            await runIndexRootProfileBody(input, { ...shared, ...current, workflow: sourceWorkflow });
        } finally {
            bodyEnds.get(input.indexRootId)?.();
        }
    },
    { name: "source-profile-test" },
);

/** The gate of the next embedding request: it holds the replace of the index rows after its start and before its page. */
let embeddingGate: { readonly enter: () => void; readonly opened: Promise<void> } | undefined;

const embedding: EmbeddingProvider = {
    dimensions: 3,
    embed: (texts) => {
        const held = embeddingGate;
        embeddingGate = undefined;
        const vectors = texts.map(() => [1, 0, 0]);
        if (held === undefined) return okAsync(vectors);
        held.enter();
        return ResultAsync.fromSafePromise(held.opened.then(() => vectors));
    },
};

/** Hold the next embedding request until the test opens it. */
function holdNextEmbedding(): { readonly entered: Promise<void>; readonly open: () => void } {
    let enter: () => void = () => undefined;
    let open: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const opened = new Promise<void>((resolve) => {
        open = resolve;
    });
    embeddingGate = { enter, opened };
    return { entered, open };
}

/** A new source with a row of its profile and one row of the file index. */
async function indexedSource(indexRootId: string, entry = "group/earlier"): Promise<void> {
    (await claimIndexRootProfile(pool, indexRootId, `${indexRootId}-attempt`))._unsafeUnwrap();
    (await replaceFileIndexProfile(pool, { kind: "index_root", indexRootId }, [[{ type: "input-group", entry, embedding: [1, 0, 0] }]]))._unsafeUnwrap();
    (await completeIndexRootProfile(pool, indexRootId, `${indexRootId}-attempt`, null))._unsafeUnwrap();
}

/**
 * A pool that runs `hook` once, right after the statement that completes an empty source returned. The statement runs in
 * a transaction, thus the hook starts work that waits for the commit, and it does not await that work.
 */
function afterEmptyCompletion(hook: () => void): Querier & Connectable {
    let done = false;
    const watched = (target: Pool | PoolClient): Querier => ({
        query: async (...args) => {
            const result = await target.query(...args);
            const [config] = args;
            const text = typeof config === "string" ? config : config.text;
            if (!done && text.includes("INSERT INTO cortex_index_root_profiles") && text.includes("'completed'")) {
                done = true;
                hook();
            }
            return result;
        },
    });
    return {
        ...watched(pool),
        connect: async () => {
            const client = await pool.connect();
            return { ...watched(client), release: () => client.release() };
        },
    };
}

/** A querier over the pool that fails each statement that starts with `start`. */
function failingStatement(start: string): Querier {
    return {
        query: (...args) => {
            const [config] = args;
            const text = typeof config === "string" ? config : config.text;
            if (text.startsWith(start)) return Promise.reject(new Error(`the statement fails: ${start}`));
            return pool.query(...args);
        },
    };
}

const BACKGROUND_USER = "embedder-background";
const MACHINE = { sandboxId: "sb-test", host: "127.0.0.1", port: 8765, backend: "docker" as const };

let rig: DbosTestRig;
let pool: Pool;
let root: string;
let triggerDeps: IndexRootProfileTriggerDeps;

/** The sources that the embedder holds staged. The view of another source holds no source. */
const held = new Set<string>();
/** The sources that each project attaches. */
const projects = new Map<string, readonly string[]>();

function indexRootPath(indexRootId: string): string {
    return join(root, "sources", indexRootId);
}

const resolveProjectView: ResolveProjectView = (session) => {
    const indexRootIds =
        session.scope.kind === "index_root" ? [session.scope.indexRootId].filter((id) => held.has(id)) : (projects.get(session.scope.projectId) ?? []);
    const view: ProjectView = {
        project: { indexRoots: indexRootIds.map((indexRootId) => ({ indexRootId, name: indexRootId, root: { hostPath: indexRootPath(indexRootId) } })) },
        siblings: [],
    };
    return Promise.resolve(view);
};

/** The run authorizer of the background work of the embedder: the run session names that work, not a person. */
const runAuthorizer: RunAuthorizer = {
    authorize: ({ auth, scope, provenance, frame }) =>
        okAsync({ runSession: { identity: { user: BACKGROUND_USER, org: "org-1" }, scope, provenance, runFrame: frame, auth }, mandateId: null }),
    revoke: () => okAsync(undefined),
    revokeByMandateId: () => okAsync(undefined),
    suspend: () => okAsync(undefined),
    renew: () => okAsync(undefined),
};

beforeAll(async () => {
    rig = await setupDbosForTests("source_profile");
    pool = rig.pool;
    root = await mkdtemp(join(tmpdir(), "harness-source-profile-"));
    const resolveWorkspaceRoot = (id: string): Promise<string> => Promise.resolve(join(root, "analyses", id));
    shared = {
        logger: silentLogger,
        pool,
        workspaceFs: createWorkspaceFilesystem(diskReads({ resolveProjectView, resolveWorkspaceRoot })),
        resolveWorkspaceRoot,
        resolveProjectView,
        model: "test-model",
        runAuthorizer,
        services: testCatalogServices(createInMemoryCatalog()),
        embedding,
        runLauncher: createDbosRunLauncher({ pool }),
    };
    triggerDeps = { logger: silentLogger, pool, runAuthorizer, runLauncher: createDbosRunLauncher({ pool }), resolveProjectView, workflow: sourceWorkflow };
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
    await rm(root, { recursive: true, force: true });
});

/** A new source that the embedder holds, with its staged files on disk and their records. */
async function newSource(files: Record<string, string>): Promise<string> {
    const indexRootId = rig.nextWorkflowId("src-");
    held.add(indexRootId);
    await mkdir(join(indexRootPath(indexRootId), "files"), { recursive: true });
    await stage(indexRootId, files);
    return indexRootId;
}

/** Stage files of a source the way an embedder does: the complete bytes, then the record with the hash. */
async function stage(indexRootId: string, files: Record<string, string>): Promise<void> {
    for (const [path, content] of Object.entries(files)) {
        const target = join(indexRootPath(indexRootId), "files", path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
    }
    const records = Object.entries(files).map(([path, content]) => ({
        path,
        versionTag: "v1",
        sizeBytes: Buffer.byteLength(content),
        sha256: createHash("sha256").update(content).digest("hex"),
    }));
    (await writeIndexRootFiles(pool, indexRootId, records))._unsafeUnwrap();
}

function fastq(sample: string): string {
    return `@${sample}.1\nACGT\n+\nIIII\n`;
}

/** The menu id of the set of the staged tree whose template holds `fragment`, as the body scans it. */
async function setIdOf(indexRootId: string, fragment: string): Promise<string> {
    const session: AgentSession = {
        identity: { user: BACKGROUND_USER, org: "org-1" },
        scope: { kind: "index_root", indexRootId },
        provenance: { agentId: "test", callPath: ["test"] },
        auth: makeLocalAuth(),
    };
    const fs = createWorkspaceFilesystem(diskReads({ resolveProjectView, resolveWorkspaceRoot: () => Promise.reject(new Error("no analysis")) }));
    const scan = await scanInputTree({ session, fs, root: `/project/${indexRootId}` });
    const menu = buildSetMenu(detectSets(scan.files));
    return presentFind(menu.sets, (set) => set.pathTemplate.includes(fragment), "the set of the fragment").id;
}

/** The accepted submission of a profiler that groups the set of the reads and describes the sample sheet. */
function submission(indexRootId: string, readsSetId: string): ScriptStep {
    return callTools(
        toolCall("s1", "submit_profile", {
            notes: [
                {
                    target: { kind: "group", name: "reads", members: [{ kind: "set", setId: readsSetId }] },
                    description: "Raw reads of one sample.",
                    kind: "reads",
                },
                { target: { kind: "file", path: `/project/${indexRootId}/meta/samples.csv` }, description: "The samples.", kind: "sample-sheet" },
            ],
            summary: "Raw reads of the samples.",
            varies: [{ name: "condition", seenIn: [{ kind: "column", path: `/project/${indexRootId}/meta/samples.csv`, column: "condition" }] }],
            organism: null,
        }),
    );
}

/** A gate that holds the first model call of a profile until the test opens it. */
function gate(): { readonly entered: Promise<void>; readonly open: () => void; readonly step: (then: ScriptStep) => ScriptStep } {
    let enter: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const opened = new Promise<void>((resolve) => {
        release = resolve;
    });
    return {
        entered,
        open: () => release(),
        step: (then) => async (call) => {
            enter();
            await opened;
            return typeof then === "function" ? then(call) : then;
        },
    };
}

function caseOf(indexRootId: string, script: readonly ScriptStep[]): { readonly calls: readonly unknown[]; readonly leases: FakeLeases } {
    const model = scriptedModel(script);
    const leases = fakeLeases(leaseOverClient(makeFakeSandboxClient(), MACHINE, { held: false }));
    cases.set(indexRootId, { provider: model.provider, leases });
    return { calls: model.calls, leases };
}

async function rowOf(indexRootId: string): Promise<IndexRootProfile | undefined> {
    return (await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap()[0];
}

async function trigger(indexRootId: string): Promise<string> {
    const outcome = (await triggerIndexRootProfile(triggerDeps, { auth: makeLocalAuth(), indexRootId }))._unsafeUnwrap();
    return outcome;
}

/** The row of the source once the attempt `workflowId` ended. */
async function settled(indexRootId: string, workflowId: string): Promise<IndexRootProfile> {
    await DBOS.retrieveWorkflow(workflowId).getResult();
    const row = await rowOf(indexRootId);
    if (row === undefined) throw new Error(`no row of ${indexRootId}`);
    return row;
}

/** The row of the source once an attempt other than `after` completed or failed. */
async function nextSettled(indexRootId: string, after: string, timeoutMs = 20_000): Promise<IndexRootProfile> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const row = await rowOf(indexRootId);
        if (row !== undefined && row.workflowId !== null && row.workflowId !== after && row.status !== "running") return row;
        if (Date.now() > deadline) throw new Error(`timed out: the next attempt of ${indexRootId}`);
        await sleep(50);
    }
}

type SourceIndexRow = { type: string; entry: string; owner_kind: string | null; name: string | null };

/** The rows of a source in the file index, with the name of a group. */
async function indexRowsOf(indexRootId: string): Promise<SourceIndexRow[]> {
    const { rows } = await pool.query<SourceIndexRow>(
        "SELECT type, entry, owner_kind, details->>'name' AS name FROM cortex_file_index WHERE index_root_id = $1 ORDER BY type, entry",
        [indexRootId],
    );
    return rows;
}

async function runningWorkflowOf(indexRootId: string): Promise<string> {
    const row = await rowOf(indexRootId);
    if (row?.status !== "running" || row.workflowId === null) throw new Error(`no running profile of ${indexRootId}`);
    return row.workflowId;
}

const READS = { "raw/s1.fastq": fastq("s1"), "raw/s2.fastq": fastq("s2"), "meta/samples.csv": "sample,condition\ns1,a\ns2,b\n" };

describe("the profile of a source", () => {
    it("completes over the staged files of the source, with member paths under /project/{indexRootId}/ and a run session of the source scope", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);

        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        const row = await settled(indexRootId, workflowId);

        expect(row).toMatchObject({ status: "completed", workflowId, requested: false, error: null });
        const items = row.result?.items ?? [];
        expect(items.map((item) => [item.id, item.facts.members, item.note?.kind])).toEqual([
            ["group/reads", 2, "reads"],
            [`/project/${indexRootId}/meta/samples.csv`, 1, "sample-sheet"],
        ]);
        for (const item of items) expect(item.facts.pattern.startsWith(`/project/${indexRootId}/`)).toBe(true);
        expect(row.result?.overview?.varies[0]?.seenIn[0]?.values).toEqual({ distinct: 2, sample: ["a", "b"], wholeFile: true });

        expect((await DBOS.getWorkflowStatus(workflowId))?.input?.[0]).toMatchObject({
            runSession: { scope: { kind: "index_root", indexRootId }, identity: { user: BACKGROUND_USER, org: "org-1" } },
        });
    }, 30_000);

    it("absorbs a new file of a known group with no profiler agent and no sandbox", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await settled(indexRootId, await runningWorkflowOf(indexRootId));
        const callsOfFirst = run.calls.length;

        await stage(indexRootId, { "raw/s9.fastq": fastq("s9") });
        expect(await trigger(indexRootId)).toBe("started");
        const second = await settled(indexRootId, await runningWorkflowOf(indexRootId));

        expect(second.status).toBe("completed");
        expect(second.workflowId).not.toBe(first.workflowId);
        expect(presentFind(second.result?.items ?? [], (item) => item.id === "group/reads").facts.members).toBe(3);
        expect(second.result?.overview?.summary).toBe(first.result?.overview?.summary);
        expect(run.calls).toHaveLength(callsOfFirst);
        expect(run.leases.bindings).toHaveLength(1);
    }, 30_000);

    it("gives one more attempt to a trigger during a profile, and the attempt covers the new file", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);

        expect(await trigger(indexRootId)).toBe("started");
        const first = await runningWorkflowOf(indexRootId);
        await held.entered;
        await stage(indexRootId, { "raw/s3.fastq": fastq("s3") });
        expect(await trigger(indexRootId)).toBe("requested");
        expect((await rowOf(indexRootId))?.requested).toBe(true);
        held.open();

        expect((await settled(indexRootId, first)).workflowId).not.toBe(first);
        const next = await nextSettled(indexRootId, first);
        expect(next).toMatchObject({ status: "completed", requested: false });
        expect(presentFind(next.result?.items ?? [], (item) => item.id === "group/reads").facts.members).toBe(3);
        const status = await DBOS.getWorkflowStatus(next.workflowId ?? "");
        expect(status?.input?.[0]).toMatchObject({ inputSummary: { count: 4 } });
        // A cancel or a delete of the ended attempt with its children must not reach the next attempt.
        expect(status?.parentWorkflowID).toBeUndefined();
    }, 40_000);

    it("writes the rows of the profile under the source with no project, and a second profile replaces them", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));

        const first = await indexRowsOf(indexRootId);
        expect(first.map((row) => [row.type, row.entry, row.owner_kind])).toEqual([
            ["input", "meta/samples.csv", null],
            ["input-dimension", "dimension/condition", null],
            ["input-group", "group/reads", null],
        ]);
        (
            await upsertFileIndexRows(pool, { kind: "index_root", indexRootId }, [
                { type: "input-group", entry: "group/gone", details: { name: "gone" }, embedding: [1, 0, 0] },
            ])
        )._unsafeUnwrap();

        await stage(indexRootId, { "raw/s9.fastq": fastq("s9") });
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));

        expect(await indexRowsOf(indexRootId)).toEqual(first);
    }, 30_000);

    it("deletes the rows of the sources in the file index at their removal, and keeps the rows of another source", async () => {
        const indexRootId = await newSource(READS);
        const removedId = rig.nextWorkflowId("src-removed-");
        const otherId = rig.nextWorkflowId("src-other-");
        for (const id of [removedId, otherId]) {
            await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending')", [id]);
            (
                await upsertFileIndexRows(pool, { kind: "index_root", indexRootId: id }, [{ type: "input-group", entry: "group/g", embedding: [1, 0, 0] }])
            )._unsafeUnwrap();
        }
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));
        expect(await indexRowsOf(indexRootId)).not.toEqual([]);

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [indexRootId, removedId] }))._unsafeUnwrap();

        expect(await indexRowsOf(indexRootId)).toEqual([]);
        expect(await indexRowsOf(removedId)).toEqual([]);
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await indexRowsOf(otherId)).toHaveLength(1);
    }, 30_000);

    it("writes no index row for an attempt after a removal that did not see it deleted the row of the source", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        await held.entered;

        // The delete of a removal whose read of the rows came before the claim, thus it cancelled no workflow.
        (await deleteIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap();
        held.open();
        await DBOS.retrieveWorkflow(workflowId).getResult();

        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await indexRowsOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("leaves no index row of a source that a removal deletes while its profile writes the index", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        const replace = holdNextEmbedding();
        const ended = bodyEnd(indexRootId);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        await replace.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [indexRootId] }))._unsafeUnwrap();
        replace.open();
        await ended;

        expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe("CANCELLED");
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await indexRowsOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("leaves no index row without a profile row when the index delete of a removal fails", async () => {
        const indexRootId = rig.nextWorkflowId("src-removal-fails-");
        await indexedSource(indexRootId);

        // A removal that sends a separate delete of the index rows fails there, after it deleted the row of the profile.
        const removed = await removeIndexRootProfiles(
            { pool: failingStatement("DELETE FROM cortex_file_index "), logger: silentLogger },
            { indexRootIds: [indexRootId] },
        );
        // Whether the removal fails or not, the rows of the index must not outlive the profile row.
        removed.match(
            () => undefined,
            () => undefined,
        );

        const { rows } = await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM cortex_file_index f WHERE f.index_root_id = $1 AND NOT EXISTS (SELECT FROM cortex_index_root_profiles p WHERE p.index_root_id = f.index_root_id)",
            [indexRootId],
        );
        expect(rows).toEqual([{ n: 0 }]);
    });

    it("keeps the index rows of a profile that a trigger starts right after the completion of an empty source", async () => {
        const indexRootId = await newSource({});
        await indexedSource(indexRootId, "group/earlier");
        let newer: Promise<void> = Promise.resolve();
        const startNewer = (): void => {
            // The trigger of a new file claims the row, and its profile writes the index. The claim waits for the commit of the completion.
            newer = (async () => {
                (await claimIndexRootProfile(pool, indexRootId, `${indexRootId}-newer`))._unsafeUnwrap();
                (
                    await replaceFileIndexProfile(pool, { kind: "index_root", indexRootId }, [
                        [{ type: "input-group", entry: "group/newer", embedding: [1, 0, 0] }],
                    ])
                )._unsafeUnwrap();
            })();
        };

        const outcome = await triggerIndexRootProfile({ ...triggerDeps, pool: afterEmptyCompletion(startNewer) }, { auth: makeLocalAuth(), indexRootId });
        await newer;

        expect(outcome._unsafeUnwrap()).toBe("completed");
        expect((await indexRowsOf(indexRootId)).map((row) => row.entry)).toEqual(["group/newer"]);
    });

    it("deletes the index rows of the earlier profile when a trigger finds no staged file", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));
        expect(await indexRowsOf(indexRootId)).not.toEqual([]);

        (await deleteIndexRootFiles(pool, indexRootId, Object.keys(READS)))._unsafeUnwrap();

        expect(await trigger(indexRootId)).toBe("completed");
        expect(await indexRowsOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("deletes the index rows of the earlier profile when the next attempt finds no staged file", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await runningWorkflowOf(indexRootId);
        await held.entered;
        (await deleteIndexRootFiles(pool, indexRootId, Object.keys(READS)))._unsafeUnwrap();
        expect(await trigger(indexRootId)).toBe("requested");

        held.open();
        await settled(indexRootId, first);
        await nextSettled(indexRootId, first);

        expect(await indexRowsOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("completes a source with no staged file as empty, with no workflow", async () => {
        const indexRootId = await newSource({});

        expect(await trigger(indexRootId)).toBe("completed");

        expect(await rowOf(indexRootId)).toMatchObject({ status: "completed", result: null, workflowId: null, requested: false });
    });

    it("cancels a profile that a removal meets, and leaves no row", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        await held.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [indexRootId] }))._unsafeUnwrap();
        held.open();

        await expect(DBOS.retrieveWorkflow(workflowId).getResult()).rejects.toThrow("cancelled");
        expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe("CANCELLED");
        expect(await rowOf(indexRootId)).toBeUndefined();
    }, 30_000);

    it("removes sources of which one profile runs: cancels that profile only, and leaves no row and no index row of each", async () => {
        const runningId = await newSource(READS);
        const completedId = await newSource(READS);
        caseOf(completedId, [submission(completedId, await setIdOf(completedId, "raw/")), reply([text("done")])]);
        expect(await trigger(completedId)).toBe("started");
        const completedWorkflow = await runningWorkflowOf(completedId);
        await settled(completedId, completedWorkflow);
        const emptyId = await newSource({});
        expect(await trigger(emptyId)).toBe("completed");
        const waiting = gate();
        caseOf(runningId, [waiting.step(submission(runningId, await setIdOf(runningId, "raw/"))), reply([text("done")])]);
        expect(await trigger(runningId)).toBe("started");
        const runningWorkflow = await runningWorkflowOf(runningId);
        await waiting.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [runningId, completedId, emptyId, runningId] }))._unsafeUnwrap();
        waiting.open();

        await expect(DBOS.retrieveWorkflow(runningWorkflow).getResult()).rejects.toThrow("cancelled");
        expect((await DBOS.getWorkflowStatus(completedWorkflow))?.status).toBe("SUCCESS");
        expect((await readIndexRootProfiles(pool, [runningId, completedId, emptyId]))._unsafeUnwrap()).toEqual([]);
        expect([...(await indexRowsOf(runningId)), ...(await indexRowsOf(completedId))]).toEqual([]);
    }, 30_000);

    it("removes the profiles of a set of sources with two statements when no profile runs, refuses more ids than the bound, and counts a repeated id once", async () => {
        const indexRootIds = Array.from({ length: INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS }, () => rig.nextWorkflowId("src-many-"));
        await pool.query({
            text: "INSERT INTO cortex_index_root_profiles (index_root_id, status) SELECT unnest($1::text[]), 'pending'",
            values: [indexRootIds],
        });
        for (const indexRootId of indexRootIds.slice(0, 3)) {
            (
                await upsertFileIndexRows(pool, { kind: "index_root", indexRootId }, [{ type: "input-group", entry: "group/g", embedding: [1, 0, 0] }])
            )._unsafeUnwrap();
        }
        const counted = countingQuerier(pool);

        const refused = await removeIndexRootProfiles({ pool: counted.querier, logger: silentLogger }, { indexRootIds: [...indexRootIds, "one-more"] });
        expect(refused._unsafeUnwrapErr()).toEqual({ kind: "invalid", reason: `a removal names more than ${INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS} index roots` });
        expect(counted.calls()).toBe(0);
        expect((await readIndexRootProfiles(pool, indexRootIds))._unsafeUnwrap()).toHaveLength(INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS);

        (
            await removeIndexRootProfiles({ pool: counted.querier, logger: silentLogger }, { indexRootIds: [...indexRootIds, ...indexRootIds.slice(0, 1)] })
        )._unsafeUnwrap();

        expect(counted.calls()).toBe(2);
        expect((await readIndexRootProfiles(pool, indexRootIds))._unsafeUnwrap()).toEqual([]);
        expect(await indexRowsOf(presentAt(indexRootIds, 0, "the first source"))).toEqual([]);
    });

    it("reuses the profile of a source that a second project attaches, and starts none", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const profiled = await settled(indexRootId, await runningWorkflowOf(indexRootId));

        const projectP = rig.nextWorkflowId("p-");
        const projectQ = rig.nextWorkflowId("q-");
        projects.set(projectP, [indexRootId]);
        projects.set(projectQ, [indexRootId]);
        const read = async (projectId: string): Promise<IndexRootProfile[]> => {
            const view = await resolveProjectView({
                identity: { user: "u-1", org: "org-1" },
                scope: { kind: "analysis", analysisId: rig.nextWorkflowId("an-"), projectId },
                auth: makeLocalAuth(),
            });
            return (
                await readIndexRootProfiles(
                    pool,
                    view.project.indexRoots.map((indexRoot) => indexRoot.indexRootId),
                )
            )._unsafeUnwrap();
        };

        expect(await read(projectP)).toEqual([profiled]);
        expect(await read(projectQ)).toEqual([profiled]);
        expect(await rowOf(indexRootId)).toEqual(profiled);
    }, 30_000);

    it("fails a profile whose model needs a person, and no paused row waits for it", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);

        const row = await settled(indexRootId, workflowId);

        expect(row.status).toBe("failed");
        expect(row.error).not.toBeNull();
        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_paused_work WHERE index_root_id = $1", [indexRootId]);
        expect(rows).toEqual([{ n: 0 }]);
    }, 30_000);
});

describe("the refusals of the trigger", () => {
    it("refuses a source that the view of the source scope does not hold, and makes no row and no tree", async () => {
        const indexRootId = rig.nextWorkflowId("src-unheld-");

        const outcome = await triggerIndexRootProfile(triggerDeps, { auth: makeLocalAuth(), indexRootId });

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: "failed", gate: "resolveProjectView" });
        expect(await rowOf(indexRootId)).toBeUndefined();
        await expect(stat(join(indexRootPath(indexRootId), "profile"))).rejects.toThrow("ENOENT");
    });

    it("refuses the reserved id and an unsafe id before the run authorizer", async () => {
        for (const indexRootId of ["project", "../escape"]) {
            const outcome = await triggerIndexRootProfile(triggerDeps, { auth: makeLocalAuth(), indexRootId });
            expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: "failed", gate: "resolveProjectView" });
        }
        expect((await readIndexRootProfiles(pool, ["project", "../escape"]))._unsafeUnwrap()).toEqual([]);
    });
});

describe("the work of an analysis", () => {
    it("holds no source profile", async () => {
        const indexRootId = await newSource({});
        expect(await trigger(indexRootId)).toBe("completed");

        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_analysis_state");
        expect(rows).toEqual([{ n: 0 }]);
        expect(presentAt((await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap(), 0).indexRootId).toBe(indexRootId);
    });
});
