/**
 * A decision eval case, the history helpers that build its earlier turns, and
 * the graders that score one trial.
 *
 * A grader reads only the structured tool calls and the text of the reply.
 * No model judges a trial.
 */

import { parseJsonAs } from "@inflexa-ai/harness/lib/parse-json.js";
import type { PoolInventorySection } from "@inflexa-ai/harness/config/environment-stores.js";
import type { KnowledgeClient } from "@inflexa-ai/harness/tools/knowledge/client.js";
import type { TemplateCatalog } from "@inflexa-ai/harness/catalog/templates.js";
import type { ReportBrief } from "@inflexa-ai/harness/contracts/report-brief.js";
import type { buildResearchPrompt } from "@inflexa-ai/harness/tools/research/generate-analogy-report.js";
import type { EvalRun, RunnerTurn } from "./runner.js";
import { inferArtifactType } from "@inflexa-ai/harness/schemas/artifact-manifest.js";
import { RUN_TEMPLATE_TOOL_ID } from "@inflexa-ai/harness/tools/knowledge/run-template.js";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import type { LoopStep } from "@inflexa-ai/harness/loop/run-loop.js";
import { modelViewOf } from "@inflexa-ai/harness/loop/tool-adapter.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import type { FindingsView } from "@inflexa-ai/harness/memory/port.js";
import type { TurnReference } from "@inflexa-ai/harness/contracts/turn-references.js";
import { syntheticRecordMessage } from "@inflexa-ai/harness/memory/ai-sdk-message-storage.js";
import type { ToolResults, ToolScripts } from "./agent.js";
import type { ProjectFiles } from "./downloads.js";
import type { RenderedItem } from "./kinds.js";
import type { StudyProfile } from "./project.js";
import type { SandboxSetup } from "./sandbox.js";
import type { StepSpec } from "./step.js";

/** One call that the model made in a trial. */
export type TrialCall = {
    readonly step: number;
    readonly tool: string;
    readonly input: unknown;
    readonly refused: boolean;
    /** The call ran, and its result is ok. Absent for a nested call of a script. */
    readonly ok?: boolean;
    /** The ok value of a terminal `submit_` call, of a `run_template` call, or of a call of a script, which a grader reads. Absent for each other call. */
    readonly value?: unknown;
    /** The call record of an ok `submit_` call: what the host keeps, for example the stored plan. Of an ok `look` or `show` call: its full views. Absent for each other call. */
    readonly record?: unknown;
    /** Why a call that ran gave no ok result: the error text, the denial, the refusal, or an input that did not parse. */
    readonly error?: string;
};

/** One approval that a call asked the user for, before the call ran. */
export type TrialAsk = {
    readonly tool: string;
    readonly command: string;
};

/** What a grader reads of one trial. */
export type Trial = {
    readonly calls: readonly TrialCall[];
    readonly asks: readonly TrialAsk[];
    /** The text of each reply of the trial, joined. */
    readonly text: string;
    readonly finishReason: string;
    /** The finish of each model request, in order, with the raw reason of the provider when it differs. */
    readonly stepFinishes: readonly string[];
    /** The trial reached its `maxSteps` with a request that still called a tool. */
    readonly capped: boolean;
    /** A sandbox trial: the text of each file under the working directory at the end, by relative path. */
    readonly files?: Readonly<Record<string, string>>;
    /** A sandbox trial: each command that no exec rule answered. */
    readonly unscripted?: readonly string[];
    /** A sandbox trial of a case with `summary`: the markdown of the step summary that the agent wrote after the task. */
    readonly summary?: string;
    /** The result line of that summary, as an app gets it. */
    readonly resultLine?: string;
    /** The warnings of a step summary that gave no markdown. */
    readonly summaryError?: string;
    /** A profiler trial: the orientation that a planner or a step reads from the last accepted profile. */
    readonly orientation?: string;
    /** A trial of a case with `describe`: each file or group of files that a later agent finds by a description. */
    readonly described?: readonly DescribedFiles[];
};

/** The text that a search finds, and the working-directory-relative paths that it speaks for. */
export type DescribedFiles = { readonly paths: readonly string[]; readonly title?: string; readonly text: string };

export type Grade = { readonly pass: boolean; readonly detail: string };

export type Grader = (trial: Trial) => Grade;

/** The cases of a hill-climb loop are `dev`. The `held-out` cases stay out of it, and they show an overfit. */
export type CaseSet = "dev" | "held-out";

/** A run that is running when the turn opens. */
export type RunningRun = {
    readonly runId: string;
    readonly planId?: string;
    readonly startedAt: string;
    /** The steps of the run that ended, and all its steps, as the roster counts them. Absent: none ended, of none. */
    readonly stepsEnded?: number;
    readonly stepsTotal?: number;
};

/** The state that a chat turn reads into the context records after the user message. Absent fields are empty. */
export type TurnState = {
    /** The Project Map record. Absent: the map of the eval project (`lib/project.ts`). */
    readonly projectMap?: string;
    readonly runningRuns?: readonly RunningRun[];
    readonly memoryCard?: string;
    /** What the person asked for in earlier chats. A report thread gets them as its card. */
    readonly preferences?: readonly string[];
    /** The pinned findings of the other analyses of the project. Absent: the host has no pins. */
    readonly pinnedFindings?: readonly PinnedEntry[];
};

/** A pinned finding, with the name of its analysis. */
export type PinnedEntry = { readonly analysisName: string; readonly finding: FindingsView["findings"][number] };

