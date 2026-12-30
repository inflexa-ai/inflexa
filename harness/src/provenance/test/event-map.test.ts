import { createHash, generateKeyPairSync, sign } from "node:crypto";

import {
    createFoldV1,
    createProvDocumentModel,
    divideDelta,
    type JsonObject,
    keepAllTexts,
    type PhiFilter,
    type ProvSigner,
    type ProvStatement,
    signStatement,
} from "@inflexa-ai/prov-kernel";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { okAsync } from "neverthrow";
import { z } from "zod";

import { factsWithTexts, keepNoText } from "../../__tests__/setup/prov-facts.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { presentAt } from "../../lib/present.js";
import { entryOf as entryWith, type ProvActors, type ProvEntry, type ProvFact } from "../event-map.js";
import type { AnsweredBy } from "../answered-by.js";
import { fileOf } from "../file-name.js";

const analysisId = "aaaaaaaa-0000-4000-8000-000000000001";
const other = "bbbbbbbb-0000-4000-8000-000000000002";
const R = "11111111-0000-4000-8000-000000000001";
const atMs = Date.UTC(2026, 11, 25, 10, 20, 30);

/** The hash of an id, from the literal RFC 8785 text of its list. */
const of = (text: string): string => createHash("sha256").update(text).digest("hex");
const sha = (byte: string): `sha256:${string}` => `sha256:${byte.repeat(32)}`;

const program = { kind: "system", label: "host", version: "1.0.0" } as const;
/** A host with accounts: a person starts a run. */
const accounts: ProvActors = {
    program: () => program,
    person: (id) => ({ kind: "user", id }),
    starterOf: (id) => ({ kind: "user", id }),
    providerOf: (modelId) => (modelId.startsWith("claude") ? "anthropic" : undefined),
};
/** A host whose stored runs name no person: the program starts a run. */
const noAccounts: ProvActors = { ...accounts, starterOf: () => program };

const entryOf = (fact: ProvFact, actors: ProvActors): ProvEntry => entryWith(fact, actors, keepAllTexts);

const run = { analysisId, runId: R };
const step = { ...run, stepId: "qc" };
const call = { callId: "toolu_1", model: "claude-x", atMs };
const inTurn = { analysisId, threadId: "t-1", turnId: "turn-1", runId: null };
const turn = { ...inTurn, userId: "u-42", ...call };
const runAgentTurn = { ...turn, runId: R };

const outputPath = `runs/${R}/qc/output/x.csv`;
const scriptPath = `runs/${R}/qc/scripts/a.py`;
const notePath = "conversation-sessions/t-1/n.csv";
const projectPath = "/project/root-1/counts.csv";
const written = fileOf({ analysisId, path: outputPath }, { kind: "written", hash: sha("0a"), size: 1234, isLast: true });
const script = fileOf({ analysisId, path: scriptPath }, { kind: "written", hash: sha("0b"), size: 77, isLast: true });
const note = fileOf({ analysisId, path: notePath }, { kind: "written", hash: sha("0c"), size: 55, isLast: true });
const readOfProject = fileOf({ path: projectPath }, { kind: "read", item: null, size: 9, received: { version: "v7" }, reader: "reader" });
const ranges = {
    unit: "bytes",
    spans: [
        [0, 41],
        [700, 799],
    ],
} as const;
const projectRead = { ...readOfProject, read: { ...readOfProject.read, ranges, digest: sha("0d") } };
const readOfOutput = (maker: string, path: string) =>
    fileOf(
        { analysisId: maker, path },
        { kind: "read", item: { item: path, hash: null, sizeBytes: null }, size: null, received: { version: "v9" }, reader: "reader" },
    );
const artifactRead = readOfOutput(other, outputPath);
const scriptRead = fileOf({ analysisId, path: scriptPath }, { kind: "own", hash: sha("0b"), isLast: true, received: { version: "v3" } });
const unidentified = { kind: "unidentified", reason: "version-changed", received: { version: "v7" }, reader: "reader" } as const;
const unknownRead = fileOf({ path: projectPath }, unidentified);
const source = { kind: "url", url: "https://example.org/counts.csv" } as const;
const download = fileOf({ path: projectPath }, { kind: "downloaded", version: "v7", size: 66, source });
const template = {
    template: "tpl-deseq2@1.0.0",
    label: "DESeq2",
    settings: [{ name: "alpha", value: 0.05, source: "plan", lines: [317] }],
    overrides: [{ slot: "alpha", reason: "the plan asks for it" }],
};

const C = of('["turn-1","toolu_1"]');
const S = of('["qc"]');
const inRun = `run:${R}`;

/** `nobody`: the start of the run names its actor, and the kernel writes none for the end. */
type Actor = "program" | "person" | "starter" | "nobody";
type Row<K extends ProvFact["type"]> = {
    readonly fact: Extract<ProvFact, { type: K }>;
    /** Other values of the same fact, for example of its second report after a restart. */
    readonly again?: Partial<Extract<ProvFact, { type: K }>>;
    readonly eventId: string;
    readonly scope: string;
    /** Absent for a gap, which names no actor. */
    readonly actor?: Actor;
};

const later = { model: "other-model", atMs: atMs + 5_000 };

const blockRow = (act: Extract<ProvFact, { type: "report_block" }>["act"]): Row<"report_block"> => ({
    fact: { type: "report_block", ...turn, act, blockId: "genes", blockKind: "chart" },
    again: { ...later, blockKind: "table" },
    eventId: `call:${C}/${act}:${of('["genes"]')}`,
    scope: "chat:t-1",
    actor: "person",
});

