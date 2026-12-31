/** The name of each file that a step read outside its own folder (`execution/step-reads.ts`), with the real tables and a host in memory. */

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { asKept } from "../../__tests__/setup/prov-facts.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { presentGet } from "../../lib/present.js";
import type { CommandAct, StepAct, ToolReadAct } from "../../provenance/collector.js";
import { type FileRead, placesOf } from "../../provenance/file-name.js";
import { seedDataset, seedSessionItem, seedStepItem } from "../../state/__fixtures__/items.js";
import type { FolderDatasetKind } from "../../input-scan/datasets.js";
import type { Querier } from "../../state/db.js";
import type { DatasetKind } from "../../state/file-rows.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { type OutputOrigin, upsertSynthesisOutput } from "../../state/outputs.js";
import { insertRun, queryRun } from "../../state/runs.js";
import { insertStepExecution, updateStepExecution } from "../../state/step-executions.js";
import { HARNESS_PRIVATE_DIR, SYNTHESIS_STEP_ID } from "../../workspace/paths.js";
import type { OutputFolder, PlacedAnalysis, ProjectSibling, ProjectView } from "../../workspace/project-view.js";
import type { ReadAccess } from "../../workspace/read-access.js";
import type { ReadsRecord, ReceivedFile, VersionRead } from "../artifact-registry.js";
import { nameReads, type StepReadsDeps } from "../step-reads.js";

setDefaultTimeout(60_000);

const A = "6f1d2c3b-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const B = "7a1d2c3b-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const C = "8b1d2c3b-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const RUN = "11111111-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const OLD_RUN = "22222222-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const RUN_OF_C = "33333333-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const HASH = `sha256:${"a".repeat(64)}`;
const NAMES: Readonly<Record<string, string>> = { [A]: "A", [B]: "B", [C]: "C", [RUN]: "RUN", [OLD_RUN]: "OLD", [RUN_OF_C]: "OF_C" };

const by = { model: "m" } as const;
const sibling = (analysisId: string, output: OutputFolder | null): ProjectSibling => ({ analysisId, name: "x", output, outputsProtected: false });
const VIEW: ProjectView = {
    project: { indexRoots: [{ indexRootId: "s1", name: "s1", root: { hostPath: "/s1" }, protected: false }] },
    output: { indexRootId: "s1", folder: "out/a" },
    outputsProtected: false,
    siblings: [sibling(B, { indexRootId: "s1", folder: "out/b" })],
};

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
    ({ pool, drop } = await withSchema("step_reads"));
});
afterEach(async () => {
    await pool.query("TRUNCATE cortex_outputs, cortex_runs, cortex_step_executions, cortex_sandbox_leases, cortex_listed_files, cortex_downloads CASCADE");
});
afterAll(async () => {
    await drop();
});