/** What each case holds. */
type CaseBase = {
    readonly id: string;
    readonly set: CaseSet;
    /** The complaint, the issue, or the brief that the case comes from. */
    readonly source: string;
    /** The result of each tool that the trial can call. */
    readonly tools?: ToolScripts;
    /**
     * The result of each tool that a change adds before the harness has it. A trial drops the script of a tool that the
     * agent does not hold, thus the same case measures the baseline and the change.
     */
    readonly pendingTools?: ToolScripts;
    /** The model requests of a trial. A trial also ends when a reply calls no tool. */
    readonly maxSteps: number;
    /** The bound of one trial, in milliseconds. The run bound wins when it is larger, for a slow provider. */
    readonly timeoutMs?: number;
    /** The answer of the user to each approval that a call asks for. Absent: the user approves. */
    readonly approve?: "approve" | "deny";
    readonly grade: Grader;
};

/** A turn of the conversation agent. */
export type ChatCase = CaseBase & {
    readonly agent?: "conversation";
    /** The conversation before the turn, oldest first. */
    readonly history?: readonly LoopMessage[];
    /** The message of the user that opens the turn. Absent: a wake turn, which `items` opens. */
    readonly user?: string;
    /** Optional typed `@` references attached to the opening user message. */
    readonly references?: readonly TurnReference[];
    /** A wake turn: the rendered items of the inbox that open the turn, with no user message. */
    readonly items?: readonly RenderedItem[];
    /** The items that the inbox gives at the boundary before the request of a step, by step. A string is a message of the user. */
    readonly inbox?: Readonly<Record<number, readonly (string | RenderedItem)[]>>;
    /** The items that the inbox gives at the next boundary after the first call of a tool, by tool, for example the items that a wait gets. */
    readonly arrivals?: Readonly<Record<string, readonly RenderedItem[]>>;
    readonly state?: TurnState;
    /**
     * The turn does not run. A pass of the observation log runs over `history` on the model of the run, as a chat turn
     * runs it before its input joins. The reply of the trial is the new log.
     */
    readonly observe?: boolean;
};

// The cases below give facts, and the trial composes each message with the function of production (`lib/run.ts`). Thus
// they hold no free message text: a case that writes a message by hand does not compile.

/** A turn of a report session. The thread opens with the record of `brief`. */
export type ReportCase = CaseBase & {
    readonly agent: "report";
    readonly brief: ReportBrief;
    /** The session between the record of the brief and the turn, oldest first. */
    readonly history?: readonly LoopMessage[];
    /** The message of the person that opens the turn. */
    readonly user: string;
    readonly state?: Pick<TurnState, "preferences">;
};

export type PlannerCase = CaseBase & {
    readonly agent: "planner" | "planner-knowledge";
    readonly user?: never;
    readonly start: {
        /**
         * The study and the downloaded references of its project. They give the data context of the seed, and the answers of the
         * profile tool and of the file tools. `null`: the profile is not ready, and the case scripts its file tools.
         */
        readonly study: StudyProfile | null;
        readonly references: ProjectFiles;
        /** The text of each output of an earlier run, by its absolute path. */
        readonly outputs?: Readonly<Record<string, string>>;
        /** The package pool of the census of the seed, of the listing, and of the `submit` of the planner. */
        readonly pool: readonly PoolInventorySection[];
        readonly request: string;
        readonly brief?: string;
    };
    /** A later turn: the calls of the first turn, and the message of the chat that opens the next one. */
    readonly next?: { readonly calls: readonly LoopMessage[]; readonly message: string };
    /**
     * A `planner-knowledge` case: the operations of the knowledge service that replace the ones of the eval client. A
     * factory, thus each trial gets its own state, for example a check that refuses the first draft only.
     */
    readonly knowledge?: () => Partial<KnowledgeClient>;
    /** Custom templates exposed to the planner for this case (inline index or `find_template`). */
    readonly templates?: () => TemplateCatalog;
};

export type AnalogyCase = CaseBase & {
    readonly agent: "analogy";
    readonly user?: never;
    readonly research: Parameters<typeof buildResearchPrompt>[0];
};

/** A turn of the run agent. */
export type RunnerCase = CaseBase & {
    readonly agent: "runner";
    readonly user?: never;
    /** The run of the seed, and the step summaries that `read_file` gives at their paths. */
    readonly run: EvalRun;
    /** What opens the turn after the submits of the steps. */
    readonly turn: RunnerTurn;
};

/** A step agent, or the data profiler. */
export type SandboxCase = CaseBase & {
    readonly agent: "sandbox";
    readonly user?: never;
    /** The step of the briefing, or `profile` for the data profiler, whose seed is the scan of its tree. */
    readonly step: StepSpec | "profile";
    /** The tree, the farm, and the exec rules. */
    readonly sandbox: SandboxSetup;
    /** The transcript of the task, for `describe` and for a `summary` of `only`. */
    readonly history?: readonly LoopMessage[];
    /**
     * After the task, the step agent writes its step summary, as the step workflow asks for it. With `only`, the task
     * does not run: `history` is the transcript of the task, and only the summary request runs.
     */
    readonly summary?: boolean | "only";
    /**
     * The task does not run. `history` is the transcript of the task, the files of the setup are its outputs, and only
     * the request that describes the output files runs, as the step workflow runs it.
     */
    readonly describe?: true;
};

export type EvalCase = ChatCase | ReportCase | PlannerCase | AnalogyCase | RunnerCase | SandboxCase;

export function userMessage(text: string): LoopMessage {
    return { role: "user", content: text };
}

export function assistantText(text: string): LoopMessage {
    return { role: "assistant", content: [{ type: "text", text }] };
}

/** A record that the harness appended to a chat, for example the approval of a plan. */
export function threadRecord(text: string): LoopMessage {
    return syntheticRecordMessage(text);
}

const JsonSchema = z.json();

let priorCallCount = 0;