/** One row for each kind of fact and for each form of its name. A kind with no row does not compile. */
const golden: { readonly [K in ProvFact["type"]]: readonly [Row<K>, ...Row<K>[]] } = {
    analysis_created: [
        { fact: { type: "analysis_created", analysisId, userId: "u-42", atMs }, again: { atMs: 1 }, eventId: "created", scope: "analysis", actor: "person" },
    ],
    plan_approved: [
        {
            fact: { type: "plan_approved", ...run, threadId: "t-1", planId: "plan-3", userId: "u-42", atMs },
            again: { userId: "u-43", atMs: 1, planId: "plan-4", threadId: "t-2" },
            eventId: `${inRun}/approved`,
            scope: inRun,
            actor: "person",
        },
    ],
    run_started: [
        {
            fact: { type: "run_started", ...run, userId: "u-42", planSummary: "Find the genes", indexRootIds: ["root-1", "root-2"], atMs },
            again: { indexRootIds: "unknown", atMs: 1, planSummary: undefined },
            eventId: `${inRun}/started`,
            scope: inRun,
            actor: "starter",
        },
    ],
    run_completed: [
        {
            fact: { type: "run_completed", ...run, endedBy: "body", status: "completed", durationMs: 4321, atMs },
            again: { status: "failed", atMs: 1 },
            eventId: `${inRun}/end:body`,
            scope: inRun,
            actor: "nobody",
        },
        {
            fact: { type: "run_completed", ...run, endedBy: "external", status: "canceled", atMs },
            eventId: `${inRun}/end:external`,
            scope: inRun,
            actor: "nobody",
        },
    ],
    step_completed: [
        {
            fact: { type: "step_completed", ...step, status: "completed", models: [{ model: "claude-x" }, { model: "gpt-y" }], durationMs: 987, atMs },
            again: { status: "canceled", models: [], atMs: 1 },
            eventId: `${inRun}/step:${S}/end`,
            scope: inRun,
            actor: "program",
        },
    ],
    step_reads: [
        {
            fact: { type: "step_reads", ...step, reads: "complete" },
            again: { reads: "cut" },
            eventId: `${inRun}/step:${S}/reads`,
            scope: inRun,
            actor: "program",
        },
    ],
    command_executed: [
        {
            fact: {
                type: "command_executed",
                ...step,
                callId: "toolu_1",
                model: "claude-x",
                command: "python3",
                args: ["scripts/a.py", "--name", "A B"],
                exitCode: 113,
                durationMs: 1500,
                scriptPath,
                outputs: [written],
                inputs: [projectRead, scriptRead, artifactRead],
            },
            again: { outputs: [], model: "other-model", command: "Rscript" },
            eventId: `${inRun}/step:${S}/command:${of('["toolu_1"]')}`,
            scope: inRun,
            actor: "program",
        },
    ],
    step_file_written: [
        {
            fact: { type: "step_file_written", ...step, file: written, by: "command" },
            again: { by: "step", file: { ...written, size: 1 } },
            eventId: `${inRun}/step:${S}/file:${of(`["${outputPath}","${sha("0a")}"]`)}`,
            scope: inRun,
            actor: "program",
        },
        {
            fact: { type: "step_file_written", ...step, file: script, by: { callId: "toolu_2", tool: "run_template", model: "claude-x", template } },
            again: { by: { callId: "toolu_3", tool: "write_file", model: "claude-x" } },
            eventId: `${inRun}/step:${S}/file:${of(`["${scriptPath}","${sha("0b")}"]`)}`,
            scope: inRun,
            actor: "program",
        },
    ],
    step_file_read: [
        {
            fact: { type: "step_file_read", ...step, file: projectRead },
            again: { file: { ...projectRead, read: {} } },
            eventId: `${inRun}/step:${S}/read:${of(`[null,"${projectPath}","version:v7"]`)}`,
            scope: inRun,
            actor: "program",
        },
        {
            fact: { type: "step_file_read", ...step, file: artifactRead },
            again: { file: { ...artifactRead, hash: sha("0a"), read: { version: "version:v10" } } },
            eventId: `${inRun}/step:${S}/read:${of(`["${other}","${outputPath}",null]`)}`,
            scope: inRun,
            actor: "program",
        },
        {
            fact: { type: "step_file_read", ...step, file: unknownRead },
            eventId: `${inRun}/step:${S}/read:${of(`[null,"${projectPath}","unknown:reader"]`)}`,
            scope: inRun,
            actor: "program",
        },
    ],
    turn_file_written: [
        {
            fact: { type: "turn_file_written", ...turn, tool: "write_file", file: note, template },
            again: { ...later, tool: "edit_file" },
            eventId: `call:${C}/file:${of(`["${notePath}","${sha("0c")}"]`)}`,
            scope: "chat:t-1",
            actor: "person",
        },
    ],
    turn_file_read: [
        {
            fact: { type: "turn_file_read", ...turn, tool: "read_file", file: projectRead },
            again: { ...later, file: { ...projectRead, identity: { version: "version:v8" }, read: { version: "version:v8" } } },
            eventId: `call:${C}/read:${of(`[null,"${projectPath}"]`)}`,
            scope: "chat:t-1",
            actor: "person",
        },
        {
            fact: { type: "turn_file_read", ...runAgentTurn, tool: "read_file", file: artifactRead },
            eventId: `call:${C}/read:${of(`["${other}","${outputPath}"]`)}`,
            scope: inRun,
            actor: "starter",
        },
    ],
    script_run: [
        {
            fact: {
                type: "script_run",
                ...turn,
                script: { ...note, path: "conversation-sessions/t-1/s.js" },
                reads: [projectRead],
                writes: [note, script],
                tools: ["read_table"],
                ok: true,
            },
            again: { ...later, writes: [script, note], reads: [], ok: false },
            eventId: `call:${C}/script:${of(`[[["${notePath}","${sha("0c")}"],["${scriptPath}","${sha("0b")}"]]]`)}`,
            scope: "chat:t-1",
            actor: "person",
        },
    ],
    files_downloaded: [
        {
            fact: { type: "files_downloaded", ...turn, request: 0, files: [download] },
            again: { ...later, files: [{ ...download, size: 1, source: { kind: "url", url: "https://example.org/other.csv" } }] },
            eventId: `call:${C}/download:${of(`["0",[["${projectPath}","version:v7"]]]`)}`,
            scope: "chat:t-1",
            actor: "person",
        },
        {
            fact: { type: "files_downloaded", ...step, ...call, request: 2, files: [download] },
            eventId: `call:${of(`["${R}","qc","toolu_1"]`)}/download:${of(`["2",[["${projectPath}","version:v7"]]]`)}`,
            scope: inRun,
            actor: "program",
        },
    ],
    session_created: [
        {
            fact: {
                type: "session_created",
                analysisId,
                threadId: "t-1",
                kind: "report",
                parentThreadId: "t-0",
                userId: "u-42",
                by: { model: "claude-x" },
                atMs,
            },
            again: { by: undefined, atMs: 1 },
            eventId: "session:t-1/created",
            scope: "chat:t-1",
            actor: "person",
        },
    ],
    report_block: [blockRow("add"), blockRow("change"), blockRow("remove"), blockRow("move")],
    report_title_set: [
        {
            fact: { type: "report_title_set", ...turn, title: "The genes" },
            again: { ...later, title: "Other" },
            eventId: `call:${C}/title`,
            scope: "chat:t-1",
            actor: "person",
        },
    ],
    report_derivation_run: [
        {
            fact: {
                type: "report_derivation_run",
                ...turn,
                outputPath: "report-sessions/t-1/tables/top.csv",
                outputHash: sha("1a"),
                scriptHash: sha("1b"),
                sources: [{ path: outputPath, hash: sha("0a") }],
            },
            again: { ...later, turnId: "turn-2", callId: "toolu_9" },
            eventId: `session:t-1/table:${of('["report-sessions/t-1/tables/top.csv"]')}`,
            scope: "chat:t-1",
            actor: "person",
        },
    ],
    report_previewed: [
        {
            fact: { type: "report_previewed", ...turn, documentHash: sha("1c") },
            again: { ...later, documentHash: sha("1d") },
            eventId: `call:${C}/preview`,
            scope: "chat:t-1",
            actor: "person",
        },
    ],
    report_version_recorded: [
        {
            fact: { type: "report_version_recorded", ...turn, versionId: "version-5", replaced: false },
            again: { ...later, replaced: true },
            eventId: `call:${C}/version`,
            scope: "chat:t-1",
            actor: "person",
        },
    ],
    call_interrupted: [
        {
            fact: { type: "call_interrupted", ...inTurn, callId: "toolu_1" },
            eventId: `call:${C}/interrupted`,
            scope: "chat:t-1",
        },
        {
            fact: { type: "call_interrupted", ...inTurn, runId: R, callId: "toolu_1" },
            eventId: `call:${C}/interrupted`,
            scope: inRun,
        },
    ],
    turn_interrupted: [
        {
            fact: { type: "turn_interrupted", ...inTurn },
            eventId: `turn:${of('["turn-1"]')}/interrupted`,
            scope: "chat:t-1",
        },
        {
            fact: { type: "turn_interrupted", ...inTurn, runId: R },
            eventId: `turn:${of('["turn-1"]')}/interrupted`,
            scope: inRun,
        },
    ],
};

