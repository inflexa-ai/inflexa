/**
 * The profile of a source inside its DBOS workflow (source-data-profile spec): the trigger, the body under a source
 * scope over the staged files of the source, the next attempt of a change during a profile, the empty source, the
 * removal of a set of sources, the refusals of the trigger, and a cause that needs a person.
 *
 * A test-registered workflow runs the body of a source profile, and a next attempt starts that same workflow.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { lstat, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { APICallError } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool, QueryConfig, QueryResultRow } from "pg";

import { executionLeft } from "../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, withProductRetryGaps, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { until } from "../../__tests__/setup/host-process.js";
import { COMMIT_UNANSWERED } from "../../__tests__/setup/run-launcher.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { buildIndexRootProfilesOrientation } from "../../app/data-profile-orientation.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession, RunSession } from "../../auth/types.js";
import { CredentialRefused } from "../../catalog/sign-in.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import { dbosClientFor } from "../../execution/dbos-workflow-purger.js";
import type { LaunchQueue, RunLauncher } from "../../execution/run-launcher.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import { buildSetMenu } from "../../input-scan/menu.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import type { DetectedSet } from "../../input-scan/set-types.js";
import { MAX_SCANNED_FILES, scanInputTree } from "../../input-scan/scan.js";
import { presentAt, presentFind, presentFirst } from "../../lib/present.js";
import type { ChatProvider, EmbeddingProvider } from "../../providers/types.js";
import { fakeLeases, leaseOverClient, type FakeLeases } from "../../sandbox/__fixtures__/leases.js";
import type { Connectable } from "../../lib/db-result.js";
import { replaceProfileNotes, type NoteWrite, type ProfileNote } from "../../state/file-notes.js";
import type { Querier } from "../../state/db.js";
import { searchFiles } from "../../state/file-search.js";
import { needleOf, searchWordsOf } from "../../state/search-words.js";
import { recordStoredFiles, upsertStepOutputs } from "../../state/outputs.js";
import {
    claimIndexRootProfile,
    deleteIndexRootProfiles,
    endIndexRootProfile,
    ensureIndexRootRow,
    readBoundedIndexRootProfiles,
    readIndexRootProfiles,
    type IndexRootProfile,
} from "../../state/index-root-profiles.js";
import { recordPause } from "../../state/paused-work.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../testing.js";
import { diskVersionOf } from "../../workspace/confined-open.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { MAX_LIST_PAGE, type HostFiles } from "../../workspace/host-files.js";
import type { ProjectView, ResolveProjectView } from "../../workspace/project-view.js";
import {
    indexRootProfileWorkflowId,
    profileQueueOf,
    removeIndexRootProfiles,
    runIndexRootProfileBody,
    INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS,
    triggerIndexRootProfile,
    type IndexRootProfileDeps,
    type IndexRootProfileTriggerDeps,
    type IndexRootProfileWorkflowInput,
} from "../index-root-profile.js";
import { profileWordsOf } from "../__fixtures__/profile-words.js";
import rowsOf069 from "../__fixtures__/rows-of-0.69.0.json" with { type: "json" };
import { indexRootNeedsProfile, refreshIndexRootFacts, type IndexRootFactsDeps } from "../index-root-facts.js";
import { diskReads, endlessHost, memoryHost, PATH_KEYS, pathKeyOf } from "../../workspace/__fixtures__/read-access.js";
import { QUIET_LOOK } from "../__fixtures__/look-ports.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

/** The model and the sandbox module of one source: each test profiles its own source. */
type Case = {
    readonly provider: ChatProvider;
    readonly leases: FakeLeases;
    readonly workspaceFs?: WorkspaceFilesystem;
    readonly runLauncher?: RunLauncher;
    readonly pool?: Querier & Connectable;
    readonly pauseRetryDelaysMs?: readonly number[];
};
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
            await runIndexRootProfileBody(input, { ...shared, ...current, workspaceFs: current.workspaceFs ?? shared.workspaceFs, workflow: sourceWorkflow });
        } finally {
            bodyEnds.get(input.indexRootId)?.();
        }
    },
    { name: "source-profile-test" },
);

/** The gate of the next embedding request: it holds the replace of the notes after its start and before its page. */
let embeddingGate: { readonly enter: () => void; readonly opened: Promise<void> } | undefined;

/** The texts that went to the embedding provider. */
const embeddedTexts: string[] = [];

/** The provider refuses each request with a text that holds it. */
let refusedText: string | undefined;

const embedding: EmbeddingProvider = {
    dimensions: 3,
    embed: (texts) => {
        embeddedTexts.push(...texts);
        const refused = refusedText;
        if (refused !== undefined && texts.some((entry) => entry.includes(refused))) {
            return errAsync({ type: "provider", retryable: false, message: "the text is refused" });
        }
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

/** A new source with a row of its profile and one note. */
async function indexedSource(indexRootId: string, entry = "group/earlier"): Promise<void> {
    (await claimIndexRootProfile(pool, indexRootId, `${indexRootId}-attempt`))._unsafeUnwrap();
    (await replaceProfileNotes(pool, indexRootId, [[groupNote(entry)]]))._unsafeUnwrap();
    (
        await endIndexRootProfile(pool, indexRootId, `${indexRootId}-attempt`, { status: "completed", result: null, attempt: null, rewritten: false }, "none")
    )._unsafeUnwrap();
}

/** The pool, with a look at each statement of a transaction before it goes out. A throw of the look fails the statement. */
function watchedPool(look: (statement: string) => void): Connectable {
    return {
        connect: async () => {
            const client = await pool.connect();
            return {
                query: async <R extends QueryResultRow>(config: string | QueryConfig, values?: unknown[]) => {
                    look(typeof config === "string" ? config : config.text);
                    return client.query<R>(config, values);
                },
                release: () => client.release(),
            };
        },
    };
}

/** The pool, with `look` after each statement, also of a transaction. A statement goes on when the look ended. */
function lookedAtPool(look: (statement: string) => Promise<void>): Querier & Connectable {
    const textOf = (config: string | QueryConfig): string => (typeof config === "string" ? config : config.text);
    return {
        query: async <R extends QueryResultRow>(config: string | QueryConfig, values?: unknown[]) => {
            const answer = await pool.query<R>(config, values);
            await look(textOf(config));
            return answer;
        },
        connect: async () => {
            const client = await pool.connect();
            return {
                query: async <R extends QueryResultRow>(config: string | QueryConfig, values?: unknown[]) => {
                    const answer = await client.query<R>(config, values);
                    await look(textOf(config));
                    return answer;
                },
                release: (destroy?: boolean) => client.release(destroy),
            };
        },
    };
}

/** The pool, whose server commits each transaction, and whose answer to the commit of one with a `marked` statement does not arrive. */
function answerlessPool(marked: string): Querier & Connectable {
    return {
        query: pool.query.bind(pool),
        connect: async () => {
            const client = await pool.connect();
            let found = false;
            return {
                query: async <R extends QueryResultRow>(config: string | QueryConfig, values?: unknown[]) => {
                    const statement = typeof config === "string" ? config : config.text;
                    const answer = await client.query<R>(config, values);
                    found ||= statement.includes(marked);
                    if (found && statement === "COMMIT") throw new Error("the connection is gone");
                    return answer;
                },
                release: () => client.release(),
            };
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
/** The index roots that the view gives as protected. */
const protectedRoots = new Set<string>();
/** The organization of a source. A source with no entry has an organization of its own, thus no test waits for another one. */
const organizations = new Map<string, string>();
/** The sources that each project attaches. */
const projects = new Map<string, readonly string[]>();

function indexRootPath(indexRootId: string): string {
    return join(root, "sources", indexRootId);
}

const resolveProjectView: ResolveProjectView = (session) => {
    const indexRootIds =
        session.scope.kind === "index_root" ? [session.scope.indexRootId].filter((id) => held.has(id)) : (projects.get(session.scope.projectId) ?? []);
    const view: ProjectView = {
        project: {
            indexRoots: indexRootIds.map((indexRootId) => ({
                indexRootId,
                name: indexRootId,
                root: { hostPath: indexRootPath(indexRootId) },
                protected: protectedRoots.has(indexRootId),
            })),
        },
        output: null,
        outputsProtected: false,
        siblings: [],
    };
    return Promise.resolve(view);
};

/** The last call-path entry of each run session that the authorizer gave and that a caller revoked, by index root. */
const authorized = new Map<string, string[]>();
const revoked = new Map<string, string[]>();

function note(sessions: Map<string, string[]>, { scope, provenance }: Pick<RunSession, "scope" | "provenance">): void {
    if (scope.kind !== "index_root") throw new Error("the session of a profile has the scope of an index root");
    sessions.set(scope.indexRootId, [...(sessions.get(scope.indexRootId) ?? []), provenance.callPath.at(-1) ?? ""]);
}

/** The sessions of an index root that nobody revoked. */
function openSessions(indexRootId: string): string[] {
    const closed = new Set(revoked.get(indexRootId));
    return (authorized.get(indexRootId) ?? []).filter((session) => !closed.has(session));
}

/** The keys that the host calls gone. */
const goneKeys = new Set<string>();

let sessionCount = 0;

/** The run authorizer of the background work of the embedder: the run session names that work, not a person. */
const runAuthorizer: RunAuthorizer = {
    authorize: ({ auth, scope, provenance, frame }) => {
        const callPath = [...provenance.callPath, `session-${sessionCount++}`];
        const org = scope.kind === "index_root" ? (organizations.get(scope.indexRootId) ?? scope.indexRootId) : "org-1";
        const runSession = { identity: { user: BACKGROUND_USER, org }, scope, provenance: { ...provenance, callPath }, runFrame: frame, auth };
        note(authorized, runSession);
        return okAsync({ runSession, mandateId: null });
    },
    revoke: (runSession) => {
        note(revoked, runSession);
        return okAsync(undefined);
    },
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
        ...QUIET_LOOK,
        findGoneKeys: (_scope, keys) => okAsync(keys.filter((key) => goneKeys.has(key))),
        logger: silentLogger,
        pool,
        workspaceFs: createWorkspaceFilesystem(diskReads({ ...PATH_KEYS, resolveProjectView, resolveWorkspaceRoot })),
        resolveWorkspaceRoot,
        resolveProjectView,
        model: "test-model",
        runAuthorizer,
        services: testCatalogServices(createInMemoryCatalog()),
        embedding,
        runLauncher: createDbosRunLauncher({ pool }),
        queue: { name: `${rig.schemaName}-profiles`, workerConcurrency: 4 },
    };
    triggerDeps = {
        logger: silentLogger,
        pool,
        runAuthorizer,
        runLauncher: shared.runLauncher,
        queue: shared.queue,
        resolveProjectView,
        workflow: sourceWorkflow,
    };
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

/** An analysis with one output, thus a folder with its id holds outputs. */
async function knownAnalysis(): Promise<string> {
    const analysisId = rig.nextWorkflowId("an-");
    const origin = {
        by: "step",
        runId: "r1",
        stepId: "de",
        stepTitle: "DE",
        role: "output",
        hash: "h",
        artifactType: "output",
        template: null,
        linkTarget: null,
    } as const;
    const output = { path: "runs/r1/de/output/t.csv", sizeBytes: 5, format: "csv", columns: null, kind: "file" as const, origin };
    (await upsertStepOutputs(pool, { kind: "analysis", analysisId, projectId: "p1" }, [output]))._unsafeUnwrap();
    return analysisId;
}

/** Leave a source with no file to describe: it holds only an output of a known analysis. */
async function leaveOnlyOutputs(indexRootId: string): Promise<void> {
    await rm(join(indexRootPath(indexRootId), "files"), { recursive: true });
    await stage(indexRootId, { [`out/${await knownAnalysis()}/t.csv`]: "a,b\n" });
}

/** Put files of a source on the disk of the host. */
async function stage(indexRootId: string, files: Record<string, string>): Promise<void> {
    for (const [path, content] of Object.entries(files)) {
        const target = join(indexRootPath(indexRootId), "files", path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
    }
}

function fastq(sample: string): string {
    return `@${sample}.1\nACGT\n+\nIIII\n`;
}

/** The set of the tree whose template holds `fragment`, as the body scans it. */
async function setOf(indexRootId: string, fragment: string, workspaceFs?: WorkspaceFilesystem): Promise<DetectedSet> {
    const session: AgentSession = {
        identity: { user: BACKGROUND_USER, org: "org-1" },
        scope: { kind: "index_root", indexRootId },
        provenance: { agentId: "test", callPath: ["test"] },
        auth: makeLocalAuth(),
    };
    const fs =
        workspaceFs ??
        createWorkspaceFilesystem(diskReads({ ...PATH_KEYS, resolveProjectView, resolveWorkspaceRoot: () => Promise.reject(new Error("no analysis")) }));
    const scan = await scanInputTree({ session, fs, root: `/project/${indexRootId}` });
    const menu = buildSetMenu(detectSets(scan.files));
    return presentFind(menu.sets, (set) => set.pathTemplate.includes(fragment), "the set of the fragment");
}

async function setIdOf(indexRootId: string, fragment: string): Promise<string> {
    return (await setOf(indexRootId, fragment)).id;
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
                {
                    target: { kind: "file", path: `/project/${indexRootId}/meta/samples.csv`, title: "Samples" },
                    description: "The samples.",
                    kind: "sample-sheet",
                },
            ],
            summary: "Raw reads of the samples.",
            varies: [{ name: "condition", seenIn: [{ kind: "column", path: `/project/${indexRootId}/meta/samples.csv`, column: "condition" }] }],
            organism: null,
        }),
    );
}

/** A gate that holds a call, for example the first model call of a profile, until the test opens it. */
function gate(): {
    readonly entered: Promise<void>;
    readonly open: () => void;
    readonly wait: () => Promise<void>;
    readonly step: (then: ScriptStep) => ScriptStep;
} {
    let enter: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const opened = new Promise<void>((resolve) => {
        release = resolve;
    });
    const wait = async (): Promise<void> => {
        enter();
        await opened;
    };
    return {
        entered,
        open: () => release(),
        wait,
        step: (then) => async (call) => {
            await wait();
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

/** How many tries the end of a profile gets while the database is away. */
const END_TRIES = 4;

/** A launcher whose database is away while `isAway` holds for the count of the tries and the time since the first one. */
function launcherAway(isAway: (tries: number, ms: number) => boolean): RunLauncher {
    const away = { type: "mutation_failed", op: "test.end", cause: Object.assign(new Error("away"), { code: "57P01", severity: "FATAL" }) } as const;
    let tries = 0;
    let firstAt: number | undefined;
    return {
        launchWith: (...args) => {
            tries += 1;
            firstAt ??= Date.now();
            return isAway(tries, Date.now() - firstAt) ? errAsync(away) : triggerDeps.runLauncher.launchWith(...args);
        },
    };
}

function presentCase(indexRootId: string): Case {
    const current = cases.get(indexRootId);
    if (current === undefined) throw new Error(`no case for ${indexRootId}`);
    return current;
}

async function rowOf(indexRootId: string): Promise<IndexRootProfile | undefined> {
    return (await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap()[0];
}

/** Trigger the profile of a source that asks no model, and give its row once the profile ended. */
async function profiled(indexRootId: string): Promise<IndexRootProfile> {
    expect(await trigger(indexRootId)).toBe("started");
    const row = await rowOf(indexRootId);
    if (row === undefined || row.workflowId === null) throw new Error(`no profile of ${indexRootId}`);
    return settled(indexRootId, row.workflowId);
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

type NoteRow = { target: string; key: string; name: string | null };

/** The notes of a source, with the name of a group and of a dimension. */
async function notesOf(indexRootId: string): Promise<NoteRow[]> {
    return (await profileWordsOf(pool, indexRootId)).map(({ target, key, name }) => ({ target, key, name }));
}

function groupNote(key: string): NoteWrite<ProfileNote> {
    return { note: { target: "group", key, name: key, pattern: "raw/{}", files: 1, note: null, header: null }, embedding: null, textDigest: null };
}

const attemptsSeen = new Set<string>();

/** The attempt of the source that a trigger started. A short attempt can end before this read, thus an ended one counts one time. */
async function startedWorkflowOf(indexRootId: string): Promise<string> {
    const row = await rowOf(indexRootId);
    if (row === undefined || row.workflowId === null || (row.status !== "running" && attemptsSeen.has(row.workflowId)))
        throw new Error(`no new profile of ${indexRootId}`);
    attemptsSeen.add(row.workflowId);
    return row.workflowId;
}

const READS = { "raw/s1.fastq": fastq("s1"), "raw/s2.fastq": fastq("s2"), "meta/samples.csv": "sample,condition\ns1,a\ns2,b\n" };

describe("the profile of a drive that only the host files give", () => {
    it("holds the items of its files, with no record that an embedder staged", async () => {
        const indexRootId = rig.nextWorkflowId("src-managed-");
        held.add(indexRootId);
        const table = `/project/${indexRootId}/meta/samples.csv`;
        const run = caseOf(indexRootId, [
            callTools(
                toolCall("s1", "submit_profile", {
                    notes: [{ target: { kind: "file", path: table, title: "Samples" }, description: "The samples.", kind: "sample-sheet" }],
                    summary: "One sample sheet.",
                    varies: [],
                    organism: null,
                }),
            ),
            reply([text("done")]),
        ]);
        const { host } = memoryHost({ "meta/samples.csv": READS["meta/samples.csv"] });
        const workspaceFs = createWorkspaceFilesystem({ files: host, resolveProjectView });
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs });

        expect(await trigger(indexRootId)).toBe("started");
        const row = await settled(indexRootId, await startedWorkflowOf(indexRootId));

        expect(row.result?.items.map((item) => [item.id, item.note?.kind])).toEqual([[table, "sample-sheet"]]);
        expect(run.calls.length).toBeGreaterThan(0);
    }, 30_000);
});

describe("a listing that takes longer than a trigger can wait", () => {
    it("starts the profile before the listing gives its first page, and the body writes the items after it", async () => {
        const indexRootId = rig.nextWorkflowId("src-slow-");
        held.add(indexRootId);
        caseOf(indexRootId, []);
        const { host } = memoryHost({});
        const listing = gate();
        const files: HostFiles = {
            ...host,
            list: (...args) => ResultAsync.fromSafePromise(listing.wait()).andThen(() => host.list(...args)),
        };
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs: createWorkspaceFilesystem({ files, resolveProjectView }) });

        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await startedWorkflowOf(indexRootId);
        await listing.entered;
        expect(await trigger(indexRootId)).toBe("requested");
        expect((await rowOf(indexRootId))?.status).toBe("running");
        listing.open();

        await settled(indexRootId, workflowId);
        expect(await nextSettled(indexRootId, workflowId)).toMatchObject({ status: "completed", result: null, requested: false });
    }, 30_000);

    it("fails the profile when the host gives no listing, and changes no item", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await startedWorkflowOf(indexRootId));
        const itemsOf = async (): Promise<unknown[]> =>
            (
                await pool.query<{ path: string; version: string }>("SELECT path, version FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path", [
                    indexRootId,
                ])
            ).rows;
        const before = await itemsOf();
        const { host } = memoryHost({});
        const files: HostFiles = { ...host, list: () => errAsync({ type: "read_failed", op: "hostFiles.list", cause: new Error("the host is down") }) };
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs: createWorkspaceFilesystem({ files, resolveProjectView }) });

        expect(await trigger(indexRootId)).toBe("started");
        const row = await settled(indexRootId, await startedWorkflowOf(indexRootId));

        expect(row).toMatchObject({ status: "failed", error: "This drive is not reachable: its files did not list. Its notes stay." });
        expect(before).toHaveLength(3);
        expect(await itemsOf()).toEqual(before);
    }, 30_000);
});