async function startStep(runId: string, stepId: string, analysisId = A): Promise<void> {
    if ((await queryRun(pool, runId))._unsafeUnwrap() === null) {
        (await insertRun(pool, { runId, analysisId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    }
    (await insertStepExecution(pool, { runId, stepId, analysisId, wave: 0, agentId: "x", childWorkflowId: `${runId}-${stepId}` }))._unsafeUnwrap();
}

async function endStep(runId: string, stepId: string, analysisId = A): Promise<void> {
    await startStep(runId, stepId, analysisId);
    (await updateStepExecution(pool, runId, stepId, { status: "completed" }))._unsafeUnwrap();
    // The two clocks have milliseconds.
    await Bun.sleep(2);
}

async function seedDownloads(...paths: readonly string[]): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
         SELECT 'k' || p, 's1', p, 'v2', 1, 'k' || p, p, 1, '{"kind":"url","url":"https://x.org/a"}', 'a1' FROM unnest($1::text[]) AS p`,
        [paths],
    );
}

type Table = "evidence" | "listed" | "downloads";
/** The question of a statement. The one of the downloads also reads the listing. */
const tableOf = (text: string): Table => (text.includes("cortex_downloads") ? "downloads" : text.includes("cortex_listed_files") ? "listed" : "evidence");
const without = (...away: readonly string[]): Querier => ({
    query: (config: { text: string }) => (away.includes(tableOf(config.text)) ? Promise.reject(new Error("the database is away")) : pool.query(config)),
});

const command = (paths: readonly string[], files?: CommandAct["files"]): CommandAct => ({
    kind: "command",
    callId: "c1",
    by,
    command: "x",
    args: [],
    exitCode: 0,
    files: files ?? { reads: paths.map((path) => ({ path, layers: ["preload"] })), writes: [] },
});
const tool = (path: string, version: string | null = "v1", size: number | null = 128, digest: string | null = null): ToolReadAct => ({
    kind: "tool_read",
    path,
    version,
    size,
    digest,
});
const received = (path: string, rest: Partial<ReceivedFile> = {}): ReceivedFile => ({ indexRootId: "s1", path, version: "v1", size: 1, ...rest });
const version: VersionRead = { kind: "version", version: "v1", size: 128 };

type Host = {
    readonly acts?: readonly StepAct[];
    readonly view?: ProjectView;
    readonly versions?: Readonly<Record<string, VersionRead>>;
    readonly record?: ReadsRecord;
    readonly outputs?: readonly PlacedAnalysis[];
    readonly hasMachine?: boolean;
} & Partial<StepReadsDeps>;

async function namesOf(
    paths: readonly string[],
    { acts = [], view = VIEW, versions = {}, record, outputs = [], hasMachine = false, readAccess, ...deps }: Host = {},
) {
    const asked: { versions: (readonly string[])[]; outputs: (readonly OutputFolder[])[] } = { versions: [], outputs: [] };
    const answering: Pick<ReadAccess, "outputsIn"> = {
        outputsIn: (_session, folders) => {
            asked.outputs.push(folders);
            return okAsync(outputs);
        },
    };
    const logger = createCapturingLogger();
    const reads = await nameReads(
        {
            registry: {
                versionsRead: (_step, list) => {
                    asked.versions.push(list);
                    return okAsync(list.map((path) => versions[path] ?? version));
                },
                readsOf: record && (() => okAsync(record)),
            },
            readAccess: readAccess ?? answering,
            leases: { hasLiveSandbox: () => Promise.resolve(hasMachine) },
            pool,
            logger,
            ...deps,
        },
        {
            step: { resourceId: A, runId: RUN, stepId: "now", startedAtFsMs: 0 },
            session: makeSession({ scope: { kind: "analysis", analysisId: A, projectId: "p1" } }),
            view,
            acts: paths.length === 0 ? acts : [command(paths), ...acts],
            leaseKey: "w1",
        },
    );
    return {
        reads,
        word: reads.record,
        inputs: Object.fromEntries([...reads.inputs].map(([path, file]) => [short(path), lineOf(file)])),
        files: reads.files.map(lineOf),
        facts: reads.files.map(({ read: { ranges, digest } }) => ({ ranges, digest })),
        asked,
        logger,
    };
}

const short = (text: string): string => Object.entries(NAMES).reduce((all, [id, name]) => all.replaceAll(id, name), text);
/** `maker:path@version`, then the reason of an unknown read, or the version that the reader received. */
function lineOf({ path, identity, read, download }: FileRead): string {
    const name = short(`${identity.analysisId ?? "-"}:${path}@${identity.version ?? "output"}`);
    return `${name} ${read.unidentified ?? read.version ?? "no version"}${download === undefined ? "" : " downloaded"}`;
}

const STEP_FILE = `runs/${OLD_RUN}/s/de.csv`;

describe("the name of a read", () => {
    test("one output has one name, by each path and by each reader (scenario: Two paths of one output)", async () => {
        await endStep(OLD_RUN, "s");
        await seedStepItem(pool, A, STEP_FILE, { hash: HASH });
        await startStep(RUN, "now");

        const { files, inputs, asked } = await namesOf([STEP_FILE, `/project/s1/out/a/${STEP_FILE}`], { acts: [tool(STEP_FILE)] });

        const name = "A:runs/OLD/s/de.csv@output version:v1";
        expect(files).toEqual([name]);
        expect(asked.outputs).toEqual([]);
        expect(inputs).toEqual({ "runs/OLD/s/de.csv": name, "/project/s1/out/a/runs/OLD/s/de.csv": name });
    });

    test("a file of a step that can still write has the version of the host (scenario: A step that did not end)", async () => {
        await startStep(OLD_RUN, "s");
        await seedStepItem(pool, A, STEP_FILE, { hash: HASH });
        await startStep(RUN, "now");

        expect((await namesOf([STEP_FILE])).files).toEqual(["A:runs/OLD/s/de.csv@version:v1 version:v1"]);
    });

    test("a process with another clock does not change which step ended first (scenario: Two processes with two clocks)", async () => {
        try {
            setSystemTime(new Date(Date.now() + 3_600_000));
            await endStep(OLD_RUN, "s");
        } finally {
            setSystemTime();
        }
        await seedStepItem(pool, A, STEP_FILE, { hash: HASH });
        await startStep(RUN, "now");

        expect((await namesOf([STEP_FILE])).files).toEqual(["A:runs/OLD/s/de.csv@output version:v1"]);
    });

    test("a file of a chat has the name of its row before the host stored it, when a tool read each byte of the row", async () => {
        await startStep(RUN, "now");
        for (const path of ["data/x.csv", "data/y.csv"]) await seedSessionItem(pool, A, path, "t1", HASH);

        const acts = [tool("data/x.csv", "v1", 1, HASH), tool("data/y.csv", "v1", 1, `sha256:${"b".repeat(64)}`)];
        expect((await namesOf([], { acts })).files).toEqual([`A:data/x.csv@${HASH} version:v1`, "A:data/y.csv@version:v1 version:v1"]);
    });

    test("one version of a file of a chat has one name, by each reader of the step, when a tool read each byte of the row (scenario: A file of a chat that a tool and a command read)", async () => {
        await startStep(RUN, "now");
        const [x, y] = ["conversation-sessions/t1/derived/x.csv", "data/y.csv"];
        for (const path of [x, y]) await seedSessionItem(pool, A, path, "t1", HASH);
        const other = `/project/s1/out/a/${x}`;
        const v1: VersionRead = { ...version, size: 1 };

        const { files, inputs } = await namesOf([x, other, y], {
            acts: [tool(x, "v1", 1, HASH), tool(y, "v1", 1, HASH)],
            versions: { [`/${A}/${x}`]: v1, [other]: v1, [`/${A}/${y}`]: { ...v1, version: "v2" } },
        });

        const name = `A:${x}@${HASH} version:v1`;
        expect(files).toEqual([name, `A:${y}@${HASH} version:v1`, `A:${y}@version:v2 version:v2`]);
        expect(inputs).toEqual({ [x]: name, [short(other)]: name, [y]: `A:${y}@version:v2 version:v2` });
    });

    test("the record of the host names a version as the tool of the step that read it whole", async () => {
        await startStep(RUN, "now");
        const file = "conversation-sessions/t1/derived/x.csv";
        await seedSessionItem(pool, A, file, "t1", HASH);
        const path = `/project/s1/out/a/${file}`;
        const ranges = { unit: "bytes", spans: [[0, 0]] } as const;
        const record: ReadsRecord = { kind: "known", files: [received(`out/a/${file}`, { ranges })], isEndMissing: false };

        const { files, inputs, facts } = await namesOf([path], { acts: [tool(file, "v1", 1, HASH)], record });

        const name = `A:${file}@${HASH} version:v1`;
        expect({ files, inputs, facts }).toEqual({ files: [name], inputs: { [short(path)]: name }, facts: [{ ranges, digest: undefined }] });
    });

    test("a file of a chat has the name of its row only at the version of the row", async () => {
        await startStep(RUN, "now");
        for (const path of ["data/x.csv", "data/y.csv"]) await seedSessionItem(pool, A, path, "t1", HASH);
        await pool.query("UPDATE cortex_outputs SET stored_version = CASE path WHEN 'data/x.csv' THEN 'v1' ELSE 'v0' END");

        expect((await namesOf([], { acts: [tool("data/x.csv", "v1", 1), tool("data/y.csv", "v1", 1)] })).files).toEqual([
            `A:data/x.csv@${HASH} version:v1`,
            "A:data/y.csv@version:v1 version:v1",
        ]);
    });

    test("the host names the analysis of an output folder that the view does not have (scenario: An analysis outside the list)", async () => {
        const output = `runs/${RUN_OF_C}/s/de.csv`;
        await endStep(RUN_OF_C, "s", C);
        await seedStepItem(pool, C, output, { hash: HASH });
        await startStep(RUN, "now");
        const folder = { indexRootId: "s1", folder: "out/c" };

        const { files, asked } = await namesOf([`/project/s1/out/c/${output}`, "/project/s1/raw/x.csv"], { outputs: [sibling(C, folder)] });

        expect(asked.outputs).toEqual([[folder]]);
        expect(files).toEqual(["C:runs/OF_C/s/de.csv@output version:v1", "-:/project/s1/raw/x.csv@version:v1 version:v1"]);
    });

    test("the answer of the host counts for an analysis that the view lists with no output, for one that moved, and for the own one", async () => {
        await startStep(RUN, "now");
        const view = { ...VIEW, output: null, siblings: [sibling(B, { indexRootId: "s1", folder: "out/b" }), sibling(C, null)] };
        const outputs = [
            { analysisId: A, output: { indexRootId: "s1", folder: "out/a" } },
            { analysisId: B, output: { indexRootId: "s1", folder: "new/b" } },
            { analysisId: C, output: { indexRootId: "s1", folder: "out/c" } },
        ];

        const { files } = await namesOf(
            ["out/a", "out/b", "new/b", "out/c"].map((folder) => `/project/s1/${folder}/${STEP_FILE}`),
            { view, outputs },
        );

        expect(files).toEqual([
            "A:runs/OLD/s/de.csv@version:v1 version:v1",
            "B:runs/OLD/s/de.csv@version:v1 version:v1",
            "C:runs/OLD/s/de.csv@version:v1 version:v1",
        ]);
    });

    test("a file of the own step is no file of another place, by each path (scenario: The own step at its path in the index root)", async () => {
        await startStep(RUN, "now");
        const own = `runs/${RUN}/now/own.csv`;
        await seedStepItem(pool, A, own, { hash: HASH });
        await seedStepItem(pool, A, `runs/${RUN}/now/late.csv`, { hash: HASH });
        const folder = `/project/s1/out/a/runs/${RUN}/now`;
        const [stored, late, probe] = [`${folder}/own.csv`, `${folder}/late.csv`, `${folder}/probe.csv`];
        const outputs = [{ analysisId: A, output: { indexRootId: "s1", folder: "out/a" } }];

        for (const view of [VIEW, { ...VIEW, output: null }]) {
            const { files, inputs } = await namesOf([own, `runs/${RUN}/now`, stored, late, probe, folder, `/${B}/${own}`], {
                view,
                outputs,
                versions: { [late]: { kind: "absent" }, [probe]: { kind: "absent" } },
                acts: [tool(own), tool(stored)],
                record: { kind: "known", files: [received(`out/a/${own}`, { version: "v2" })], isEndMissing: false },
            });

            const ofB = "B:runs/RUN/now/own.csv@version:v1 version:v1";
            expect(files).toEqual([ofB]);
            expect(inputs).toEqual({
                [short(stored)]: "A:runs/RUN/now/own.csv@unknown:RUN/now no-version",
                [short(late)]: "A:runs/RUN/now/late.csv@unknown:RUN/now absent",
                [short(folder)]: "A:runs/RUN/now@unknown:RUN/now no-version",
                [short(`/${B}/${own}`)]: ofB,
            });
        }
    });

    test("with no answer about the folder, the file never gets the name of a file of the project", async () => {
        await startStep(RUN, "now");
        const readAccess = { outputsIn: () => errAsync({ kind: "port_failed", cause: new Error("x") } as const) };

        const { files, word } = await namesOf([`/project/s1/out/c/${STEP_FILE}`, "/project/s1/raw/x.csv"], { readAccess });

        expect(files).toEqual(["-:/project/s1/out/c/runs/OLD/s/de.csv@unknown:RUN/now no-answer", "-:/project/s1/raw/x.csv@version:v1 version:v1"]);
        expect(word).toBe("no-answer");
    });

    test("a list with too many folders gets no question about them (scenario: A list of too many folders)", async () => {
        await startStep(RUN, "now");
        const pathsOf = (count: number) => Array.from({ length: count }, (_, index) => `/project/s1/p${String(index)}/${STEP_FILE}`);
        const atLimit = await namesOf([...pathsOf(1_000), "/project/s1/raw/x.csv"]);
        const pastLimit = await namesOf([...pathsOf(1_001), "/project/s1/raw/x.csv"]);

        expect(atLimit.asked.outputs.map((folders) => folders.length)).toEqual([1_000]);
        expect(atLimit.word).toBe("no-host-record");
        expect(pastLimit.asked.outputs).toEqual([]);
        expect(pastLimit.files.filter((line) => line.endsWith("no-answer"))).toHaveLength(1_001);
        expect(pastLimit.files.at(-1)).toBe("-:/project/s1/raw/x.csv@version:v1 version:v1");
        expect(pastLimit.word).toBe("no-answer");
    });

    test("forged paths with many folders do not block the process", async () => {
        await startStep(RUN, "now");
        const forgedOf = (part: string) => Array.from({ length: 100 }, (_, index) => `/project/s1/${String(index)}/${part.repeat(64_000 / part.length)}x`);

        const { files } = await namesOf([...forgedOf("a/"), ...forgedOf(`runs/${OLD_RUN}/`)]);

        expect(files).toHaveLength(200);
    }, 10_000);

    test("forged paths that share their folders do not block the process, and no question names a folder that no view can name", async () => {
        await startStep(RUN, "now");
        const forged = Array.from({ length: 400 }, (_, index) => `/project/s1/${`runs/${OLD_RUN}/`.repeat(999)}${String(index)}`);

        const start = performance.now();
        const { files, asked } = await namesOf([...forged, `/project/s1/out/z/${STEP_FILE}`]);
        const elapsedMs = performance.now() - start;

        expect(files).toHaveLength(401);
        const folders = asked.outputs.flat().map(({ folder }) => folder);
        const lengths = folders.map((folder) => folder.length);
        expect(folders).toContain("out/z");
        expect(lengths.length).toBeGreaterThan(20);
        expect(Math.max(...lengths)).toBeLessThanOrEqual(1_024);
        // A look at each folder of each path takes more than 5 s.
        expect(elapsedMs).toBeLessThan(2_500);
    }, 30_000);

    test("a project with many analyses costs no more for each path", () => {
        // Each length that a folder can have, because a look at each length also costs time.
        const siblingsOf = (count: number) =>
            Array.from({ length: count }, (_, index) => ({
                analysisId: `${String(index).padStart(8, "0")}${A.slice(8)}`,
                output: { indexRootId: "s1", folder: `outputs/${String(index).padStart(5 + (index % 1_000), "0")}` },
            }));
        const paths = Array.from({ length: 10_000 }, (_, index) => `/project/s1/raw/data/${String(index)}.csv`);
        const [few, many] = [placesOf(A, siblingsOf(1_000)), placesOf(A, siblingsOf(20_000))];
        const msOf = (places: ReturnType<typeof placesOf>): number => {
            const start = performance.now();
            const named = paths.map((path) => places(path)?.path);
            const elapsedMs = performance.now() - start;
            expect(named).toEqual(paths);
            return elapsedMs;
        };

        const rounds = Array.from({ length: 5 }, () => ({ few: msOf(few), many: msOf(many) }));

        // The best round of each one, because another process can slow each round. One look at each analysis takes 20 times as long.
        expect(Math.min(...rounds.map((round) => round.many))).toBeLessThan(5 * Math.min(...rounds.map((round) => round.few)));
    });

    test("each path that is no file of an analysis or of the project is no read", async () => {
        const { files, inputs, asked } = await namesOf(["/usr/lib/python3/x.py", "/tmp/x", `runs/${RUN}/now/own.csv`, "/project/s1", "/project"], {
            acts: [tool(`runs/${RUN}/now/own.csv`)],
        });

        expect({ files, inputs, asked }).toEqual({ files: [], inputs: {}, asked: { versions: [], outputs: [] } });
    });
});

describe("a read that nobody can identify (scenario: A read with no known version)", () => {
    const P = "/project/s1/raw/x.csv";
    const unknown = (reason: string, path = P): string => `-:${path}@unknown:RUN/now ${reason}`;

    test("each answer of the host has its reason", async () => {
        const cases: readonly (readonly [VersionRead, string])[] = [
            [{ kind: "unknown" }, "no-version"],
            [{ kind: "unknown", now: { version: "v2", size: 1 } }, "version-changed"],
        ];
        for (const [answer, reason] of cases) expect((await namesOf([P], { versions: { [P]: answer } })).files).toEqual([unknown(reason)]);
    });

    test("a path outside the view and a record of the harness get no question", async () => {
        const records = [`/project/s1/${HARNESS_PRIVATE_DIR}/x.json`, `/project/s1/out/b/${HARNESS_PRIVATE_DIR}/x.json`];
        const { files, asked } = await namesOf(["/project/s9/x.csv", ...records, `/${B}/${HARNESS_PRIVATE_DIR}/x.json`, `/${C}/data/x.csv`]);

        expect(files).toEqual([
            unknown("not-in-view", "/project/s9/x.csv"),
            ...records.map((path) => unknown("not-in-view", path)),
            `B:${HARNESS_PRIVATE_DIR}/x.json@unknown:RUN/now not-in-view`,
            "C:data/x.csv@unknown:RUN/now not-in-view",
        ]);
        expect(asked.versions).toEqual([]);
    });

    test("an absent path is a read only when a row or a read tool shows a file there (scenario: A path with no file)", async () => {
        await seedSessionItem(pool, A, "data/lost.csv", "t1", HASH);
        (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
        await pool.query(
            "INSERT INTO cortex_listed_files (index_root_id, path, shape, version, size_bytes, modified_at) VALUES ('s1', 'raw/lost.csv', 'file', 'v1', 1, now()), ('s1', 'raw/lost.csv ', 'file', 'v1', 1, now())",
        );
        const store = `runs/${OLD_RUN}/s/work/cells.zarr`;
        await seedDataset(pool, A, store, { dataset: "zarr" });
        await seedDownloads("dl/lost.csv");
        const paths = [
            "data/lost.csv",
            "data/probe.py",
            store,
            "/project/s1/raw/lost.csv",
            "/project/s1/raw/lost.csv ",
            "/project/s1/raw/probe.py",
            "/project/s1/raw/read.csv",
            "/project/s1/dl/lost.csv",
        ];
        const absent = Object.fromEntries(paths.map((path) => [path.startsWith("/") ? path : `/${A}/${path}`, { kind: "absent" } as const]));

        const { inputs, files, word } = await namesOf(paths, { versions: absent, acts: [tool("/project/s1/raw/read.csv", "v7")] });

        // The tool proves its own read only, thus the file that the tool and the command read has two names.
        expect(new Set(files)).toEqual(new Set([...Object.values(inputs), "-:/project/s1/raw/read.csv@version:v7 version:v7"]));
        expect(inputs).toEqual({
            "data/lost.csv": "A:data/lost.csv@unknown:RUN/now absent",
            "/project/s1/dl/lost.csv": unknown("absent", "/project/s1/dl/lost.csv"),
            "/project/s1/raw/lost.csv": unknown("absent", "/project/s1/raw/lost.csv"),
            "/project/s1/raw/lost.csv ": unknown("absent", "/project/s1/raw/lost.csv "),
            "/project/s1/raw/read.csv": unknown("absent", "/project/s1/raw/read.csv"),
        });
        expect(word).toBe("no-host-record");
    });

    test("a tool read from before the log has no version, and neither has an empty one", async () => {
        expect((await namesOf([], { acts: [tool(P, null)] })).files).toEqual([unknown("no-version")]);
        for (const text of ["", "v\ud800"])
            expect((await namesOf([P], { versions: { [P]: { kind: "version", version: text, size: 1 } } })).files).toEqual([unknown("no-version")]);
    });
});

test("a file that the step downloaded has the version of now and its source (scenario: A downloaded file)", async () => {
    await seedDownloads("dl/a.csv", "dl/b.csv", "dl/c.csv", "dl/d.csv ");
    const now = (version: string) => ({ kind: "unknown", now: { version, size: 1 } }) as const;

    const { files } = await namesOf(["/project/s1/dl/a.csv", "/project/s1/dl/b.csv", "/project/s1/dl/c.csv", "/project/s1/dl/d.csv "], {
        versions: {
            "/project/s1/dl/a.csv": now("v2"),
            "/project/s1/dl/b.csv": now("v3"),
            "/project/s1/dl/c.csv": { kind: "version", version: "v3", size: 1 },
            "/project/s1/dl/d.csv ": now("v2"),
        },
    });

    expect(files).toEqual([
        "-:/project/s1/dl/a.csv@version:v2 version:v2 downloaded",
        "-:/project/s1/dl/b.csv@unknown:RUN/now version-changed",
        // Somebody replaced the file of the download before the step read it.
        "-:/project/s1/dl/c.csv@version:v3 version:v3",
        "-:/project/s1/dl/d.csv @version:v2 version:v2 downloaded",
    ]);
});

describe("the record of the host", () => {
    const known = (...files: readonly ReceivedFile[]): ReadsRecord => ({ kind: "known", files, isEndMissing: false });
    const bytes = (...spans: (readonly [number, number])[]) => ({ unit: "bytes", spans }) as const;
    const D = `blake3-256k:${"b".repeat(64)}`;

    test("it gives the version, the parts, and the digest of a file, and the input of the command has only the version", async () => {
        const { files, facts, inputs, asked } = await namesOf(["/project/s1/x.csv", "/project/s1/y.csv"], {
            record: known(received("x.csv", { version: "v5", digest: D, ranges: bytes([0, 9]) })),
        });

        expect(files).toEqual(["-:/project/s1/x.csv@version:v5 version:v5", "-:/project/s1/y.csv@version:v1 version:v1"]);
        expect(facts).toEqual([
            { ranges: bytes([0, 9]), digest: D },
            { ranges: undefined, digest: undefined },
        ]);
        expect(asked.versions).toEqual([["/project/s1/y.csv"]]);
        expect(inputs["/project/s1/x.csv"]).toBe("-:/project/s1/x.csv@version:v5 version:v5");
    });

    test("a file with two versions in the record has an unknown one", async () => {
        const record = known(received("x.csv"), received("x.csv", { version: "v2" }), received("x.csv"));
        expect((await namesOf([], { record })).files).toEqual(["-:/project/s1/x.csv@unknown:RUN/now version-changed"]);
    });

    test("a path has its canonical form, and a file outside the view of the step has no version", async () => {
        const outside = [received("x.csv", { indexRootId: "s9" }), received(`${HARNESS_PRIVATE_DIR}/x.json`)];
        const { files, inputs, asked } = await namesOf(["/project/s1/x.csv", "/project/s9/x.csv"], {
            record: known(received("a/../x.csv", { version: "v5" }), received("x.csv ", { version: "v6" }), ...outside),
        });
        expect(files).toEqual([
            "-:/project/s1/x.csv@version:v5 version:v5",
            // The name of a file can end with a blank.
            "-:/project/s1/x.csv @version:v6 version:v6",
            "-:/project/s9/x.csv@unknown:RUN/now not-in-view",
            `-:/project/s1/${HARNESS_PRIVATE_DIR}/x.json@unknown:RUN/now not-in-view`,
        ]);
        expect(inputs["/project/s9/x.csv"]).toBe("-:/project/s9/x.csv@unknown:RUN/now not-in-view");
        expect(asked.versions).toEqual([]);
    });

    test("a record of another form is no answer, and the host gives the versions of the commands (scenario: A record of another form)", async () => {
        const file = received("x.csv", { version: "v5" });
        const spans = [[0, 9]];
        const wrong: readonly unknown[] = [
            null,
            { kind: "known", files: [file] },
            { kind: "known", files: null, isEndMissing: false },
            { kind: "refused" },
            ...[
                { ranges: null },
                { ranges: { unit: "lines", spans } },
                { ranges: { unit: "bytes", spans: [[0]] } },
                { digest: 7 },
                { version: null },
                { size: "1" },
                { path: "../../etc/x" },
                { path: "../s2/x.csv" },
                { path: "" },
                { path: "a\0b" },
                { path: "a\ud800b" },
                { indexRootId: "s1/raw" },
            ].map((part) => ({ kind: "known", files: [file, { ...file, ...part }], isEndMissing: false })),
        ];
        for (const given of wrong) {
            // SAFETY: a host in another language or of another version can break the type, and these records do.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
            const record = given as ReadsRecord;
            const { files, word } = await namesOf(["/project/s1/x.csv"], {
                registry: { versionsRead: (_s, paths) => okAsync(paths.map(() => version)), readsOf: () => okAsync(record) },
            });
            expect({ record, files, word }).toEqual({ record, files: ["-:/project/s1/x.csv@version:v1 version:v1"], word: "no-answer" });
        }
    });

    const partsOf = async (...parts: readonly Partial<ReceivedFile>[]) =>
        (await namesOf([], { record: known(...parts.map((part) => received("x.csv", part))) })).facts;
    const NONE = { ranges: undefined, digest: undefined };

    test("two parts of one file are one part, with no digest (scenario: Two parts of one file)", async () => {
        const parts = await partsOf({ ranges: bytes([40, 49], [0, 9]), digest: D }, { ranges: bytes([10, 19], [45, 60]), digest: D });
        expect(parts).toEqual([{ ranges: bytes([0, 19], [40, 60]), digest: undefined }]);
        expect(await partsOf({ ranges: bytes([0, 49]) }, { ranges: bytes([10, 19]) })).toEqual([{ ranges: bytes([0, 49]), digest: undefined }]);
    });

    test("nobody can add pages to bytes, in each order of the parts, and a whole read with a digest says more than all parts", async () => {
        const pages = { ranges: { unit: "pages", spans: [[1, 2]] }, digest: D } as const;
        const [first, last, whole] = [{ ranges: bytes([0, 9]), digest: D }, { ranges: bytes([20, 29]), digest: D }, { digest: D }];
        for (const parts of [
            [first, pages],
            [pages, first],
            [first, pages, last],
            [first, last, pages],
            [first, {}],
            [{}, {}],
        ])
            expect(await partsOf(...parts)).toEqual([NONE]);
        for (const parts of [
            [first, whole],
            [whole, first],
            [first, pages, whole],
            [{}, whole],
        ])
            expect(await partsOf(...parts)).toEqual([{ ranges: undefined, digest: D }]);
    });

    test("two parts of one output by two paths are one part, when the output moved during the step", async () => {
        const outputs = [{ analysisId: B, output: { indexRootId: "s1", folder: "new/b" } }];
        const [one, two] = [received(`out/b/${STEP_FILE}`, { ranges: bytes([0, 9]) }), received(`new/b/${STEP_FILE}`, { ranges: bytes([10, 19]) })];

        const { files, facts } = await namesOf([], { outputs, record: known(one, two) });

        expect(files).toEqual(["B:runs/OLD/s/de.csv@version:v1 version:v1"]);
        expect(facts).toEqual([{ ranges: bytes([0, 19]), digest: undefined }]);
    });

    test("the parts of two versions of one output are no parts of one read", async () => {
        await endStep(OLD_RUN, "s");
        await seedStepItem(pool, A, STEP_FILE, { hash: HASH });
        await startStep(RUN, "now");
        const outputs = [{ analysisId: A, output: { indexRootId: "s1", folder: "new/a" } }];
        const [one, two] = [
            received(`out/a/${STEP_FILE}`, { size: 128, ranges: bytes([0, 9]) }),
            received(`new/a/${STEP_FILE}`, { version: "v2", size: 128, ranges: bytes([10, 19]) }),
        ];

        const { files, facts } = await namesOf([], { outputs, record: known(one, two) });

        expect(files).toEqual(["A:runs/OLD/s/de.csv@output version:v1"]);
        expect(facts).toEqual([NONE]);

        // With no answer of the outputs, the two reads have no name, and one of the two paths can have changed during the step.
        const again = received(`out/a/${STEP_FILE}`, { version: "v3", size: 128, ranges: bytes([0, 9]) });
        for (const read of [
            [one, two],
            [one, again, two],
            [two, one, again],
            [{ ...one, ranges: undefined, digest: D }, two],
        ]) {
            const nameless = await namesOf([], { outputs, record: known(...read), pool: without("evidence") });
            expect(nameless.files.map((line) => line.split(" ")[0])).toEqual(["A:runs/OLD/s/de.csv@unknown:RUN/now"]);
            expect(nameless.facts).toEqual([NONE]);
        }
    });

    test("a digest or a range that no entry can hold costs only itself (scenario: A digest of another form)", async () => {
        const HEX = "b".repeat(64);
        for (const digest of ["blake3:0a", HEX, `BLAKE3:${HEX}`, `blake3:${HEX.toUpperCase()}`, `blake3:${"b".repeat(129)}`, "none", ""])
            expect(await partsOf({ ranges: bytes([0, 9]), digest })).toEqual([{ ranges: bytes([0, 9]), digest: undefined }]);
        const many = (count: number) => bytes(...Array.from({ length: count }, (_, index) => [3 * index, 3 * index] as const));
        const pagesFrom0 = { unit: "pages", spans: [[0, 1]] } as const;
        for (const ranges of [bytes([9, 0]), bytes([-1, 0]), bytes([0, 1.5]), bytes([0, 1e21]), pagesFrom0, many(10_001)])
            expect(await partsOf({ ranges, digest: D })).toEqual([NONE]);
        expect(await partsOf({ ranges: many(10_000), digest: D })).toEqual([{ ranges: many(10_000), digest: D }]);
        expect(await partsOf({ ranges: many(10_000) }, { ranges: bytes([90_000, 90_000]) })).toEqual([NONE]);
    });

    test("the log takes each read of the record", async () => {
        const { reads } = await namesOf([], {
            record: known(
                received("a.csv", { digest: "blake3:0a" }),
                received("b.csv", { ranges: bytes([0, 1.5]), digest: D }),
                received("c.csv", { version: "" }),
                received("d.csv", { version: "v\ud800" }),
            ),
        });

        const place = { analysisId: A, runId: RUN, stepId: "now" };
        expect(asKept(reads.files.map((file) => ({ type: "step_file_read", ...place, file }))).map(({ gap }) => gap)).toEqual([null, null, null, null]);
    });
});

describe("the word of the reads (scenario: The word of the reads of a step)", () => {
    const complete: ReadsRecord = { kind: "known", files: [], isEndMissing: false };
    const cut = command([], "truncated");

    test("it is the first one that is true", async () => {
        const cases: readonly (readonly [string, Host])[] = [
            ["complete", { record: complete }],
            ["no-host-record", {}],
            ["no-frame", { record: complete, acts: [command([], "no-frame")] }],
            ["truncated", { record: complete, acts: [command([], "no-frame"), cut] }],
            ["disabled", { record: complete, acts: [cut, command([], "disabled")] }],
            ["end-missing", { record: complete, acts: [cut], hasMachine: true }],
            ["end-missing", { record: { ...complete, isEndMissing: true } }],
            ["too_long", { record: { kind: "refused", reason: "too_long" }, acts: [cut] }],
            ["refused", { record: { kind: "refused", reason: "complete" } }],
            ["refused", { record: { kind: "refused", reason: "The file /x of Ann is damaged" } }],
        ];
        for (const [word, host] of cases) expect((await namesOf([], host)).word).toBe(word);
    });

    test("a machine that goes after the host gave its record can have read more", async () => {
        const asked: string[] = [];
        const { word } = await namesOf([], {
            leases: { hasLiveSandbox: ({ leaseKey }) => Promise.resolve(asked.push(`the machine of ${String(leaseKey)}`) > 1) },
            registry: { versionsRead: () => okAsync([]), readsOf: () => okAsync((asked.push("the record"), complete)) },
        });

        expect({ word, asked }).toEqual({ word: "complete", asked: ["the machine of w1", "the record"] });
    });
});

describe("each combination of a place, an answer, a second reader, and a question that fails", () => {
    /** The kinds come from the closed types of the code, thus a new shape, a new writer, or a new answer of a host breaks the typecheck here. */
    type Kind = {
        /** The folder of the file below the tree of its analysis, and below the index root. */
        readonly tree?: string;
        readonly root?: string;
        /** The end of the path of the file, and the one of its row when the row is at another path. */
        readonly end?: string;
        readonly row?: {
            readonly table: "output" | "listed" | "download";
            readonly end?: string;
            readonly shape?: "file" | DatasetKind;
            readonly by?: OutputOrigin["by"];
            /** The size of the output, when it is not the one of the read. */
            readonly size?: number;
        };
        /** The row says that a file is at the path. */
        readonly isShown?: true;
        /** The output gives its name to a read of each version, or only of the version of its row. */
        readonly speaks?: "always" | "at-v1";
        readonly isOutsideView?: true;
        readonly isFolderAsked?: true;
    };
    const step = (folder: string, rest: Omit<Kind, "tree" | "root"> = {}): Kind => ({
        tree: `runs/${OLD_RUN}/${folder}`,
        root: `out/a/runs/${OLD_RUN}/${folder}`,
        ...rest,
    });

    const OUTPUTS: Readonly<Record<OutputOrigin["by"], Kind>> = {
        step: step("done", { row: { table: "output" }, isShown: true, speaks: "always" }),
        run: { tree: `runs/${OLD_RUN}`, root: `out/a/runs/${OLD_RUN}`, row: { table: "output", by: "run" }, isShown: true, speaks: "always" },
        thread: { tree: "data", row: { table: "output", by: "thread" }, isShown: true, speaks: "at-v1" },
    };
    const MEMBERS: Readonly<Record<FolderDatasetKind, string>> = { zarr: "/X/c/0/0", "10x": "/matrix.mtx.gz", dicom: "/1.dcm" };
    /** Whether a row with the shape says that a file is at its path. */
    const LISTED: Readonly<Record<"file" | DatasetKind, true | undefined>> = { file: true, indexed: true, zarr: undefined, "10x": undefined, dicom: undefined };
    const DATASETS = ["zarr", "10x", "dicom"] as const satisfies readonly FolderDatasetKind[];
    const SHAPES = ["file", "indexed", ...DATASETS] as const satisfies readonly ("file" | DatasetKind)[];

    const KINDS: Readonly<Record<string, Kind>> = {
        ...Object.fromEntries(Object.entries(OUTPUTS).map(([by, kind]) => [`an output of a ${by} that ended`, kind])),
        ...Object.fromEntries(
            DATASETS.map((shape) => [
                `a member of a ${shape}`,
                step("done", { end: MEMBERS[shape], row: { table: "output", end: "", shape }, speaks: "always" }),
            ]),
        ),
        ...Object.fromEntries(SHAPES.map((shape) => [`a listed ${shape}`, { root: `raw/${shape}`, row: { table: "listed", shape }, isShown: LISTED[shape] }])),
        "an index file": { root: "raw/index", end: ".bam.bai", row: { table: "listed", end: ".bam", shape: "indexed" }, isShown: true },
        "an index file that the listing does not have": { root: "raw/noindex", end: ".bam.bai", row: { table: "listed", end: ".bam" } },
        "an output that somebody replaced with another size": step("done/size", { row: { table: "output", size: 7 }, isShown: true }),
        "a file with no output in the folder of a step that ended": step("done/bare"),
        "a file with no output that the index root lists": step("done/listed", { row: { table: "listed" }, isShown: true }),
        "a file with no output that a download placed": step("done/dl", { row: { table: "download" }, isShown: true }),
        "an output of a step that runs": step("open", { row: { table: "output" }, isShown: true }),
        "a file of a chat with no output": { tree: "data/bare" },
        "an output of an analysis that the view does not name": {
            root: `out/c/runs/${RUN_OF_C}/done`,
            row: { table: "output" },
            isShown: true,
            speaks: "always",
            isFolderAsked: true,
        },
        "a file of the project": { root: "raw" },
        "a download": { root: "dl", row: { table: "download" }, isShown: true },
        "a file outside the view": { root: "../s9", isOutsideView: true },
        "a record of the harness": { root: HARNESS_PRIVATE_DIR, isOutsideView: true },
    };
    const GIVEN: { readonly [K in VersionRead["kind"]]: Readonly<Record<string, Extract<VersionRead, { kind: K }>>> } = {
        version: { v1: version, v3: { ...version, version: "v3" }, "an empty version": { ...version, version: "" } },
        absent: { absent: { kind: "absent" } },
        unknown: {
            unknown: { kind: "unknown" },
            "unknown, now v2": { kind: "unknown", now: { version: "v2", size: 128 } },
            "unknown, now v3": { kind: "unknown", now: { version: "v3", size: 128 } },
        },
    };
    const ANSWERS: Readonly<Record<string, VersionRead | "recorded" | "recorded-twice">> = {
        ...Object.fromEntries(Object.values(GIVEN).flatMap((given) => Object.entries<VersionRead>(given))),
        recorded: "recorded",
        "recorded with two versions": "recorded-twice",
    };
    /** Who else read the file. `answer`: a command opened its other path, and the host says this about it. */
    type Second = { readonly by?: "tool" | "record"; readonly answer?: VersionRead; readonly isOtherPath: boolean };
    const SECOND: Readonly<Record<string, Second>> = {
        nobody: { isOtherPath: false },
        "a tool": { by: "tool", isOtherPath: false },
        "a tool by the other path": { by: "tool", isOtherPath: true },
        "the record by the other path": { by: "record", isOtherPath: true },
        ...Object.fromEntries(
            Object.values(GIVEN).flatMap((given) =>
                Object.entries<VersionRead>(given).map(([name, answer]) => [`a command by the other path: ${name}`, { answer, isOtherPath: true }]),
            ),
        ),
    };
    const QUESTIONS = ["evidence", "listed", "downloads", "outputsIn", "versionsRead"] as const;
    type Question = (typeof QUESTIONS)[number];

    const rootPath = (root: string, name: string): string => new URL(`file:///project/s1/${root}/${name}`).pathname;
    const CASES = Object.entries(KINDS)
        .flatMap(([kind, place]) =>
            (["tree", "root"] as const).flatMap((form) =>
                Object.entries(ANSWERS).flatMap(([answer, given]) =>
                    Object.entries(SECOND).flatMap(([name, second]) => {
                        const other = form === "tree" ? "root" : "tree";
                        // The record of a host names the files of an index root only.
                        if (place[form] === undefined || (typeof given === "string" && form === "tree")) return [];
                        if (second.isOtherPath && (place[other] === undefined || (second.by === "record" && other === "tree"))) return [];
                        return [{ kind, place, form, answer, given, name, second } as const];
                    }),
                ),
            ),
        )
        .map((one, index) => {
            const at = (end = ".csv") => {
                const name = `${String(index)}${end}`;
                const tree = `${one.place.tree ?? `runs/${RUN_OF_C}/done`}/${name}`;
                return { tree, root: rootPath(one.place.root ?? "", name) };
            };
            const [file, row] = [at(one.place.end), at(one.place.row?.end ?? one.place.end)];
            const paths = { tree: `/${A}/${file.tree}`, root: file.root };
            return { ...one, below: file.tree, row, path: paths[one.form], otherPath: paths[one.form === "tree" ? "root" : "tree"] };
        });
    type Case = (typeof CASES)[number];

    const recordOf = (path: string, text: string): ReceivedFile => {
        const [, , indexRootId = "", ...rest] = path.split("/");
        return { indexRootId, path: rest.join("/"), version: text, size: 128 };
    };

    async function readAll(failed: ReadonlySet<Question>) {
        const away = { outputsIn: () => errAsync({ kind: "port_failed", cause: new Error("the host is away") } as const) };
        const files = CASES.flatMap(({ given, second, path, otherPath }) => [
            ...(given === "recorded" ? [recordOf(path, "v5")] : given === "recorded-twice" ? [recordOf(path, "v5"), recordOf(path, "v6")] : []),
            ...(second.by === "record" ? [recordOf(otherPath, "v7")] : []),
        ]);
        const byOther = CASES.flatMap(({ second, otherPath }) => (second.answer === undefined ? [] : [[otherPath, second.answer] as const]));
        const answers = new Map([...CASES.flatMap(({ path, given }) => (typeof given === "string" ? [] : [[path, given] as const])), ...byOther]);
        return namesOf([], {
            acts: [
                command([...CASES.map(({ path }) => path), ...byOther.map(([path]) => path)]),
                ...CASES.flatMap(({ second, path, otherPath }) => (second.by === "tool" ? [tool(second.isOtherPath ? otherPath : path, "v8")] : [])),
            ],
            registry: {
                versionsRead: (_step, paths) =>
                    failed.has("versionsRead")
                        ? errAsync({ reason: "away", suspend: false })
                        : okAsync(paths.map((path) => presentGet(answers, path, "the answer for the path"))),
                readsOf: () => okAsync({ kind: "known", files, isEndMissing: false }),
            },
            pool: without(...failed),
            outputs: [{ analysisId: C, output: { indexRootId: "s1", folder: "out/c" } }],
            readAccess: failed.has("outputsIn") ? away : undefined,
        });
    }

    /** The name of the input of the command by the spec: `no read`, the reason, `output`, or the version. */
    function expectedOf({ place, form, given, second }: Case, failed: ReadonlySet<Question>): string {
        const isIn = (question: Question): boolean => !failed.has(question);
        if (place.isOutsideView) return "not-in-view";
        if (place.isFolderAsked && !isIn("outputsIn")) return "no-answer";
        if (given === "recorded-twice") return "version-changed";
        if (given !== "recorded" && !isIn("versionsRead")) return "no-answer";

        // A row of an index root counts when somebody opened the path of the file there.
        const isRootOpen = form === "root" || second.isOtherPath;
        const isOfAnalysis = place.tree !== undefined || place.isFolderAsked === true;
        const { by, answer } = second;
        const isAnswerFile = answer?.kind === "version" || (answer?.kind === "unknown" && answer.now !== undefined);
        const isSeen = by !== undefined || (isAnswerFile && isIn("versionsRead"));
        const isRowOpen = { output: isIn("evidence"), listed: isRootOpen && isIn("listed"), download: isRootOpen && isIn("downloads") };
        const isRowThere = place.isShown === true && place.row !== undefined && isRowOpen[place.row.table];
        const isTableAway = (isOfAnalysis && !isIn("evidence")) || (isRootOpen && (!isIn("listed") || !isIn("downloads")));

        if (given !== "recorded" && given.kind === "absent") return isSeen || isRowThere ? "absent" : isTableAway ? "no-answer" : "no read";
        if (given !== "recorded" && given.kind === "unknown") {
            if (given.now === undefined) return "no-version";
            if (isRootOpen && !isIn("downloads")) return "no-answer";
            if (place.row?.table !== "download" || !isRootOpen || given.now.version !== "v2") return "version-changed";
        }
        const text = given === "recorded" ? "v5" : given.kind === "version" ? given.version : "v2";
        if (text === "") return "no-version";
        if (isOfAnalysis && !isIn("evidence")) return "no-answer";
        return place.speaks === "always" || (place.speaks === "at-v1" && text === "v1") ? `output at ${text}` : `version:${text} at ${text}`;
    }

    function nameOf({ place }: Case, file: FileRead | undefined): string {
        if (file === undefined) return "no read";
        const { hash, identity, read } = file;
        if (read.unidentified !== undefined)
            return identity.version === `unknown:${RUN}/now` && read.version === undefined ? read.unidentified : "a reason beside a name";
        const at = `at ${read.version?.slice("version:".length) ?? "no version"}`;
        if (identity.version?.startsWith("version:") === true) return hash === undefined ? `${identity.version} ${at}` : "a hash that nobody proved";
        // The row of a member is the one of its folder, and the one of a synthesis has no hash.
        const isOfRow = hash === (place.end === undefined && place.row?.by !== "run" ? HASH : undefined);
        return isOfRow && identity.version === (place.speaks === "at-v1" ? HASH : undefined) ? `output ${at}` : "the name of another output";
    }

    async function seedRows(): Promise<void> {
        await endStep(OLD_RUN, "done");
        await endStep(OLD_RUN, SYNTHESIS_STEP_ID);
        await endStep(RUN_OF_C, "done", C);
        await startStep(OLD_RUN, "open");
        (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
        const inRoot = (path: string): string => path.slice("/project/s1/".length);
        for (const { place, row } of CASES) {
            if (place.row === undefined) continue;
            const { table, by = "step", shape = "file", size } = place.row;
            if (table === "download") await seedDownloads(inRoot(row.root));
            if (table === "listed")
                await pool.query(
                    "INSERT INTO cortex_listed_files (index_root_id, path, shape, members, version, size_bytes, modified_at) VALUES ('s1', $1, $2, $3, 'v1', 1, now())",
                    [inRoot(row.root), shape, shape === "file" ? null : 2],
                );
            if (table !== "output") continue;
            const maker = place.isFolderAsked ? C : A;
            const facts = { path: row.tree, sizeBytes: 1, format: null, columns: null };
            if (shape === "dicom") await seedDataset(pool, maker, row.tree, { dataset: shape, anySliceName: false });
            else if (shape === "zarr" || shape === "10x") await seedDataset(pool, maker, row.tree, { dataset: shape });
            else if (by === "thread") await seedSessionItem(pool, maker, row.tree, "t1", HASH);
            else if (by === "step") await seedStepItem(pool, maker, row.tree, { hash: HASH });
            else
                (
                    await upsertSynthesisOutput(
                        pool,
                        { kind: "analysis", analysisId: maker, projectId: "p1" },
                        { ...facts, origin: { by, runId: OLD_RUN, role: "synthesis" } },
                    )
                )._unsafeUnwrap();
            if (shape === "file") await pool.query("UPDATE cortex_outputs SET stored_version = 'v1', size_bytes = $2 WHERE path = $1", [row.tree, size ?? 128]);
        }
        await startStep(RUN, "now");
    }

    test("each read has the name or the reason of the spec, and none goes away with no proof", async () => {
        await seedRows();

        const defects = new Map<string, string[]>();
        for (let bits = 0; bits < 2 ** QUESTIONS.length; bits++) {
            const failed = new Set(QUESTIONS.filter((_, index) => (bits >> index) % 2 === 1));
            const { reads, word } = await readAll(failed);

            for (const one of CASES) {
                const [expected, name] = [expectedOf(one, failed), nameOf(one, reads.inputs.get(one.path))];
                if (name === expected) continue;
                const key = `${one.kind}, ${one.answer}: ${name}, and not ${expected}`;
                defects.set(key, [...(defects.get(key) ?? []), `${one.form}, ${one.name}, no answer of ${[...failed].join(" and ") || "nobody"}`]);
            }
            const names = reads.files.map(({ identity, path }) => JSON.stringify([identity.analysisId, path, identity.version]));
            expect(new Set(names).size).toBe(names.length);
            const kept = new Set(names);
            for (const { identity, path } of reads.inputs.values()) expect(kept).toContain(JSON.stringify([identity.analysisId, path, identity.version]));
            for (const { second, place, below, path, otherPath, kind, name } of CASES) {
                if (second.by !== "tool") continue;
                const isOfAnalysis = place.tree !== undefined || (place.isFolderAsked === true && !failed.has("outputsIn"));
                const filePath = isOfAnalysis ? below : second.isOtherPath ? otherPath : path;
                const isKept = reads.files.some(
                    (file) =>
                        file.path === filePath &&
                        (file.read.version === "version:v8" ||
                            file.identity.version === undefined ||
                            (failed.size > 0 && file.read.unidentified !== undefined)),
                );
                expect({ kind, name, isKept }).toEqual({ kind, name, isKept: true });
            }
            expect([[...failed], word]).toEqual([[...failed], failed.size === 0 ? "complete" : "no-answer"]);
        }

        expect(CASES.length).toBeGreaterThan(1_000);
        expect(Object.fromEntries([...defects].map(([key, cases]) => [key, cases.slice(0, 3)]))).toEqual({});
    }, 240_000);
});

describe("a question with no answer (scenario: A host that does not answer)", () => {
    const P = "/project/s1/raw/x.csv";
    const never = <T, E>(): ResultAsync<T, E> => new ResultAsync(new Promise(() => undefined));
    const refused = () => errAsync({ reason: "no", suspend: false });
    const thrown = (): never => {
        throw new Error("the port failed");
    };

    test("each read says no-answer, and nothing throws", async () => {
        for (const versionsRead of [never, refused, thrown, () => okAsync([])]) {
            const { files, word, logger } = await namesOf([P], { registry: { versionsRead }, limitMs: 50 });
            expect({ files, word }).toEqual({ files: [`-:${P}@unknown:RUN/now no-answer`], word: "no-answer" });
            expect(logger.records.map(({ level }) => level)).toEqual(["warn"]);
        }
    });

    test("a version of another form is no answer, and the step keeps its other facts (scenario: A version of another form)", async () => {
        const wrong: readonly unknown[] = [
            null,
            [version],
            [version, version, version],
            ...[
                null,
                { kind: "gone" },
                { kind: "version", size: 1 },
                { kind: "version", version: 7, size: 1 },
                { kind: "version", version: "v1", size: "1" },
                { kind: "unknown", now: null },
                { kind: "unknown", now: { version: null, size: 1 } },
            ].map((answer) => [version, answer]),
        ];
        for (const given of wrong) {
            // SAFETY: a host in another language or of another version can break the type, and these answers do.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
            const answers = given as VersionRead[];
            const { files, word } = await namesOf([P, `/${A}/data/x.csv`], { registry: { versionsRead: () => okAsync(answers) }, acts: [tool("data/y.csv")] });
            expect({ given, files, word }).toEqual({
                given,
                files: ["A:data/y.csv@version:v1 version:v1", `-:${P}@unknown:RUN/now no-answer`, "A:data/x.csv@unknown:RUN/now no-answer"],
                word: "no-answer",
            });
        }
    });

    test("the log gets a short text for an answer of another form, with no text of the host in it", async () => {
        const paths = Array.from({ length: 1_000 }, (_, index) => `/project/s1/raw/${String(index)}.csv`);
        const secret = "the text of the host";
        const ofHost: Readonly<Record<"versions" | "files", unknown>> = {
            versions: paths.map(() => ({ kind: secret })),
            files: paths.map(() => ({ ...received("x.csv"), ranges: { unit: secret, spans: [] } })),
        };
        // SAFETY: a host in another language or of another version can break the type, and these answers do.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
        const answers = ofHost.versions as VersionRead[];
        // SAFETY: as above.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
        const files = ofHost.files as ReceivedFile[];
        const forms = [
            { registry: { versionsRead: () => okAsync(answers) }, field: "0.kind: invalid_union" },
            { record: { kind: "known", files, isEndMissing: false }, field: "files.0.ranges.unit: invalid_value" },
        ] as const;
        for (const { field, ...host } of forms) {
            const { logger } = await namesOf(paths, host);
            const text = JSON.stringify(logger.records);
            expect(logger.records.map(({ level }) => level)).toEqual(["warn"]);
            expect(text).toContain(field);
            expect(text).not.toContain(secret);
            expect(text.length).toBeLessThan(5_000);
        }
    });

    test("nobody knows if the machine stays, thus the list is not complete", async () => {
        for (const hasLiveSandbox of [() => new Promise<boolean>(() => undefined), () => Promise.reject(new Error("the backend is away")), thrown]) {
            const { files, word } = await namesOf([P], {
                leases: { hasLiveSandbox },
                registry: {
                    versionsRead: (_s, paths) => okAsync(paths.map(() => version)),
                    readsOf: () => okAsync({ kind: "known", files: [], isEndMissing: false }),
                },
                limitMs: 50,
            });
            expect({ files, word }).toEqual({ files: [`-:${P}@version:v1 version:v1`], word: "no-answer" });
        }
    });

    test("a table with no answer says nothing of a path that has no row there", async () => {
        const probes = [P, `/${A}/data/probe.py`];
        const versions = Object.fromEntries(probes.map((path) => [path, { kind: "absent" } as const]));
        const filesWithout = async (table: Table) => (await namesOf([P, "data/probe.py"], { versions, pool: without(table) })).files;

        expect(await filesWithout("evidence")).toEqual(["A:data/probe.py@unknown:RUN/now no-answer"]);
        expect(await filesWithout("listed")).toEqual([`-:${P}@unknown:RUN/now no-answer`]);
        expect(await filesWithout("downloads")).toEqual([`-:${P}@unknown:RUN/now no-answer`]);
    });

    test("a table that no name needs costs the step no word (scenario: A table that no name needs has no answer)", async () => {
        const record: ReadsRecord = { kind: "known", files: [], isEndMissing: false };
        const wordWithout = async (paths: readonly string[], ...away: readonly Table[]) => (await namesOf(paths, { record, pool: without(...away) })).word;

        expect(await wordWithout([P], "listed")).toBe("complete");
        expect(await wordWithout(["/project/s9/x.csv", `/${C}/data/x.csv`], "evidence", "listed", "downloads")).toBe("complete");
        expect(await wordWithout([P], "downloads")).toBe("no-answer");
    });

    test("the question about the folders ends at the limit", async () => {
        const signals: (AbortSignal | undefined)[] = [];
        const readAccess: Pick<ReadAccess, "outputsIn"> = {
            outputsIn: (_session, _folders, signal) => {
                signals.push(signal);
                return never();
            },
        };

        const { word } = await namesOf([`/project/s1/out/c/${STEP_FILE}`], { readAccess, limitMs: 50 });

        expect({ word, aborted: signals.map((signal) => signal?.aborted) }).toEqual({ word: "no-answer", aborted: [true] });
    });

    test("no further page of a query starts after the limit", async () => {
        const of = (folder: string): string[] => Array.from({ length: 10_000 }, (_, index) => `${folder}/${String(index)}.csv`);
        const project = of("/project/s1/raw");
        const cases = [
            { paths: project, table: "downloads" },
            { paths: of("data"), table: "evidence" },
            { paths: project, table: "listed" },
        ];
        for (const { paths, table } of cases) {
            let started = 0;
            const slow: Querier = {
                query: async (config: { text: string }) => {
                    if (tableOf(config.text) !== table) return pool.query(config);
                    started += 1;
                    await Bun.sleep(30);
                    return pool.query(config);
                },
            };
            const versions = table === "listed" ? Object.fromEntries(paths.map((path) => [path, { kind: "absent" } as const])) : {};
            const { word } = await namesOf(paths, { versions, pool: slow, limitMs: 50 });
            const atLimit = started;
            await Bun.sleep(150);

            expect({ table, word, started }).toEqual({ table, word: "no-answer", started: atLimit });
            expect(started).toBeGreaterThan(0);
            expect(started).toBeLessThan(10);
        }
    });

    test("a record that does not come leaves the versions of the host", async () => {
        for (const readsOf of [never, refused, thrown]) {
            const { files, word } = await namesOf([P], { registry: { versionsRead: (_s, paths) => okAsync(paths.map(() => version)), readsOf }, limitMs: 50 });
            expect({ files, word }).toEqual({ files: [`-:${P}@version:v1 version:v1`], word: "no-answer" });
        }
    });

    test("with no table, a file of an analysis has no name of an output", async () => {
        const broken: Querier = { query: () => Promise.reject(new Error("the database is away")) };
        const { files, word } = await namesOf([STEP_FILE, P, `${P}.gone`, `${P}.new`], {
            pool: broken,
            versions: { [`${P}.gone`]: { kind: "absent" }, [`${P}.new`]: { kind: "unknown", now: { version: "v2", size: 1 } } },
        });
        expect(files).toEqual([
            "A:runs/OLD/s/de.csv@unknown:RUN/now no-answer",
            `-:${P}@version:v1 version:v1`,
            `-:${P}.gone@unknown:RUN/now no-answer`,
            `-:${P}.new@unknown:RUN/now no-answer`,
        ]);
        expect(word).toBe("no-answer");
    });
});