type AnyRow = { readonly fact: ProvFact; readonly again?: object; readonly eventId: string; readonly scope: string; readonly actor?: Actor };
const rows: readonly AnyRow[] = Object.values(golden).flat();
const label = ({ fact, eventId }: AnyRow): string => `${fact.type} ${eventId}`;
const labeled = rows.map((row) => [label(row), row] as const);
const entries = labeled.filter(([, { actor }]) => actor !== undefined);

function deltaOf(entry: ProvEntry): JsonObject {
    if (entry.kind === "gap") throw new Error(`a gap: ${entry.reason}`, { cause: "cause" in entry ? entry.cause : undefined });
    return entry.delta;
}

const SectionSchema = z.record(z.string(), z.record(z.string(), z.json())).default({});
const recordsOf = (delta: JsonObject, section: string): [string, Record<string, z.core.util.JSONType>][] => Object.entries(SectionSchema.parse(delta[section]));

/** The agents of a delta that are not models. */
const actorsOf = (delta: JsonObject): string[] =>
    recordsOf(delta, "agent")
        .filter(([, agent]) => !JSON.stringify(agent["prov:type"]).includes("inflexa:Model"))
        .map(([id]) => id);

afterEach(() => {
    setSystemTime();
});

describe("the entry of each fact", () => {
    test.each(labeled)("%s", (_label, { fact, eventId, scope, actor }) => {
        for (const host of [accounts, noAccounts]) {
            const entry = entryOf(fact, host);

            expect(entry).toMatchObject({ analysisId, eventId, scope });
            if (actor === undefined) expect(entry).toEqual({ analysisId, eventId, scope, kind: "gap", reason: "interrupted" });
            else {
                const starter = host === accounts ? "inflexa:agent-user-u-42" : "inflexa:agent-system";
                const agents = { program: ["inflexa:agent-system"], person: ["inflexa:agent-user-u-42"], starter: [starter], nobody: [] };
                expect(actorsOf(deltaOf(entry))).toEqual(agents[actor]);
            }
        }
    });

    test.each(rows.filter(({ again }) => again !== undefined).map((row) => [label(row), row] as const))(
        "the name of a fact has only the values that identify it: %s",
        (_label, { fact, again, eventId, scope }) => {
            const second = entryOf({ ...fact, ...again }, accounts);

            expect(second).toMatchObject({ eventId, scope });
            expect(second).not.toEqual(entryOf(fact, accounts));
        },
    );
});

