import { afterAll, beforeAll, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { err, ok } from "neverthrow";
import type { Pool } from "pg";
import { z } from "zod";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { DraftDocument } from "../../report-model/draft.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { createReportSessionStateStore } from "../../state/report-session-state.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { defineTool, type Tool } from "../../tools/define-tool.js";
import { createReportAuthoringTools, refuseSecondRunOf } from "../../tools/report-authoring/authoring-tools.js";
import { createReportScriptTools } from "../../tools/report-session/script-tools.js";
import { createRunScriptTool } from "../../tools/script/run-script.js";
import { diskReads, refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { createReportSessionRuntime } from "../report-session-runtime.js";

const ANALYSIS = randomUUID();
const PINNED = "runs/r1/s1/output/de.csv";
const NAMES = ["t1", "t2", "t3"] as const;
const NOT_AGAIN = "Thus the script did not run again";
const TAKEN_OVER = "The host started this script again";
const SEED = 1;
const SCRIPTS = 5;

/**
 * One statement of a script. The texts of an edit are plain JavaScript over the helpers of {@link HELPERS}, and `n` makes the prose of
 * each one its own.
 */
const STATEMENTS: readonly ((name: string, other: string, n: number) => string)[] = [
    (name, _other, n) => `await add("${name}", ${String(n)});`,
    (name, _other, n) => `await edit(tools.change_block({ targetId: "${name}", block: text("${name}", ${String(n)}) }));`,
    (name) => `await remove("${name}");`,
    (name, other) => `await edit(tools.move_block({ targetId: "${name}", after: "${other}" }));`,
    (_name, _other, n) => `await edit(tools.set_title({ title: "Title ${String(n)}" }));`,
    // Each run of the script gives another title.
    (_name, _other, n) => `await edit(tools.set_title({ title: "Title ${String(n)} of run " + (await lookup()).run }));`,
    (name, _other, n) => `if ((await texts()).includes("${name}")) await remove("${name}"); else await add("${name}", ${String(n)});`,
    (name, _other, n) => `for (const id of await texts()) await remove(id); await add("${name}", ${String(n)});`,
    (name, _other, n) => `if ((await texts()).includes("${name}")) return answers; await add("${name}", ${String(n)});`,
    (name, other) => `if (!(await edit(tools.read_block({ targetId: "${name}" }))).found) await remove("${other}");`,
    () => `await lookup();`,
    (name, _other, n) => `await Promise.all([lookup(), add("${name}", ${String(n)}), lookup()]);`,
    // The table makes the refused edit possible, and the last edit depends on that refusal.
    (_name, other) =>
        `if (!(await addTable()).applied) { await tools.write_derived({ name: "a.csv", rows: [{ n: 1 }], inputs: ["${PINNED}"] }); await addTable(); await remove("${other}"); }`,
];

const HELPERS = (threadId: string): string => `
    const answers = [];
    const edit = async (call) => { const answer = await call; answers.push(answer); return answer; };
    const text = (id, n) => ({ kind: "text", id, content: { prose: "new " + n } });
    const add = (id, n) => edit(tools.add_block({ block: text(id, n), parentId: "s1" }));
    const remove = (targetId) => edit(tools.remove_block({ targetId }));
    const texts = async () => (await edit(tools.read_outline({}))).outline.filter(({ kind }) => kind === "text").map(({ id }) => id);
    const lookup = async () => { for (let n = 0; n < 3; n += 1) try { return await tools.lookup({}); } catch {} };
    const path = "report-sessions/${threadId}/derived/a.csv";
    const addTable = () => edit(tools.add_block({ block: { kind: "table", id: "d1", binding: { kind: "artifact-table", path } }, parentId: "s1" }));
`;

const START_BLOCKS = ["t1", "t2"];
const START: DraftDocument = {
    title: "The report",
    sections: [
        {
            kind: "section",
            id: "s1",
            title: "Plan",
            blocks: START_BLOCKS.map((id) => ({ kind: "text" as const, id, content: { prose: "start" } })),
        },
    ],
};

type Choose = <T>(values: readonly T[]) => T;

/** mulberry32: one seed gives the same scripts each time. */
function randomOf(seed: number): Choose {
    let state = seed;
    return (values) => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        const value = values[((mixed ^ (mixed >>> 14)) >>> 0) % values.length];
        if (value === undefined) throw new Error("no value to choose");
        return value;
    };
}

let pool: Pool;
let drop: () => Promise<void>;
let root = "";

beforeAll(async () => {
    ({ pool, drop } = await withSchema("report_script_rerun"));
    root = await mkdtemp(join(tmpdir(), "report-script-rerun-"));
    (await upsertAnalysis(pool, ANALYSIS))._unsafeUnwrap();
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await drop();
});

async function reportThread(): Promise<string> {
    const threadId = randomUUID();
    (await createThreadStore(pool).createThread({ userId: "u-1", threadId, analysisId: ANALYSIS, type: "report" }))._unsafeUnwrap();
    const store = createReportSessionStateStore({ pool });
    const snapshot = { artifacts: { [PINNED]: { hash: `sha256:${"0a".repeat(32)}` } } };
    (await store.writeSnapshot({ threadId, analysisId: ANALYSIS, snapshot }))._unsafeUnwrap();
    (await store.persistDocument({ threadId, document: START, expected: null }))._unsafeUnwrap();
    return threadId;
}

/** The draft and the derived tables of a session. */
async function changesOf(threadId: string): Promise<unknown[]> {
    const state = (await createReportSessionStateStore({ pool }).readState(threadId))._unsafeUnwrap();
    return [state?.document, state?.derivations.map(({ outputPath, outputHash }) => [outputPath, outputHash])];
}

const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
const workspaceFs = createWorkspaceFilesystem(diskReads({ resolveWorkspaceRoot, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }));

type Run = { readonly calls: number; readonly answers: unknown; readonly error: string | undefined };

type RunOpts = {
    /** The answer of each lookup of the run. */
    readonly name?: string;
    /** How many lookups fail. */
    readonly failing: number;
    /** The host stops when the `stopAfter`-th call of the script ends. */
    readonly stopAfter?: number;
    /** The run waits when its call with this number ends, and with 0 before its first call. */
    readonly holdAfter?: number;
    readonly onHold?: () => Promise<unknown>;
};

/** Runs a script as one call of `run_script`. */
async function run(threadId: string, code: string, { name = "1", failing, stopAfter, holdAfter, onHold }: RunOpts): Promise<Run> {
    const { gateway, derivations } = createReportSessionRuntime({ pool, readAccess: refusingReadAccess });
    const provRecorder = keepingRecorder(pool);
    const stop = new AbortController();
    let calls = 0;
    let failures = failing;
    const open = new Set<Promise<unknown>>();
    const counted = (tool: Tool): Tool => ({
        ...tool,
        execute: async (input, ctx) => {
            if (holdAfter === 0) await onHold?.();
            const call = tool.execute(input, ctx);
            open.add(call);
            const result = await call;
            calls += 1;
            if (stopAfter !== undefined && calls >= stopAfter) stop.abort();
            if (calls === holdAfter) await onHold?.();
            return result;
        },
    });
    const lookup = defineTool({
        id: "lookup",
        description: "A lookup.",
        inputSchema: z.object({}),
        concurrent: true,
        view: "none",
        describeCall: "none",
        execute: () => Promise.resolve(failures-- > 0 ? err({ error: "the service is away", retryable: true }) : ok({ run: name })),
    });
    const { finish_draft: _finish, ...authoring } = createReportAuthoringTools(gateway, { provRecorder });
    const tools: Tool[] = [
        ...Object.values(authoring),
        ...createReportScriptTools({ gateway, workspaceFs, resolveWorkspaceRoot, derivations, provRecorder }),
        lookup,
    ];
    const script = createRunScriptTool(tools.map(counted), {}, { refuseScript: refuseSecondRunOf(gateway) });
    const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId } });
    const ctx = { ...makeToolContext(stop.signal).ctx, session, turn: { turnId: `turn-${threadId}`, atMs: 0 }, invocationId: "c1" };
    try {
        const result = await script.execute({ description: "A script.", code }, ctx);
        if (result.isErr()) return { calls, answers: undefined, error: result.error.error };
        const { value, error } = result.value;
        return { calls, answers: value, error };
    } catch (failure) {
        if (!stop.signal.aborted) throw failure;
        return { calls, answers: undefined, error: undefined };
    } finally {
        await Promise.allSettled(open);
    }
}