const reported = callTools(toolCall("r1", "report", { reason: "The files hold no data." }));

describe("the profile of a source", () => {
    it("completes over the staged files of the source, with member paths under /project/{indexRootId}/ and a run session of the source scope", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);

        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await startedWorkflowOf(indexRootId);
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
            runSession: { scope: { kind: "index_root", indexRootId }, identity: { user: BACKGROUND_USER, org: indexRootId } },
        });
    }, 30_000);

    it("The profile of a protected drive", async () => {
        const notesOf = async (indexRootId: string) => {
            caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
            expect(await trigger(indexRootId)).toBe("started");
            const row = await settled(indexRootId, await startedWorkflowOf(indexRootId));
            expect(row).toMatchObject({ status: "completed" });
            return profileWordsOf(rig.pool, indexRootId);
        };
        const open = await newSource(READS);
        const closed = await newSource(READS);
        protectedRoots.add(closed);

        const written = await notesOf(closed);

        expect(written.some((row) => row.title !== null && row.embedded)).toBe(true);
        expect(written).toEqual(await notesOf(open));
    }, 30_000);

    it("absorbs a new file of a known group with no profiler agent and no sandbox", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await settled(indexRootId, await startedWorkflowOf(indexRootId));
        const callsOfFirst = run.calls.length;

        await stage(indexRootId, { "raw/s9.fastq": fastq("s9") });
        expect(await trigger(indexRootId)).toBe("started");
        const second = await settled(indexRootId, await startedWorkflowOf(indexRootId));

        expect(second.status).toBe("completed");
        expect(second.workflowId).not.toBe(first.workflowId);
        expect(presentFind(second.result?.items ?? [], (item) => item.id === "group/reads").facts.members).toBe(3);
        expect(second.result?.overview?.summary).toBe(first.result?.overview?.summary);
        expect(run.calls).toHaveLength(callsOfFirst);
        expect(run.leases.bindings).toHaveLength(1);
    }, 30_000);

    /** Trigger the profile one time, and give its end with the count of the model calls and the embedded texts. */
    async function day(
        indexRootId: string,
        calls: readonly unknown[],
    ): Promise<{ readonly row: IndexRootProfile; readonly modelCalls: number; readonly embedded: string[] }> {
        const before = { calls: calls.length, texts: embeddedTexts.length };
        expect(await trigger(indexRootId)).toBe("started");
        const row = await settled(indexRootId, await startedWorkflowOf(indexRootId));
        return { row, modelCalls: calls.length - before.calls, embedded: embeddedTexts.slice(before.texts) };
    }

    async function endedHoursAgo(indexRootId: string, hours: number): Promise<void> {
        await pool.query("UPDATE cortex_index_root_profiles SET attempt_at = clock_timestamp() - make_interval(hours => $2) WHERE index_root_id = $1", [
            indexRootId,
            hours,
        ]);
        await pool.query("UPDATE cortex_listed_files SET changed_at = changed_at - make_interval(hours => $2) WHERE index_root_id = $1", [indexRootId, hours]);
    }

    /** Trigger the profile on two more days with no change, and give what the model and the embedding provider got. */
    async function twoQuietDays(indexRootId: string, calls: readonly unknown[]): Promise<{ readonly modelCalls: number; readonly embedded: string[] }> {
        const days = [await day(indexRootId, calls), await day(indexRootId, calls)];
        return { modelCalls: days.reduce((sum, { modelCalls }) => sum + modelCalls, 0), embedded: days.flatMap(({ embedded }) => embedded) };
    }

    it("Two days with no change: no model call and no embedding, and the result and the notes stay", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await settled(indexRootId, await startedWorkflowOf(indexRootId));
        const notes = await notesOf(indexRootId);
        expect(notes).toHaveLength(3);

        const { length: sandboxes } = run.leases.bindings;
        expect(await twoQuietDays(indexRootId, run.calls)).toEqual({ modelCalls: 0, embedded: [] });
        expect(run.leases.bindings).toHaveLength(sandboxes);

        const [row] = (await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap();
        expect(row).toMatchObject({ status: "completed", error: null, result: first.result });
        expect(await notesOf(indexRootId)).toEqual(notes);
    }, 30_000);

    it("A completed profile with no note: two days with no change make no model call", async () => {
        const indexRootId = await newSource(READS);
        const lost = callTools(
            toolCall("s1", "submit_profile", {
                notes: [{ target: { kind: "file", path: `/project/${indexRootId}/gone.csv`, title: "Gone" }, description: "Nothing.", kind: "other" }],
                summary: "Files that the agent cannot describe.",
                varies: [],
                organism: null,
            }),
        );
        const done = reply([text("done")]);
        const run = caseOf(indexRootId, [lost, done, done, ...Array.from({ length: 6 }, () => done)]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await settled(indexRootId, await startedWorkflowOf(indexRootId));
        expect(first.status).toBe("completed");
        expect(first.result?.items.map((item) => item.note)).toEqual([null]);

        const { length: sandboxes } = run.leases.bindings;
        expect(await twoQuietDays(indexRootId, run.calls)).toEqual({ modelCalls: 0, embedded: [] });
        expect(run.leases.bindings).toHaveLength(sandboxes);

        expect((await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap()[0]).toMatchObject({ status: "completed", result: first.result });
    }, 30_000);

    it("A drive that always fails: no model call on the 10 days after, and its facts are there", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [reported]);
        const failed = { status: "failed", error: "The profiler reported a problem: The files hold no data." };
        const first = await day(indexRootId, run.calls);
        expect(first).toMatchObject({ row: failed, modelCalls: 1 });
        const { length: sandboxes } = run.leases.bindings;

        for (let days = 1; days <= 10; days++) {
            await endedHoursAgo(indexRootId, 24 * days);
            expect(await day(indexRootId, run.calls)).toMatchObject({ row: failed, modelCalls: 0 });
        }
        expect(run.leases.bindings).toHaveLength(sandboxes);
        expect((await rowOf(indexRootId))?.result?.items.map(({ note }) => note)).toEqual([null, null]);
    }, 60_000);

    it("A changed file after a failure starts the model", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [reported, reported]);
        await day(indexRootId, run.calls);
        expect((await day(indexRootId, run.calls)).modelCalls).toBe(0);

        await stage(indexRootId, { "raw/s3.fastq": fastq("s3") });

        expect((await day(indexRootId, run.calls)).modelCalls).toBe(1);
    }, 30_000);

    const modelError = (statusCode: number): ScriptStep => ({
        fail: new APICallError({
            message: "refused",
            url: "https://model.test/v1/messages",
            requestBodyValues: {},
            statusCode,
            isRetryable: statusCode >= 500,
        }),
    });
    const listing = callTools(toolCall("l1", "list_files", { path: "/project" }));

    it.each<[name: string, script: ScriptStep[], paid: number, next: number]>([
        ["a refused credential", [modelError(401)], 1, 1],
        ["a refused credential after a finished model call", [listing, modelError(401)], 2, 1],
        ["a stop of the billing", [modelError(402)], 1, 1],
        ["an outage before the first answer", [modelError(529)], 1, 1],
        ["a stop of the billing after a finished model call", [listing, modelError(402)], 2, 1],
        ["an outage after a finished model call", [listing, modelError(529)], 2, 0],
        ["an outage after a reply with no tool call", [reply([text("I am done.")]), modelError(529)], 2, 0],
        ["a request that the model refuses", [modelError(400)], 1, 0],
    ])(
        "After %s, the next trigger asks the model unless the files or a paid call count",
        async (_name, script, paid, next) => {
            const indexRootId = await newSource(READS);
            const run = caseOf(indexRootId, [...script, reported]);
            // With no delay, an outage fails the profile and does not wait in place.
            cases.set(indexRootId, { ...presentCase(indexRootId), pauseRetryDelaysMs: [] });
            const first = await day(indexRootId, run.calls);
            expect(first).toMatchObject({ row: { status: "failed" }, modelCalls: paid });

            const second = await day(indexRootId, run.calls);

            expect(second).toMatchObject({ row: { status: "failed" }, modelCalls: next });
            if (next === 0) expect(second.row.error).toBe(first.row.error);
        },
        30_000,
    );

    it("A host that refuses the credential of a tool: the next trigger runs", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [callTools(toolCall("a1", "acquire_sandbox", { cpu: 2, memoryGb: 4 })), reported]);
        const grant = (): never => {
            throw new CredentialRefused("the host refuses the credential");
        };
        cases.set(indexRootId, { ...presentCase(indexRootId), leases: fakeLeases(leaseOverClient(makeFakeSandboxClient(), MACHINE, { held: false, grant })) });
        expect(await day(indexRootId, run.calls)).toMatchObject({ row: { status: "failed" }, modelCalls: 1 });

        expect((await day(indexRootId, run.calls)).modelCalls).toBe(1);
    }, 30_000);

    /** The key of each file, by its path in the source. */
    const keysIn = (indexRootId: string, files: Readonly<Record<string, string>>): Record<string, string> =>
        Object.fromEntries(Object.keys(files).map((path) => [path, pathKeyOf({ kind: "index_root", indexRootId }, path)]));
    /** The reads of a source from memory, thus a file that is back has the version that it had. A file with no entry in `keys` has no key. */
    const over = (files: Readonly<Record<string, string>>, keys: Readonly<Record<string, string>> = {}): WorkspaceFilesystem =>
        createWorkspaceFilesystem({ files: memoryHost(files, {}, keys).host, resolveProjectView });
    const { "meta/samples.csv": _sheet, ...WITHOUT_SHEET } = READS;

    async function dayOver(indexRootId: string, workspaceFs: WorkspaceFilesystem, calls: readonly unknown[]): ReturnType<typeof day> {
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs });
        return day(indexRootId, calls);
    }

    it("A file that goes, a profile that fails, and the file is back: its words are there, with no model call and no embedding", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")]), modelError(401)]);
        const whole = over(READS, keysIn(indexRootId, READS));
        await dayOver(indexRootId, whole, run.calls);
        const words = await profileWordsOf(pool, indexRootId);
        expect(words.map(({ key }) => key)).toEqual(["dimension/condition", "group/reads", "meta/samples.csv"]);

        const changed = { ...WITHOUT_SHEET, "notes/new.txt": "a new file" };
        expect((await dayOver(indexRootId, over(changed, keysIn(indexRootId, changed)), run.calls)).row.status).toBe("failed");
        expect((await notesOf(indexRootId)).map(({ key }) => key)).toEqual(["dimension/condition", "group/reads"]);

        expect(await dayOver(indexRootId, whole, run.calls)).toMatchObject({ row: { status: "completed" }, modelCalls: 0, embedded: [] });
        expect(await profileWordsOf(pool, indexRootId)).toEqual(words);
    }, 30_000);

    it("A file with no key that goes, a refresh, and the file is back: the next trigger gives it to the agent as new", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")]), reported]);
        await dayOver(indexRootId, over(READS), run.calls);
        const params = { identity: { user: BACKGROUND_USER, org: "org-1" }, auth: makeLocalAuth(), indexRootId };
        const refreshed = await refreshIndexRootFacts({ ...QUIET_LOOK, pool, workspaceFs: over(WITHOUT_SHEET), resolveProjectView, runAuthorizer }, params);
        expect(refreshed._unsafeUnwrap()).toMatchObject({ kind: "updated" });

        expect((await dayOver(indexRootId, over(READS), run.calls)).modelCalls).toBe(1);

        expect(JSON.stringify(run.calls.at(-1))).toContain(`- /project/${indexRootId}/meta/samples.csv`);
    }, 30_000);

    it.each<[name: string, failure: ScriptStep]>([
        ["counts", reported],
        ["does not count", modelError(401)],
    ])(
        "A file with no key is away while a failure that %s ends the profile: the next profile that works writes its words again",
        async (_name, failure) => {
            const indexRootId = await newSource(READS);
            const submit = submission(indexRootId, await setIdOf(indexRootId, "raw/"));
            const done = reply([text("done")]);
            const run = caseOf(indexRootId, [submit, done, failure, submit, done]);
            const wordsOfSheet = ({ result }: IndexRootProfile): unknown =>
                result?.items.find((item) => item.id === `/project/${indexRootId}/meta/samples.csv`)?.note?.description;
            expect(wordsOfSheet((await dayOver(indexRootId, over(READS), run.calls)).row)).toBe("The samples.");
            const away = await dayOver(indexRootId, over({ ...WITHOUT_SHEET, "notes/new.txt": "a new file" }), run.calls);
            expect(away.row.status).toBe("failed");

            const back = await dayOver(indexRootId, over(READS), run.calls);

            expect(back.row.status).toBe("completed");
            expect(back.modelCalls).toBeGreaterThan(0);
            expect(wordsOfSheet(back.row)).toBe("The samples.");
        },
        30_000,
    );

    it("A restart after the end of a quiet attempt of an earlier release, which recorded no saved facts: the attempt ends", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        await day(indexRootId, run.calls);
        const { row: quiet } = await day(indexRootId, run.calls);
        const workflowId = quiet.workflowId ?? "";
        const stepsOf = async (): Promise<unknown> => (await DBOS.listWorkflowSteps(workflowId))?.map(({ functionID, name }) => [functionID, name]);
        const recorded = await stepsOf();
        const { rowCount } = await rig.pool.query(
            `UPDATE dbos.operation_outputs SET output = (output::jsonb #- '{json,hasFacts}')::text
             WHERE workflow_uuid = $1 AND function_name = 'index-root-profile.items' AND output::jsonb #> '{json,hasFacts}' IS NOT NULL`,
            [workflowId],
        );
        expect(rowCount).toBe(1);
        // The crash comes after the record of the last step and before the end of the workflow.
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'CANCELLED', output = NULL WHERE workflow_uuid = $1", [workflowId]);

        await DBOS.resumeWorkflow(workflowId);

        await DBOS.retrieveWorkflow(workflowId).getResult();
        expect(await stepsOf()).toEqual(recorded);
        expect(await rowOf(indexRootId)).toEqual(quiet);
    }, 30_000);

    it.each([
        ["for two seconds: the profile completes with one work of the model", (_tries: number, ms: number) => ms < 2_000, "completed", 0],
        ["at each try: the profile fails, and the next trigger asks the model again", (tries: number) => tries <= END_TRIES, "failed", 1],
    ] as const)(
        "The database is away at the end of a profile %s",
        async (_name, isAway, status, worksAfter) => {
            const indexRootId = await newSource(READS);
            const script = async () => [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])];
            const run = caseOf(indexRootId, [...(await script()), ...(await script())]);
            cases.set(indexRootId, { ...presentCase(indexRootId), runLauncher: launcherAway(isAway) });

            expect(await withProductRetryGaps(() => profiled(indexRootId))).toMatchObject({ status });
            const calls = run.calls.length;
            expect(calls).toBeGreaterThan(0);

            expect(await profiled(indexRootId)).toMatchObject({ status: "completed", error: null });
            expect(run.calls.length > calls ? 1 : 0).toBe(worksAfter);
        },
        40_000,
    );

    it.each([
        ["that did not land: the profile completes with one work of the model", false],
        ["that landed: the profile stays completed", true],
    ] as const)(
        "No answer comes to the commit of the end of a profile %s",
        async (_name, landed) => {
            const indexRootId = await newSource(READS);
            const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
            const launcher = triggerDeps.runLauncher;
            let tries = 0;
            const runLauncher: RunLauncher = {
                launchWith: (...args) => {
                    tries += 1;
                    if (tries > 1) return launcher.launchWith(...args);
                    const lost = errAsync({ type: "mutation_failed", op: "test.end:commit", cause: new Error("Connection terminated unexpectedly") } as const);
                    return landed ? launcher.launchWith(...args).andThen(() => lost) : lost;
                },
            };
            cases.set(indexRootId, { ...presentCase(indexRootId), runLauncher });

            expect(await profiled(indexRootId)).toMatchObject({ status: "completed", error: null });
            const calls = run.calls.length;
            expect(await profiled(indexRootId)).toMatchObject({ status: "completed", error: null });
            expect(run.calls.length).toBe(calls);
        },
        40_000,
    );

    it("A restart after the database was away at the end of a profile: the next trigger asks the model again", async () => {
        const indexRootId = await newSource(READS);
        const script = async () => [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])];
        const run = caseOf(indexRootId, [...(await script()), ...(await script())]);
        cases.set(indexRootId, { ...presentCase(indexRootId), runLauncher: launcherAway((tries) => tries <= END_TRIES) });
        const { workflowId } = await profiled(indexRootId);
        // The crash comes after the record of the end that failed, and before the record of the failure.
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'CANCELLED', output = NULL, error = NULL WHERE workflow_uuid = $1", [workflowId]);
        const { rowCount } = await rig.pool.query(
            `DELETE FROM dbos.operation_outputs WHERE workflow_uuid = $1
               AND function_id > (SELECT min(function_id) FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = 'index-root-profile.settle')`,
            [workflowId],
        );
        expect(rowCount).toBeGreaterThan(0);
        await pool.query("UPDATE cortex_index_root_profiles SET status = 'running', completed_at = NULL WHERE index_root_id = $1", [indexRootId]);

        await DBOS.resumeWorkflow(workflowId ?? "");
        await DBOS.retrieveWorkflow(workflowId ?? "").getResult();

        expect(await rowOf(indexRootId)).toMatchObject({ status: "failed" });
        const calls = run.calls.length;
        expect(await profiled(indexRootId)).toMatchObject({ status: "completed", error: null });
        expect(run.calls.length).toBeGreaterThan(calls);
    }, 30_000);

    it("A restart continues a profile of an earlier release that stopped after the write of its notes: the same steps, and no model", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        const { row: completed } = await day(indexRootId, run.calls);
        const workflowId = completed.workflowId ?? "";
        const stepsOf = async (): Promise<unknown> => (await DBOS.listWorkflowSteps(workflowId))?.map(({ functionID, name }) => [functionID, name]);
        const recorded = await stepsOf();
        const words = await profileWordsOf(pool, indexRootId);
        const calls = run.calls.length;
        // The notes and the groups are there, the row still runs with no result, and no end is recorded.
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'CANCELLED', output = NULL WHERE workflow_uuid = $1", [workflowId]);
        const { rowCount } = await rig.pool.query(
            `DELETE FROM dbos.operation_outputs WHERE workflow_uuid = $1
               AND function_id >= (SELECT function_id FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = 'index-root-profile.settle')`,
            [workflowId],
        );
        expect(rowCount).toBeGreaterThan(0);
        await pool.query("UPDATE cortex_index_root_profiles SET status = 'running', result = NULL, completed_at = NULL WHERE index_root_id = $1", [
            indexRootId,
        ]);

        await DBOS.resumeWorkflow(workflowId);

        await DBOS.retrieveWorkflow(workflowId).getResult();
        expect(await stepsOf()).toEqual(recorded);
        expect(await rowOf(indexRootId)).toMatchObject({ status: "completed", result: { items: completed.result?.items } });
        expect(await profileWordsOf(pool, indexRootId)).toEqual(words);
        expect(run.calls).toHaveLength(calls);
    }, 30_000);

    it("A restart continues a profile of an earlier release that asks the model about files that its agent left out", async () => {
        const indexRootId = await newSource(READS);
        const lost = callTools(
            toolCall("s1", "submit_profile", {
                notes: [{ target: { kind: "file", path: `/project/${indexRootId}/gone.csv`, title: "Gone" }, description: "Nothing.", kind: "other" }],
                summary: "Files that the agent cannot describe.",
                varies: [],
                organism: null,
            }),
        );
        const done = reply([text("done")]);
        caseOf(indexRootId, [lost, done, done]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await startedWorkflowOf(indexRootId));
        await stage(indexRootId, { "raw/s1.fastq": fastq("s1 with a longer read") });
        const held = gate();
        caseOf(indexRootId, [held.step(reported), reported]);
        const ended = bodyEnd(indexRootId);
        const realPatch = DBOS.patch.bind(DBOS);
        const earlier = spyOn(DBOS, "patch").mockImplementation((name) => (name === "profile-facts-first" ? Promise.resolve(false) : realPatch(name)));
        const workflowId = await (async () => {
            expect(await trigger(indexRootId)).toBe("started");
            await held.entered;
            return startedWorkflowOf(indexRootId);
        })().finally(() => earlier.mockRestore());
        // The cancel is the crash.
        await DBOS.cancelWorkflow(workflowId);
        held.open();
        await ended;

        await DBOS.resumeWorkflow(workflowId);

        const row = await settled(indexRootId, workflowId);
        expect(row).toMatchObject({ status: "failed", error: "The profiler reported a problem: The files hold no data." });
    }, 30_000);

    /** A refresh that read the row, and that waits for its listing. `land` gives it the listing of `files` and waits for its end. */
    async function slowRefresh(indexRootId: string, files: Readonly<Record<string, string>>): Promise<{ readonly land: () => Promise<unknown> }> {
        const listed = gate();
        const { host } = memoryHost(files, {}, keysIn(indexRootId, files));
        const slow: HostFiles = { ...host, list: (...args) => ResultAsync.fromSafePromise(listed.wait()).andThen(() => host.list(...args)) };
        const params = { identity: { user: BACKGROUND_USER, org: "org-1" }, auth: makeLocalAuth(), indexRootId };
        const refreshed = refreshIndexRootFacts(
            { ...QUIET_LOOK, pool, workspaceFs: createWorkspaceFilesystem({ files: slow, resolveProjectView }), resolveProjectView, runAuthorizer },
            params,
        );
        await listed.entered;
        return {
            land: async () => {
                listed.open();
                return (await refreshed)._unsafeUnwrap();
            },
        };
    }

    it.each(["during the write of the notes", "after the end of the profile"] as const)(
        "An old listing of a refresh takes a described file off the list %s: the next trigger finds its words again with no embedding, and the day after is quiet",
        async (moment) => {
            const indexRootId = await newSource(READS);
            const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
            cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs: over(READS, keysIn(indexRootId, READS)) });
            (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
            const refresh = await slowRefresh(indexRootId, WITHOUT_SHEET);
            const embeddingHeld = moment === "during the write of the notes" ? holdNextEmbedding() : undefined;
            expect(await trigger(indexRootId)).toBe("started");
            const workflowId = await startedWorkflowOf(indexRootId);
            if (embeddingHeld !== undefined) {
                await embeddingHeld.entered;
                expect(await refresh.land()).toEqual({ kind: "running" });
                embeddingHeld.open();
            }
            expect(await settled(indexRootId, workflowId)).toMatchObject({ status: "completed" });
            if (embeddingHeld === undefined) expect(await refresh.land()).toEqual({ kind: "running" });
            expect((await notesOf(indexRootId)).map(({ key }) => key)).toEqual(["dimension/condition", "group/reads"]);

            const next = await day(indexRootId, run.calls);

            expect(next).toMatchObject({ row: { status: "completed" }, modelCalls: 0, embedded: [] });
            const rows = await profileWordsOf(pool, indexRootId);
            expect(rows.map(({ key, embedded }) => ({ key, embedded }))).toEqual(
                ["dimension/condition", "group/reads", "meta/samples.csv"].map((key) => ({ key, embedded: true })),
            );
            expect(await day(indexRootId, run.calls)).toMatchObject({ row: { status: "completed", result: next.row.result }, modelCalls: 0, embedded: [] });
        },
        30_000,
    );

    it("A restart continues a profile of the earlier release, whose listing holds no time: the profile ends", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        const submit = submission(indexRootId, await setIdOf(indexRootId, "raw/"));
        const done = reply([text("done")]);
        const run = caseOf(indexRootId, [held.step(submit), submit, done, done]);
        const ended = bodyEnd(indexRootId);
        expect(await trigger(indexRootId)).toBe("started");
        await held.entered;
        const workflowId = await startedWorkflowOf(indexRootId);
        // The cancel is the crash.
        await DBOS.cancelWorkflow(workflowId);
        held.open();
        await ended;
        const { rowCount } = await rig.pool.query(
            `UPDATE dbos.operation_outputs SET output = (output::jsonb #- '{json,listedAt}' #- '{json,rests}')::text
             WHERE workflow_uuid = $1 AND function_name = 'index-root-profile.items' AND output::jsonb #> '{json,listedAt}' IS NOT NULL`,
            [workflowId],
        );
        expect(rowCount).toBe(1);

        await DBOS.resumeWorkflow(workflowId);

        const row = await settled(indexRootId, workflowId);
        expect(row).toMatchObject({ status: "completed", error: null });
        expect(row.result?.items.length).toBeGreaterThan(0);
        const attempt = async (): Promise<unknown> =>
            (await pool.query("SELECT attempt_digest IS NOT NULL AS recorded FROM cortex_index_root_profiles WHERE index_root_id = $1", [indexRootId])).rows;
        expect(await attempt()).toEqual([{ recorded: false }]);

        expect((await day(indexRootId, run.calls)).row.status).toBe("completed");
        expect(await attempt()).toEqual([{ recorded: true }]);
    }, 30_000);

    it("A new output of a known analysis ends no rest of a drive", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        const first = await day(indexRootId, run.calls);
        const analysisId = rig.nextWorkflowId("an-");
        const origin = {
            by: "step",
            runId: "r1",
            stepId: "de",
            stepTitle: "DE",
            role: "output",
            hash: "h",
            artifactType: "output",
            template: null,
            linkTarget: null,
        } as const;
        const output = { path: "runs/r1/de/output/t.csv", sizeBytes: 5, format: "csv", columns: null, kind: "file" as const, origin };
        (await upsertStepOutputs(pool, { kind: "analysis", analysisId, projectId: "p1" }, [output]))._unsafeUnwrap();
        await stage(indexRootId, { [`out/${analysisId}/t.csv`]: "gene\nTP53\n", [`out/${analysisId}/cells/zarr.json`]: '{"zarr_format":3}' });

        const second = await day(indexRootId, run.calls);

        expect(second).toMatchObject({ row: { status: "completed", result: first.row.result }, modelCalls: 0, embedded: [] });
        const { rows } = await pool.query("SELECT path FROM cortex_listed_files WHERE index_root_id = $1 AND path LIKE 'out/%' ORDER BY path", [indexRootId]);
        expect(rows).toEqual([`out/${analysisId}/cells`, `out/${analysisId}/t.csv`].map((path) => ({ path })));
    }, 30_000);

    it("One refused embedding: the next attempt embeds only its text, with no model call, and the one after it embeds nothing", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        const vectors = async (): Promise<string[]> => (await profileWordsOf(pool, indexRootId)).filter(({ embedded }) => embedded).map(({ key }) => key);
        refusedText = "The samples.";
        const first = await day(indexRootId, run.calls).finally(() => {
            refusedText = undefined;
        });
        expect(first.row).toMatchObject({ status: "completed", error: null });
        expect(await vectors()).toEqual(["dimension/condition", "group/reads"]);
        const quiet = { row: { status: "completed", error: null, result: { items: first.row.result?.items } }, modelCalls: 0, embedded: [] };

        expect(await day(indexRootId, run.calls)).toMatchObject({ ...quiet, embedded: [expect.stringContaining("The samples.")] });

        expect(await vectors()).toEqual(["dimension/condition", "group/reads", "meta/samples.csv"]);
        await endedHoursAgo(indexRootId, 200);
        expect(await day(indexRootId, run.calls)).toMatchObject(quiet);
    }, 30_000);

    it("One file changes: only the texts that changed are embedded, and each note has its vector", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        await day(indexRootId, run.calls);

        await stage(indexRootId, { "meta/samples.csv": "sample,condition,batch\ns1,a,1\ns2,b,1\n" });
        const changed = await day(indexRootId, run.calls);

        expect(changed).toMatchObject({ row: { status: "completed" }, modelCalls: 0, embedded: [expect.stringContaining("batch")] });
        expect((await profileWordsOf(pool, indexRootId)).filter(({ embedded }) => !embedded)).toEqual([]);
    }, 30_000);

    it("asks no model about the outputs of a known analysis, and completes a drive that holds only them as empty", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await settled(indexRootId, await startedWorkflowOf(indexRootId));
        const callsOfFirst = run.calls.length;

        const analysisId = rig.nextWorkflowId("an-");
        const origin = {
            by: "step",
            runId: "r1",
            stepId: "de",
            stepTitle: "DE",
            role: "output",
            hash: "h",
            artifactType: "output",
            template: null,
            linkTarget: null,
        } as const;
        const outputs = Array.from({ length: 40 }, (_, i) => `runs/r1/de/output/t${i}.csv`);
        const written = outputs.map((path) => ({ path, sizeBytes: 5, format: "csv", columns: ["g", "p"], kind: "file" as const, origin }));
        (await upsertStepOutputs(pool, { kind: "analysis", analysisId, projectId: "p1" }, written))._unsafeUnwrap();
        const stored = Object.fromEntries(outputs.map((path) => [`out/${analysisId}/${path}`, "g,p\n1"]));
        await stage(indexRootId, stored);
        const copies = await Promise.all(
            outputs.map(async (path) => {
                const version = diskVersionOf(await lstat(join(indexRootPath(indexRootId), "files", "out", analysisId, path), { bigint: true }));
                return { path, version, sizeBytes: 5, fileKey: `${indexRootId}:out/${analysisId}/${path}` };
            }),
        );
        expect((await recordStoredFiles(pool, { analysisId, indexRootId, folder: `out/${analysisId}` }, copies))._unsafeUnwrap()).toBe(40);
        expect(await trigger(indexRootId)).toBe("started");
        const second = await settled(indexRootId, await startedWorkflowOf(indexRootId));

        expect(run.calls).toHaveLength(callsOfFirst);
        expect(second.status).toBe("completed");
        expect(second.result?.items.map((item) => item.id)).toEqual(first.result?.items.map((item) => item.id));
        expect(second.result?.partition.keptFiles).toBe(first.result?.partition.keptFiles);
        const { rows } = await pool.query("SELECT columns FROM cortex_listed_files WHERE index_root_id = $1 AND path LIKE 'out/%'", [indexRootId]);
        expect(rows).toEqual(outputs.map(() => ({ columns: ["g", "p"] })));

        const onlyOutputs = await newSource(stored);
        const none = caseOf(onlyOutputs, []);
        expect(await profiled(onlyOutputs)).toMatchObject({ status: "completed", result: null });
        expect(none.calls).toHaveLength(0);
        expect(none.leases.bindings).toHaveLength(0);
    }, 30_000);

    it("gives one more attempt to a trigger during a profile, and the attempt covers the new file", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);

        expect(await trigger(indexRootId)).toBe("started");
        const first = await startedWorkflowOf(indexRootId);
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
        // A cancel or a delete of the ended attempt with its children must not reach the next attempt.
        expect(status?.parentWorkflowID).toBeUndefined();
    }, 40_000);

    /** The paths of the items, each with the columns of its header and whether it has a description. */
    const factsOf = (row: IndexRootProfile | undefined): [path: string, columns: unknown, described: boolean][] =>
        (row?.result?.items ?? []).map(({ facts, note }) => [facts.pattern.split("/").slice(3).join("/"), facts.header?.fields.columns ?? null, note !== null]);

    it("The facts of a new drive are there while its model runs, for a reader and for a search, and they stay when it fails", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(reported)]);

        expect(await trigger(indexRootId)).toBe("started");
        await held.entered;

        const running = await rowOf(indexRootId);
        expect(running).toMatchObject({ status: "running", result: { overview: null } });
        expect(factsOf(running)).toEqual([
            ["raw/s<digits:1>.fastq", null, false],
            ["meta/samples.csv", "sample, condition", false],
        ]);
        const { rows } = await pool.query(
            "SELECT path, columns IS NOT NULL AS has_columns, group_key IS NOT NULL AS has_group FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path",
            [indexRootId],
        );
        expect(rows).toEqual([
            { path: "meta/samples.csv", has_columns: true, has_group: false },
            { path: "raw/s1.fastq", has_columns: false, has_group: true },
            { path: "raw/s2.fastq", has_columns: false, has_group: true },
        ]);

        held.open();
        const failed = await settled(indexRootId, running?.workflowId ?? "");
        expect(failed.status).toBe("failed");
        expect(failed.error).toContain("The files hold no data");
        expect(factsOf(failed)).toEqual(factsOf(running));
    }, 30_000);

    it("A renamed folder and a failed model: the next attempt gets the words of the lost group as a hint, and each other word stays", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        await trigger(indexRootId);
        await settled(indexRootId, (await rowOf(indexRootId))?.workflowId ?? "");
        const files = join(indexRootPath(indexRootId), "files");
        await rename(join(files, "raw"), join(files, "lanes"));
        caseOf(indexRootId, [reported]);
        await trigger(indexRootId);
        const failed = await settled(indexRootId, (await rowOf(indexRootId))?.workflowId ?? "");
        expect(failed).toMatchObject({ status: "failed", result: { overview: { summary: "Raw reads of the samples." } } });
        expect(failed.result?.items.flatMap(({ note }) => note?.description ?? [])).toEqual(["The samples."]);

        await stage(indexRootId, { "lanes/s3.fastq": fastq("s3") });
        const { calls } = caseOf(indexRootId, [reported]);
        await trigger(indexRootId);
        await settled(indexRootId, (await rowOf(indexRootId))?.workflowId ?? "");

        expect(JSON.stringify(calls[0])).toContain("Raw reads of one sample.");
    }, 40_000);

    it("writes the notes of the profile under the source, and a second profile replaces them", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await startedWorkflowOf(indexRootId));

        const first = await notesOf(indexRootId);
        expect(first).toEqual([
            { target: "dimension", key: "dimension/condition", name: "condition" },
            { target: "group", key: "group/reads", name: "reads" },
            { target: "item", key: "meta/samples.csv", name: null },
        ]);
        (await replaceProfileNotes(pool, indexRootId, [[groupNote("group/gone")]], { keepsOlder: true }))._unsafeUnwrap();

        await stage(indexRootId, { "raw/s9.fastq": fastq("s9") });
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await startedWorkflowOf(indexRootId));

        expect(await notesOf(indexRootId)).toEqual(first);
    }, 30_000);

    it("deletes the notes of the sources at their removal, and keeps the notes of another source", async () => {
        const indexRootId = await newSource(READS);
        const removedId = rig.nextWorkflowId("src-removed-");
        const otherId = rig.nextWorkflowId("src-other-");
        for (const id of [removedId, otherId]) {
            await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending')", [id]);
            (await replaceProfileNotes(pool, id, [[groupNote("group/g")]]))._unsafeUnwrap();
        }
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await startedWorkflowOf(indexRootId));
        expect(await notesOf(indexRootId)).not.toEqual([]);

        (await removeIndexRootProfiles({ pool, logger: silentLogger, runAuthorizer }, { indexRootIds: [indexRootId, removedId] }))._unsafeUnwrap();

        expect(await notesOf(indexRootId)).toEqual([]);
        expect(await notesOf(removedId)).toEqual([]);
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await notesOf(otherId)).toHaveLength(1);
    }, 30_000);

    it("writes no note for an attempt after a removal that did not see it deleted the row of the source", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await startedWorkflowOf(indexRootId);
        await held.entered;

        // The delete of a removal whose read of the rows came before the claim, thus it cancelled no workflow.
        (await deleteIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap();
        held.open();
        await DBOS.retrieveWorkflow(workflowId).getResult();

        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await notesOf(indexRootId)).toEqual([]);
        expect(await attemptsOf(indexRootId)).toHaveLength(1);
        expect(openSessions(indexRootId)).toEqual([]);
    }, 30_000);

    it("leaves no note of a source that a removal deletes while its profile writes the notes", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        const replace = holdNextEmbedding();
        const ended = bodyEnd(indexRootId);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await startedWorkflowOf(indexRootId);
        await replace.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger, runAuthorizer }, { indexRootIds: [indexRootId] }))._unsafeUnwrap();
        replace.open();
        await ended;

        expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe("CANCELLED");
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await notesOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("leaves no note without a profile row when a separate delete of the notes fails", async () => {
        const indexRootId = rig.nextWorkflowId("src-removal-fails-");
        await indexedSource(indexRootId);

        // A removal that sends a separate delete of the notes fails there, after it deleted the row of the profile.
        const removed = await removeIndexRootProfiles(
            {
                pool: watchedPool((statement) => {
                    if (statement.startsWith("DELETE FROM cortex_group_notes ")) throw new Error("the statement fails");
                }),
                logger: silentLogger,
                runAuthorizer,
            },
            { indexRootIds: [indexRootId] },
        );
        // Whether the removal fails or not, the notes must not outlive the profile row.
        removed.match(
            () => undefined,
            () => undefined,
        );

        const { rows } = await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM cortex_group_notes n WHERE n.index_root_id = $1 AND NOT EXISTS (SELECT FROM cortex_index_root_profiles p WHERE p.index_root_id = n.index_root_id)",
            [indexRootId],
        );
        expect(rows).toEqual([{ n: 0 }]);
    });

    it.each([
        ["is not there", false, "This drive is not reachable: its files did not list. Its notes stay."],
        ["shows no file", true, "This drive shows no file now, but it had files. Its notes stay, because a drive that is not mounted looks the same."],
    ])(
        "A drive whose folder %s: the profile says why, each note and item stays, and they serve again when the files are back",
        async (_what, isThere, error) => {
            const indexRootId = await newSource(READS);
            const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
            expect(await trigger(indexRootId)).toBe("started");
            const first = await settled(indexRootId, await startedWorkflowOf(indexRootId));
            const heldNow = async (): Promise<unknown> => [
                await notesOf(indexRootId),
                (await pool.query("SELECT path, group_key FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path", [indexRootId])).rows,
            ];
            const before = await heldNow();
            expect(await notesOf(indexRootId)).toHaveLength(3);
            const calls = run.calls.length;
            const files = join(indexRootPath(indexRootId), "files");

            await rm(files, { recursive: true });
            if (isThere) await mkdir(files);

            expect(await profiled(indexRootId)).toMatchObject({ status: "failed", error, result: first.result });
            expect(await heldNow()).toEqual(before);

            await stage(indexRootId, READS);
            expect((await profiled(indexRootId)).status).toBe("completed");
            expect(await heldNow()).toEqual(before);
            expect(run.calls).toHaveLength(calls);
        },
        30_000,
    );

    it("scenario: The last files of an index root are deleted for good", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await startedWorkflowOf(indexRootId));
        expect(await notesOf(indexRootId)).toHaveLength(3);
        const calls = run.calls.length;
        const files = join(indexRootPath(indexRootId), "files");
        await rm(files, { recursive: true });
        await mkdir(files);
        const { rows } = await pool.query<{ file_key: string }>("SELECT file_key FROM cortex_listed_files WHERE index_root_id = $1", [indexRootId]);
        for (const { file_key } of rows) goneKeys.add(file_key);

        expect(await profiled(indexRootId)).toMatchObject({ status: "completed", result: null });

        expect(await notesOf(indexRootId)).toEqual([]);
        for (const table of ["cortex_listed_files", "cortex_file_notes", "cortex_unlisted_keys"])
            expect((await pool.query(`SELECT FROM ${table} WHERE index_root_id = $1`, [indexRootId])).rowCount).toBe(0);
        expect(run.calls).toHaveLength(calls);
    }, 30_000);

    it("drops absent files from the listing and keeps their words by key", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await startedWorkflowOf(indexRootId));
        expect(await notesOf(indexRootId)).not.toEqual([]);

        await leaveOnlyOutputs(indexRootId);

        expect(await profiled(indexRootId)).toMatchObject({ status: "completed", result: null });
        expect(await notesOf(indexRootId)).toEqual([]);
        expect((await pool.query("SELECT path FROM cortex_listed_files WHERE index_root_id = $1 AND path !~ '^out/'", [indexRootId])).rows).toEqual([]);
        expect((await pool.query("SELECT words FROM cortex_file_notes WHERE index_root_id = $1", [indexRootId])).rows).toEqual([{ words: "The samples." }]);
    }, 30_000);

    it("cancels a profile that a removal meets, and leaves no row", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await startedWorkflowOf(indexRootId);
        await held.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger, runAuthorizer }, { indexRootIds: [indexRootId] }))._unsafeUnwrap();
        held.open();

        await expect(DBOS.retrieveWorkflow(workflowId).getResult()).rejects.toThrow("cancelled");
        await executionLeft(workflowId, 15_000);
        expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe("CANCELLED");
        expect(await rowOf(indexRootId)).toBeUndefined();
    }, 30_000);

    it("removes sources of which one profile runs: cancels that profile only, and leaves no row and no note of each", async () => {
        const runningId = await newSource(READS);
        const completedId = await newSource(READS);
        caseOf(completedId, [submission(completedId, await setIdOf(completedId, "raw/")), reply([text("done")])]);
        expect(await trigger(completedId)).toBe("started");
        const completedWorkflow = await startedWorkflowOf(completedId);
        await settled(completedId, completedWorkflow);
        const emptyId = await newSource({});
        caseOf(emptyId, []);
        await profiled(emptyId);
        const waiting = gate();
        caseOf(runningId, [waiting.step(submission(runningId, await setIdOf(runningId, "raw/"))), reply([text("done")])]);
        expect(await trigger(runningId)).toBe("started");
        const runningWorkflow = await startedWorkflowOf(runningId);
        await waiting.entered;

        (
            await removeIndexRootProfiles({ pool, logger: silentLogger, runAuthorizer }, { indexRootIds: [runningId, completedId, emptyId, runningId] })
        )._unsafeUnwrap();
        waiting.open();

        await expect(DBOS.retrieveWorkflow(runningWorkflow).getResult()).rejects.toThrow("cancelled");
        await executionLeft(runningWorkflow, 15_000);
        expect((await DBOS.getWorkflowStatus(completedWorkflow))?.status).toBe("SUCCESS");
        expect((await readIndexRootProfiles(pool, [runningId, completedId, emptyId]))._unsafeUnwrap()).toEqual([]);
        expect([...(await notesOf(runningId)), ...(await notesOf(completedId))]).toEqual([]);
    }, 30_000);

    it("removes the profiles of a set of sources with one delete when no profile runs, refuses more ids than the bound, and counts a repeated id once", async () => {
        const indexRootIds = Array.from({ length: INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS }, () => rig.nextWorkflowId("src-many-"));
        await pool.query({
            text: "INSERT INTO cortex_index_root_profiles (index_root_id, status) SELECT unnest($1::text[]), 'pending'",
            values: [indexRootIds],
        });
        for (const indexRootId of indexRootIds.slice(0, 3)) {
            (await replaceProfileNotes(pool, indexRootId, [[groupNote("group/g")]]))._unsafeUnwrap();
        }
        const statements: string[] = [];
        const deps = { pool: watchedPool((statement) => statements.push(statement.split(" ", 1)[0] ?? "")), logger: silentLogger, runAuthorizer };

        const refused = await removeIndexRootProfiles(deps, { indexRootIds: [...indexRootIds, "one-more"] });
        expect(refused._unsafeUnwrapErr()).toEqual({ kind: "invalid", reason: `a removal names more than ${INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS} index roots` });
        expect(statements).toEqual([]);
        expect((await readIndexRootProfiles(pool, indexRootIds))._unsafeUnwrap()).toHaveLength(INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS);

        (await removeIndexRootProfiles(deps, { indexRootIds: [...indexRootIds, ...indexRootIds.slice(0, 1)] }))._unsafeUnwrap();

        expect(statements).toEqual(["BEGIN", "SELECT", "WITH", "COMMIT"]);
        expect((await readIndexRootProfiles(pool, indexRootIds))._unsafeUnwrap()).toEqual([]);
        expect(await notesOf(presentAt(indexRootIds, 0, "the first source"))).toEqual([]);
    });

    it("reuses the profile of a source that a second project attaches, and starts none", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const profiled = await settled(indexRootId, await startedWorkflowOf(indexRootId));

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
        const workflowId = await startedWorkflowOf(indexRootId);

        const row = await settled(indexRootId, workflowId);

        expect(row.status).toBe("failed");
        expect(row.error).not.toBeNull();
        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_paused_work WHERE index_root_id = $1", [indexRootId]);
        expect(rows).toEqual([{ n: 0 }]);
    }, 30_000);
});