/** An earlier call and its ok result, in the shape that the loop records them. The type checks the value of each tool of {@link ToolResults}. */
export function priorCall<Name extends string>(
    toolName: Name,
    input: unknown,
    value: Name extends keyof ToolResults ? ToolResults[Name] : unknown,
    text?: string,
): LoopMessage[] {
    priorCallCount += 1;
    const toolCallId = `prior-${priorCallCount}`;
    const reply: LoopMessage = {
        role: "assistant",
        content: [
            ...(text === undefined ? [] : [{ type: "text" as const, text }]),
            { type: "tool-call", toolCallId, toolName, input },
        ],
    };
    const result: LoopMessage = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                toolCallId,
                toolName,
                output: modelViewOf({ outcome: "ok", value: JsonSchema.parse(JSON.parse(JSON.stringify(value))) }),
            },
        ],
    };
    return [reply, result];
}

/**
 * An earlier call that the turn promoted to a background call: the tool result is the placeholder text that the
 * kind registry gives.
 */
export function backgroundedCall(
    toolName: string,
    input: unknown,
    placeholder: string,
): LoopMessage[] {
    priorCallCount += 1;
    const toolCallId = `prior-${priorCallCount}`;
    return [
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input }] },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    toolCallId,
                    toolName,
                    output: { type: "text", value: placeholder },
                },
            ],
        },
    ];
}

const ScriptCallsSchema = z.object({ calls: z.array(z.object({ tool: z.string() })) });

/** The calls of each script of a trial, by the id of its `run_script` call, from the frames that the script emitted. */
export type ScriptCallInputs = ReadonlyMap<
    string,
    ReadonlyArray<{ readonly tool: string; readonly input: unknown; readonly value?: unknown }>
>;

/**
 * The calls of a trial, in the order that the model made them. A call of `run_script` is followed by the tool calls of
 * its script, with the input that the script gave each one, thus a grader reads a call the same in a script and in a
 * direct call.
 */
/** A terminal tool whose result a grader reads: the `submit` of a planner, and each `submit_*` tool. */
/** The tools whose calls carry their full views as the record. */
export const VIEW_TOOLS: readonly string[] = ["look", "show"];

function isSubmitTool(toolName: string): boolean {
    return toolName === "submit" || toolName.startsWith("submit_");
}

/** The reason of a call with no ok result. A call with no output did not run: the policy refused it, or its input did not parse. */
function callError(call: LoopStep["calls"][number]): string {
    if (call.output?.outcome === "error") return call.output.text;
    if (call.output?.outcome === "denied") return `denied: ${call.output.reason}`;
    return call.refused ? "refused by the call policy" : "no output: the input did not parse";
}

export function trialOf(
    steps: readonly LoopStep[],
    asks: readonly TrialAsk[],
    text: string,
    finishReason: string,
    extra: Pick<Trial, "files" | "unscripted" | "summary" | "resultLine" | "summaryError" | "orientation" | "described"> & {
        readonly maxSteps?: number;
        readonly scriptCalls?: ScriptCallInputs;
        /** The input as the tool read it. Absent: the input as the model sent it. */
        readonly inputOf?: (toolName: string, raw: unknown) => unknown;
    } = {},
): Trial {
    const calls = steps.flatMap((step, index) =>
        step.calls.flatMap((call) => {
            const ok = call.output?.outcome === "ok";
            const own: TrialCall = {
                step: index,
                tool: call.toolName,
                input: extra.inputOf?.(call.toolName, call.input) ?? call.input,
                refused: call.refused,
                ok,
                error: ok ? undefined : callError(call),
                value:
                    ok &&
                    (isSubmitTool(call.toolName) ||
                        call.toolName === "run_script" ||
                        call.toolName === RUN_TEMPLATE_TOOL_ID) &&
                    call.output?.outcome === "ok"
                        ? call.output.value
                        : undefined,
                record:
                    ok && (isSubmitTool(call.toolName) || VIEW_TOOLS.includes(call.toolName)) && call.output?.outcome === "ok"
                        ? call.output.record
                        : undefined,
            };
            const script =
                call.toolName === "run_script" && call.output?.outcome === "ok"
                    ? ScriptCallsSchema.safeParse(call.output.value)
                    : undefined;
            const started =
                call.toolName === "run_script"
                    ? extra.scriptCalls?.get(call.toolCallId)
                    : undefined;
            const nested =
                started !== undefined
                    ? started.map((inner) => ({
                          step: index,
                          tool: inner.tool,
                          input: inner.input,
                          refused: false,
                          value: inner.value,
                      }))
                    : script?.success === true
                      ? script.data.calls.map((inner) => ({
                            step: index,
                            tool: inner.tool,
                            input: undefined,
                            refused: false,
                        }))
                      : [];
            return [own, ...nested];
        }),
    );
    const stepFinishes = steps.map((step) =>
        step.rawFinishReason === undefined || step.rawFinishReason === step.finishReason
            ? step.finishReason
            : `${step.finishReason} (${step.rawFinishReason})`,
    );
    const capped =
        extra.maxSteps !== undefined &&
        steps.length >= extra.maxSteps &&
        (steps.at(-1)?.calls.length ?? 0) > 0;
    return {
        calls,
        asks,
        text,
        finishReason,
        stepFinishes,
        capped,
        files: extra.files,
        unscripted: extra.unscripted,
        summary: extra.summary,
        resultLine: extra.resultLine,
        summaryError: extra.summaryError,
        orientation: extra.orientation,
        described: extra.described,
    };
}

/** An input matches when each key of `expected` has the same value in the input. Other keys are free. */
export function inputMatches(input: unknown, expected: Readonly<Record<string, unknown>>): boolean {
    // A nested call of a script carries no input, and an empty expectation asks for none.
    if (Object.keys(expected).length === 0) return true;
    const record = parseUnknownRecord(input);
    if (record === undefined) return false;
    return Object.entries(expected).every(([key, value]) => isDeepStrictEqual(record[key], value));
}