/** Each text and each number of a fact. */
function leavesOf(fact: ProvFact): (string | number)[] {
    const leaves: (string | number)[] = [];
    JSON.stringify(fact, (_key, value: unknown) => {
        if (typeof value === "string" || typeof value === "number") leaves.push(value);
        return value;
    });
    return leaves;
}

/** The values that only the name of a fact holds, or that another fact brings: the size of an output comes with its write. */
const notInDelta: { readonly [K in ProvFact["type"]]?: readonly (string | number)[] } = {
    run_completed: ["body", "external"],
    command_executed: ["toolu_1", written.size],
    report_block: ["toolu_1", "add", "change", "remove", "move"],
    report_title_set: ["toolu_1"],
    report_derivation_run: ["toolu_1"],
    report_previewed: ["toolu_1"],
    report_version_recorded: ["toolu_1"],
};

const kernelNameOf = (delta: JsonObject, section: string, prefix: string): string[] =>
    recordsOf(delta, section)
        .map(([id]) => id)
        .filter((id) => id.startsWith(prefix));

describe("the content of an entry", () => {
    test.each(entries)("each value of the fact is in the delta: %s", (_label, { fact }) => {
        const text = JSON.stringify(deltaOf(entryOf(fact, accounts)));
        const named = new Set<string | number>([fact.type, "turn-1", ...(notInDelta[fact.type] ?? [])]);
        const isIn = (leaf: string | number): boolean => text.includes(leaf === atMs ? "2026-12-25T10:20:30" : String(leaf));

        expect(leavesOf(fact).filter((leaf) => !isIn(leaf) && !named.has(leaf))).toEqual([]);
        expect(text.includes("anthropic/claude-x")).toBe(leavesOf(fact).includes("claude-x"));
    });

    test.each(entries)("two clocks give one delta, and no time that the fact does not have: %s", (_label, { fact }) => {
        const [first, second] = ["2027-01-01T00:00:00Z", "2031-05-05T05:05:05Z"].map((now) => {
            setSystemTime(new Date(now));
            return JSON.stringify(entryOf(fact, accounts));
        });

        expect(first).toBe(second);
        // The clock of a fact with no time is the epoch, and the kernel must not write it.
        expect(first).not.toContain("1970");
    });

    test("a step names each model that answered, and a model with no known vendor is `unknown`", () => {
        const { fact } = golden.step_completed[0];
        const modelsOf = (models: readonly AnsweredBy[]): string[] =>
            kernelNameOf(deltaOf(entryOf({ ...fact, models }, accounts)), "agent", "inflexa:agent-model-");

        expect(modelsOf([{ model: "claude-x" }, { model: "gpt-y" }])).toHaveLength(2);
        expect(modelsOf([{ model: null }, { model: "gpt-y" }])).toHaveLength(1);
        expect(JSON.stringify(entryOf(fact, accounts))).toContain("anthropic/claude-x");
        expect(JSON.stringify(entryOf(fact, accounts))).toContain("unknown/gpt-y");
        expect(modelsOf([])).toEqual([]);
    });

    test("an act names the model that answered and the asked one, and an act with no recorded model names none", () => {
        const { fact } = golden.report_previewed[0];
        const actOf = (by: AnsweredBy) => {
            const delta = deltaOf(entryOf({ ...fact, ...by }, accounts));
            const [, activity] = presentAt(recordsOf(delta, "activity"), 0, "the activity of the act");
            return {
                agents: kernelNameOf(delta, "agent", "inflexa:agent-model-").length,
                asked: activity["inflexa:askedModel"],
                recorded: activity["inflexa:modelRecorded"],
            };
        };

        expect(actOf({ model: "claude-y", askedModel: "claude-x" })).toEqual({ agents: 1, asked: "anthropic/claude-x", recorded: undefined });
        expect(actOf({ model: null })).toEqual({ agents: 0, asked: undefined, recorded: false });
    });

    test("an input of a command from the folder of its own step is `own`, which no entity says, and each other one has a source", () => {
        const { fact } = golden.command_executed[0];
        const otherStep = readOfOutput(analysisId, `runs/${R}/qc-2/output/x.csv`);
        const delta = deltaOf(entryOf({ ...fact, outputs: [], inputs: [projectRead, scriptRead, artifactRead, otherStep] }, accounts));
        const files = recordsOf(delta, "entity").filter(([id]) => id.startsWith("inflexa:file-"));

        const sources = files.map(([, file]) => [file["inflexa:analysisId"], file["inflexa:path"], file["inflexa:source"]]);
        expect(sources).toHaveLength(4);
        expect(sources).toContainEqual([undefined, projectPath, "project"]);
        expect(sources).toContainEqual([analysisId, scriptPath, undefined]);
        expect(sources).toContainEqual([other, outputPath, "artifact"]);
        expect(sources).toContainEqual([analysisId, otherStep.path, "artifact"]);
    });

    test.each<[string, Extract<ProvFact, { type: "step_file_written" }>["by"], string[]]>([
        ["a command, whose own entry holds the generation", "command", []],
        ["a step", "step", ["inflexa:step-"]],
        ["a call", { callId: "toolu_2", tool: "write_file", model: "claude-x" }, ["inflexa:call-"]],
    ])("the write of a file names the activity that made it: %s", (_name, by, makers) => {
        const delta = deltaOf(entryOf({ ...golden.step_file_written[0].fact, by }, accounts));
        const activities = recordsOf(delta, "wasGeneratedBy").map(([, generation]) => generation["prov:activity"]);
        expect<unknown[]>(activities).toEqual(makers.map((prefix): unknown => expect.stringContaining(prefix)));
    });

    test("a file of a tool has the producer `file_tool`, and the one of a command `command`", () => {
        const producerOf = (fact: ProvFact): unknown => {
            const files = recordsOf(deltaOf(entryOf(fact, accounts)), "entity").filter(([id]) => id.startsWith("inflexa:file-"));
            return files.map(([, file]) => file["inflexa:producer"]);
        };
        expect(producerOf(golden.step_file_written[0].fact)).toEqual(["command"]);
        expect(producerOf({ ...golden.step_file_written[0].fact, by: { callId: "c", tool: "edit_file", model: "m" } })).toEqual(["file_tool"]);
        expect(producerOf(golden.turn_file_written[0].fact)).toEqual(["file_tool"]);
    });

    test.each([true, false])("a script says if it came to its end: %s", (ok) => {
        const delta = deltaOf(entryOf({ ...golden.script_run[0].fact, ok }, accounts));
        expect(recordsOf(delta, "activity").map(([, activity]) => activity["inflexa:ok"])).toEqual([ok]);
    });

    test("a command that ran a script, and then its edit, uses two files, and each one is the file of its write", () => {
        const { fact } = golden.command_executed[0];
        const place = { analysisId, path: scriptPath };
        const filesOf = (of: ProvFact): string[] => kernelNameOf(deltaOf(entryOf(of, accounts)), "entity", "inflexa:file-");

        const names = [sha("0e"), sha("0f")].map((hash) => {
            const bytes = { hash, isLast: hash === sha("0f") };
            const file = fileOf(place, { kind: "written", ...bytes, size: 5 });
            const [name] = filesOf({ ...fact, outputs: [], inputs: [fileOf(place, { kind: "own", ...bytes, received: { version: "v" } })] });
            expect(filesOf({ type: "step_file_written", ...step, file, by: "step" })).toEqual([name ?? "none"]);
            return name;
        });
        expect(new Set(names).size).toBe(2);
    });

    test.each<[string, string[], string, string | undefined]>([
        ["a flag", ["db", "--password", "hunter2", "--name", "x"], "db", "--password '[REDACTED: a secret and the text behind it]' --name x"],
        ["a user", ["curl", "-u", "ana:hunter2"], "curl", "-u 'ana:[REDACTED: a secret and the text behind it]'"],
        ["a connection", ["psql", "postgres://ana:hunter2@db/x"], "psql", "'[REDACTED: a secret and the text behind it]'"],
        [
            "a header in a shell line",
            ["curl -H 'Authorization: Bearer hunter2' https://x.org && ls"],
            "curl -H 'Authorization:[REDACTED: a secret and the text behind it]",
            undefined,
        ],
        ["a variable in a shell line", ["API_TOKEN=hunter2 python3 a.py"], "API_TOKEN=[REDACTED: a secret and the text behind it]", undefined],
        ["a key that a line break splits", ["x", "sk-ant-api03-Ab1Cd2Ef3Gh4\nIj5Kl6Mn7Op8Qr9"], "x", "'[REDACTED: a secret and the text behind it]'"],
        ["no secret", ["python3", "a.py", "--max-tokens", "5", "A  B\n"], "python3", "a.py --max-tokens 5 'A  B\n'"],
    ])("a command line keeps the count of its words, and no secret of a listed form: %s", (_name, [command = "", ...args], program, words) => {
        const delta = deltaOf(entryOf({ ...golden.command_executed[0].fact, command, args }, accounts));

        const commands = recordsOf(delta, "activity").filter(([id]) => id.startsWith("inflexa:cmd-"));
        expect(commands.map(([, act]) => [act["inflexa:command"], act["inflexa:args"]])).toEqual([[program, words]]);
    });

    test("each text that a person or a model wrote has no secret of a listed form", () => {
        const text = "password=hunter2 is new";
        const render = { ...template, settings: [{ name: "note", value: text, source: "agent" }], overrides: [{ slot: "note", reason: text }] };
        const facts: ProvFact[] = [
            { ...golden.run_started[0].fact, planSummary: text },
            { ...golden.report_title_set[0].fact, title: text },
            { type: "step_file_written", ...step, file: script, by: { callId: "c", tool: "run_template", model: "m", template: render } },
            { ...golden.turn_file_written[0].fact, template: render },
        ];
        const deltas = facts.map((fact) => JSON.stringify(deltaOf(entryOf(fact, accounts))));
        expect(deltas.map((delta) => [delta.includes("hunter2"), delta.split("password=[REDACTED: a secret and the text behind it]").length - 1])).toEqual([
            [false, 1],
            [false, 1],
            [false, 2],
            [false, 2],
        ]);
    });

    test("a file of its own step that changed during a command keeps the reason", () => {
        const input = fileOf({ analysisId, path: scriptPath }, unidentified);
        const delta = deltaOf(entryOf({ ...golden.command_executed[0].fact, outputs: [], inputs: [input] }, accounts));
        expect(JSON.stringify(recordsOf(delta, "used"))).toContain("version-changed");
    });

    test("a command that ran the script that it wrote uses the script one time", () => {
        const { fact } = golden.command_executed[0];
        const delta = deltaOf(entryOf({ ...fact, outputs: [script], inputs: [scriptRead] }, accounts));
        expect(recordsOf(delta, "used")).toHaveLength(1);
    });

    test("a command says that nobody knows its programs", () => {
        const [, activity] = presentAt(recordsOf(deltaOf(entryOf(golden.command_executed[0].fact, accounts)), "activity"), 0, "the command");
        expect(activity["inflexa:program"]).toBe("unknown");
    });
});