/** The trigger of one test, with parts of its own. */
function triggerWith(over: Partial<IndexRootProfileTriggerDeps>, indexRootId: string, priority?: number): ReturnType<typeof triggerIndexRootProfile> {
    return triggerIndexRootProfile({ ...triggerDeps, ...over }, { auth: makeLocalAuth(), indexRootId, priority });
}

type Attempt = { readonly id: string; readonly status: string; readonly priority: number; readonly startedAt: number | null };

async function attemptsOf(indexRootId: string): Promise<Attempt[]> {
    const { rows } = await pool.query<Attempt>(
        'SELECT workflow_uuid AS id, status, priority, started_at_epoch_ms::float8 AS "startedAt" FROM dbos.workflow_status WHERE starts_with(workflow_uuid, $1) ORDER BY created_at',
        [`indexrootprofile:${indexRootId}:`],
    );
    return rows;
}

/** A profile that waits in its first model call, and the end of that wait. */
async function heldProfile(
    over: Partial<IndexRootProfileTriggerDeps> = {},
    priority?: number,
): Promise<{ indexRootId: string; workflowId: string; open: () => void }> {
    const indexRootId = await newSource(READS);
    const held = gate();
    caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
    expect((await triggerWith(over, indexRootId, priority))._unsafeUnwrap()).toBe("started");
    await held.entered;
    return { indexRootId, workflowId: await startedWorkflowOf(indexRootId), open: held.open };
}

