/** The files of the calls and of the scripts of a turn (`execution/turn-files.ts`), with the real tables and a host in memory. */

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { err, errAsync, ok, okAsync, type Result, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import type { AgentSession } from "../../auth/types.js";
import { callKeyOf } from "../../provenance/event-id.js";
import type { ProvFact } from "../../provenance/event-map.js";
import { fileOf, type FileRead } from "../../provenance/file-name.js";
import type { ReadOfCall } from "../../provenance/workspace-reads.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { seedSessionItem, seedStepItem } from "../../state/__fixtures__/items.js";
import type { Querier } from "../../state/db.js";
import { insertRun, queryRun } from "../../state/runs.js";
import { insertStepExecution, updateStepExecution } from "../../state/step-executions.js";
import { withCallRecordOnFailure, withToolCallRecord } from "../../tools/define-tool.js";
import type { ScratchFile } from "../../tools/script/scratch.js";
import type { PlacedAnalysis } from "../../workspace/project-view.js";
import { createTurnFiles, type NestedCall, type TurnFiles, type TurnFilesDeps } from "../turn-files.js";

setDefaultTimeout(60_000);

const A = "6f1d2c3b-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const RUN = "22222222-4a5e-4f60-8b7a-9c0d1e2f3a4b";
const HASH = `sha256:${"a".repeat(64)}` as const;
const STEP_FILE = `runs/${RUN}/s/de.csv`;
const OTHER_STEP_FILE = `runs/${RUN}/other/x.csv`;
const RAW = "/project/s1/raw/x.csv";
const OWN_FOLDER: PlacedAnalysis = { analysisId: A, output: { indexRootId: "s1", folder: "out/a" } };

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
    ({ pool, drop } = await withSchema("turn_files"));
});
afterEach(async () => {
    await pool.query("TRUNCATE cortex_outputs, cortex_runs, cortex_step_executions, cortex_downloads, cortex_prov_events CASCADE");
});
afterAll(async () => {
    await drop();
});