describe("the texts of an entry", () => {
    const [facts, others] = ["Maria", "Ion"].map((text) => factsWithTexts(analysisId, text));
    const textKeys = new Set([...Object.keys(keepAllTexts.decide), "inflexa:phiFilter", "inflexa:leftOut"]);
    /** The entry with no key that can hold a text, and with no mark of a filter. */
    const withoutTexts = (entry: ProvEntry): unknown =>
        parseJsonAs(
            JSON.stringify(entry, (key, value: unknown) => (textKeys.has(key) ? undefined : value)),
            z.json(),
        );

    test.each((facts ?? []).map((fact, index) => [fact.type, fact, presentAt(others ?? [], index, "the fact with another text")] as const))(
        "are in no part of it when the host leaves them out, and nothing else differs from the entry of a host that keeps them: %s",
        (_type, fact, other) => {
            const none = entryWith(fact, accounts, keepNoText);
            const all = entryWith(fact, accounts, keepAllTexts);

            expect(none.kind).toBe("entry");
            expect(JSON.stringify(none)).not.toContain("Maria");
            expect(none).toEqual(entryWith(other, accounts, keepNoText));
            expect(withoutTexts(none)).toEqual(withoutTexts(all));
            const kept = JSON.stringify(all);
            expect(leavesOf(fact).filter((leaf) => String(leaf).includes("Maria") && !kept.includes(String(leaf)))).toEqual([]);
        },
    );

    const secrets = [
        ["a?password=", "hunter2"],
        ["a/", `ghp_${"Ab1".repeat(12)}`],
    ] as const;
    test.each(secrets.flatMap(([before, secret]) => factsWithTexts(analysisId, before + secret).map((fact) => [fact.type, before, secret, fact] as const)))(
        "have no secret of a listed form when the host keeps them (scenario: A secret in the address of a download): %s, %s",
        (_type, before, secret, fact) => {
            const entry = JSON.stringify(entryWith(fact, accounts, keepAllTexts));
            expect(entry).toContain(`${before}[REDACTED: a secret and the text behind it]`);
            expect(entry).not.toContain(secret);
        },
    );

    test.each(factsWithTexts(analysisId, "a\ud800b").map((fact) => [fact.type, fact] as const))(
        "cost no fact when they have half of a character (scenario: A text with half of a character): %s",
        (_type, fact) => {
            expect(entryWith(fact, accounts, keepNoText).kind).toBe("entry");
            expect(JSON.stringify(deltaOf(entryWith(fact, accounts, keepAllTexts)))).toContain("a\ufffdb");
        },
    );

    const failing = (): never => {
        throw new Error("the text gives an error");
    };
    const failingTemplate = {
        ...template,
        overrides: [
            {
                slot: "note",
                get reason(): string {
                    return failing();
                },
            },
        ],
    };
    const failingSource = {
        kind: "url",
        get url(): string {
            return failing();
        },
    } as const;
    const { command: _command, args: _args, ...command } = golden.command_executed[0].fact;
    test.each<[string, ProvFact, string]>([
        [
            "the line of a command",
            {
                ...command,
                get command(): string {
                    return failing();
                },
            },
            golden.command_executed[0].eventId,
        ],
        [
            "the arguments of a command",
            {
                ...command,
                command: "Rscript",
                get args(): string[] {
                    return failing();
                },
            },
            golden.command_executed[0].eventId,
        ],
        [
            "a file of a step",
            { ...golden.step_file_written[0].fact, by: { callId: "c", tool: "run_template", model: "m", template: failingTemplate } },
            golden.step_file_written[0].eventId,
        ],
        ["a file of a turn", { ...golden.turn_file_written[0].fact, template: failingTemplate }, golden.turn_file_written[0].eventId],
        ["a download", { ...golden.files_downloaded[0].fact, files: [{ ...download, source: failingSource }] }, golden.files_downloaded[0].eventId],
    ])("that give an error leave a gap with the name of the fact, and stop no act: %s", (_name, fact, eventId) => {
        expect(entryOf(fact, accounts)).toMatchObject({ eventId, kind: "gap", reason: "refused" });
    });

    test("an address that only one of its two rules keeps stays under the key of that rule (scenario: Two rules disagree about an address)", () => {
        const url = "https://example.org/Maria.csv";
        const oneRule: PhiFilter = { ...keepNoText, decide: { ...keepNoText.decide, "prov:label": () => "keep" } };
        const delta = deltaOf(entryWith({ ...golden.files_downloaded[0].fact, files: [{ ...download, source: { kind: "url", url } }] }, accounts, oneRule));
        const sources = recordsOf(delta, "entity").flatMap(([id, record]) => (id.startsWith("inflexa:source-") ? [record] : []));
        expect(sources).toMatchObject([{ "prov:label": url, "inflexa:leftOut": "inflexa:url" }]);
        expect(sources).not.toMatchObject([{ "inflexa:url": url }]);
    });

    test("each key that can hold a text is absent from some entry, but for the name of an analysis, which no fact has", () => {
        const leftOut = (facts ?? []).flatMap((fact) => {
            const delta = deltaOf(entryWith(fact, accounts, keepNoText));
            return ["entity", "activity"].flatMap((section) => recordsOf(delta, section).flatMap(([, record]) => record["inflexa:leftOut"] ?? []));
        });
        expect([...new Set(leftOut), "inflexa:name", "inflexa:slug"].sort()).toEqual(Object.keys(keepAllTexts.decide).sort());
    });
});