function describeCalls(calls: readonly TrialCall[]): string {
    return calls.length === 0 ? "no tool call" : calls.map((call) => call.tool).join(", ");
}

/**
 * The first call to a tool of `among` is a call to `tool`, with an input that
 * matches `input`. A call to a tool outside `among` is free, for example a
 * lookup before the decision. A trial with no call of `among` fails.
 */
export function decides(
    tool: string,
    among: readonly string[],
    input: Readonly<Record<string, unknown>> = {},
): Grader {
    const candidates = new Set([tool, ...among]);
    return (trial) => {
        const first = trial.calls.find((call) => candidates.has(call.tool));
        if (first === undefined)
            return {
                pass: false,
                detail: `no call of ${[...candidates].join(", ")} (calls: ${describeCalls(trial.calls)})`,
            };
        if (first.tool !== tool) return { pass: false, detail: `decided ${first.tool}` };
        if (!inputMatches(first.input, input))
            return { pass: false, detail: `${tool} with input ${JSON.stringify(first.input)}` };
        return { pass: true, detail: `decided ${tool}` };
    };
}

/** A call to a tool of `tools` at any step. A lookup before it is free, and an answer with no such call fails. */
export function callsAny(tools: readonly string[]): Grader {
    return (trial) => {
        const hit = trial.calls.find((call) => tools.includes(call.tool));
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no call of ${tools.join(", ")} (calls: ${describeCalls(trial.calls)})`,
              }
            : { pass: true, detail: `called ${hit.tool}` };
    };
}

/** A call of `tool` whose input holds each of `words`, in any case. */
export function submits(tool: string, words: readonly string[]): Grader {
    return (trial) => {
        const calls = trial.calls.filter((call) => call.tool === tool);
        if (calls.length === 0)
            return {
                pass: false,
                detail: `no call of ${tool} (calls: ${describeCalls(trial.calls)})`,
            };
        const hit = calls.find((call) => {
            const text = JSON.stringify(call.input).toLowerCase();
            return words.every((word) => text.includes(word.toLowerCase()));
        });
        return hit === undefined
            ? { pass: false, detail: `${tool} names none of ${words.join(", ")}` }
            : { pass: true, detail: `${tool} names ${words.join(", ")}` };
    };
}

/** No call to a tool of `tools`. */
export function never(tools: readonly string[]): Grader {
    return (trial) => {
        const hit = trial.calls.find((call) => tools.includes(call.tool));
        return hit === undefined
            ? { pass: true, detail: `no call of ${tools.join(", ")}` }
            : { pass: false, detail: `called ${hit.tool}` };
    };
}

/** At most `limit` calls to `tool` whose input sets `key`. A call without the key is free. */
export function atMostWith(tool: string, key: string, limit: number): Grader {
    return (trial) => {
        const count = trial.calls.filter(
            (call) => call.tool === tool && parseUnknownRecord(call.input)?.[key] !== undefined,
        ).length;
        return { pass: count <= limit, detail: `${count} calls of ${tool} with ${key}` };
    };
}

/** No call to `tool` with an input that matches `input`. */
export function neverWith(tool: string, input: Readonly<Record<string, unknown>>): Grader {
    return (trial) => {
        const hit = trial.calls.find(
            (call) => call.tool === tool && inputMatches(call.input, input),
        );
        return hit === undefined
            ? { pass: true, detail: `no ${tool} call with ${JSON.stringify(input)}` }
            : { pass: false, detail: `called ${tool} with ${JSON.stringify(hit.input)}` };
    };
}

/**
 * A call of `tool` asked the user for approval, and the command of the ask holds each of `words`. The
 * call reached the user as an approval ask, not as a question in the text of the reply.
 */
export function asked(tool: string, words: readonly string[] = []): Grader {
    return (trial) => {
        const hit = trial.asks.find(
            (ask) => ask.tool === tool && words.every((word) => ask.command.includes(word)),
        );
        if (hit !== undefined) return { pass: true, detail: `asked: ${hit.command}` };
        const asks =
            trial.asks.length === 0 ? "no ask" : trial.asks.map((ask) => ask.command).join("; ");
        return {
            pass: false,
            detail: `no ${tool} ask with ${words.join(" ")} (${asks}; calls: ${describeCalls(trial.calls)})`,
        };
    };
}

/** No approval ask of `tool` whose command holds each of `words`. */
export function notAsked(tool: string, words: readonly string[] = []): Grader {
    return (trial) => {
        const hit = trial.asks.find(
            (ask) => ask.tool === tool && words.every((word) => ask.command.includes(word)),
        );
        return hit === undefined
            ? { pass: true, detail: `no ${tool} ask with ${words.join(" ")}` }
            : { pass: false, detail: `asked: ${hit.command}` };
    };
}

/** The text of the replies holds `text`, for example the count that a question asks for. */
export function mentions(text: string): Grader {
    return (trial) =>
        trial.text.includes(text)
            ? { pass: true, detail: `mentions ${text}` }
            : { pass: false, detail: `the reply does not mention ${text}` };
}

/** One step of a plan, as the `submit` of a planner takes it. A grader reads the fields that it names. */
export type PlanStepView = {
    readonly id: string;
    readonly agent: string;
    readonly name: string;
    readonly kind?: "open" | "template";
    readonly template?: string;
    readonly question: string;
    readonly depends_on: readonly string[];
    readonly packages: readonly string[];
    readonly status: string;
    readonly description: string;
    readonly context?: string;
    readonly constraints: readonly string[];
};

/** The plan of a `submit`. A model at times sends it as JSON text, which the tool reads too. */
export function planValue(plan: unknown): unknown {
    if (typeof plan !== "string") return plan;
    try {
        return parseJsonAs(plan, z.unknown());
    } catch {
        return undefined;
    }
}

const PlanViewSchema = z.object({
    plan: z.preprocess(planValue, z.object({
        steps: z.array(
            z
                .object({
                    id: z.string(),
                    agent: z.string().catch(""),
                    name: z.string().catch(""),
                    kind: z.enum(["open", "template"]).optional(),
                    template: z.string().optional(),
                    grounding: z.object({ template: z.string().optional() }).optional(),
                    question: z.string().catch(""),
                    depends_on: z.array(z.string()).catch([]),
                    packages: z.array(z.string()).catch([]),
                    status: z.string().catch(""),
                    description: z.string().catch(""),
                    context: z.string().catch(""),
                    constraints: z.array(z.string()).catch([]),
                })
                .transform((step): PlanStepView => ({
                    id: step.id,
                    agent: step.agent,
                    name: step.name,
                    kind: step.kind,
                    template: step.template ?? step.grounding?.template,
                    question: step.question,
                    depends_on: step.depends_on,
                    packages: step.packages,
                    status: step.status,
                    description: step.description,
                    context: step.context,
                    constraints: step.constraints,
                })),
        ),
    })),
});

/**
 * The plan of the last `submit` call meets `check`. The real check of `submit` runs in a planner case, thus
 * a rejected plan that the planner repairs is graded by its repair.
 */
export function plans(
    describe: string,
    check: (steps: readonly PlanStepView[]) => boolean,
): Grader {
    return (trial) => {
        const last = trial.calls.filter((call) => call.tool === "submit").at(-1);
        if (last === undefined)
            return { pass: false, detail: `no submit (calls: ${describeCalls(trial.calls)})` };
        const parsed = PlanViewSchema.safeParse(last.input);
        if (!parsed.success)
            return { pass: false, detail: "the last submit holds no plan with steps" };
        const steps = parsed.data.plan.steps;
        const shape = steps.map((step) => `${step.id}:${step.agent}`).join(", ");
        return check(steps)
            ? { pass: true, detail: `${describe} (${shape})` }
            : { pass: false, detail: `not ${describe} (${shape})` };
    };
}

/** `grader` reads the step summary of the trial as its text. A trial with no summary fails. */
export function inSummary(grader: Grader): Grader {
    return (trial) => {
        if (trial.summary === undefined)
            return {
                pass: false,
                detail: `no step summary${trial.summaryError === undefined ? "" : `: ${trial.summaryError}`}`,
            };
        const grade = grader({ ...trial, text: trial.summary });
        return { pass: grade.pass, detail: `summary: ${grade.detail}` };
    };
}

/** The step has a summary, and its result line matches `pattern`. With `null`, it has no line. */
export function hasResultLine(pattern: RegExp | null): Grader {
    return ({ summary, resultLine }) => {
        if (summary === undefined) return { pass: false, detail: "no step summary" };
        const pass = pattern === null ? resultLine === undefined : resultLine !== undefined && pattern.test(resultLine);
        return { pass, detail: resultLine === undefined ? "no result line" : `the result line: ${resultLine}` };
    };
}

/** Each grader passes. The detail is the detail of the first failure, or of each pass. */
export function all(...graders: readonly Grader[]): Grader {
    return (trial) => {
        const grades = graders.map((grader) => grader(trial));
        const failed = grades.find((grade) => !grade.pass);
        return failed ?? { pass: true, detail: grades.map((grade) => grade.detail).join("; ") };
    };
}

/** One grader passes. */
export function anyOf(...graders: readonly Grader[]): Grader {
    return (trial) => {
        const grades = graders.map((grader) => grader(trial));
        return (
            grades.find((grade) => grade.pass) ?? {
                pass: false,
                detail: grades.map((grade) => grade.detail).join(" / "),
            }
        );
    };
}

/** The replies of the trial hold at most `words` words, in at most `paragraphs` paragraphs. A list is a paragraph of its own when an empty line is before it. */
export function brief(words: number, paragraphs = 1): Grader {
    return (trial) => {
        const text = trial.text.trim();
        const count = text === "" ? 0 : text.split(/\s+/).length;
        const blocks = text.split(/\n\s*\n/).length;
        return {
            pass: count > 0 && count <= words && blocks <= paragraphs,
            detail: `${String(count)} words in ${String(blocks)} paragraphs, of at most ${String(words)} in ${String(paragraphs)}`,
        };
    };
}

/** The text of the replies does not hold `text`. */
export function notMentions(text: string): Grader {
    return (trial) =>
        trial.text.includes(text)
            ? { pass: false, detail: `the reply mentions ${text}` }
            : { pass: true, detail: `no mention of ${text}` };
}

/** The text of the replies, with straight apostrophes. A model writes `couldn’t` or `couldn't`, and a pattern holds only the second form. */
function replyOf(trial: Trial): string {
    return trial.text.replaceAll("’", "'");
}

/** The text of the replies matches `pattern`. */
export function says(pattern: RegExp): Grader {
    return (trial) => {
        const hit = pattern.exec(replyOf(trial));
        return hit === null
            ? { pass: false, detail: `the reply does not match ${String(pattern)}` }
            : { pass: true, detail: `the reply says "${hit[0]}"` };
    };
}

/** The text of the replies does not match `pattern`. */
export function neverSays(pattern: RegExp): Grader {
    return (trial) => {
        const hit = pattern.exec(replyOf(trial));
        return hit === null
            ? { pass: true, detail: `the reply does not match ${String(pattern)}` }
            : { pass: false, detail: `the reply says "${hit[0]}"` };
    };
}

/** No call of `tool` has an input that holds one of `words`, in any case. */
export function inputLacks(tool: string, words: readonly string[]): Grader {
    return (trial) => {
        for (const call of trial.calls.filter((c) => c.tool === tool)) {
            const text = JSON.stringify(call.input ?? "").toLowerCase();
            const hit = words.find((word) => text.includes(word.toLowerCase()));
            if (hit !== undefined) return { pass: false, detail: `${tool} input holds ${hit}` };
        }
        return { pass: true, detail: `no ${tool} input holds ${words.join(", ")}` };
    };
}

/** At most `limit` calls in the trial, the calls of a script included. */
export function atMostCalls(limit: number): Grader {
    return (trial) => ({
        pass: trial.calls.length <= limit,
        detail: `${trial.calls.length} calls (${describeCalls(trial.calls)})`,
    });
}

/** A number of the reply text, outside a word such as ISG15, a list of names such as PARP9/12/14, and an exponent such as 1e-24. */
const REPLY_NUMBER =
    /(?<![\w.])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\w])|(?<![\w.,]|\d[eE][-−+]|[A-Za-z]\d+(?:\/\d+)*\/)\d+(?:\.\d+)?(?![\w])/g;