/** The process of the test still runs a dead body, and it holds the one place of its organization. The process of a real dead workflow is gone. */
function inAnotherPartition(indexRootId: string): void {
    organizations.set(indexRootId, `${indexRootId}-next`);
}

/** A queue of one test. */
function queueOf(workerConcurrency: number): LaunchQueue {
    return { name: rig.nextWorkflowId("queue-"), workerConcurrency };
}

describe("the start of a profile", () => {
    it("Eight triggers at one time: one starts, the others request, and one more attempt runs", async () => {
        const indexRootId = await newSource(READS);
        // The first attempt holds until each trigger returned, or a late trigger would request or start one more attempt.
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);

        const outcomes = await Promise.all(Array.from({ length: 8 }, () => trigger(indexRootId)));

        expect(outcomes.filter((outcome) => outcome === "started")).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome === "requested")).toHaveLength(7);
        const first = await startedWorkflowOf(indexRootId);
        held.open();
        await nextSettled(indexRootId, first);
        // The row settles inside the body, and DBOS writes the status of the workflow after the body.
        for (const { id } of await attemptsOf(indexRootId)) await DBOS.retrieveWorkflow(id).getResult();
        expect((await attemptsOf(indexRootId)).map((attempt) => attempt.status)).toEqual(["SUCCESS", "SUCCESS"]);
        await until("the revoke of each session", () => openSessions(indexRootId).length === 0);
    }, 30_000);

    it("A lower number goes first: a profile waits in the queue as running with no start time, and a next attempt keeps its priority", async () => {
        const queue = queueOf(1);
        const first = await heldProfile({ queue });
        const [late, soon] = [await newSource({}), await newSource({})];
        for (const id of [late, soon]) organizations.set(id, first.indexRootId);
        caseOf(late, []);
        caseOf(soon, []);
        expect((await triggerWith({ queue }, late, 5))._unsafeUnwrap()).toBe("started");
        expect((await triggerWith({ queue }, soon, 1))._unsafeUnwrap()).toBe("started");
        expect(await rowOf(soon)).toMatchObject({ status: "running", startedAt: null });
        expect((await triggerWith({ queue }, soon, 1))._unsafeUnwrap()).toBe("requested");

        first.open();
        const [lateAttempt] = await attemptsOf(late);
        const [soonAttempt] = await attemptsOf(soon);
        await settled(late, lateAttempt?.id ?? "");
        await nextSettled(soon, soonAttempt?.id ?? "");

        const attempts = await attemptsOf(soon);
        expect(attempts.map(({ priority }) => priority)).toEqual([1, 1]);
        expect(attempts[0]?.startedAt).toBeLessThan((await attemptsOf(late))[0]?.startedAt ?? 0);
    }, 40_000);

    it("A profile that waits in the queue of an earlier release runs, and its next attempt has the partition of its organization", async () => {
        const indexRootId = await newSource({});
        caseOf(indexRootId, []);
        const earlier = await DBOS.registerQueue(rig.nextWorkflowId("earlier-"), { globalConcurrency: 4 });
        const workflowId = indexRootProfileWorkflowId(indexRootId, "earlier");
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        await pool.query("UPDATE cortex_index_root_profiles SET status = 'running', workflow_id = $2, requested = true WHERE index_root_id = $1", [
            indexRootId,
            workflowId,
        ]);
        const { runSession } = (
            await runAuthorizer.authorize({
                auth: makeLocalAuth(),
                scope: { kind: "index_root", indexRootId },
                provenance: { agentId: "test", callPath: ["test"] },
                frame: { runId: "profile", stepId: "profile" },
            })
        )._unsafeUnwrap();
        await DBOS.startWorkflow(sourceWorkflow, { workflowID: workflowId, queueName: earlier.name })({ indexRootId, runSession });

        expect(await nextSettled(indexRootId, workflowId)).toMatchObject({ status: "completed" });

        const { rows } = await pool.query(
            "SELECT queue_name, queue_partition_key FROM dbos.workflow_status WHERE starts_with(workflow_uuid, $1) ORDER BY created_at",
            [`indexrootprofile:${indexRootId}:`],
        );
        expect(rows).toEqual([
            { queue_name: earlier.name, queue_partition_key: null },
            { queue_name: triggerDeps.queue.name, queue_partition_key: indexRootId },
        ]);
    }, 30_000);

    /** The launcher commits, and the answer of the commit does not arrive. */
    const losesTheAnswer = (): RunLauncher => ({
        launchWith: (workflow, opts, write) => triggerDeps.runLauncher.launchWith(workflow, opts, write).andThen(() => errAsync(COMMIT_UNANSWERED)),
    });

    it("The commit gives no answer: the trigger gives started and keeps the session", async () => {
        const indexRootId = await newSource({});
        caseOf(indexRootId, []);

        expect((await triggerWith({ runLauncher: losesTheAnswer() }, indexRootId))._unsafeUnwrap()).toBe("started");

        const [attempt] = await attemptsOf(indexRootId);
        expect(await settled(indexRootId, attempt?.id ?? "")).toMatchObject({ status: "completed" });
        expect(authorized.get(indexRootId)).toHaveLength(1);
    }, 30_000);

    it("waits for the transaction whose commit gave no answer, also when no row existed", async () => {
        const indexRootId = await newSource({});
        caseOf(indexRootId, []);
        const client = await pool.connect();
        const dbos = await dbosClientFor(pool, silentLogger);
        let committed = false;
        const slow: RunLauncher = {
            launchWith: (workflow, opts, write) =>
                ResultAsync.fromSafePromise(client.query("BEGIN"))
                    .andThen(() => write(client))
                    .andThen((input) => {
                        void (async () => {
                            await sleep(300);
                            const target = { workflowName: workflow.name, queueName: triggerDeps.queue.name, workflowID: opts.workflowId };
                            await dbos.enqueueInTransaction(client, target, input);
                            committed = true;
                            await client.query("COMMIT");
                            client.release();
                        })();
                        return errAsync(COMMIT_UNANSWERED);
                    }),
        };

        expect((await triggerWith({ runLauncher: slow }, indexRootId))._unsafeUnwrap()).toBe("started");
        expect(committed).toBe(true);
        expect(await attemptsOf(indexRootId)).toHaveLength(1);
    }, 30_000);

    it("revokes the session and gives store_failed when the start did not commit", async () => {
        const indexRootId = await newSource({});
        const never: RunLauncher = { launchWith: () => errAsync(COMMIT_UNANSWERED) };

        expect((await triggerWith({ runLauncher: never }, indexRootId))._unsafeUnwrapErr()).toEqual({ kind: "store_failed", cause: COMMIT_UNANSWERED });

        expect(await attemptsOf(indexRootId)).toEqual([]);
        expect(openSessions(indexRootId)).toEqual([]);
        expect(await rowOf(indexRootId)).toBeUndefined();
    });
});