/** Texts that meet at each separator of a name, and an id that is the readable text of another one. */
const texts = ["a", "b", "a-b", "b-c", "a/b", "a|b", 'a"', 'a","b', "a.b", "é", "", "x".repeat(300), of('["a/b"]'), `#${of('["a/b"]')}`];
const few = texts.slice(0, 8);
const pairs = texts.flatMap((first) => texts.map((second) => [first, second] as const));
const fewPairs = few.flatMap((first) => few.map((second) => [first, second] as const));

test("two facts never have one eventId, with each text in each id", () => {
    const runs = [R, "11111111-0000-4000-8000-000000000002"];
    const fileAt = (path: string, hash: string) => ({ ...written, path, hash: `sha256:${hash}` as const });
    const readAt = (path: string, maker: string | undefined, version: string) => ({
        path,
        identity: { analysisId: maker, version: `version:${version}` } as const,
        read: {},
    });
    const makers = [undefined, analysisId, other];
    const facts: ProvFact[] = [
        golden.analysis_created[0].fact,
        ...[...runs, ...texts].flatMap((runId): ProvFact[] => [
            { ...golden.plan_approved[0].fact, runId },
            { ...golden.run_started[0].fact, runId },
            { ...golden.run_completed[0].fact, runId, endedBy: "body" },
            { ...golden.run_completed[0].fact, runId, endedBy: "external" },
        ]),
        ...pairs.flatMap(([runId, stepId]): ProvFact[] => [
            { ...golden.step_completed[0].fact, runId, stepId },
            { ...golden.step_reads[0].fact, runId, stepId },
        ]),
        ...pairs.flatMap(([stepId, callId]): ProvFact[] => [{ ...golden.command_executed[0].fact, stepId, callId }]),
        ...fewPairs.flatMap(([stepId, callId]): ProvFact[] =>
            few.flatMap((path) =>
                [0, 1].map((request) => ({ type: "files_downloaded", ...step, ...call, stepId, callId, request, files: [{ ...download, path }] }) as const),
            ),
        ),
        ...fewPairs.flatMap(([stepId, path]): ProvFact[] => [
            ...few.map((hash): ProvFact => ({ type: "step_file_written", ...step, stepId, file: fileAt(path, hash), by: "command" })),
            ...makers.flatMap((maker) => few.map((version): ProvFact => ({ type: "step_file_read", ...step, stepId, file: readAt(path, maker, version) }))),
        ]),
        ...pairs.flatMap(([turnId, callId]): ProvFact[] => {
            const by = { ...turn, turnId, callId };
            return [
                { type: "report_title_set", ...by, title: "x" },
                { type: "report_previewed", ...by, documentHash: sha("0a") },
                { type: "report_version_recorded", ...by, versionId: "v", replaced: false },
                { type: "call_interrupted", ...inTurn, turnId, callId },
            ];
        }),
        ...pairs.flatMap(([callId, value]): ProvFact[] => {
            const by = { ...turn, callId };
            return [
                ...(["add", "change", "remove", "move"] as const).map((act): ProvFact => ({
                    type: "report_block",
                    ...by,
                    act,
                    blockId: value,
                    blockKind: "chart",
                })),
                ...makers.map((maker): ProvFact => ({ type: "turn_file_read", ...by, tool: "read_file", file: readAt(value, maker, "7") })),
            ];
        }),
        ...fewPairs.flatMap(([first, second]): ProvFact[] => [
            { type: "turn_file_written", ...turn, tool: "write_file", file: fileAt(first, second) },
            { type: "script_run", ...turn, reads: [], writes: [fileAt(first, second)], tools: [], ok: true },
            // A path cannot be in the set two times with one hash, thus this row is another set in each case.
            { type: "script_run", ...turn, reads: [], writes: [fileAt(first, second), fileAt("last", "h")], tools: [], ok: true },
            ...[0, 1].map((request): ProvFact => {
                const file = { ...download, path: first, identity: { version: `version:${second}` } as const };
                return { type: "files_downloaded", ...turn, request, files: [file] };
            }),
            { type: "report_derivation_run", ...turn, threadId: first, outputPath: second, outputHash: "h", scriptHash: "h", sources: [] },
        ]),
        { type: "script_run", ...turn, reads: [], writes: [], tools: [], ok: true },
        ...texts.flatMap((id): ProvFact[] => [
            { ...golden.session_created[0].fact, threadId: id },
            { type: "turn_interrupted", ...inTurn, turnId: id },
        ]),
    ];

    const byId = new Map<string, ProvFact[]>();
    for (const fact of facts) {
        const { eventId } = entryOf(fact, accounts);
        byId.set(eventId, [...(byId.get(eventId) ?? []), fact]);
    }
    expect([...byId.values()].filter((same) => same.length > 1)).toEqual([]);
    expect(byId.size).toBe(facts.length);
});

