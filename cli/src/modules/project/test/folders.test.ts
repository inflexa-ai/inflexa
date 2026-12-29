import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { Readable } from "node:stream";
import {
    createDiskStepFiles,
    createNoopLogger,
    makeLocalAuth,
    type AgentSession,
    type CompletedFile,
    type ProjectDownloads,
    type ProjectView,
} from "@inflexa-ai/harness";
import { DownloadSourceSchema } from "@inflexa-ai/harness/downloads/source.js";
import { attestInputs, hashResults } from "@inflexa-ai/harness/execution/reconcile-manifest.js";
import { ProvenanceCollector } from "@inflexa-ai/harness/provenance/collector.js";
import { feedExecFrame } from "@inflexa-ai/harness/provenance/exec-frame.js";
import { createDownloadTool } from "@inflexa-ai/harness/tools/downloads/download.js";
import { createReadAccess } from "@inflexa-ai/harness/workspace/read-access.js";
import { okAsync } from "neverthrow";
import { z } from "zod";

import { addItems, removeItem, setCopyAnswer } from "../../../db/primary_mutation.ts";
import { getItemOverPath, getProjectDownloads, getProjectSource, listItems } from "../../../db/primary_query.ts";
import { keyedDiskFiles } from "../../harness/disk_file_keys.ts";
import { asStr256 } from "../../../lib/types.ts";
import { present } from "../../../lib/present.ts";
import { createSourceWork, type SourceWork } from "../../../server/source_queue.ts";
import { buildToolContext } from "../../../test_support/builders.ts";
import { freshDb, itemsOf } from "../../../test_support/db.ts";
import { fakeTransactionalPool } from "../../../test_support/fake_pool.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { memoryProfileRows, recordOf, recordsOf } from "../../../test_support/source_store.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import type { ProjectId } from "../../../types/project.ts";
import { createAnalysis } from "../../analysis/analysis.ts";
import { getOrCreateAnchorForCwd } from "../../anchor/anchor.ts";
import { repliesOf } from "../../../test_support/prov_events.ts";
import { createBusArtifactRegistry, createSessionEmit } from "../../harness/prov_bridge.ts";
import { walkAnalysisLineage } from "../../prov/lineage.ts";
import { flushProvenanceAsync, initProvenanceRecording, resetProvenanceRecorderForTests, resolveAnalysisForProv } from "../../prov/prov.ts";
import { resetSigningForTests } from "../../prov/signing.ts";
import { DEFAULT_LINK, type LinkCall } from "../../staging/link.ts";
import { SOURCE_RECORDS } from "../../staging/pass.ts";
import { readProtectedFolders } from "../../staging/rules.ts";
import { changeDownloadFolder, copyQuestionOf, downloadFolderOf, holdProjectFolder, projectDownloadsPort } from "../folders.ts";

// The folders of a project over real folders, a real SQLite, and the real queues of the sources. The rows of the
// profiles in Postgres are in memory, and the profile ports of the harness start nothing.

const created: string[] = [];
let sourcesDir = "";

function tmp(): string {
    const dir = realTempDir("inflexa-folders-");
    created.push(dir);
    return dir;
}

beforeEach(() => {
    freshDb();
    sourcesDir = join(tmp(), "sources");
});