/** A run that waits at its hold until `goOn`. `held` ends when the run waits or when it ended. */
function runWithHold(
    threadId: string,
    code: string,
    opts: Omit<RunOpts, "onHold">,
): { readonly held: Promise<unknown>; readonly ended: Promise<Run>; goOn(): void } {
    const reached = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<undefined>();
    const onHold = (): Promise<unknown> => {
        reached.resolve(undefined);
        return released.promise;
    };
    const ended = run(threadId, code, { ...opts, onHold });
    return { held: Promise.race([reached.promise, ended]), ended, goOn: () => released.resolve(undefined) };
}

const ActivitiesSchema = z.object({
    activity: z.record(
        z.string(),
        z.object({
            "prov:type": z.string(),
            "inflexa:threadId": z.string().optional(),
            "inflexa:blockId": z.string().optional(),
            "inflexa:title": z.string().optional(),
        }),
    ),
});

type Script = {
    readonly statements: readonly string[];
    readonly failing: number;
    readonly failingAgain: number;
    /** Where the second run waits, for each hold of the first run. */
    readonly holdsAgain: readonly number[];
};

type Contents = { title: string; readonly blocks: Set<string>; tables: number };

/** What each session has now by the acts in the log, from {@link START} on. */
async function contentsInLog(): Promise<(threadId: string) => Contents> {
    const sessions = new Map<string, Contents>();
    const contentsOf = (threadId: string): Contents => {
        const contents = sessions.get(threadId) ?? { title: START.title, blocks: new Set(START_BLOCKS), tables: 0 };
        sessions.set(threadId, contents);
        return contents;
    };
    for (const { delta } of await keptFacts(pool, ANALYSIS)) {
        for (const act of Object.values(ActivitiesSchema.parse(delta).activity)) {
            const contents = contentsOf(act["inflexa:threadId"] ?? "");
            const block = act["inflexa:blockId"] ?? "";
            if (act["prov:type"] === "inflexa:AddReportBlock") contents.blocks.add(block);
            else if (act["prov:type"] === "inflexa:RemoveReportBlock") contents.blocks.delete(block);
            else if (act["prov:type"] === "inflexa:SetReportTitle") contents.title = act["inflexa:title"] ?? "";
            else if (act["prov:type"] === "inflexa:RunReportDerivation") contents.tables += 1;
        }
    }
    return contentsOf;
}