test.each<[string, Extract<ProvFact, { readonly turnId: string }>, string]>([
    ["a call with a key", golden.turn_file_written[0].fact, "inflexa:call-"],
    ["an act with no key", golden.report_title_set[0].fact, "inflexa:action-"],
])("one call id in two turns gives two activities: %s", (_name, fact, prefix) => {
    const activities = ["turn-1", "turn-2"].flatMap((turnId) => kernelNameOf(deltaOf(entryOf({ ...fact, turnId }, accounts)), "activity", prefix));
    expect(new Set(activities).size).toBe(2);
});

const activitiesOf = (facts: readonly ProvFact[], prefix: string): Set<string> =>
    new Set(facts.flatMap((fact) => kernelNameOf(deltaOf(entryOf(fact, accounts)), "activity", prefix)));

test.each<[string, Extract<ProvFact, { readonly stepId: string }>, string]>([
    ["a write", { type: "step_file_written", ...step, file: script, by: { callId: "toolu_2", tool: "write_file", model: "claude-x" } }, "inflexa:call-"],
    ["a download", { type: "files_downloaded", ...step, ...call, request: 0, files: [download] }, "inflexa:download-"],
    ["a command", { ...golden.command_executed[0].fact, outputs: [], inputs: [] }, "inflexa:cmd-"],
])("one call id in two runs with one step id, and in two steps of one run, gives three activities: %s", (_name, fact, prefix) => {
    const facts = [fact, { ...fact, runId: "11111111-0000-4000-8000-000000000002" }, { ...fact, stepId: "qc-2" }];
    expect(activitiesOf(facts, prefix).size).toBe(3);
});

test("the key of a command holds its run, its step, and its call, as the key of each other call", () => {
    const { fact } = golden.command_executed[0];
    const name = createProvDocumentModel().commandQName(step, [], of(`["${R}","qc","toolu_1"]`));
    expect([...activitiesOf([fact], "inflexa:cmd-")]).toEqual([name]);
});

test("two acts of one call give two activities", () => {
    const [add, change] = golden.report_block;
    expect(activitiesOf([add.fact, { ...add.fact, act: "move" }, change?.fact ?? add.fact], "inflexa:action-").size).toBe(3);
});