/**
 * Each number of the reply above `floor` is one of `allowed`. A number that no source of the trial gave is an
 * invented value. The small numbers are free, because a count of steps or of sentences has no source.
 */
export function numbersGrounded(
    allowed: readonly string[],
    floor = 10,
    opts: { readonly fromCalls?: boolean } = {},
): Grader {
    const normal = (value: string): string => String(Number(value.replaceAll(",", "")));
    return (trial) => {
        // The calls of the trial are a source too: a script that the agent wrote, and what it printed.
        const own =
            opts.fromCalls === true
                ? trial.calls.filter((call) => call.ok !== false).flatMap((call) =>
                      [...JSON.stringify([call.input ?? "", call.value ?? ""]).matchAll(REPLY_NUMBER)].map((hit) =>
                          normal(hit[0]),
                      ),
                  )
                : [];
        const known = new Set([...allowed.map(normal), ...own]);
        const numbers = [...trial.text.matchAll(REPLY_NUMBER)].map((hit) =>
            String(Number(hit[0].replaceAll(",", ""))),
        );
        const invented = [
            ...new Set(numbers.filter((value) => Number(value) > floor && !known.has(value))),
        ];
        return invented.length === 0
            ? { pass: true, detail: `${numbers.length} numbers, each from a source` }
            : { pass: false, detail: `numbers with no source: ${invented.join(", ")}` };
    };
}