/** What a session has now. */
async function contentsOfDraft(threadId: string): Promise<Contents> {
    const state = (await createReportSessionStateStore({ pool }).readState(threadId))._unsafeUnwrap();
    const document = state?.document;
    if (!document) throw new Error("the session has no draft");
    const blocks = document.sections.flatMap((section) => section.blocks.map(({ id }) => id));
    return { title: document.title, blocks: new Set(blocks), tables: state.derivations.length };
}

it("scenario: a script that runs again, after a stop or beside a first run that still lives, gives the report of one run, or an error", async () => {
    const choose = randomOf(SEED);
    const scripts = Array.from({ length: SCRIPTS }, (): Script => ({
        statements: Array.from({ length: choose([1, 2, 3, 4]) }, (_, n) => choose(STATEMENTS)(choose(NAMES), choose(NAMES), n)),
        failing: choose([0, 1, 2]),
        failingAgain: choose([0, 1, 2]),
        holdsAgain: Array.from({ length: 40 }, () => choose([0, 1, 2, 3, 5, 100])),
    }));
    const counts = { equal: 0, refused: 0, takenOver: 0, refusedBeside: 0 };
    const threads: { readonly threadId: string; readonly about: unknown }[] = [];
    const wrong: unknown[] = [];
    const textOf = (threadId: string, changes: unknown, { answers, error }: Run): string =>
        JSON.stringify([changes, answers, error]).replaceAll(threadId, "T").replaceAll("of run 2", "of run 1");
    const codeOf = ({ statements }: Script, threadId: string): string => `${HELPERS(threadId)} ${statements.join("\n")} return answers;`;
    const wholeRunOf = async (script: Script): Promise<{ readonly calls: number; readonly wanted: string }> => {
        const threadId = await reportThread();
        const whole = await run(threadId, codeOf(script, threadId), script);
        return { calls: whole.calls, wanted: textOf(threadId, await changesOf(threadId), whole) };
    };

    const runAfterEachStop = async (script: Script): Promise<void> => {
        const { statements, failing, failingAgain } = script;
        const { calls, wanted } = await wholeRunOf(script);
        for (let stopAfter = 1; stopAfter <= calls; stopAfter += 1) {
            const threadId = await reportThread();
            await run(threadId, codeOf(script, threadId), { failing, stopAfter });
            const landed = await changesOf(threadId);

            const again = await run(threadId, codeOf(script, threadId), { failing: failingAgain, name: "2" });

            const after = await changesOf(threadId);
            const about = { statements, stopAfter, failing, failingAgain, error: again.error };
            threads.push({ threadId, about });
            if (textOf(threadId, after, again) === wanted) counts.equal += 1;
            else if (again.error?.includes(NOT_AGAIN) && JSON.stringify(after) === JSON.stringify(landed)) counts.refused += 1;
            else wrong.push(about);
        }
    };

    const runBesideEachHold = async (script: Script): Promise<void> => {
        const { statements, failing, failingAgain, holdsAgain } = script;
        const { calls, wanted } = await wholeRunOf(script);
        for (let holdAfter = 0; holdAfter <= calls; holdAfter += 1) {
            const threadId = await reportThread();
            const holdAgain = holdsAgain[holdAfter] ?? 0;
            const first = runWithHold(threadId, codeOf(script, threadId), { failing, holdAfter });
            await first.held;
            const second = runWithHold(threadId, codeOf(script, threadId), { failing: failingAgain, name: "2", holdAfter: holdAgain });
            await second.held;
            const atHold = await changesOf(threadId);
            first.goOn();
            const one = await first.ended;
            second.goOn();
            const two = await second.ended;

            const after = await changesOf(threadId);
            const about = { statements, holdAfter, holdAgain, failing, failingAgain, one: one.error, two: two.error };
            threads.push({ threadId, about });
            const isFirstWhole = textOf(threadId, after, one) === wanted;
            const isTakenOver = one.error?.includes(TAKEN_OVER) === true;
            if (two.error?.includes(NOT_AGAIN)) {
                // The list of the error is complete only when the first run changed nothing after it.
                if (JSON.stringify(after) === JSON.stringify(atHold) && (isFirstWhole || isTakenOver)) counts.refusedBeside += 1;
                else wrong.push(about);
            } else if (textOf(threadId, after, two) === wanted) counts.takenOver += isTakenOver ? 1 : 0;
            else wrong.push(about);
        }
    };
    // The process has three slots for scripts, and two of them hold the runs that live side by side.
    const forEach = async (check: (script: Script) => Promise<void>): Promise<void> => {
        for (const script of scripts) await check(script);
    };
    await Promise.all([forEach(runAfterEachStop), forEach(runBesideEachHold)]);

    const inLog = await contentsInLog();
    const falseLogs: unknown[] = [];
    for (const { threadId, about } of threads) {
        const draft = await contentsOfDraft(threadId);
        const log = inLog(threadId);
        if (!Bun.deepEquals(draft, log)) falseLogs.push({ about, draft, log });
    }
    expect(wrong).toEqual([]);
    expect(falseLogs).toEqual([]);
    expect(Object.values(counts).every((count) => count > 0)).toBe(true);
}, 120_000);