test("the creations of two analyses are two activities", () => {
    const { fact } = golden.analysis_created[0];
    expect(activitiesOf([fact, { ...fact, analysisId: other }], "inflexa:action-").size).toBe(2);
});

test("the table of a report is an act of the person in the scope of its session, also with a run", () => {
    const { fact } = golden.report_derivation_run[0];
    const host = {
        ...noAccounts,
        starterOf: () => {
            throw new Error("no starter");
        },
    };
    expect(entryOf({ ...fact, runId: R }, host)).toEqual(entryOf(fact, accounts));
});

test("the end of a run asks the host for no actor", () => {
    const host = {
        ...accounts,
        program: () => {
            throw new Error("no program");
        },
    };
    expect(entryOf(golden.run_completed[0].fact, host).kind).toBe("entry");
});

describe("a fact with no entry is a gap", () => {
    test.each<[string, ProvFact, Error]>([
        [
            "a path that is not well-formed Unicode",
            { ...golden.report_derivation_run[0].fact, outputPath: "\ud800" },
            new Error("the event has no canonical text"),
        ],
        ["a time that is no time", { ...golden.analysis_created[0].fact, atMs: Number.NaN }, new RangeError("Invalid Date")],
        [
            "a digest with no scheme",
            { ...golden.step_file_read[0].fact, file: { ...projectRead, read: { digest: "0d" } } },
            new Error("the digest of a read does not have its form"),
        ],
    ])("%s", (_name, fact, cause) => {
        expect(entryOf(fact, accounts)).toMatchObject({ kind: "gap", reason: "refused", cause });
    });

    test("a host that cannot name the person", () => {
        const failure = new Error("no such person");
        const host = {
            ...accounts,
            person: () => {
                throw failure;
            },
        };
        const { fact, eventId, scope } = golden.report_title_set[0];
        expect(entryOf(fact, host)).toEqual({ analysisId, eventId, scope, kind: "gap", reason: "refused", cause: failure });
    });

    test("a start of a run that names no person, also for a host whose program starts the runs", () => {
        const { fact, eventId, scope } = golden.run_started[0];
        for (const host of [accounts, noAccounts])
            for (const userId of [null, ""])
                expect(entryOf({ ...fact, userId }, host)).toEqual({ analysisId, eventId, scope, kind: "gap", reason: "no-person" });
    });

    test("an approval with an empty user id", () => {
        const { fact, eventId, scope } = golden.plan_approved[0];
        expect(entryOf({ ...fact, userId: "" }, accounts)).toEqual({ analysisId, eventId, scope, kind: "gap", reason: "no-person" });
    });

    test("a run id that is not a UUID, and the two runs stay apart", () => {
        const { fact } = golden.step_completed[0];
        const entries = [
            { runId: "a-b", stepId: "c" },
            { runId: "a", stepId: "b-c" },
        ].map((ids) => entryOf({ ...fact, ...ids }, accounts));

        expect(entries).toEqual([
            { analysisId, eventId: `run:a-b/step:${of('["c"]')}/end`, scope: "run:a-b", kind: "gap", reason: "bad-id" },
            { analysisId, eventId: `run:a/step:${of('["b-c"]')}/end`, scope: "run:a", kind: "gap", reason: "bad-id" },
        ]);
        expect(entryOf({ ...golden.turn_file_read[0].fact, runId: "a" }, accounts)).toMatchObject({ kind: "gap", reason: "bad-id" });
    });
});

const { privateKey } = generateKeyPairSync("ed25519");
const signer: ProvSigner = {
    sign: (message) => okAsync(sign(null, Buffer.from(message, "hex"), privateKey).toString("hex")),
    exportPublicKeyJwk: () => okAsync({ ...privateKey.export({ format: "jwk" }), d: undefined }),
};

/** The statements of an entry, as the store of the log makes them. */
function statementsOf(entry: ProvEntry): ProvStatement[] {
    const { eventId, scope } = entry;
    const base = { origin: "log.example/1", analysisId, eventId, scope };
    if (entry.kind === "gap") return [{ kind: "gap", predicate: { ...base, reason: entry.reason, eventIds: [eventId], orders: [0] } }];
    return divideDelta(entry.delta)
        ._unsafeUnwrap()
        .map((part) => ({ kind: "entry", predicate: { ...base, order: 0, ...part } }));
}

describe("the log takes each golden entry", () => {
    const long = { stepId: "s".repeat(300), callId: "c\u0001".repeat(300), turnId: "u".repeat(300), threadId: "t|\n".repeat(300) };

    test.each(labeled)("%s", async (_label, { fact }) => {
        // Each fact takes the long ids that it has.
        const withIds = (ids: Record<string, string>): ProvFact => ({ ...fact, ...Object.fromEntries(Object.entries(ids).filter(([key]) => key in fact)) });
        const [short, longIds] = [entryOf(fact, accounts), entryOf(withIds(long), accounts)];
        expect(longIds.kind).toBe(short.kind);
        for (const entry of [short, longIds, entryOf(withIds({ ...long, runId: "r".repeat(300) }), accounts)]) {
            const statements = statementsOf(entry);
            expect(statements).toHaveLength(1);
            for (const statement of statements) expect((await signStatement(signer, statement)).isOk()).toBe(true);
        }
    });

    test("the fold gives one document, in which only the second end of the run changes a value", () => {
        const fold = createFoldV1();
        for (const [order, [, { fact }]] of entries.entries()) {
            const entry = entryOf(fact, accounts);
            fold.add({ eventId: entry.eventId, scope: entry.scope, order, delta: deltaOf(entry) });
        }
        const { amended } = fold.result()._unsafeUnwrap();
        expect(amended).toEqual([{ section: "activity", id: `inflexa:run-${R}`, attribute: "inflexa:status" }]);
    });
});