describe("a profile whose workflow DBOS gave up", () => {
    it("reads as failed for a host and for an agent, and the next trigger runs a new profile and revokes the dead session", async () => {
        const dead = await heldProfile();
        const { indexRootId } = dead;
        await pool.query("UPDATE dbos.workflow_status SET status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' WHERE workflow_uuid = $1", [dead.workflowId]);

        const read = await rowOf(indexRootId);
        expect(read?.status).toBe("failed");
        expect(read?.error).not.toBeNull();
        expect(indexRootNeedsProfile(read)).toBe(true);

        await leaveOnlyOutputs(indexRootId);
        inAnotherPartition(indexRootId);
        expect(await trigger(indexRootId)).toBe("started");
        expect(revoked.get(indexRootId)).toEqual([presentAt(authorized.get(indexRootId) ?? [], 0)]);
        const next = await nextSettled(indexRootId, dead.workflowId);
        expect(next).toMatchObject({ status: "completed", result: null });

        // The process of the test still runs the dead body. Its end finds the row of the new profile, and writes nothing.
        dead.open();
        await until("the end of the dead body", () => (revoked.get(indexRootId) ?? []).length === 3);
        expect(await rowOf(indexRootId)).toEqual(next);
    }, 40_000);
});

describe("a listing that is not complete deletes no note", () => {
    const JUNK = ".DS_Store";
    const STUDY: Readonly<Record<string, string | Uint8Array>> = {
        ...Object.fromEntries(["s1", "s2", "s3", "s4"].map((sample) => [`raw/${sample}.fastq`, fastq(sample)])),
        "tables/counts.tsv": "gene\tcount\nTP53\t7\n",
        "tables/design.tsv": "sample\tbatch\ns1\t1\n",
        "meta/samples.csv": READS["meta/samples.csv"],
        "notes/left.txt": "nothing to see",
        // A compressed table whose name does not say so.
        "visits/all.csv": gzipSync("visit,day\nbaseline,1\nweek4,28\n"),
        "cells/zarr.json": '{"zarr_format":3}',
        "cells/c/0": "x",
        "cells/c/1": "x",
        "cells/counts/c/0": "x",
        "cells/counts/zarr.json": '{"zarr_format":3}',
        [JUNK]: "x",
    };

    /** A host over `files` that knows a file by its path. */
    const overHost = (files: HostFiles): WorkspaceFilesystem =>
        createWorkspaceFilesystem({
            files: {
                ...files,
                list: (session, query) =>
                    files
                        .list(session, query)
                        .map((page) =>
                            page.kind === "ok" ? { ...page, files: page.files.map((file) => ({ ...file, fileKey: pathKeyOf(query.root, file.path) })) } : page,
                        ),
                fileKeysOf: (_session, root, paths) =>
                    okAsync({ kind: "ok", files: paths.map((path) => ({ status: "key", fileKey: pathKeyOf(root, path) }) as const) }),
            },
            resolveProjectView,
        });

    /**
     * A source whose host gives `STUDY`, described by a model: two groups that share a slug, each by the values of a slot, a
     * group of paths, a file, a dataset, a variation of a column, and a variation of a file name. The agent left one file out.
     */
    async function describedSource() {
        const indexRootId = rig.nextWorkflowId("src-cut-");
        held.add(indexRootId);
        const workspaceFs = overHost(memoryHost(STUDY).host);
        const { id: setId, slots } = await setOf(indexRootId, "raw/", workspaceFs);
        const slotId = presentFirst(slots, "the slot of the reads").id;
        const at = (path: string): string => `/project/${indexRootId}/${path}`;
        const submit = callTools(
            toolCall("s1", "submit_profile", {
                notes: [
                    {
                        target: { kind: "group", name: "Raw reads", members: [{ kind: "slot", setId, slotId, values: ["1", "2"] }] },
                        description: "Reads of the cases.",
                        kind: "reads",
                    },
                    {
                        target: { kind: "group", name: "raw-reads", members: [{ kind: "slot", setId, slotId, values: ["3", "4"] }] },
                        description: "Reads of the controls.",
                        kind: "reads",
                    },
                    {
                        target: { kind: "group", name: "tables", members: [{ kind: "paths", paths: [at("tables/counts.tsv"), at("tables/design.tsv")] }] },
                        description: "The tables of the counts.",
                        kind: "result-table",
                    },
                    { target: { kind: "file", path: at("meta/samples.csv"), title: "Sample sheet" }, description: "The samples.", kind: "sample-sheet" },
                    { target: { kind: "dataset", path: at("cells"), title: "Cells" }, description: "The cells.", kind: "single-cell" },
                ],
                summary: "Raw reads of the samples.",
                varies: [
                    { name: "condition", seenIn: [{ kind: "column", path: at("meta/samples.csv"), column: "condition" }] },
                    { name: "sample", seenIn: [{ kind: "name", setId, slotId }] },
                    { name: "visit", seenIn: [{ kind: "column", path: at("visits/all.csv"), column: "visit" }] },
                ],
                organism: null,
            }),
        );
        // The submission leaves a file out, thus no call accepts it, and the last one of the salvage is the profile.
        const run = caseOf(indexRootId, [submit, reply([text("done")]), submit, reply([text("done")])]);
        const { result } = await profileOver(indexRootId, workspaceFs);
        const callsOfFirst = run.calls.length;

        const heldNow = async (): Promise<unknown> => {
            const row = await rowOf(indexRootId);
            const items = await pool.query(
                `SELECT path, group_key, shape, members, size_bytes, format, columns, version FROM cortex_listed_files
                 WHERE index_root_id = $1 AND path !~ '^(out|old)/' ORDER BY path`,
                [indexRootId],
            );
            const groups = await pool.query(
                "SELECT target, key, kind, pattern, files, header_path, header_columns, seen_in FROM cortex_group_notes WHERE index_root_id = $1 ORDER BY key",
                [indexRootId],
            );
            const words = await profileWordsOf(pool, indexRootId);
            const search = (
                await searchFiles(pool, {
                    vector: null,
                    words: searchWordsOf("samples")._unsafeUnwrap(),
                    phrase: needleOf("samples"),
                    reach: { ownAnalysisId: null, analysisIds: [], indexRootIds: [indexRootId], outputs: [], namesOnly: { analysisIds: [], indexRootIds: [] } },
                    limit: 5,
                })
            )
                ._unsafeUnwrap()
                .hits.map(({ entry, words }) => [entry, words]);
            return { items: items.rows, groups: groups.rows, words, search, profile: row?.result?.items, overview: row?.result?.overview };
        };
        const before = await heldNow();
        expect(result?.items.map((item) => item.id).sort()).toEqual(
            ["group/raw-reads", "group/raw-reads-2", "group/tables", at("meta/samples.csv"), `dataset/${at("cells")}`, "unclassified"].sort(),
        );
        expect(before).toMatchObject({ search: [["meta/samples.csv", "The samples."]] });
        expect(result?.overview?.varies.map(({ name }) => name)).toEqual(["condition", "sample", "visit"]);
        expect(JSON.stringify(result?.overview?.varies.at(-1))).toContain('"sample":["baseline","week4"]');
        return { indexRootId, before, heldNow, modelCalls: () => run.calls.length - callsOfFirst };
    }

    /** A host whose listing stops at its ceiling after the files `reached` of the study and the outputs of a known analysis. */
    async function cutAfter(reached: readonly string[]): Promise<WorkspaceFilesystem> {
        const part = (isReached: boolean) => Object.fromEntries(Object.entries(STUDY).filter(([path]) => reached.includes(path) === isReached));
        return overHost(endlessHost(part(true), `out/${await knownAnalysis()}/cells`, part(false)));
    }

    const refresh = (indexRootId: string, workspaceFs: WorkspaceFilesystem): ReturnType<typeof refreshIndexRootFacts> => {
        const params = { identity: { user: BACKGROUND_USER, org: "org-1" }, auth: makeLocalAuth(), indexRootId };
        return refreshIndexRootFacts({ ...QUIET_LOOK, pool, workspaceFs, resolveProjectView, runAuthorizer }, params);
    };

    async function profileOver(indexRootId: string, workspaceFs: WorkspaceFilesystem): Promise<IndexRootProfile> {
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs });
        expect(await trigger(indexRootId)).toBe("started");
        return settled(indexRootId, await startedWorkflowOf(indexRootId));
    }

    it.each<[name: string, reached: string[]]>([
        ["only the outputs of a known analysis", []],
        ["only a file that the scan puts aside", [JUNK]],
        ["the first part of a group of a slot", ["raw/s1.fastq"]],
        ["the second of two groups that share a slug", ["raw/s3.fastq", "raw/s4.fastq"]],
        ["the first part of a group of paths", ["tables/counts.tsv"]],
        ["a file that the agent described, and not the one that it left out", ["meta/samples.csv"]],
        ["the chunks of a store and not its metadata", ["cells/c/0", "cells/c/1"]],
        ["the metadata of a store and not its chunks", ["cells/zarr.json"]],
        ["a subfolder of a store that has its own metadata", ["cells/c/0", "cells/counts/c/0", "cells/counts/zarr.json"]],
    ])(
        "a listing that stops at its ceiling after %s: a refresh and a profile change nothing, with no model call",
        async (_name, reached) => {
            const { indexRootId, before, heldNow, modelCalls } = await describedSource();
            const workspaceFs = await cutAfter(reached);

            expect((await refresh(indexRootId, workspaceFs))._unsafeUnwrap()).toEqual({ kind: "updated", undescribed: 0 });
            expect(await heldNow()).toEqual(before);

            expect(await profileOver(indexRootId, workspaceFs)).toMatchObject({ status: "completed", error: null });
            expect(await heldNow()).toEqual(before);
            expect(modelCalls()).toBe(0);
        },
        60_000,
    );

    it("A drive that failed asks no model again, also when each listing stops at another place, and after a refresh between them", async () => {
        const indexRootId = rig.nextWorkflowId("src-cut-");
        held.add(indexRootId);
        const run = caseOf(
            indexRootId,
            Array.from({ length: 4 }, () => reported),
        );
        const failed = { status: "failed", error: "The profiler reported a problem: The files hold no data." };
        expect(await profileOver(indexRootId, overHost(memoryHost(STUDY).host))).toMatchObject(failed);
        expect(run.calls).toHaveLength(1);

        expect(await profileOver(indexRootId, await cutAfter(["raw/s1.fastq", "cells/c/0"]))).toMatchObject(failed);
        expect((await refresh(indexRootId, await cutAfter(["tables/counts.tsv"])))._unsafeUnwrap()).toMatchObject({ kind: "updated" });
        expect(await profileOver(indexRootId, await cutAfter(["meta/samples.csv", "cells/zarr.json"]))).toMatchObject(failed);
        expect(await profileOver(indexRootId, overHost(memoryHost(STUDY).host))).toMatchObject(failed);

        expect(run.calls).toHaveLength(1);
    }, 60_000);

    const notesNow = (indexRootId: string) => profileWordsOf(pool, indexRootId);

    it("A cut listing with only outputs, after the items of the described files went: the notes and the result stay", async () => {
        const { indexRootId, modelCalls } = await describedSource();
        await pool.query("DELETE FROM cortex_listed_files WHERE index_root_id = $1", [indexRootId]);
        const [notes, result] = [await notesNow(indexRootId), (await rowOf(indexRootId))?.result];
        expect(notes.length).toBeGreaterThan(0);
        const workspaceFs = await cutAfter([]);

        expect((await refresh(indexRootId, workspaceFs))._unsafeUnwrap()).toEqual({ kind: "empty" });
        expect(await notesNow(indexRootId)).toEqual(notes);
        expect((await rowOf(indexRootId))?.result).toEqual(result);

        expect(await profileOver(indexRootId, workspaceFs)).toMatchObject({ status: "completed", error: null, result });
        expect(await notesNow(indexRootId)).toEqual(notes);
        expect(modelCalls()).toBe(0);
    }, 60_000);

    it("A recovery lists again, and the new listing stops at its ceiling: each older note stays", async () => {
        const { indexRootId } = await describedSource();
        const notes = await notesNow(indexRootId);
        const store = { "meta/samples.csv": READS["meta/samples.csv"], "meta/zarr.json": '{"zarr_format":3}' };
        const submit = callTools(
            toolCall("s1", "submit_profile", {
                notes: [{ target: { kind: "dataset", path: `/project/${indexRootId}/meta`, title: "Meta" }, description: "The new store.", kind: "other" }],
                summary: "A store.",
                varies: [],
                organism: null,
            }),
        );
        const { "meta/samples.csv": _sheet, ...rest } = STUDY;
        const held = gate();
        const done = reply([text("done")]);
        caseOf(indexRootId, [held.step(submit), submit, done, submit, done, done]);
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs: overHost(memoryHost({ ...STUDY, ...store }).host) });
        const ended = bodyEnd(indexRootId);
        expect(await trigger(indexRootId)).toBe("started");
        await held.entered;
        const workflowId = await startedWorkflowOf(indexRootId);
        // The cancel is the crash.
        await DBOS.cancelWorkflow(workflowId);
        held.open();
        await ended;
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs: overHost(endlessHost(store, "late", rest)) });

        await DBOS.resumeWorkflow(workflowId);

        expect(await settled(indexRootId, workflowId)).toMatchObject({ status: "completed", error: null });
        const after = await notesNow(indexRootId);
        for (const note of notes.filter(({ key }) => key !== "meta/samples.csv")) expect(after).toContainEqual(note);
        expect(after.length).toBeGreaterThan(notes.length - 1);
    }, 60_000);

    it("A cut listing whose new dataset holds a described file: the agent runs again, and each older note stays", async () => {
        const { indexRootId } = await describedSource();
        const notes = await notesNow(indexRootId);
        const store = { "meta/samples.csv": READS["meta/samples.csv"], "meta/zarr.json": '{"zarr_format":3}' };
        const submit = callTools(
            toolCall("s1", "submit_profile", {
                notes: [{ target: { kind: "dataset", path: `/project/${indexRootId}/meta`, title: "Meta" }, description: "The new store.", kind: "other" }],
                summary: "A store.",
                varies: [],
                organism: null,
            }),
        );
        const { "meta/samples.csv": _sheet, ...rest } = STUDY;
        const run = caseOf(indexRootId, [submit, reply([text("done")]), submit, reply([text("done")])]);

        expect(await profileOver(indexRootId, overHost(endlessHost(store, "late", rest)))).toMatchObject({ status: "completed", error: null });

        expect(run.calls.length).toBeGreaterThan(0);
        const after = await notesNow(indexRootId);
        for (const note of notes) expect(after).toContainEqual(note);
        expect(after.length).toBeGreaterThan(notes.length);
    }, 60_000);

    it("The metadata of a dataset does not read: its item, its note, and its members stay", async () => {
        const { indexRootId, before, heldNow, modelCalls } = await describedSource();
        const { host } = memoryHost(STUDY);
        const failed = { kind: "failed", error: { type: "read_failed", op: "hostFiles.read", cause: new Error("the host is down") } } as const;
        const workspaceFs = overHost({
            ...host,
            read: (session, hostRoot, ranges) =>
                host
                    .read(session, hostRoot, ranges)
                    .map((outcomes) => outcomes.map((outcome, index) => (ranges[index]?.file.path === "cells/zarr.json" ? failed : outcome))),
        });

        expect((await refresh(indexRootId, workspaceFs))._unsafeUnwrap()).toEqual({ kind: "updated", undescribed: 0 });
        expect(await heldNow()).toEqual(before);

        expect((await profileOver(indexRootId, workspaceFs)).status).toBe("completed");
        expect(await heldNow()).toEqual(before);
        expect(modelCalls()).toBe(0);
    }, 60_000);

    it("A drive that is too large to refresh: the failure names the cause, no model runs, and the search finds the old notes", async () => {
        const { indexRootId, before, heldNow, modelCalls } = await describedSource();
        await pool.query(
            `INSERT INTO cortex_listed_files (index_root_id, path, shape, size_bytes, version, modified_at)
             SELECT $1, 'old/' || n || '.csv', 'file', 1, '1', now() FROM generate_series(1, $2::int) AS n`,
            [indexRootId, MAX_SCANNED_FILES + 1],
        );
        const workspaceFs = await cutAfter(["meta/samples.csv"]);

        expect((await refresh(indexRootId, workspaceFs))._unsafeUnwrapErr()).toEqual({ kind: "too_large" });
        expect(await heldNow()).toEqual(before);

        expect(await profileOver(indexRootId, workspaceFs)).toMatchObject({
            status: "failed",
            error: "This drive is too large to refresh: more than 100,000 of its known files are past the part that one listing reaches.",
        });
        expect(await heldNow()).toEqual(before);
        expect(modelCalls()).toBe(0);
    }, 60_000);

    it.each<[name: string, second: HostFiles["list"]]>([
        ["is refused", () => okAsync({ kind: "refused" })],
        ["fails", () => errAsync({ type: "read_failed", op: "hostFiles.list", cause: new Error("the host is down") })],
    ])(
        "a listing whose second page %s: a refresh and a profile fail, and change nothing",
        async (_name, second) => {
            const { indexRootId, before, heldNow, modelCalls } = await describedSource();
            // The read access joins the short pages of a host, thus the first page of the scan ends only when it is full.
            const { host } = memoryHost(Object.fromEntries(Array.from({ length: MAX_LIST_PAGE }, (_, i) => [`raw/s${i + 1}.fastq`, fastq("s")])));
            const workspaceFs = overHost({
                ...host,
                list: (session, query) => {
                    if (!query.recursive) return host.list(session, query);
                    if (query.cursor !== null) return second(session, query);
                    return host.list(session, query).map((page) => (page.kind === "ok" ? { ...page, nextCursor: "1" } : page));
                },
            });

            expect((await refresh(indexRootId, workspaceFs))._unsafeUnwrapErr()).toMatchObject({ kind: "scan_failed" });
            expect(await heldNow()).toEqual(before);

            expect(await profileOver(indexRootId, workspaceFs)).toMatchObject({
                status: "failed",
                error: "This drive is not reachable: its files did not list. Its notes stay.",
            });
            expect(await heldNow()).toEqual(before);
            expect(modelCalls()).toBe(0);
        },
        30_000,
    );
});