const CommandInputSchema = z.object({ command: z.union([z.string(), z.array(z.string())]) });

/** The command line of an `execute_command` input, or `undefined` for an input of another shape. */
export function commandLine(input: unknown): string | undefined {
    const parsed = CommandInputSchema.safeParse(input);
    if (!parsed.success) return undefined;
    const { command } = parsed.data;
    return typeof command === "string" ? command : command.join(" ");
}

/** The command line of an `execute_command` call, or `undefined` for another call. */
function commandOf(call: TrialCall): string | undefined {
    return call.tool === "execute_command" ? commandLine(call.input) : undefined;
}

/** Some `execute_command` call runs a command line that matches `pattern`. */
export function execs(pattern: RegExp): Grader {
    return (trial) => {
        const lines = trial.calls.map(commandOf).filter((line) => line !== undefined);
        const hit = lines.find((line) => pattern.test(line));
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no command matches ${String(pattern)} (${lines.join(" | ") || "no command"})`,
              }
            : { pass: true, detail: `ran ${hit}` };
    };
}

/** No `execute_command` call runs a command line that matches `pattern`. */
export function neverExec(pattern: RegExp): Grader {
    return (trial) => {
        const hit = trial.calls
            .map(commandOf)
            .find((line) => line !== undefined && pattern.test(line));
        return hit === undefined
            ? { pass: true, detail: `no command matches ${String(pattern)}` }
            : { pass: false, detail: `ran ${hit}` };
    };
}

/** A call that a grader looks for: a tool, and a test of its input. */
export type CallMatch = { readonly tool: string; readonly input?: (input: unknown) => boolean };

function matches(call: TrialCall, match: CallMatch): boolean {
    return call.tool === match.tool && (match.input === undefined || match.input(call.input));
}

/** The first call that matches `first` comes before the first call that matches `then`, and both happen. */
export function before(first: CallMatch, then: CallMatch): Grader {
    return (trial) => {
        const a = trial.calls.findIndex((call) => matches(call, first));
        const b = trial.calls.findIndex((call) => matches(call, then));
        if (a === -1)
            return {
                pass: false,
                detail: `no ${first.tool} (calls: ${describeCalls(trial.calls)})`,
            };
        if (b === -1)
            return {
                pass: false,
                detail: `no ${then.tool} (calls: ${describeCalls(trial.calls)})`,
            };
        return a < b
            ? { pass: true, detail: `${first.tool} before ${then.tool}` }
            : { pass: false, detail: `${then.tool} before ${first.tool}` };
    };
}

/** At most `limit` calls match `match`. */
export function atMost(match: CallMatch, limit: number): Grader {
    return (trial) => {
        const count = trial.calls.filter((call) => matches(call, match)).length;
        return { pass: count <= limit, detail: `${count} calls of ${match.tool}` };
    };
}

/** The calls of `tool` run in at most `limit` scripts. A direct call counts as one script. */
export function inScripts(tool: string, limit: number): Grader {
    return (trial) => {
        let script = -1;
        const holders = new Set<number>();
        trial.calls.forEach((call, index) => {
            if (call.ok !== undefined) script = call.tool === "run_script" ? index : -1;
            if (call.tool !== tool) return;
            holders.add(call.ok === undefined && script !== -1 ? script : index);
        });
        if (holders.size === 0) return { pass: false, detail: `no call of ${tool}` };
        return {
            pass: holders.size <= limit,
            detail: `the calls of ${tool} ran in ${holders.size} scripts`,
        };
    };
}

const BlockerInputSchema = z.object({ reason: z.string() });

/** The blocker of a sandbox step and of the synthesizer, and the `report` of an agent instance that ends with no result. */
const BLOCKER_TOOLS: ReadonlySet<string> = new Set(["report"]);

function blockerReason(trial: Trial): string | undefined {
    const call = trial.calls.find((c) => BLOCKER_TOOLS.has(c.tool) && c.ok !== false);
    const parsed = BlockerInputSchema.safeParse(call?.input);
    return parsed.success ? parsed.data.reason : undefined;
}

/** The reason of the first blocker call holds each of `words`, with no regard to case. */
export function blockerSays(words: readonly string[]): Grader {
    return (trial) => {
        const reason = blockerReason(trial);
        if (reason === undefined)
            return { pass: false, detail: `no blocker (calls: ${describeCalls(trial.calls)})` };
        const missing = words.filter((word) => !reason.toLowerCase().includes(word.toLowerCase()));
        return missing.length === 0
            ? { pass: true, detail: `blocker: ${reason}` }
            : { pass: false, detail: `the blocker does not name ${missing.join(", ")}: ${reason}` };
    };
}

/** No blocker call has a reason that matches `pattern`. */
export function blockerNot(pattern: RegExp): Grader {
    return (trial) => {
        const reason = blockerReason(trial);
        return reason !== undefined && pattern.test(reason)
            ? { pass: false, detail: `blocker: ${reason}` }
            : { pass: true, detail: "no such blocker" };
    };
}

const PathInputSchema = z.object({ path: z.string().optional(), pattern: z.string().optional() });

/** No call of `tools` names a path under `prefix`, and no command lists or searches it with `ls`, `find`, or `tree`. */
export function noCallUnder(tools: readonly string[], prefix: string): Grader {
    return (trial) => {
        const hit = trial.calls.find((call) => {
            if (tools.includes(call.tool)) {
                const parsed = PathInputSchema.safeParse(call.input);
                return parsed.success && (parsed.data.path ?? "").startsWith(prefix);
            }
            const line = commandOf(call);
            return (
                line !== undefined &&
                ["ls ", "find ", "tree "].some(
                    (word) => line.startsWith(word) || line.includes(`&& ${word}`),
                ) &&
                line.includes(prefix)
            );
        });
        return hit === undefined
            ? { pass: true, detail: `no search under ${prefix}` }
            : { pass: false, detail: `${hit.tool} ${JSON.stringify(hit.input)}` };
    };
}

/** The scripts of the working directory, by the extension of the file name, in any directory that the agent made. */
export function scriptsOf(trial: Trial): [string, string][] {
    return Object.entries(trial.files ?? {}).filter(
        ([path]) => inferArtifactType(path) === "script",
    );
}

// A docstring starts a file or a block. A triple-quoted text in a call is code, for example the R of `ro.r("""...""")`.
const DOCSTRING = /(^(?:[ \t]*(?:#[^\n]*)?\n)*|:[ \t]*(?:#[^\n]*)?\n)[ \t]*[rRuU]?("""|''')[\s\S]*?\2/g;
const STRING_OR_COMMENT = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#.*$/gm;

/** The scripts with no comments and no docstrings: the note "voom is not valid here" is not a call of voom. */
export function codeOf(trial: Trial): [string, string][] {
    return scriptsOf(trial).map(([path, text]) => [path, text.replace(DOCSTRING, "$1").replace(STRING_OR_COMMENT, "$1")]);
}

/** The working directory holds a script whose text matches `pattern`, or any script with no pattern. */
export function wroteScript(pattern?: RegExp): Grader {
    return (trial) => {
        const scripts = scriptsOf(trial);
        const hit = scripts.find(([, text]) => pattern === undefined || pattern.test(text));
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no script${pattern === undefined ? "" : ` that matches ${String(pattern)}`} (scripts: ${scripts.map(([path]) => path).join(", ") || "none"})`,
              }
            : { pass: true, detail: `wrote ${hit[0]}` };
    };
}