async function startStep(): Promise<void> {
    if ((await queryRun(pool, RUN))._unsafeUnwrap() !== null) return;
    (await insertRun(pool, { runId: RUN, analysisId: A, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    (await insertStepExecution(pool, { runId: RUN, stepId: "s", analysisId: A, wave: 0, agentId: "x", childWorkflowId: `${RUN}-s` }))._unsafeUnwrap();
    await seedStepItem(pool, A, STEP_FILE, { hash: HASH });
}

async function endStep(): Promise<void> {
    await startStep();
    (await updateStepExecution(pool, RUN, "s", { status: "completed" }))._unsafeUnwrap();
    // The two clocks have milliseconds.
    await Bun.sleep(2);
}

const sessionOf = (rest: Partial<AgentSession> = {}): AgentSession => ({
    ...makeSession({ scope: { kind: "analysis", analysisId: A, projectId: "p1", threadId: "t-1" } }),
    ...rest,
});

type Call = Parameters<TurnFiles["ofCall"]>[0];

function callOf(invocationId = "c1", session = sessionOf(), signal = new AbortController().signal): Call {
    return { invocationId, by: { model: "m" }, session, turn: { turnId: "turn-1", atMs: 7 }, signal };
}

function setup(rest: Partial<TurnFilesDeps> = {}, outputs: readonly PlacedAnalysis[] = [OWN_FOLDER]) {
    const facts: ProvFact[] = [];
    const logger = createCapturingLogger();
    const files = createTurnFiles({
        provRecorder: {
            record: (some) => {
                facts.push(...some);
                return okAsync(undefined);
            },
        },
        readAccess: { outputsIn: () => okAsync(outputs) },
        pool,
        logger,
        ...rest,
    });
    return { files, facts, logger };
}

/** A read with the size of the output of `seedStepItem`: a file with another size is not that output. */
const read = (path: string, version = "v1", rest: Partial<NonNullable<ReadOfCall["read"]>> = {}): ReadOfCall => ({
    path,
    read: { version, size: 128, ...rest },
});
type Outcome = Result<object, { readonly error: string }>;
const found = (...reads: readonly ReadOfCall[]): Outcome => ok(withToolCallRecord({ text: "x" }, { reads }));

/** A call that ends well with these reads. */
async function readBy(files: TurnFiles, ctx: Call, tool: string, ...reads: readonly ReadOfCall[]): Promise<object> {
    return (await files.ofCall(ctx, tool, () => Promise.resolve(found(...reads))))._unsafeUnwrap();
}

/** `path@version`, then the reason of an unknown read, or the version that the reader received. */
const lineOf = ({ path, identity, read: { version, unidentified }, download }: FileRead): string =>
    `${path.replaceAll(RUN, "RUN")}@${identity.version ?? "output"} ${unidentified ?? version ?? "no version"}${download === undefined ? "" : " downloaded"}`;
const readsIn = (facts: readonly ProvFact[]): string[] => facts.flatMap((fact) => (fact.type === "turn_file_read" ? [lineOf(fact.file)] : []));

/** The reads of one call that gives them at its end. */
async function linesOf(reads: readonly ReadOfCall[], deps?: Partial<TurnFilesDeps>): Promise<string[]> {
    const { files, facts } = setup(deps);
    expect(await readBy(files, callOf(), "read_file", ...reads)).toMatchObject({ text: "x" });
    return readsIn(facts);
}

describe("the reads of a call of a turn", () => {
    test("have the name that the maker gave, by each path of the file (scenario: One output and two readers)", async () => {
        await endStep();
        const { files, facts } = setup();

        for (const path of [STEP_FILE, `/${A}/${STEP_FILE}`, `/project/s1/out/a/${STEP_FILE}`]) await readBy(files, callOf(path), "read_file", read(path));

        const maker = fileOf({ analysisId: A, path: STEP_FILE }, { kind: "written", hash: HASH, size: 128, isLast: true });
        const names = facts.flatMap((fact) => (fact.type === "turn_file_read" ? [{ path: fact.file.path, identity: fact.file.identity }] : []));
        expect(names).toEqual(Array.from({ length: 3 }, () => ({ path: maker.path, identity: maker.identity })));
        expect(facts[0]).toMatchObject({ type: "turn_file_read", threadId: "t-1", turnId: "turn-1", runId: null, model: "m", tool: "read_file" });
    });

    test("of a step that ended in the turn before the call have the name of the output (scenario: A run that ends in the turn)", async () => {
        const { files, facts } = setup();
        await startStep();
        await readBy(files, callOf("c1"), "read_file", read(STEP_FILE));
        await endStep();
        await readBy(files, callOf("c2"), "read_file", read(STEP_FILE));

        expect(readsIn(facts)).toEqual(["runs/RUN/s/de.csv@version:v1 version:v1", "runs/RUN/s/de.csv@output version:v1"]);
    });

    test("of a step that ends during the call have the version of the host (scenario: A step that ends during the read)", async () => {
        const { files, facts } = setup();
        await startStep();
        const outcome = await files.ofCall(callOf(), "read_file", async () => {
            await endStep();
            return found(read(STEP_FILE));
        });
        outcome._unsafeUnwrap();

        expect(readsIn(facts)).toEqual(["runs/RUN/s/de.csv@version:v1 version:v1"]);
    });

    test("do not depend on the clock of the host", async () => {
        const { files, facts } = setup();
        await startStep();
        try {
            setSystemTime(new Date(Date.now() + 3_600_000));
            await readBy(files, callOf("c1"), "read_file", read(STEP_FILE));
            setSystemTime(new Date(Date.now() - 7_200_000));
            await pool.query("UPDATE cortex_step_executions SET status = 'completed', completed_at = clock_timestamp() - interval '1 second'");
            await readBy(files, callOf("c2"), "read_file", read(STEP_FILE));
        } finally {
            setSystemTime();
        }

        expect(readsIn(facts)).toEqual(["runs/RUN/s/de.csv@version:v1 version:v1", "runs/RUN/s/de.csv@output version:v1"]);
    });

    test("of a file of a chat, of the project, and of a download have their names", async () => {
        await seedSessionItem(pool, A, "data/x.csv", "t-1", HASH);
        await pool.query("UPDATE cortex_outputs SET stored_version = 'v1'");
        await pool.query(
            `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
             VALUES ('k', 's1', 'raw/dl.csv', 'v2', 1, 'k', 'raw/dl.csv', 1, '{"kind":"url","url":"https://x.org/a"}', 'a1')`,
        );

        expect(await linesOf([read("data/x.csv", "v1", { size: 1 }), read(RAW), read("/project/s1/raw/dl.csv", "v2")])).toEqual([
            `data/x.csv@${HASH} version:v1`,
            `${RAW}@version:v1 version:v1`,
            "/project/s1/raw/dl.csv@version:v2 version:v2 downloaded",
        ]);
    });

    test("of a whole file of a chat have the name of its maker before the host stores the file, and a part has the version of the host", async () => {
        await seedSessionItem(pool, A, "data/x.csv", "t-1", HASH);
        const part = { ranges: { unit: "bytes", spans: [[0, 9]] }, digest: HASH } as const;
        const other = { digest: `sha256:${"b".repeat(64)}` };

        for (const [rest, version] of [
            [{ part: { digest: HASH } }, HASH],
            [{ part }, "version:v1"],
            [{ part: other }, "version:v1"],
            [{}, "version:v1"],
        ] as const)
            expect(await linesOf([read("data/x.csv", "v1", { size: 1, ...rest })])).toEqual([`data/x.csv@${version} version:v1`]);
    });

    test("of a call that read the file whole have one name for each version, by each path and in each order", async () => {
        const path = "conversation-sessions/t-1/derived/x.csv";
        await seedSessionItem(pool, A, path, "t-1", HASH);
        const whole = { size: 1, part: { digest: HASH } };
        const part = { size: 1, part: { ranges: { unit: "bytes", spans: [[0, 0]] }, digest: `sha256:${"b".repeat(64)}` } } as const;
        const reads = [read(path, "v1", part), read(`/project/s1/out/a/${path}`, "v1", whole), read(path, "v1", { size: 1 })];

        for (const all of [reads, [...reads].reverse()]) expect(await linesOf(all)).toEqual([`${path}@${HASH} version:v1`]);
        expect(await linesOf([...reads, read(path, "v2", part)])).toEqual([`${path}@${HASH} version:v1`, `${path}@version:v2 version:v2`]);
    });

    test("of one version with two contents have the version of the host, because the version proves neither of them", async () => {
        await seedSessionItem(pool, A, "data/x.csv", "t-1", HASH);
        const wholes = [HASH, `sha256:${"b".repeat(64)}`, HASH].map((digest) => read("data/x.csv", "v1", { size: 1, part: { digest } }));

        expect(await linesOf(wholes)).toEqual(["data/x.csv@version:v1 version:v1"]);
    });

    test("with no version have a reason, and the key of the call in their name", async () => {
        const { files, facts } = setup();
        for (const callId of ["c1", "c2"]) await readBy(files, callOf(callId), "read_file", { path: RAW });

        const nameOf = (callId: string): string => `${RAW}@unknown:${callKeyOf({ turnId: "turn-1", callId })} no-version`;
        expect(readsIn(facts)).toEqual([nameOf("c1"), nameOf("c2")]);
    });

    test("of one file are one entry with each part that the call got", async () => {
        const { files, facts } = setup();
        const part = (first: number, last: number) => ({ part: { ranges: { unit: "bytes", spans: [[first, last]] }, digest: HASH } }) as const;
        await readBy(files, callOf("c1"), "grep", read(RAW, "v1", part(20, 29)), read(RAW, "v1", part(0, 9)));
        await readBy(files, callOf("c2"), "grep", read(RAW, "v1", part(0, 9)));

        const parts = facts.flatMap((fact) => (fact.type === "turn_file_read" ? [fact.file.read] : []));
        const both: [number, number][] = [
            [0, 9],
            [20, 29],
        ];
        expect(parts).toMatchObject([{ ranges: { unit: "bytes", spans: both } }, { ranges: { unit: "bytes", spans: [[0, 9]] }, digest: HASH }]);
        // Nobody has the digest of two parts together.
        expect(parts[0]?.digest).toBeUndefined();
    });

    test("are kept before the result goes on, also of a failure that has them", async () => {
        const order: string[] = [];
        const { files } = setup({
            provRecorder: {
                record: (facts) =>
                    new ResultAsync(
                        Bun.sleep(5).then(() => {
                            order.push(...readsIn(facts));
                            return ok(undefined);
                        }),
                    ),
            },
        });
        const failed = (): Outcome => err(withCallRecordOnFailure({ error: "no column x; its columns are gene" }, { reads: [read(RAW)] }));

        for (const outcomeOf of [() => found(read(RAW)), failed]) {
            const given = await files.ofCall(callOf(), "read_table", () => Promise.resolve(outcomeOf()));
            order.push(
                given.match(
                    () => "ok",
                    () => "failure",
                ),
            );
        }

        const line = `${RAW}@version:v1 version:v1`;
        expect(order).toEqual([line, "ok", line, "failure"]);
    });

    test("are no entry for a call with no read, and a call that throws throws the same error", async () => {
        const { files, facts } = setup();
        const outcomes: readonly (() => Outcome)[] = [
            () => ok({ text: "x" }),
            () => found(),
            () => ok(withToolCallRecord({}, { writes: [] })),
            () => ok(withToolCallRecord({}, [{ path: "x" }])),
            () => err({ error: "no file" }),
        ];
        const gave = (value: object): object => ({ value });
        const failedWith = (failure: object): object => ({ failure });
        for (const outcomeOf of outcomes) {
            const given = await files.ofCall(callOf(), "x", () => Promise.resolve(outcomeOf()));
            expect(given.match(gave, failedWith)).toEqual(outcomeOf().match(gave, failedWith));
        }
        const failure = new Error("the host is away");
        await expect(files.ofCall(callOf(), "x", () => Promise.reject(failure))).rejects.toBe(failure);

        expect(facts).toEqual([]);
    });

    test("fail the call when its record has them in another form, thus no file stays out of the log in silence", async () => {
        const { files, facts } = setup();
        const wrong = (): Promise<Outcome> => Promise.resolve(ok(withToolCallRecord({}, { reads: [{ file: "x" }] })));

        await expect(files.ofCall(callOf(), "x", wrong)).rejects.toThrow("path");
        expect(facts).toEqual([]);
    });

    test("start no tool for a call that can have no fact", async () => {
        const { files } = setup();
        let started = false;
        const tool = (): Promise<Outcome> => {
            started = true;
            return Promise.resolve(found(read(RAW)));
        };

        await expect(files.ofCall({ ...callOf(), turn: undefined }, "draw_file_region", tool)).rejects.toThrow("a fact of a call needs the turn of its loop");
        expect(started).toBe(false);
    });

    test("fail the call when the harness stopped before it kept them", async () => {
        const cause = { type: "mutation_failed", op: "test.record", cause: new Error("the harness stopped") } as const;
        const { files } = setup({ provRecorder: { record: () => errAsync(cause) } });

        await expect(files.ofCall(callOf(), "read_file", () => Promise.resolve(found(read(RAW))))).rejects.toMatchObject({ value: { op: "test.record" } });
    });

    test("of a run agent are in the scope of its run, also with no chat", async () => {
        const recorder = keepingRecorder(pool);
        const { files } = setup({ provRecorder: recorder });
        const runFrame = { runId: RUN, stepId: undefined };
        const scope = { kind: "analysis", analysisId: A, projectId: "p1" } as const;
        await readBy(files, callOf("c1", sessionOf({ scope, runFrame })), "read_file", read(RAW));

        const { rows } = await pool.query("SELECT scope, gap FROM cortex_prov_events");
        expect(rows).toEqual([{ scope: `run:${RUN}`, gap: null }]);
    });

    test("of two versions of one file in one call are two entries, because the agent got each of them", async () => {
        const { files } = setup({ provRecorder: keepingRecorder(pool) });
        await readBy(files, callOf(), "show", read(RAW, "v1"), read(RAW, "v2"));

        const kept = await keptFacts(pool, A);
        expect(kept.map(({ delta }) => ["version:v1", "version:v2"].filter((version) => JSON.stringify(delta).includes(version)))).toEqual([
            ["version:v1"],
            ["version:v2"],
        ]);
    });

    test("have one entry when the call runs again after a change of the file (scenario: A read that runs again)", async () => {
        const { files } = setup({ provRecorder: keepingRecorder(pool) });
        for (const version of ["v1", "v2"]) await readBy(files, callOf(), "read_file", read(RAW, version));

        const kept = await keptFacts(pool, A);
        expect(kept).toHaveLength(1);
        expect(JSON.stringify(kept)).toContain("version:v1");
    });
});

describe("a question about the names with no answer", () => {
    /** The tables, without the ones that `away` names. */
    const without = (...away: readonly string[]): Querier => ({
        query: (...args) => {
            const [config] = args;
            const text = typeof config === "string" ? config : config.text;
            return away.some((name) => text.includes(name)) ? Promise.reject(new Error("the database is away")) : pool.query(...args);
        },
    });
    const noAnswer = (path: string): string => `${path}@unknown:${callKeyOf({ turnId: "turn-1", callId: "c1" })} no-answer`;
    const STORED = `/project/s1/out/a/${STEP_FILE}`;

    test("gives the reason, and the agent gets its result (scenario: The database gives no answer about the names)", async () => {
        await endStep();
        const name = noAnswer("runs/RUN/s/de.csv");

        expect(await linesOf([read(STEP_FILE), read(RAW)], { pool: without("cortex_outputs") })).toEqual([name, `${RAW}@version:v1 version:v1`]);
    });

    test("about the start gives the reason to an output of a step only", async () => {
        await endStep();
        await seedSessionItem(pool, A, "data/x.csv", "t-1", HASH);
        const whole = { size: 1, part: { digest: HASH } };

        expect(await linesOf([read(STEP_FILE), read("data/x.csv", "v1", whole), read(OTHER_STEP_FILE)], { pool: without("clock_timestamp") })).toEqual([
            noAnswer("runs/RUN/s/de.csv"),
            `data/x.csv@${HASH} version:v1`,
            "runs/RUN/other/x.csv@version:v1 version:v1",
        ]);
    });

    test("keeps two versions of one file apart, because the agent got each of them", async () => {
        const name = noAnswer("runs/RUN/s/de.csv");
        expect(await linesOf([read(STEP_FILE, "v1"), read(STEP_FILE, "v2"), read(STEP_FILE, "v2")], { pool: without("cortex_outputs") })).toEqual([name, name]);
    });

    test("of a database that never answers does not hold the call for ever", async () => {
        const silent: Querier = { query: () => new Promise(() => undefined) };
        expect(await linesOf([read(STEP_FILE), read(RAW)], { pool: silent, limitMs: 20 })).toEqual([
            noAnswer("runs/RUN/s/de.csv"),
            `${RAW}@version:v1 version:v1`,
        ]);
    });

    test("starts no tool after a stop, and no log has a warning (X14)", async () => {
        const stop = new AbortController();
        const asked = Promise.withResolvers<undefined>();
        const silent: Querier = {
            query: () => {
                asked.resolve(undefined);
                return new Promise(() => undefined);
            },
        };
        const { files, facts, logger } = setup({ pool: silent });
        let isRun = false;
        const running = files.ofCall(callOf("c1", sessionOf(), stop.signal), "write_file", () => {
            isRun = true;
            return Promise.resolve(found(read(RAW)));
        });
        await asked.promise;
        const reason = new Error("the person stopped the turn");
        stop.abort(reason);

        await expect(running).rejects.toBe(reason);
        expect({ isRun, facts, warnings: logger.records.filter(({ level }) => level === "warn") }).toEqual({ isRun: false, facts: [], warnings: [] });
    });

    test("of the host gives the reason to a file that can be of an analysis, also when the host never answers", async () => {
        const failing = { outputsIn: () => errAsync({ kind: "port_failed", cause: new Error("x") } as const) };
        const silent = { outputsIn: () => new ResultAsync<never, never>(new Promise(() => undefined)) };
        for (const readAccess of [failing, silent])
            expect(await linesOf([read(STORED), read(RAW)], { readAccess, limitMs: 20 })).toEqual([
                noAnswer(STORED.replace(RUN, "RUN")),
                `${RAW}@version:v1 version:v1`,
            ]);
    });

    test("about the downloads leaves out the source only", async () => {
        expect(await linesOf([read(RAW)], { pool: without("cortex_downloads") })).toEqual([`${RAW}@version:v1 version:v1`]);
    });
});

describe("the entry of a script", () => {
    const script = { path: "conversation-sessions/t-1/scripts/c1.js", hash: HASH, size: 3 } as const;
    const top = { path: "conversation-sessions/t-1/derived/top.csv", hash: `sha256:${"b".repeat(64)}`, size: 5 } as const;
    const nested = (reads: readonly ReadOfCall[], writes: readonly ScratchFile[] = [], callId = "c1:1"): NestedCall => ({
        ctx: callOf(callId),
        tool: "read_table",
        reads,
        writes,
    });

    test("names the script, each file one time, the tools, and the result (scenario: A derived table)", async () => {
        await endStep();
        const { files, facts } = setup();
        const keep = await files.ofScript(callOf());
        const calls = [nested([read(STEP_FILE), read(RAW)], [top]), nested([read(STEP_FILE)], [top], "c1:2")];
        await keep({ script, calls, tools: ["read_table", "write_derived"], ok: true });

        expect(facts).toHaveLength(1);
        const [fact] = facts;
        if (fact?.type !== "script_run") throw new Error("the fact is no script");
        const written = (file: typeof top | typeof script) =>
            fileOf({ analysisId: A, path: file.path }, { kind: "written", hash: file.hash, size: file.size, isLast: true });
        expect(fact).toMatchObject({ script: written(script), writes: [written(top)], tools: ["read_table", "write_derived"], ok: true, callId: "c1" });
        expect(fact.reads.map(lineOf)).toEqual(["runs/RUN/s/de.csv@output version:v1", `${RAW}@version:v1 version:v1`]);
    });

    test("gives one name to one version of a file, whichever nested call read it whole (scenario: One version, a whole read and a part)", async () => {
        await seedSessionItem(pool, A, "data/x.csv", "t-1", HASH);
        const line = `data/x.csv@${HASH} version:v1`;
        const calls = [
            nested([read("data/x.csv", "v1", { size: 1, part: { ranges: { unit: "bytes", spans: [[0, 0]] } } })]),
            nested([read("data/x.csv", "v1", { size: 1, part: { digest: HASH } })], [], "c1:2"),
        ];
        for (const [saved, lines] of [
            [script, [line]],
            [undefined, [line, line]],
        ] as const) {
            const { files, facts } = setup();
            const keep = await files.ofScript(callOf());
            await keep({ script: saved, calls, tools: [], ok: true });
            expect(facts.flatMap((fact) => (fact.type === "script_run" ? fact.reads.map(lineOf) : readsIn([fact])))).toEqual([...lines]);
        }
    });

    test("has the start from before the script, thus a step that ends during it does not give its name", async () => {
        await startStep();
        const { files, facts } = setup();
        const keep = await files.ofScript(callOf());
        await endStep();
        await keep({ script, calls: [nested([read(STEP_FILE)])], tools: [], ok: true });

        const [fact] = facts;
        expect(fact?.type === "script_run" ? fact.reads.map(lineOf) : []).toEqual(["runs/RUN/s/de.csv@version:v1 version:v1"]);
    });

    test("of a second run with the same files is the first one, and with other files it is another one", async () => {
        const { files } = setup({ provRecorder: keepingRecorder(pool) });
        for (const writes of [[top], [top], [{ ...top, hash: HASH }]]) {
            const keep = await files.ofScript(callOf());
            await keep({ script, calls: [nested([], writes)], tools: [], ok: true });
        }

        expect((await keptFacts(pool, A)).map(({ gap }) => gap)).toEqual([null, null]);
    });

    test("that is not saved is one read for each file of each nested call, and no entry for a script with no read", async () => {
        const { files, facts } = setup();
        for (const calls of [[nested([read(RAW), read(RAW)]), nested([{ path: RAW }], [], "c1:2")], [nested([])]])
            await (
                await files.ofScript(callOf())
            )({ script: undefined, calls, tools: [], ok: true });

        const unknown = `unknown:${callKeyOf({ turnId: "turn-1", callId: "c1:2" })}`;
        expect(facts).toMatchObject([
            { type: "turn_file_read", callId: "c1:1", file: { path: RAW, identity: { version: "version:v1" } } },
            { type: "turn_file_read", callId: "c1:2", file: { path: RAW, identity: { version: unknown } } },
        ]);
        expect(facts).toHaveLength(2);
    });

    test("does not start for a call that can have no fact", async () => {
        const { files } = setup();
        const scope = { kind: "analysis", analysisId: A, projectId: "p1" } as const;

        await expect(files.ofScript(callOf("c1", sessionOf({ scope })))).rejects.toThrow("a fact of a call needs the thread of its session");
    });
});