describe("the words about one file hang on its key", () => {
    const SHEET = "sample,condition\ns1,tumor\ns2,normal\n";
    const READS_OF = (folder: string): Record<string, string> => ({ [`${folder}/s1.fastq`]: fastq("s1"), [`${folder}/s2.fastq`]: fastq("s2") });

    /** A host over `files`, whose key of each file is `keyOf` its path. */
    const drive = (files: Readonly<Record<string, string>>, keyOf: Readonly<Record<string, string>>): WorkspaceFilesystem =>
        createWorkspaceFilesystem({
            files: memoryHost(files, {}, keyOf).host,
            resolveProjectView,
        });

    async function profileOver(indexRootId: string, workspaceFs: WorkspaceFilesystem): Promise<IndexRootProfile> {
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs });
        expect(await trigger(indexRootId)).toBe("started");
        return settled(indexRootId, await startedWorkflowOf(indexRootId));
    }

    async function describedDrive() {
        const indexRootId = rig.nextWorkflowId("src-key-");
        const sheetKey = `sheet-${indexRootId}`;
        held.add(indexRootId);
        const workspaceFs = drive({ ...READS_OF("raw"), "meta/samples.csv": SHEET }, { "meta/samples.csv": sheetKey });
        const run = caseOf(indexRootId, [submission(indexRootId, (await setOf(indexRootId, "raw/", workspaceFs)).id), reply([text("done")])]);
        expect((await profileOver(indexRootId, workspaceFs)).status).toBe("completed");
        const { length: callsOfFirst } = run.calls;
        const { length: machinesOfFirst } = run.leases.bindings;
        return { indexRootId, sheetKey, modelCalls: () => run.calls.length - callsOfFirst, sandboxes: () => run.leases.bindings.length - machinesOfFirst };
    }

    async function wordsOn(indexRootId: string, word: string): Promise<Record<string, string>> {
        const { hits } = (
            await searchFiles(pool, {
                vector: null,
                words: searchWordsOf(word)._unsafeUnwrap(),
                phrase: needleOf(word),
                reach: { ownAnalysisId: null, analysisIds: [], indexRootIds: [indexRootId], outputs: [], namesOnly: { analysisIds: [], indexRootIds: [] } },
                limit: 10,
            })
        )._unsafeUnwrap();
        return Object.fromEntries(hits.map(({ entry, words }) => [entry, words]));
    }

    it("One described file gets a new name: the profile starts no sandbox and asks no model", async () => {
        const { indexRootId, sheetKey, modelCalls, sandboxes } = await describedDrive();

        const row = await profileOver(indexRootId, drive({ ...READS_OF("raw"), "meta/design.csv": SHEET }, { "meta/design.csv": sheetKey }));

        expect(row).toMatchObject({ status: "completed", error: null });
        expect({ modelCalls: modelCalls(), sandboxes: sandboxes() }).toEqual({ modelCalls: 0, sandboxes: 0 });
        expect(await wordsOn(indexRootId, "samples")).toEqual({ "meta/design.csv": "The samples." });
        expect(row.result?.overview?.varies).toMatchObject([
            { name: "condition", seenIn: [{ kind: "column", path: `/project/${indexRootId}/meta/design.csv`, column: "condition" }] },
        ]);
    }, 30_000);

    it("One described file goes away: the profile starts no sandbox and asks no model", async () => {
        const { indexRootId, modelCalls, sandboxes } = await describedDrive();

        const row = await profileOver(indexRootId, drive(READS_OF("raw"), {}));

        expect(row).toMatchObject({ status: "completed", error: null });
        expect({ modelCalls: modelCalls(), sandboxes: sandboxes() }).toEqual({ modelCalls: 0, sandboxes: 0 });
        expect(row.result?.items.map(({ id }) => id)).toEqual(["group/reads"]);
        expect(await wordsOn(indexRootId, "samples")).toEqual({});
    }, 30_000);

    it("A file gets its key from the profile: a search finds its words directly after the profile", async () => {
        const indexRootId = rig.nextWorkflowId("src-made-");
        held.add(indexRootId);
        const { host } = memoryHost({ ...READS_OF("raw"), "meta/samples.csv": SHEET });
        const made = new Set<string>();
        const keyOf = (path: string): string => `made-${indexRootId}-${path}`;
        const workspaceFs = createWorkspaceFilesystem({
            files: {
                ...host,
                list: (session, query) =>
                    host
                        .list(session, query)
                        .map((page) =>
                            page.kind === "ok"
                                ? { ...page, files: page.files.map((file) => ({ ...file, fileKey: made.has(file.path) ? keyOf(file.path) : null })) }
                                : page,
                        ),
                fileKeysOf: (_session, _root, paths, { make }) => {
                    if (make) for (const path of paths) made.add(path);
                    return okAsync({
                        kind: "ok",
                        files: paths.map((path) => (made.has(path) ? ({ status: "key", fileKey: keyOf(path) } as const) : ({ status: "none" } as const))),
                    });
                },
            },
            resolveProjectView,
        });
        caseOf(indexRootId, [submission(indexRootId, (await setOf(indexRootId, "raw/", workspaceFs)).id), reply([text("done")])]);

        expect((await profileOver(indexRootId, workspaceFs)).status).toBe("completed");

        expect([...made]).toEqual(["meta/samples.csv"]);
        expect(await wordsOn(indexRootId, "samples")).toEqual({ "meta/samples.csv": "The samples." });
    }, 30_000);

    for (const keys of ["a key for each file", "no key"] as const) {
        it(`The planner gets the words of the profile, from a host that gives ${keys}`, async () => {
            const indexRootId = rig.nextWorkflowId("src-plan-");
            held.add(indexRootId);
            const files = { ...READS_OF("raw"), "meta/samples.csv": SHEET };
            const keyOf = keys === "no key" ? {} : Object.fromEntries(Object.keys(files).map((path) => [path, `${indexRootId}-${path}`]));
            const workspaceFs = drive(files, keyOf);
            caseOf(indexRootId, [submission(indexRootId, (await setOf(indexRootId, "raw/", workspaceFs)).id), reply([text("done")])]);
            expect((await profileOver(indexRootId, workspaceFs)).status).toBe("completed");

            const rows = (await readBoundedIndexRootProfiles(pool, [indexRootId], 4, [{ indexRootId, protected: false }]))._unsafeUnwrap();
            const read = buildIndexRootProfilesOrientation(rows.map((row) => ({ ...row, name: "Skin" })));

            for (const words of ["Raw reads of the samples.", "Raw reads of one sample.", "The samples."]) expect(read).toContain(words);
        }, 30_000);
    }

    it("keeps the words of a described file that moves into an analysis folder", async () => {
        const { indexRootId, sheetKey } = await describedDrive();
        const moved = `out/${await knownAnalysis()}/samples.csv`;

        const row = await profileOver(indexRootId, drive({ ...READS_OF("raw"), [moved]: SHEET }, { [moved]: sheetKey }));

        expect(row).toMatchObject({ status: "completed", error: null });
        expect(row.result?.items.map(({ id }) => id)).toEqual(["group/reads"]);
        expect(await wordsOn(indexRootId, "samples")).toEqual({ [moved]: "The samples." });
    }, 30_000);
});