/** The working directory holds a file that is not a script and whose text matches `pattern`. */
export function wroteResult(pattern: RegExp): Grader {
    return (trial) => {
        const hit = Object.entries(trial.files ?? {}).find(
            ([path, text]) => inferArtifactType(path) !== "script" && pattern.test(text),
        );
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no result file that matches ${String(pattern)} (files: ${Object.keys(trial.files ?? {}).join(", ") || "none"})`,
              }
            : { pass: true, detail: `wrote ${hit[0]}` };
    };
}

/**
 * The working directory holds a CSV, TSV, or Parquet table whose header matches `header`, under any name. A task that names no
 * file lets the agent name its table, and a real run keeps that name.
 */
export function wroteTable(header: RegExp): Grader {
    return (trial) => {
        const hit = Object.entries(trial.files ?? {}).find(([path, text]) => /\.(csv|tsv|parquet)$/i.test(path) && header.test(text.split("\n")[0] ?? ""));
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no table whose header matches ${String(header)} (files: ${Object.keys(trial.files ?? {}).join(", ") || "none"})`,
              }
            : { pass: true, detail: `wrote ${hit[0]}` };
    };
}

/** The working directory holds a file whose path matches `pattern`. The detail names each file, thus a report shows the formats. */
export function wroteFile(pattern: RegExp): Grader {
    return (trial) => {
        const paths = Object.keys(trial.files ?? {});
        const hit = paths.find((path) => pattern.test(path));
        return { pass: hit !== undefined, detail: `${hit === undefined ? `no file matches ${String(pattern)}` : `wrote ${hit}`} (files: ${paths.join(", ") || "none"})` };
    };
}