afterEach(() => {
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The link of a sources dir on another volume. */
const noLink: LinkCall = () => Promise.reject(Object.assign(new Error("other volume"), { code: "EXDEV" }));

async function startedWork(link: LinkCall = DEFAULT_LINK): Promise<SourceWork> {
    const work = createSourceWork({
        sourcesDir,
        records: SOURCE_RECORDS,
        link,
        protectedFolders: () => readProtectedFolders(),
        sandboxRefusal: () => Promise.resolve(null),
        modelConnectionWorks: () => Promise.resolve(true),
        removeFarm: () => Promise.resolve(),
        schedule: () => () => undefined,
    });
    await work.start({
        rows: memoryProfileRows(),
        profiles: {
            refreshIndexRootFacts: () => okAsync({ kind: "updated", undescribed: 0 }),
            triggerIndexRootProfile: () => okAsync("started"),
            removeIndexRootProfiles: () => okAsync(undefined),
        },
    });
    return work;
}

type Trial = { dir: string; analysisId: string; projectId: ProjectId; session: AgentSession };

/** An analysis that a person makes in `dir`, a new folder `trial` by default, whose project has that home folder. */
async function trial(dir: string = join(tmp(), "trial")): Promise<Trial> {
    mkdirSync(dir, { recursive: true });
    const { analysis, project } = await awaitOk(createAnalysis({ cwd: dir, name: asStr256("qc") }));
    const session: AgentSession = {
        identity: { user: "local", org: "local" },
        scope: { kind: "analysis", analysisId: analysis.id, projectId: project.id },
        provenance: { agentId: "chat", callPath: ["chat"] },
        auth: makeLocalAuth(),
    };
    return { dir, analysisId: analysis.id, projectId: project.id, session };
}

function sourceIdOf(projectId: string): string {
    const source = getProjectSource(projectId)._unsafeUnwrap();
    if (source === null) throw new Error("the project has no source");
    return source.source.id;
}

/** Each live item of the project: its path, its entry, and whether it is the standing item. */
function held(projectId: string): { path: string; entry: string; standing: boolean }[] {
    return listItems(projectId, { limit: 200, offset: 0 })
        ._unsafeUnwrap()
        .items.map(({ item }) => ({ path: item.path, entry: item.entry, standing: item.standing }));
}

/** Each entry under `files/` of the source of the project, a folder too: this folder is the mount of a sandbox. */
function mounted(projectId: string): string[] {
    const files = join(sourcesDir, sourceIdOf(projectId), "files");
    if (!existsSync(files)) return [];
    return readdirSync(files, { recursive: true, encoding: "utf8" })
        .map((path) => path.split(sep).join("/"))
        .sort();
}

/** Write `text` at `path` below `folder` as the harness does, and give the complete file. */
function complete(folder: string, path: string, text: string): CompletedFile {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
    return { path, sizeBytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

function portOf(work: SourceWork, queued: string[] = []): ProjectDownloads {
    return projectDownloadsPort({ arrive: (sourceId, item, files) => work.arrive(sourceId, item, files), queuePass: (sourceId) => queued.push(sourceId) });
}

async function downloadFolder(projectId: ProjectId): Promise<string> {
    const settings = getProjectDownloads(projectId)._unsafeUnwrap();
    if (settings === null) throw new Error("no project");
    return (await awaitOk(downloadFolderOf(settings, null))).path;
}

describe("the project folder", () => {
    test("scenario: An empty folder needs no add step", async () => {
        const work = await startedWork();
        const { dir, projectId } = await trial();

        await awaitOk(holdProjectFolder(projectId));
        writeFileSync(join(dir, "counts.csv"), "gene");
        await awaitOk(work.pass(sourceIdOf(projectId), "chat_open"));

        expect(held(projectId)).toEqual([{ path: dir, entry: "trial", standing: true }]);
        expect(mounted(projectId)).toEqual(["trial", "trial/counts.csv"]);
    });

    test("scenario: A hidden file stays out of the mount of the sandbox and of the records that the tools read", async () => {
        const work = await startedWork();
        const { dir, projectId } = await trial();
        writeFileSync(join(dir, "counts.csv"), "gene");
        writeFileSync(join(dir, ".env"), "TOKEN=1");
        mkdirSync(join(dir, "nested", ".secret"), { recursive: true });
        writeFileSync(join(dir, "nested", ".secret", "key"), "1");
        writeFileSync(join(dir, "nested", ".env.local"), "TOKEN=1");
        mkdirSync(join(dir, ".inflexa", "analyses", "qc", "runs", "r1"), { recursive: true });
        writeFileSync(join(dir, ".inflexa", "analyses", "qc", "runs", "r1", "out.csv"), "1");

        await awaitOk(holdProjectFolder(projectId));
        const sourceId = sourceIdOf(projectId);
        await awaitOk(work.pass(sourceId, "chat_open"));

        expect(mounted(projectId)).toEqual(["trial", "trial/counts.csv"]);
        expect(recordsOf(sourceId).map((record) => record.path)).toEqual(["trial/counts.csv"]);
    });

    test("scenario: A project whose folder a source rule refuses has no standing item, and the open continues", async () => {
        const { projectId } = await trial(join(tmp(), ".hidden", "trial"));

        await awaitOk(holdProjectFolder(projectId));

        expect(getProjectSource(projectId)._unsafeUnwrap()).toBeNull();
    });

    test("scenario: The project folder moves", async () => {
        const { dir, projectId } = await trial();
        await awaitOk(holdProjectFolder(projectId));
        const [before] = itemsOf(projectId);
        const moved = join(tmp(), "renamed");
        renameSync(dir, moved);

        // The folder is not on the disk at its known path, thus an open from elsewhere keeps the item as it is.
        await awaitOk(holdProjectFolder(projectId));
        expect(itemsOf(projectId)).toEqual(before === undefined ? [] : [before]);

        // An open in the new place heals the anchor.
        await awaitOk(getOrCreateAnchorForCwd(moved));
        await awaitOk(holdProjectFolder(projectId));

        expect(itemsOf(projectId)).toEqual([{ id: before?.id ?? "", path: moved, entry: "trial", isDir: true }]);
        expect(held(projectId)[0]?.standing).toBe(true);
    });

    test("scenario: A folder that a person added before", async () => {
        const { dir, projectId } = await trial();
        const id = randomUUIDv7();
        addItems(projectId, [{ id, path: dir, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();

        await awaitOk(holdProjectFolder(projectId));

        expect(itemsOf(projectId).map((item) => item.id)).toEqual([id]);
        expect(held(projectId)).toEqual([{ path: dir, entry: "trial", standing: true }]);
    });
});

describe("the download folder", () => {
    test("scenario: The default folder is `downloads` in the project folder, and a read makes no folder", async () => {
        const { dir, projectId } = await trial();

        expect(await downloadFolder(projectId)).toBe(join(dir, "downloads"));
        expect(existsSync(join(dir, "downloads"))).toBe(false);
    });

    test("scenario: A completed download is a project file at once, with the hash of the transfer", async () => {
        const work = await startedWork();
        const { dir, projectId, session } = await trial();
        const queued: string[] = [];
        const port = portOf(work, queued);

        const folder = await awaitOk(port.folderOf(session));
        expect(folder.hostPath).toBe(join(dir, "downloads"));
        const file = complete(folder.hostPath, "example.org/data/counts.csv", "gene");
        const places = await awaitOk(port.filesComplete(session, folder, [file]));

        const sourceId = sourceIdOf(projectId);
        const path = "trial/downloads/example.org/data/counts.csv";
        expect(places).toMatchObject([{ kind: "placed", indexRootId: sourceId, path }]);
        expect(readFileSync(join(sourcesDir, sourceId, "files", path), "utf8")).toBe("gene");
        expect(recordOf(sourceId, path)?.sha256).toBe(file.sha256);
        expect(held(projectId)).toEqual([{ path: dir, entry: "trial", standing: true }]);
        expect(queued).toEqual([]);
    });

    test("scenario: A folder outside each item becomes an item when a person sets it, thus a sandbox that starts later mounts it", async () => {
        const work = await startedWork();
        const { projectId, session } = await trial(join(tmp(), ".hidden", "trial"));
        const refs = join(tmp(), "refs");
        mkdirSync(refs);
        writeFileSync(join(refs, "older.csv"), "1");

        const changed = await awaitOk(changeDownloadFolder(projectId, refs));

        expect(changed).toEqual({ path: refs, addedTo: sourceIdOf(projectId) });
        expect(held(projectId)).toEqual([{ path: refs, entry: "refs", standing: false }]);
        const port = portOf(work);
        const folder = await awaitOk(port.folderOf(session));
        expect(folder.hostPath).toBe(refs);
        const places = await awaitOk(port.filesComplete(session, folder, [complete(refs, "a.csv", "gene")]));
        expect(places).toMatchObject([{ kind: "placed", indexRootId: sourceIdOf(projectId), path: "refs/a.csv" }]);
        expect(await awaitOk(changeDownloadFolder(projectId, refs))).toEqual({ path: refs, addedTo: null });
    });

    test("a download folder that a person removed from the project becomes an item again at the next download, and a pass stages its other files", async () => {
        const work = await startedWork();
        const { projectId, session } = await trial();
        const refs = join(tmp(), "refs");
        mkdirSync(refs);
        await awaitOk(changeDownloadFolder(projectId, refs));
        const item = itemsOf(projectId).find(({ path }) => path === refs);
        removeItem(projectId, item?.id ?? "", Date.now())._unsafeUnwrap();
        const queued: string[] = [];
        const port = portOf(work, queued);
        const folder = await awaitOk(port.folderOf(session));

        for (const name of ["a.csv", "b.csv"]) await awaitOk(port.filesComplete(session, folder, [complete(refs, name, "gene")]));

        expect(held(projectId).map(({ path }) => path)).toContain(refs);
        expect(queued).toEqual([sourceIdOf(projectId)]);
    });

    test("a setting that changes during a download does not move the files that the harness gives", async () => {
        const work = await startedWork();
        const { projectId, session } = await trial();
        const port = portOf(work);
        const folder = await awaitOk(port.folderOf(session));
        const file = complete(folder.hostPath, "a.csv", "gene");
        const refs = join(tmp(), "refs");
        mkdirSync(refs);
        // A file of the same size at the same path of the new folder would get the hash of the download.
        writeFileSync(join(refs, "a.csv"), "mine");
        await awaitOk(changeDownloadFolder(projectId, refs));

        const places = await awaitOk(port.filesComplete(session, folder, [file]));

        expect(places).toMatchObject([{ kind: "placed", path: "trial/downloads/a.csv" }]);
        expect(readFileSync(join(sourcesDir, sourceIdOf(projectId), "files", "trial", "downloads", "a.csv"), "utf8")).toBe("gene");
    });

    test("a call can add at most the free space of the disk, less a reserve", async () => {
        const work = await startedWork();
        const { dir, session } = await trial();

        const { maxCallBytes } = await awaitOk(portOf(work).folderOf(session));

        const { bavail, bsize } = statfsSync(dir);
        expect(maxCallBytes).toBeGreaterThanOrEqual(0);
        expect(maxCallBytes).toBeLessThan(bavail * bsize - 512 * 1024 ** 2);
    });

    test("a link in the place of the default folder takes no download", async () => {
        const work = await startedWork();
        const { dir, session } = await trial();
        const outside = tmp();
        symlinkSync(outside, join(dir, "downloads"));

        const refused = (await portOf(work).folderOf(session))._unsafeUnwrapErr();

        expect(refused.reason).toContain("is not a folder, or it is a link");
        expect(readdirSync(outside)).toEqual([]);
    });

    test("a project folder that a source rule refuses gives the command that sets a download folder", async () => {
        const work = await startedWork();
        const dir = join(tmp(), ".hidden", "trial");
        const { projectId, session } = await trial(dir);

        const refused = (await portOf(work).folderOf(session))._unsafeUnwrapErr();
        expect(refused.reason).toContain("inflexa project downloads set <folder>");
        expect(existsSync(join(dir, "downloads"))).toBe(false);

        const refs = tmp();
        await awaitOk(changeDownloadFolder(projectId, refs));
        expect((await awaitOk(portOf(work).folderOf(session))).hostPath).toBe(refs);
    });

    test("a refused folder and a file do not change the setting", async () => {
        const { dir, projectId } = await trial();
        const file = join(dir, "a.csv");
        writeFileSync(file, "1");

        expect((await changeDownloadFolder(projectId, "/"))._unsafeUnwrapErr()).toEqual({ type: "refused", rule: "root_or_home" });
        expect((await changeDownloadFolder(projectId, file))._unsafeUnwrapErr()).toEqual({ type: "refused", rule: "not_a_folder" });

        expect(getProjectDownloads(projectId)._unsafeUnwrap()?.downloadDir).toBeNull();
    });
});

describe("the copy question of a project", () => {
    const otherVolume = { sourcesDir: "/sources", links: () => Promise.resolve(false), deviceOf: () => Promise.resolve(1) };
    const sameVolume = { ...otherVolume, links: () => Promise.resolve(true) };

    test("scenario: The question comes one time, and a no copies nothing", async () => {
        const work = await startedWork(noLink);
        const { dir, projectId } = await trial();
        writeFileSync(join(dir, "counts.csv"), "gene");
        await awaitOk(holdProjectFolder(projectId));

        expect(await awaitOk(copyQuestionOf(projectId, sameVolume))).toBeNull();
        expect(await awaitOk(copyQuestionOf(projectId, otherVolume))).toContain("copies each file of a source");
        setCopyAnswer(projectId, false)._unsafeUnwrap();
        await awaitOk(work.pass(sourceIdOf(projectId), "chat_open"));

        expect(await awaitOk(copyQuestionOf(projectId, otherVolume))).toBeNull();
        expect(mounted(projectId)).toEqual([]);
    });

    test("scenario: A yes copies the files, and a later download into another folder is a copy with no new question", async () => {
        const work = await startedWork(noLink);
        const { dir, projectId, session } = await trial();
        writeFileSync(join(dir, "counts.csv"), "gene");
        await awaitOk(holdProjectFolder(projectId));
        setCopyAnswer(projectId, true)._unsafeUnwrap();
        await awaitOk(work.pass(sourceIdOf(projectId), "add"));
        expect(mounted(projectId)).toEqual(["trial", "trial/counts.csv"]);

        const refs = join(tmp(), "refs");
        mkdirSync(refs);
        await awaitOk(changeDownloadFolder(projectId, refs));
        const places = await awaitOk(portOf(work).filesComplete(session, { hostPath: refs }, [complete(refs, "a.csv", "gene")]));

        expect(places).toMatchObject([{ kind: "placed", path: "refs/a.csv" }]);
        expect(getItemOverPath(projectId, refs)._unsafeUnwrap()?.copyAllowed).toBe(true);
        expect(await awaitOk(copyQuestionOf(projectId, otherVolume))).toBeNull();
    });

    test("a yes also covers an item that holds the download folder later", async () => {
        const work = await startedWork(noLink);
        const { projectId, session } = await trial();
        const data = join(tmp(), "data");
        const refs = join(data, "refs");
        mkdirSync(refs, { recursive: true });
        await awaitOk(changeDownloadFolder(projectId, refs));
        setCopyAnswer(projectId, true)._unsafeUnwrap();
        // The item of the download folder goes, and an item above it with no consent holds the folder.
        addItems(projectId, [{ id: randomUUIDv7(), path: data, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
        removeItem(projectId, itemsOf(projectId).find(({ path }) => path === refs)?.id ?? "", Date.now())._unsafeUnwrap();
        const port = portOf(work);
        const folder = await awaitOk(port.folderOf(session));

        const places = await awaitOk(port.filesComplete(session, folder, [complete(refs, "a.csv", "gene")]));

        expect(places).toMatchObject([{ kind: "placed", path: "data/refs/a.csv" }]);
    });

    test("a no that comes during the end of a download stays, and gives no consent", async () => {
        const work = await startedWork(noLink);
        const { dir, projectId, session } = await trial();
        const port = portOf(work);
        const folder = await awaitOk(port.folderOf(session));
        addItems(projectId, [{ id: randomUUIDv7(), path: join(dir, "downloads"), isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
        // A yes that the item of the folder does not have yet, as after a relocate.
        setCopyAnswer(projectId, true)._unsafeUnwrap();

        const ending = port.filesComplete(session, folder, [complete(folder.hostPath, "a.csv", "gene")]);
        setCopyAnswer(projectId, false)._unsafeUnwrap();
        const places = await awaitOk(ending);

        expect(getProjectDownloads(projectId)._unsafeUnwrap()?.copyAnswer).toBe(false);
        expect(places[0]?.kind).toBe("failed");
    });

    test("with no answer, a download that needs a copy is not staged, and the reason names the consent", async () => {
        const work = await startedWork(noLink);
        const { dir, projectId, session } = await trial();
        const port = portOf(work);
        const folder = await awaitOk(port.folderOf(session));

        const places = await awaitOk(port.filesComplete(session, folder, [complete(folder.hostPath, "a.csv", "gene")]));

        expect(places[0]?.kind).toBe("failed");
        expect(JSON.stringify(places[0])).toContain("did not permit a copy");
        expect(existsSync(join(dir, "downloads", "a.csv"))).toBe(true);
        expect(mounted(projectId)).toEqual([]);
    });
});

/** The Postgres of the harness in memory: the ledger keeps the rows of the downloads, and each other read gives none. */
function memoryLedger(): ReturnType<typeof fakeTransactionalPool> {
    const cells = z.array(z.array(z.union([z.string(), z.number()])));
    let ledger: readonly object[] = [];
    return fakeTransactionalPool(({ text, values }) => {
        if (text.includes("INSERT INTO cortex_downloads")) {
            const [roots = [], paths = [], versions = [], sizes = [], , , , sources = [], , reasons = []] = cells.parse(values);
            ledger = paths.map((path, row) => ({
                index_root_id: roots[row],
                path,
                version: versions[row],
                size_bytes: String(sizes[row]),
                source: parsedJson(String(sources[row]), DownloadSourceSchema),
                downloaded_at: new Date(0),
                reason: reasons[row],
            }));
        }
        return text.includes("JOIN cortex_downloads") ? ledger : [];
    });
}

describe("the lineage of a download", () => {
    beforeEach(() => {
        resetProvenanceRecorderForTests();
        resetSigningForTests(join(tmp(), "prov_key.json"));
        initProvenanceRecording();
    });

    afterEach(() => resetSigningForTests(null));

    for (const { how, link } of [
        { how: "a link", link: DEFAULT_LINK },
        { how: "a copy", link: noLink },
    ]) {
        test(`scenario: The output of a step leads to the download of the file that it read, for a file staged as ${how}`, async () => {
            const url = "https://ftp.ensembl.org/pub/counts.csv";
            const work = await startedWork(link);
            const { analysisId, projectId, session } = await trial();
            setCopyAnswer(projectId, true)._unsafeUnwrap();
            const tree = tmp();
            const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(tree);
            const viewNow = (): ProjectView => {
                const sourceId = getProjectSource(projectId)._unsafeUnwrap()?.source.id;
                const indexRoots =
                    sourceId === undefined
                        ? []
                        : [{ indexRootId: sourceId, name: "Local files", root: { hostPath: join(sourcesDir, sourceId) }, protected: false }];
                return { project: { indexRoots }, output: null, outputsProtected: false, siblings: [] };
            };
            const resolveProjectView = (): Promise<ProjectView> => Promise.resolve(viewNow());
            const readAccess = createReadAccess({ files: keyedDiskFiles({ resolveWorkspaceRoot, resolveProjectView }), resolveProjectView });
            const pool = memoryLedger();
            const tool = createDownloadTool({
                options: { port: portOf(work) },
                pool,
                resolveProjectView,
                readAccess,
                githubToken: () => Promise.resolve(undefined),
                provenance: { emitSessionEvent: createSessionEmit(repliesOf("anthropic")) },
                network: {
                    resolveHost: () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
                    request: () => Promise.resolve({ status: 200, headers: {}, body: Readable.from([Buffer.from("gene")]) }),
                    pause: () => Promise.resolve(),
                },
            });
            const { downloads } = (
                await tool.execute({ source: { kind: "urls", urls: [url] }, reason: "Compare the genes" }, buildToolContext(session))
            )._unsafeUnwrap();
            const downloaded = present(present(downloads[0]).path);

            const step = { runId: "run-1", stepId: "qc" };
            const output = `runs/${step.runId}/${step.stepId}/output/qc.csv`;
            mkdirSync(dirname(join(tree, output)), { recursive: true });
            writeFileSync(join(tree, output), "ok");
            const collector = new ProvenanceCollector(step);
            feedExecFrame({
                collector,
                mountRoot: `/${analysisId}`,
                command: ["python3", "qc.py"],
                callId: "c1",
                exitCode: 0,
                durationMs: 1,
                by: { model: "step-model" },
                provenance: {
                    disabled: false,
                    reads: [{ path: downloaded, layers: ["python"] }],
                    writes: [{ path: `/${analysisId}/${output}`, layers: ["inotify"] }],
                    deletes: [],
                },
            });
            const ofStep = { agentId: "qc-agent", collector, logger: createNoopLogger() };
            const { manifest } = await hashResults({
                ...ofStep,
                stepDir: join(tree, "runs", step.runId, step.stepId),
                results: [{ ...step, path: "output/qc.csv", type: "output", size: 2 }],
            });
            await awaitOk(
                attestInputs(
                    { pool, registry: createDiskStepFiles({ resolveWorkspaceRoot, resolveProjectView }), readAccess },
                    { ...ofStep, workspaceRoot: tree, step: { resourceId: analysisId, ...step }, session, view: viewNow(), startedAtFsMs: Date.now() },
                ),
            );
            await awaitOk(
                createBusArtifactRegistry(repliesOf("anthropic")).register({ resourceId: analysisId, ...step, artifacts: manifest, collector }, session),
            );
            await flushProvenanceAsync();

            const analysis = resolveAnalysisForProv(analysisId)._unsafeUnwrap();
            const view = walkAnalysisLineage(analysis, output, { forward: false, format: "json" })._unsafeUnwrap();
            if (view.format !== "json") throw new Error("the walk gave no graph");
            const { nodes, edges } = view.lineage;
            const read = Object.entries(nodes).flatMap(([qn, node]) => (node.kind === "file" && node.path === downloaded ? [qn] : []));
            expect(read).toHaveLength(1);
            const edgesOfRead = edges.filter(({ from }) => from === read[0]);
            expect(edgesOfRead.map(({ kind }) => kind).sort()).toEqual(["wasDerivedFrom", "wasGeneratedBy"]);
            expect(edgesOfRead.map(({ to }) => nodes[to])).toContainEqual({ kind: "download_source", label: url });
        });
    }
});