describe("the words of a drive after a file left into a protected drive", () => {
    type Files = Readonly<Record<string, string>>;
    const SHEET = "sample,condition\ns1,tumor\ns2,normal\n";
    const OLD = { summary: "The old summary.", reads: "The old reads.", tables: "The old tables." };
    const NEW = { summary: "The new summary.", reads: "The new reads.", tables: "The new tables." };

    /** Each file that a test moves has one key, in each drive that lists it. */
    function drive(files: Files, family: string): WorkspaceFilesystem {
        const keys = Object.fromEntries(Object.keys(files).map((path) => [path, `${family}-${path.replace("in/", "")}`]));
        return createWorkspaceFilesystem({ files: memoryHost(files, {}, keys).host, resolveProjectView });
    }

    function numbered(folder: string, count: number, extension: "fastq" | "csv", from = 1): Files {
        return Object.fromEntries(
            Array.from({ length: count }, (_, i) => [`${folder}/x${from + i}.${extension}`, extension === "csv" ? "gene,count\nA,1\n" : fastq(`x${i}`)]),
        );
    }

    /** The accepted submission over the two groups and the sheet, with the ids of the files of now. */
    async function wordsStep(indexRootId: string, workspaceFs: WorkspaceFilesystem, words: typeof OLD, nameOfReads = "reads"): Promise<ScriptStep> {
        const setNote = async (name: "reads" | "tables", fragment: string, kind: string) => ({
            target: {
                kind: "group",
                name: name === "reads" ? nameOfReads : name,
                members: [{ kind: "set", setId: (await setOf(indexRootId, fragment, workspaceFs)).id }],
            },
            description: words[name],
            kind,
        });
        const sheet = `/project/${indexRootId}/meta/samples.csv`;
        return callTools(
            toolCall("s1", "submit_profile", {
                notes: [
                    await setNote("reads", "raw/", "reads"),
                    await setNote("tables", "tables/", "count-matrix"),
                    { target: { kind: "file", path: sheet, title: "Samples" }, description: "The samples.", kind: "sample-sheet" },
                ],
                summary: words.summary,
                varies: [{ name: "condition", seenIn: [{ kind: "column", path: sheet, column: "condition" }] }],
                organism: null,
            }),
        );
    }

    function show(indexRootId: string, workspaceFs: WorkspaceFilesystem, script: readonly ScriptStep[]) {
        const run = caseOf(indexRootId, script);
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs });
        return run;
    }

    async function profile(indexRootId: string): Promise<IndexRootProfile> {
        expect(await trigger(indexRootId)).toBe("started");
        return settled(indexRootId, await startedWorkflowOf(indexRootId));
    }

    /** The drives that a look named to the host, by the drive of the look. */
    let named: [string, readonly string[]][] = [];
    beforeEach(() => {
        named = [];
    });

    async function refresh(indexRootId: string): Promise<void> {
        const workspaceFs = presentCase(indexRootId).workspaceFs;
        if (shared === undefined || workspaceFs === undefined) throw new Error("no drive to refresh");
        const profileIndexRoots: IndexRootProfileDeps["profileIndexRoots"] = ({ indexRootIds }) => {
            named.push([indexRootId, indexRootIds]);
            return okAsync(undefined);
        };
        const deps = { ...QUIET_LOOK, profileIndexRoots, logger: silentLogger, pool, workspaceFs, resolveProjectView, runAuthorizer };
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        const done = await refreshIndexRootFacts(deps, { identity: { user: BACKGROUND_USER, org: "org-1" }, auth: makeLocalAuth(), indexRootId });
        expect(done._unsafeUnwrap().kind).toBe("updated");
    }

    /** What a reader of a project with the drives gets of the words of `indexRootId`. */
    async function seen(indexRootId: string, drives: readonly string[]) {
        const viewRoots = drives.map((id) => ({ indexRootId: id, protected: protectedRoots.has(id) }));
        const row = presentFirst((await readBoundedIndexRootProfiles(pool, [indexRootId], 1, viewRoots))._unsafeUnwrap(), "the row of the drive");
        const words = (id: string) => row.result?.items.find((item) => item.id === id)?.note?.description ?? null;
        const { overview } = row.result ?? {};
        return { summary: overview?.summary ?? null, varies: overview?.varies.length ?? 0, reads: words("group/reads"), tables: words("group/tables") };
    }

    async function needsProfile(indexRootId: string): Promise<boolean> {
        return indexRootNeedsProfile(await rowOf(indexRootId));
    }

    /** A described open drive with `count` reads and `count` tables, and a second drive with one described sheet of its own. */
    async function twoDrives(count: number, second: "open" | "protected") {
        const family = rig.nextWorkflowId("fam-");
        const [first, other] = [rig.nextWorkflowId("src-left-"), rig.nextWorkflowId("src-to-")];
        for (const id of [first, other]) held.add(id);
        if (second === "protected") protectedRoots.add(other);
        const stays: Files = { ...numbered("raw", count, "fastq"), ...numbered("tables", count, "csv"), "meta/samples.csv": SHEET };
        const own: Files = { "own/plan.csv": "visit,day\n1,2\n" };
        const firstFs = drive(stays, family);
        show(first, firstFs, [await wordsStep(first, firstFs, OLD), reply([text("done")])]);
        expect((await profile(first)).status).toBe("completed");
        show(other, drive(own, family), [
            callTools(
                toolCall("s1", "submit_profile", {
                    notes: [
                        { target: { kind: "file", path: `/project/${other}/own/plan.csv`, title: "Plan" }, description: "The plan.", kind: "sample-sheet" },
                    ],
                    summary: "The plan of the visits.",
                    varies: [],
                    organism: null,
                }),
            ),
            reply([text("done")]),
        ]);
        expect((await profile(other)).status).toBe("completed");
        /** Move files, by their path in the first drive, into the folder `in` of the second one. */
        const move = (paths: readonly string[], script: readonly ScriptStep[]) => {
            const moved = new Set(paths);
            const left = Object.fromEntries(Object.entries(stays).filter(([path]) => !moved.has(path)));
            const arrived = Object.fromEntries(paths.map((path) => [`in/${path}`, stays[path] ?? ""]));
            const leftFs = drive(left, family);
            return { run: show(first, leftFs, script), other: show(other, drive({ ...own, ...arrived }, family), []), leftFs };
        };
        return { first, other, move, drives: [first, other] };
    }

    const ALL_OLD = { summary: OLD.summary, varies: 1, reads: OLD.reads, tables: OLD.tables };
    const SHUT = { summary: null, varies: 0, reads: null, tables: OLD.tables };

    for (const order of ["the drive that the file left first", "the protected drive first"] as const) {
        it(`shuts the words that can speak about the file, through each refresh, until a profile wrote them again: ${order}`, async () => {
            const { first, other, move, drives } = await twoDrives(3, "protected");
            expect(await seen(first, drives)).toEqual(ALL_OLD);
            expect(await needsProfile(first)).toBe(false);
            const steps: ScriptStep[] = [];
            const { run, leftFs } = move(["raw/x3.fastq"], steps);
            steps.push(await wordsStep(first, leftFs, NEW), reply([text("done")]));

            for (const id of order === "the protected drive first" ? [other, first] : [first, other]) await refresh(id);
            expect(named).toEqual(order === "the protected drive first" ? [] : [[other, [first]]]);
            expect(await seen(first, drives)).toEqual(SHUT);
            await refresh(first);
            await refresh(first);
            expect(await seen(first, drives)).toEqual(SHUT);
            expect(await needsProfile(first)).toBe(true);

            expect(await profile(first)).toMatchObject({ status: "completed", error: null });

            const asked = JSON.stringify(presentFirst(run.calls, "the first request of the profile"));
            expect(asked).not.toContain(OLD.summary);
            expect(asked).not.toContain(OLD.reads);
            expect(asked).toContain(OLD.tables);
            expect(await seen(first, drives)).toEqual({ summary: NEW.summary, varies: 1, reads: NEW.reads, tables: NEW.tables });
            expect(await needsProfile(first)).toBe(false);
        }, 60_000);
    }

    it("keeps the words of a protected group shut through a whole profile", async () => {
        const family = rig.nextWorkflowId("fam-");
        const [first, left, both] = [rig.nextWorkflowId("src-first-"), rig.nextWorkflowId("src-left-"), rig.nextWorkflowId("src-both-")];
        for (const id of [first, left, both]) held.add(id);
        for (const id of [left, both]) protectedRoots.add(id);
        const files: Files = { ...numbered("raw", 4, "fastq"), ...numbered("tables", 3, "csv"), "meta/samples.csv": SHEET };
        const firstFs = drive(files, family);
        show(first, firstFs, [await wordsStep(first, firstFs, OLD), reply([text("done")])]);
        expect((await profile(first)).status).toBe("completed");
        const { "raw/x4.fastq": moved = "", ...stays } = files;
        show(both, drive({ "in/raw/x3.fastq": files["raw/x3.fastq"] ?? "" }, family), []);
        show(left, drive({ "in/raw/x4.fastq": moved }, family), []);
        const nextFs = drive(stays, family);
        const run = show(first, nextFs, [await wordsStep(first, nextFs, NEW, "runs"), reply([text("done")])]);
        for (const id of [both, left, first]) await refresh(id);

        /** The words of the reads that a reader of a project with `first` and `both` gets, in the stored profile and in a search. */
        const open = async (): Promise<string[]> => {
            const viewRoots = [first, both].map((id) => ({ indexRootId: id, protected: id === both }));
            const row = (await readBoundedIndexRootProfiles(pool, [first], 1, viewRoots))._unsafeUnwrap();
            const { hits } = (
                await searchFiles(pool, {
                    vector: null,
                    words: searchWordsOf("reads")._unsafeUnwrap(),
                    phrase: needleOf("reads"),
                    reach: {
                        ownAnalysisId: null,
                        analysisIds: [],
                        indexRootIds: [first, both],
                        outputs: [],
                        namesOnly: { analysisIds: [], indexRootIds: [both] },
                    },
                    limit: 50,
                })
            )._unsafeUnwrap();
            const readable = { profile: JSON.stringify(row), search: JSON.stringify(hits) };
            return Object.entries(readable).flatMap(([where, all]) =>
                [OLD.reads, NEW.reads].filter((words) => all.includes(words)).map((words) => `${where}: ${words}`),
            );
        };
        expect(await open()).toEqual([]);
        const opened: string[] = [];
        let looks = 0;
        const look = async (statement: string): Promise<void> => {
            looks += 1;
            for (const words of await open()) opened.push(`${words} after ${statement.trim().slice(0, 60)}`);
        };
        const launcher = triggerDeps.runLauncher;
        const runLauncher: RunLauncher = {
            launchWith: (...args) => ResultAsync.fromSafePromise(look("each statement before the end")).andThen(() => launcher.launchWith(...args)),
        };
        cases.set(first, { ...presentCase(first), pool: lookedAtPool(look), runLauncher });

        expect(await profile(first)).toMatchObject({ status: "completed", error: null });

        expect(run.calls.length).toBeGreaterThan(0);
        expect(looks).toBeGreaterThan(10);
        expect(opened).toEqual([]);
        expect(await open()).toEqual([]);
        expect((await seen(first, [first])).summary).toBe(NEW.summary);
    }, 60_000);

    it("A file leaves a folder that the agent called a dataset: the model does not get the old words of the folder", async () => {
        const family = rig.nextWorkflowId("fam-");
        const [first, other] = [rig.nextWorkflowId("src-left-"), rig.nextWorkflowId("src-to-")];
        for (const id of [first, other]) held.add(id);
        protectedRoots.add(other);
        const folder = `/project/${first}/scans`;
        const files: Files = { "scans/a.txt": "a", "scans/b.txt": "b", "scans/c.txt": "c", "meta/samples.csv": SHEET };
        const submit = (words: string, summary: string): ScriptStep =>
            callTools(
                toolCall("s1", "submit_profile", {
                    notes: [
                        { target: { kind: "dataset", path: folder, title: "Scans" }, description: words, kind: "other" },
                        {
                            target: { kind: "file", path: `/project/${first}/meta/samples.csv`, title: "Samples" },
                            description: "The samples.",
                            kind: "sample-sheet",
                        },
                    ],
                    summary,
                    varies: [],
                    organism: null,
                }),
            );
        show(first, drive(files, family), [submit("The old scans.", OLD.summary), reply([text("done")])]);
        expect((await profile(first)).status).toBe("completed");
        const { "scans/c.txt": moved = "", ...left } = files;
        const run = show(first, drive(left, family), [submit("The new scans.", NEW.summary), reply([text("done")])]);
        show(other, drive({ "in/scans/c.txt": moved }, family), []);
        for (const id of [first, other]) await refresh(id);

        expect((await profile(first)).status).toBe("completed");

        const asked = JSON.stringify(presentFirst(run.calls, "the first request of the profile"));
        expect(asked).not.toContain("The old scans.");
        expect(asked).toContain("The samples.");
        const row = await rowOf(first);
        expect(row?.result?.items.find((item) => item.target.kind === "dataset")?.note?.description).toBe("The new scans.");
    }, 60_000);

    it("Many files of two groups move at once: one profile asks the model, and the second trigger starts no work", async () => {
        const { first, other, move, drives } = await twoDrives(502, "protected");
        const steps: ScriptStep[] = [];
        const { run, leftFs } = move([...Object.keys(numbered("raw", 500, "fastq")), ...Object.keys(numbered("tables", 500, "csv"))], steps);
        steps.push(await wordsStep(first, leftFs, NEW), reply([text("done")]));
        for (const id of [first, other]) await refresh(id);
        expect(await seen(first, drives)).toEqual({ ...SHUT, tables: null });

        await profile(first);
        const { length: requests } = run.calls;
        expect(requests).toBeGreaterThan(0);
        await profile(first);

        expect(run.calls).toHaveLength(requests);
        expect(await seen(first, drives)).toEqual({ summary: NEW.summary, varies: 1, reads: NEW.reads, tables: NEW.tables });
    }, 60_000);

    it("The new profile fails: the words stay shut, no trigger asks the model again, and a changed file does", async () => {
        const { first, other, move, drives } = await twoDrives(5, "protected");
        const { run } = move(["raw/x5.fastq"], [reported]);
        for (const id of [first, other]) await refresh(id);

        expect((await profile(first)).status).toBe("failed");
        expect(await seen(first, drives)).toEqual(SHUT);
        const { length: requests } = run.calls;
        await profile(first);
        expect(run.calls).toHaveLength(requests);
        expect(await seen(first, drives)).toEqual(SHUT);

        const script: ScriptStep[] = [];
        const { leftFs } = move(["raw/x5.fastq", "raw/x4.fastq"], script);
        script.push(await wordsStep(first, leftFs, NEW), reply([text("done")]));
        expect((await profile(first)).status).toBe("completed");
        expect(await seen(first, drives)).toMatchObject({ summary: NEW.summary, reads: NEW.reads });
    }, 60_000);

    it("Words that start to wait with no changed file: the model runs one time, also when it fails", async () => {
        const { first, other, move } = await twoDrives(5, "open");
        const { run } = move(["raw/x5.fastq"], [reported, reported]);
        for (const id of [first, other]) await refresh(id);
        expect((await profile(first)).status).toBe("completed");
        expect(run.calls).toHaveLength(0);

        protectedRoots.add(other);
        await refresh(other);
        expect((await profile(first)).status).toBe("failed");
        const { length: requests } = run.calls;
        expect(requests).toBeGreaterThan(0);
        expect((await profile(first)).status).toBe("failed");
        expect(run.calls).toHaveLength(requests);
    }, 60_000);

    it("A move between two open drives starts no sandbox and asks no model, and a later protection of the other drive shuts the words", async () => {
        const { first, other, move, drives } = await twoDrives(3, "open");
        const moves = move(["meta/samples.csv"], []);

        for (const id of drives) expect(await profile(id)).toMatchObject({ status: "completed", error: null });

        for (const { calls, leases } of [moves.run, moves.other])
            expect({ calls: calls.length, sandboxes: leases.bindings.length }).toEqual({ calls: 0, sandboxes: 0 });
        expect(await seen(first, drives)).toEqual({ ...ALL_OLD, varies: 0 });
        expect(await needsProfile(first)).toBe(false);

        protectedRoots.add(other);
        expect(await seen(first, drives)).toEqual({ ...ALL_OLD, summary: null, varies: 0 });
        expect(await needsProfile(first)).toBe(false);
        await profile(other);
        expect(await needsProfile(first)).toBe(true);
    }, 60_000);

    it("A drive whose last file left has no words that wait", async () => {
        const { first, other, move } = await twoDrives(2, "protected");
        move(["raw/x1.fastq", "raw/x2.fastq", "tables/x1.csv", "tables/x2.csv", "meta/samples.csv"], []);
        const analysisId = await knownAnalysis();
        cases.set(first, { ...presentCase(first), workspaceFs: drive({ [`out/${analysisId}/t.csv`]: "a\n1\n" }, analysisId) });

        await profile(first);
        await refresh(other);

        expect(await rowOf(first)).toMatchObject({ status: "completed", result: null, wordsWait: false });
        expect(await needsProfile(first)).toBe(false);
    }, 60_000);
});