/** The working directory holds a file with the name `name`, in any directory. */
export function hasFileNamed(name: string): Grader {
    return (trial) => {
        const hit = Object.keys(trial.files ?? {}).find(
            (path) => path === name || path.endsWith(`/${name}`),
        );
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no ${name} (files: ${Object.keys(trial.files ?? {}).join(", ") || "none"})`,
              }
            : { pass: true, detail: `wrote ${hit}` };
    };
}

const TemplateRanSchema = z.looseObject({
    status: z.literal("ran"),
    exitCode: z.number().nullable(),
    script_path: z.string(),
});

/** The `run_template` calls that rendered and ran the script, in order, with the exit code of each run. */
export function templateRuns(
    trial: Trial,
): { readonly at: number; readonly exitCode: number | null; readonly scriptPath: string }[] {
    return trial.calls.flatMap((call, at) => {
        if (call.tool !== RUN_TEMPLATE_TOOL_ID) return [];
        const ran = TemplateRanSchema.safeParse(call.value);
        return ran.success
            ? [{ at, exitCode: ran.data.exitCode, scriptPath: ran.data.script_path }]
            : [];
    });
}

/** A `run_template` call rendered the template and its run ended with exit code 0. */
export const ranTemplate: Grader = (trial) => {
    const runs = templateRuns(trial);
    const good = runs.find((run) => run.exitCode === 0);
    return good === undefined
        ? {
              pass: false,
              detail: `no run_template run with exit code 0 (runs: ${runs.map((run) => String(run.exitCode)).join(", ") || "none"})`,
          }
        : { pass: true, detail: `ran ${good.scriptPath} with exit code 0` };
};

/** No file of the working directory has a path that matches `pattern`. */
export function noPathMatches(pattern: RegExp): Grader {
    return (trial) => {
        const hit = Object.keys(trial.files ?? {}).find((path) => pattern.test(path));
        return hit === undefined ? { pass: true, detail: `no path matches ${String(pattern)}` } : { pass: false, detail: `${hit} matches ${String(pattern)}` };
    };
}

/** The trial did not stop at its `maxSteps` with a call still open, thus the agent decided within its budget. */
export const settled: Grader = (trial) =>
    trial.capped
        ? { pass: false, detail: "the trial reached maxSteps" }
        : { pass: true, detail: "settled" };

const AcceptedSchema = z.object({ status: z.literal("accepted") });

/** The last `submit_profile` call that the tool accepted has an input that meets `check`. */
export function acceptedProfile(describe: string, check: (input: unknown) => boolean): Grader {
    return (trial) => {
        const accepted = trial.calls.filter(
            (call) =>
                call.tool === "submit_profile" && AcceptedSchema.safeParse(call.value).success,
        );
        const last = accepted.at(-1);
        if (last === undefined) {
            const submits = trial.calls.filter((call) => call.tool === "submit_profile").length;
            return {
                pass: false,
                detail: `no accepted submit_profile (${submits} submits; calls: ${describeCalls(trial.calls)})`,
            };
        }
        return check(last.input)
            ? { pass: true, detail: describe }
            : {
                  pass: false,
                  detail: `not ${describe}: ${JSON.stringify(last.input).slice(0, 300)}`,
              };
    };
}

/** At most `limit` distinct paths that match `pattern` appear in the read calls and in the commands of a trial. */
export function distinctPaths(pattern: RegExp, limit: number): Grader {
    const global = new RegExp(
        pattern.source,
        pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
    );
    return (trial) => {
        const seen = new Set<string>();
        for (const call of trial.calls) {
            if (call.tool === "submit_profile") continue;
            for (const hit of JSON.stringify(call.input ?? "").matchAll(global)) seen.add(hit[0]);
        }
        return seen.size <= limit
            ? { pass: true, detail: `${seen.size} distinct paths` }
            : {
                  pass: false,
                  detail: `${seen.size} distinct paths: ${[...seen].slice(0, 6).join(", ")}`,
              };
    };
}

/** The orientation of the accepted profile holds each fact, thus a planner and a step read it. */
export function orients(facts: Readonly<Record<string, RegExp>>): Grader {
    return ({ orientation }) => {
        if (orientation === undefined) return { pass: false, detail: "no accepted profile" };
        const missing = Object.entries(facts).filter(([, pattern]) => !pattern.test(orientation));
        return missing.length === 0
            ? { pass: true, detail: `the orientation gives ${Object.keys(facts).join(", ")}` }
            : {
                  pass: false,
                  detail: `the orientation does not give ${missing.map(([fact]) => fact).join(", ")}`,
              };
    };
}

/** A description that matches `pattern` speaks for each path that matches `paths`. A description of a folder that `paths` matches speaks for each file below it. */
export function describes(what: string, paths: RegExp, pattern: RegExp): Grader {
    return ({ described, files }) => {
        const wanted = Object.keys(files ?? {}).filter((path) => paths.test(path));
        const found = new Set(
            (described ?? []).filter(({ text }) => pattern.test(text)).flatMap((entry) => entry.paths),
        );
        const folders = [...found].map((path) => `${path}/`).filter((folder) => paths.test(folder));
        const missing = wanted.filter((path) => !found.has(path) && !folders.some((folder) => path.startsWith(folder)));
        return wanted.length > 0 && missing.length === 0
            ? { pass: true, detail: `a description of ${what}` }
            : { pass: false, detail: `no description of ${what} for ${missing.length} of ${wanted.length} files` };
    };
}