describe("the facts of an index root whose workflow is dead", () => {
    const refresh = async (indexRootId: string, over: IndexRootFactsDeps["pool"] = pool): Promise<Awaited<ReturnType<typeof refreshIndexRootFacts>>> => {
        if (shared === undefined) throw new Error("no shared deps");
        const { workspaceFs } = shared;
        const params = { identity: { user: BACKGROUND_USER, org: "org-1" }, auth: makeLocalAuth(), indexRootId };
        return refreshIndexRootFacts({ ...QUIET_LOOK, pool: over, workspaceFs, resolveProjectView, runAuthorizer }, params);
    };
    const deadProfile = async (): Promise<Awaited<ReturnType<typeof heldProfile>>> => {
        const dead = await heldProfile();
        await pool.query("UPDATE dbos.workflow_status SET status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' WHERE workflow_uuid = $1", [dead.workflowId]);
        inAnotherPartition(dead.indexRootId);
        return dead;
    };

    it("A facts write before the next trigger: the trigger revokes the dead session", async () => {
        const { indexRootId, workflowId, open } = await deadProfile();
        expect((await refresh(indexRootId))._unsafeUnwrap()).toMatchObject({ kind: "updated" });
        expect(await rowOf(indexRootId)).toMatchObject({ status: "failed", workflowId });
        await rm(join(indexRootPath(indexRootId), "files"), { recursive: true });

        expect(await trigger(indexRootId)).toBe("started");

        expect(revoked.get(indexRootId)).toEqual([presentAt(authorized.get(indexRootId) ?? [], 0)]);
        await nextSettled(indexRootId, workflowId);
        open();
        await DBOS.retrieveWorkflow(workflowId)
            .getResult()
            .catch(() => undefined);
    }, 40_000);

    it("An index root with no file: the completion revokes the dead session, and keeps the row when the session does not read", async () => {
        const { indexRootId, workflowId, open } = await deadProfile();
        await leaveOnlyOutputs(indexRootId);

        const unread = await withFailing("listWorkflows", () => refresh(indexRootId));
        expect(unread._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed", cause: { op: "indexRootProfiles.sessions" } });
        expect(await rowOf(indexRootId)).toMatchObject({ status: "failed", workflowId });
        expect(openSessions(indexRootId)).toHaveLength(1);

        expect((await refresh(indexRootId))._unsafeUnwrap()).toEqual({ kind: "empty" });
        expect(openSessions(indexRootId)).toEqual([]);
        open();
        await DBOS.retrieveWorkflow(workflowId)
            .getResult()
            .catch(() => undefined);
    }, 40_000);

    it("The commit of an empty completion gives no answer: revokes the dead session", async () => {
        const { indexRootId, workflowId, open } = await deadProfile();
        await leaveOnlyOutputs(indexRootId);

        expect((await refresh(indexRootId, answerlessPool("DELETE FROM cortex_group_notes")))._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed" });

        expect(await rowOf(indexRootId)).toMatchObject({ status: "completed", workflowId: null });
        expect(openSessions(indexRootId)).toEqual([]);
        open();
        await DBOS.retrieveWorkflow(workflowId)
            .getResult()
            .catch(() => undefined);
    }, 40_000);

    it("A start that takes a dead profile over deletes its pause", async () => {
        const { indexRootId, workflowId, open } = await deadProfile();
        const pause = { workflowId, workId: workflowId, indexRootId, userId: BACKGROUND_USER, attempt: 0, topic: "resume", pausedAt: new Date().toISOString() };
        (await recordPause(pool, { ...pause, workKind: "profile", state: "paused", cause: { kind: "host", reason: "no_funds" } }))._unsafeUnwrap();
        await rm(join(indexRootPath(indexRootId), "files"), { recursive: true });

        expect(await trigger(indexRootId)).toBe("started");

        const { rows } = await pool.query("SELECT 1 FROM cortex_paused_work WHERE workflow_id = $1", [workflowId]);
        expect(rows).toEqual([]);
        await nextSettled(indexRootId, workflowId);
        open();
        await DBOS.retrieveWorkflow(workflowId)
            .getResult()
            .catch(() => undefined);
    }, 40_000);

    it("A trigger that does not read the dead session gives store_failed, and the next trigger revokes it", async () => {
        const { indexRootId, workflowId, open } = await deadProfile();
        const dead = presentAt(authorized.get(indexRootId) ?? [], 0);
        await rm(join(indexRootPath(indexRootId), "files"), { recursive: true });

        const unread = await withFailing("listWorkflows", () => triggerWith({}, indexRootId));
        expect(unread._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed", cause: { op: "indexRootProfiles.sessions" } });
        expect(await rowOf(indexRootId)).toMatchObject({ status: "failed", workflowId });
        expect(openSessions(indexRootId)).toEqual([dead]);

        expect(await trigger(indexRootId)).toBe("started");
        expect(revoked.get(indexRootId)).toContain(dead);
        await nextSettled(indexRootId, workflowId);
        open();
        await DBOS.retrieveWorkflow(workflowId)
            .getResult()
            .catch(() => undefined);
    }, 40_000);
});

describe("a removal and the queue", () => {
    it("A profile that waits in the queue: cancels it, revokes its session, and deletes its row", async () => {
        const queue = queueOf(1);
        const first = await heldProfile({ queue });
        const waiting = await newSource({});
        caseOf(waiting, []);
        expect((await triggerWith({ queue }, waiting))._unsafeUnwrap()).toBe("started");

        (await removeIndexRootProfiles({ pool, logger: silentLogger, runAuthorizer }, { indexRootIds: [waiting] }))._unsafeUnwrap();

        expect((await attemptsOf(waiting)).map(({ status }) => status)).toEqual(["CANCELLED"]);
        expect(openSessions(waiting)).toEqual([]);
        expect(await rowOf(waiting)).toBeUndefined();
        first.open();
        await settled(first.indexRootId, first.workflowId);
    }, 30_000);

    /** Wait until `count` statements on the profiles wait for a lock on the server. */
    const lockWaits = (count: number): Promise<void> =>
        until(`${count} statements that wait for the row`, async () => {
            const { rows } = await pool.query<{ n: number }>(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                 WHERE wait_event_type = 'Lock' AND datname = current_database() AND query LIKE '%cortex_index_root_profiles%'`,
            );
            return rows[0]?.n === count;
        });

    it.each(["the end", "the removal"] as const)(
        "A removal at the time of an end with a next attempt: %s takes the row first",
        async (first) => {
            const indexRootId = await newSource({});
            const end = gate();
            caseOf(indexRootId, []);
            const launcher = triggerDeps.runLauncher;
            const runLauncher: RunLauncher = {
                launchWith: (workflow, opts, write) => ResultAsync.fromSafePromise(end.wait()).andThen(() => launcher.launchWith(workflow, opts, write)),
            };
            cases.set(indexRootId, { ...presentCase(indexRootId), runLauncher });
            expect(await trigger(indexRootId)).toBe("started");
            await end.entered;
            const workflowId = await startedWorkflowOf(indexRootId);
            expect(await trigger(indexRootId)).toBe("requested");

            const holder = await pool.connect();
            let removal: Promise<void> | undefined;
            try {
                await holder.query("BEGIN");
                await holder.query("SELECT FROM cortex_index_root_profiles WHERE index_root_id = $1 FOR UPDATE", [indexRootId]);
                const remove = async (): Promise<void> =>
                    (await removeIndexRootProfiles({ pool, logger: silentLogger, runAuthorizer }, { indexRootIds: [indexRootId] }))._unsafeUnwrap();
                if (first === "the removal") removal = remove();
                else end.open();
                await lockWaits(1);
                if (removal === undefined) removal = remove();
                else end.open();
                await lockWaits(2);
                await holder.query("COMMIT");
            } finally {
                holder.release(true);
            }
            await removal;
            await DBOS.retrieveWorkflow(workflowId)
                .getResult()
                .catch(() => undefined);

            await until("the revoke of each session", () => openSessions(indexRootId).length === 0);
            expect(await rowOf(indexRootId)).toBeUndefined();
            const attempts = await attemptsOf(indexRootId);
            expect(attempts).toHaveLength(first === "the end" ? 2 : 1);
            expect(attempts.at(-1)?.status).toBe("CANCELLED");
        },
        30_000,
    );

    it.each([
        ["cancelWorkflows", "indexRootProfiles.cancel"],
        ["listWorkflows", "indexRootProfiles.sessions"],
    ] as const)(
        "%s of DBOS fails: keeps the row, and a second removal cancels the profile, revokes its session, and deletes the row",
        async (method, op) => {
            const { indexRootId, workflowId, open } = await heldProfile();
            const remove = (): ReturnType<typeof removeIndexRootProfiles> =>
                removeIndexRootProfiles({ pool, logger: silentLogger, runAuthorizer }, { indexRootIds: [indexRootId] });
            const refused = await withFailing(method, remove);

            expect(refused._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed", cause: { op } });
            expect(await rowOf(indexRootId)).toMatchObject({ status: "running", workflowId });

            (await remove())._unsafeUnwrap();
            expect(openSessions(indexRootId)).toEqual([]);
            open();
            expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe("CANCELLED");
            expect(await rowOf(indexRootId)).toBeUndefined();
        },
        30_000,
    );

    it("The commit of a removal gives no answer: revokes the session and ends the leases of the canceled profile", async () => {
        const { indexRootId, workflowId, open } = await heldProfile();
        const released: string[] = [];
        const releaseLeasesOf = (ids: readonly string[]): Promise<void> => {
            released.push(...ids);
            return Promise.resolve();
        };

        const removed = await removeIndexRootProfiles(
            { pool: answerlessPool("DELETE FROM cortex_index_root_profiles"), logger: silentLogger, runAuthorizer, releaseLeasesOf },
            { indexRootIds: [indexRootId] },
        );

        expect(removed._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed" });
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(openSessions(indexRootId)).toEqual([]);
        expect(released).toEqual([workflowId]);
        open();
        await DBOS.retrieveWorkflow(workflowId)
            .getResult()
            .catch(() => undefined);
    }, 30_000);

    it("A delete that fails after the cancel: revokes the session, the row reads as failed, and a second removal deletes the row", async () => {
        const { indexRootId, workflowId, open } = await heldProfile();
        const failing = watchedPool((statement) => {
            if (statement.includes("DELETE FROM cortex_index_root_profiles")) throw new Error("the delete fails");
        });
        const removeOver = (over: Connectable): ReturnType<typeof removeIndexRootProfiles> =>
            removeIndexRootProfiles({ pool: over, logger: silentLogger, runAuthorizer }, { indexRootIds: [indexRootId] });

        expect((await removeOver(failing))._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed", cause: { op: "indexRootProfiles.delete" } });
        expect(await rowOf(indexRootId)).toMatchObject({ status: "failed", workflowId });
        expect(openSessions(indexRootId)).toEqual([]);

        (await removeOver(pool))._unsafeUnwrap();
        expect(await rowOf(indexRootId)).toBeUndefined();
        open();
        await DBOS.retrieveWorkflow(workflowId)
            .getResult()
            .catch(() => undefined);
    }, 30_000);
});

/** Run `body` while one management call of DBOS fails. */
async function withFailing<T>(method: "cancelWorkflows" | "listWorkflows", body: () => PromiseLike<T>): Promise<T> {
    const real: unknown = Reflect.get(DBOS, method);
    Reflect.set(DBOS, method, () => Promise.reject(new Error("the system database is down")));
    try {
        return await body();
    } finally {
        Reflect.set(DBOS, method, real);
    }
}

describe("the refusals of the trigger", () => {
    it("gives the refusal of the run authorizer, and changes no row and starts no workflow", async () => {
        const indexRootId = await newSource({});
        const refusing: RunAuthorizer = { ...runAuthorizer, authorize: () => errAsync({ reason: "no credit", suspend: false }) };

        const outcome = await triggerWith({ runAuthorizer: refusing }, indexRootId);

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ gate: "RunAuthorizer.authorize", reason: "no credit" });
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await attemptsOf(indexRootId)).toEqual([]);
    });

    it("refuses a limit of the queue that is no positive whole number", () => {
        for (const concurrency of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => profileQueueOf(concurrency)).toThrow("profileConcurrency");
        expect(profileQueueOf(1).workerConcurrency).toBe(1);
    });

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
        caseOf(indexRootId, []);
        await profiled(indexRootId);

        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_analysis_state");
        expect(rows).toEqual([{ n: 0 }]);
        expect(presentAt((await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap(), 0).indexRootId).toBe(indexRootId);
    });
});

/**
 * `rows-of-0.69.0.json` is a dump of the rows that harness 0.69.0 wrote for these files, one drive for each end of a profile
 * with a scripted model.
 */
describe("the first look at a drive that harness 0.69.0 profiled", () => {
    const TABLE = "gene,s1,s2\nTP53,1,2\n";
    const FILES: Record<string, string> = {
        ...Object.fromEntries([1, 2, 3].map((n) => [`raw/s${n}.fastq`, fastq(`s${n}`)])),
        ...Object.fromEntries([1, 2, 3].map((n) => [`counts/c${n}.csv`, TABLE])),
        "meta/samples.csv": "sample,condition\ns1,a\ns2,b\n",
        "extra.csv": "left,out\n1,2\n",
    };

    beforeAll(async () => {
        for (const [table, rows] of Object.entries(rowsOf069)) {
            const columns = Object.keys(rows[0] ?? {}).join(", ");
            await pool.query(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::${table}, $1)`, [JSON.stringify(rows)]);
        }
    });

    /** The groups of the drive with their words and columns, and the same of each file that is in no group. */
    async function searchFactsOf(
        indexRootId: string,
    ): Promise<Record<string, { readonly files: number; readonly words: string | null; readonly columns: readonly string[] | null }>> {
        const { rows } = await pool.query<{ place: string; files: number; words: string | null; columns: string[] | null }>(
            `SELECT COALESCE(g.name, l.path) AS place, count(*)::int AS files,
                    COALESCE(g.words, min(n.words)) AS words, COALESCE(g.header_columns, min(l.columns)) AS columns
             FROM cortex_listed_files l
             LEFT JOIN cortex_group_notes g ON g.owner_id = l.index_root_id AND g.owner_kind = 'index_root' AND g.target = 'group' AND g.key = l.group_key
             LEFT JOIN cortex_file_notes n ON n.file_key = l.file_key
             WHERE l.index_root_id = $1 GROUP BY 1, g.words, g.header_columns ORDER BY 1`,
            [indexRootId],
        );
        return Object.fromEntries(rows.map(({ place, ...facts }) => [place, facts]));
    }

    const samples = { files: 1, words: "The samples.", columns: ["sample", "condition"] };
    const reads = { files: 3, words: "The reads.", columns: null };
    const counts = { files: 3, words: "The counts.", columns: ["gene", "s1", "s2"] };

    it.each([
        // The agent left out `extra.csv`, thus a profile gives it no columns.
        ["described", "completed", FILES, { reads, counts, "meta/samples.csv": samples, "extra.csv": { files: 1, words: null, columns: null } }],
        [
            "failed",
            "failed",
            FILES,
            {
                "raw/s<digits:1>.fastq": { ...reads, words: null },
                "counts/c<digits:1>.csv": { ...counts, words: null },
                "meta/samples.csv": { ...samples, words: null },
                "extra.csv": { files: 1, words: null, columns: ["left", "out"] },
            },
        ],
        [
            "changed-failed",
            "failed",
            { ...FILES, "late/dose.csv": "sample,dose\ns1,5\n" },
            {
                reads,
                counts,
                "meta/samples.csv": samples,
                "extra.csv": { files: 1, words: null, columns: null },
                "late/dose.csv": { files: 1, words: null, columns: ["sample", "dose"] },
            },
        ],
    ] as const)("gives a search the columns and the groups of the drive %s, with no model and no sandbox", async (indexRootId, status, files, expected) => {
        held.add(indexRootId);
        const run = caseOf(indexRootId, []);
        const keys = Object.fromEntries(Object.keys(files).map((path) => [path, `${indexRootId}:${path}`]));
        const workspaceFs = createWorkspaceFilesystem({ files: memoryHost(files, {}, keys).host, resolveProjectView });
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs });

        const row = await profiled(indexRootId);

        expect(await searchFactsOf(indexRootId)).toEqual(expected);
        expect(row.status).toBe(status);
        expect(run.calls).toEqual([]);
        expect(run.leases.bindings).toEqual([]);
    });
});
