/** From a fact of the harness to its entry in the provenance log: the permanent name, the scope, and the delta of the document. */

import {
    applyProvEventDelta,
    createProvDocumentModel,
    type JsonObject,
    type PhiFilter,
    type ProvActModel,
    type ProvActor,
    type ProvCallRef,
    type ProvEvent,
    type ProvModelId,
    type ProvStepRef,
    type ProvText,
} from "@inflexa-ai/prov-kernel";
import { Result } from "neverthrow";

import { isUuid } from "../lib/uuid.js";
import type { ExecuteAnalysisFinalStatus } from "../workflows/execute-analysis.js";
import { runStepDir } from "../workspace/paths.js";
import { PROJECT_ROOT } from "../workspace/read-access.js";
import type { AnsweredBy } from "./answered-by.js";
import { entryCommandLine, entrySource, entryTemplate, entryText } from "./entry-text.js";
import { callKeyOf, hashOf, idText, setOf } from "./event-id.js";
import { type DownloadedFile, type FileRead, type NamedFile, sourceOf, type WrittenFile } from "./file-name.js";
import type { WritingTool } from "./turn-call.js";
import type { TemplateRender } from "./types.js";

type InRun = { readonly analysisId: string; readonly runId: string };
type InStep = InRun & { readonly stepId: string };

/** The turn of a chat, of a report session, of a sub-agent, or of a run agent. */
type InTurn = {
    readonly analysisId: string;
    /** The workflow of the loop. For a sub-agent, it is the own workflow of the sub-agent. */
    readonly turnId: string;
    readonly stepId?: undefined;
} & TurnScope;

/**
 * `runId`: the run of a run agent, during the run only, else `null`. The start of the turn decides it, thus a call that runs again has the same scope.
 * `threadId`: the thread in the scope of the session. A sub-agent has the one of the chat that asked. A run that no chat started has none.
 */
type TurnScope = { readonly runId: null; readonly threadId: string } | { readonly runId: string; readonly threadId?: string };

/** What each tool call has. `atMs` is the start of the call. */
type Call = AnsweredBy & { readonly callId: string; readonly atMs: number };
export type TurnCall = InTurn & Call & { readonly userId: string };
/** A call of a report session, which always has its thread. */
type ReportCall = TurnCall & { readonly threadId: string };
export type StepCall = InStep & Call;

/** One fact of the harness. Each id of a person is opaque. Each model is an id with no vendor. */
export type ProvFact =
    | { readonly type: "analysis_created"; readonly analysisId: string; readonly userId: string; readonly atMs: number }
    | ({ readonly type: "plan_approved"; readonly threadId: string; readonly planId: string; readonly userId: string; readonly atMs: number } & InRun)
    | ({
          readonly type: "run_started";
          /** `null` when the row of an old run names no person. */
          readonly userId: string | null;
          readonly planSummary?: ProvText;
          /** The ids of the source folders that the run can see. `unknown` when the host did not answer. */
          readonly indexRootIds: readonly string[] | "unknown";
          readonly atMs: number;
      } & InRun)
    | ({
          readonly type: "run_completed";
          /** A run can have two ends: the one of its body, and the one of a writer outside it. */
          readonly endedBy: "body" | "external";
          readonly status: ExecuteAnalysisFinalStatus;
          readonly durationMs?: number;
          readonly atMs: number;
      } & InRun)
    | ({
          readonly type: "step_completed";
          readonly status: "completed" | "failed" | "canceled";
          readonly models: readonly AnsweredBy[];
          readonly durationMs?: number;
          readonly atMs: number;
      } & InStep)
    /** `complete`, or the reason that the log does not hold each read of the step. */
    | ({ readonly type: "step_reads"; readonly reads: string } & InStep)
    | ({
          readonly type: "command_executed";
          readonly callId: string;
          readonly command: ProvText;
          readonly args?: readonly ProvText[];
          /** `-1` when a signal ended the process, or when its machine died. */
          readonly exitCode: number;
          readonly durationMs?: number;
          /** The path of the script, which one of `inputs` or `outputs` has. When files of two analyses have it, it is the path of the capture, which none of them has. */
          readonly scriptPath?: string;
          readonly outputs: readonly NamedFile[];
          readonly inputs: readonly FileRead[];
      } & AnsweredBy &
          InStep)
    | ({
          readonly type: "step_file_written";
          readonly file: WrittenFile;
          /** `command`: the entry of the command names the file as its output. `step`: nobody knows the command. */
          readonly by: "command" | "step" | (AnsweredBy & { readonly callId: string; readonly tool: string; readonly template?: TemplateRender });
      } & InStep)
    | ({ readonly type: "step_file_read"; readonly file: FileRead } & InStep)
    | ({ readonly type: "turn_file_written"; readonly tool: WritingTool; readonly file: WrittenFile; readonly template?: TemplateRender } & TurnCall)
    | ({
          readonly type: "turn_file_read";
          readonly tool: string;
          readonly file: FileRead;
          /** The position of the version, when the file changed during the call and the call read more than one. Absent: the first one. */
          readonly position?: number;
      } & TurnCall)
    | ({
          readonly type: "script_run";
          readonly script?: WrittenFile;
          readonly reads: readonly FileRead[];
          readonly writes: readonly WrittenFile[];
          readonly tools: readonly string[];
          readonly ok: boolean;
      } & TurnCall)
    | ({
          readonly type: "files_downloaded";
          /** The position of the request in its call. Two requests can place one version of one file, for example from two addresses. */
          readonly request: number;
          readonly files: readonly DownloadedFile[];
      } & (TurnCall | StepCall))
    | {
          readonly type: "session_created";
          readonly analysisId: string;
          readonly threadId: string;
          readonly kind: "conversation" | "report";
          readonly parentThreadId?: string;
          readonly userId: string;
          /** Absent for a session that a person opened. */
          readonly by?: AnsweredBy;
          readonly atMs: number;
      }
    | ({ readonly type: "report_block"; readonly act: keyof typeof BLOCK_EVENTS; readonly blockId: string; readonly blockKind: string } & ReportCall)
    | ({ readonly type: "report_title_set"; readonly title: ProvText } & ReportCall)
    | ({
          readonly type: "report_derivation_run";
          readonly outputPath: string;
          readonly outputHash: string;
          readonly scriptHash: string;
          readonly sources: readonly { readonly path: string; readonly hash: string }[];
      } & ReportCall)
    | ({ readonly type: "report_previewed"; readonly documentHash: string } & ReportCall)
    | ({ readonly type: "report_version_recorded"; readonly versionId: string; readonly replaced: boolean } & ReportCall)
    /** A call can have files that no fact names: it lost its process, or it failed after it had them. */
    | ({ readonly type: "call_interrupted"; readonly callId: string } & (InTurn | InStep));

const BLOCK_EVENTS = {
    add: "report_block_added",
    change: "report_block_changed",
    remove: "report_block_removed",
    move: "report_block_moved",
} as const;

/** Who acts, as the host names them. */
export type ProvActors = {
    /** The host program. */
    program(): ProvActor;
    /** The person who acted, by an opaque id, or `anonymous`. */
    person(userId: string): ProvActor;
    /** Who started a run: the person, or the program on a host whose runs name no person. */
    starterOf(userId: string): ProvActor;
    /** The vendor of a model. */
    providerOf(modelId: string): string | undefined;
};

type EntryName = { readonly analysisId: string; readonly eventId: string; readonly scope: string };

/** What the log gets for a fact. A gap says that the fact occurred, or can have occurred, and that its content is absent. */
export type ProvEntry = EntryName &
    (
        | { readonly kind: "entry"; readonly delta: JsonObject }
        | { readonly kind: "gap"; readonly reason: "interrupted" }
        | { readonly kind: "gap"; readonly reason: "no-person" }
        /** The id of the run is not a UUID. The kernel joins the ids of a run and a step, and only a fixed length keeps two steps apart. */
        | { readonly kind: "gap"; readonly reason: "bad-id" }
        /** `cause` is for the log of the host only, because it can hold a path. */
        | { readonly kind: "gap"; readonly reason: "refused"; readonly cause: unknown }
    );

/**
 * The entry of a fact. The same fact gives the same name on each host, and the delta has no value of a clock. The delta has only the
 * texts that `phiFilter` keeps, and no name comes from a text. A text that gives an error leaves a gap, and not an error of the act.
 */
export function entryOf(fact: ProvFact, actors: ProvActors, phiFilter: PhiFilter): ProvEntry {
    const { eventId, scope, event } = mappedOf(fact, actors);
    const name: EntryName = { analysisId: fact.analysisId, eventId, scope };
    if (typeof event === "string") return { ...name, kind: "gap", reason: event };
    if ("runId" in fact && fact.runId !== null && !isUuid(fact.runId)) return { ...name, kind: "gap", reason: "bad-id" };

    // The kernel reads the clock for each event, and it writes the time only for the facts that have one.
    const atMs = "atMs" in fact ? fact.atMs : 0;
    const model = createProvDocumentModel({ mintActionId: () => hashOf(fact.analysisId, eventId), now: () => new Date(atMs) });
    return Result.fromThrowable(event, (cause) => ({ cause }))()
        .andThen((made) => applyProvEventDelta(model, made, phiFilter))
        .match<ProvEntry>(
            (delta) => ({ ...name, kind: "entry", delta }),
            ({ cause }) => ({ ...name, kind: "gap", reason: "refused", cause }),
        );
}

type Name = Pick<EntryName, "eventId" | "scope">;

/** `event` is a function, thus a fact has its name also when the host cannot name its actor. */
type Mapped = Name & { readonly event: "interrupted" | "no-person" | (() => ProvEvent) };

function mappedOf(fact: ProvFact, actors: ProvActors): Mapped {
    const { analysisId } = fact;
    const modelOf = (modelId: string): ProvModelId => `${actors.providerOf(modelId) ?? "unknown"}/${modelId}`;
    const madeBy = ({ model, askedModel }: AnsweredBy): ProvActModel => ({
        model: model === null ? null : modelOf(model),
        askedModel: askedModel === undefined ? undefined : modelOf(askedModel),
    });
    const byPerson = (userId: string): { analysisId: string; actor: ProvActor } => ({ analysisId, actor: actors.person(userId) });
    const byStep = ({ runId, stepId }: InStep): { analysisId: string; actor: ProvActor; step: ProvStepRef } => ({
        analysisId,
        actor: actors.program(),
        step: { runId, stepId },
    });
    // A run agent acts for its run during the run, and the run of a host with no account names no person.
    const byCall = (call: TurnCall): { analysisId: string; actor: ProvActor } & ProvActModel => ({
        analysisId,
        actor: call.runId === null ? actors.person(call.userId) : actors.starterOf(call.userId),
        ...madeBy(call),
    });

    switch (fact.type) {
        case "analysis_created":
            return { eventId: "created", scope: "analysis", event: () => ({ type: "analysis_created", ...byPerson(fact.userId) }) };
        case "plan_approved": {
            const { threadId, planId, runId, atMs } = fact;
            if (fact.userId === "") return { ...ofRun(fact, "approved"), event: "no-person" };
            const approval = { threadId, planId, runId, approvedAtMs: atMs };
            return { ...ofRun(fact, "approved"), event: () => ({ type: "plan_approved", ...byPerson(fact.userId), approval }) };
        }
        case "run_started": {
            const { runId, userId, indexRootIds, atMs } = fact;
            if (userId === null || userId === "") return { ...ofRun(fact, "started"), event: "no-person" };
            const folders = indexRootIds === "unknown" ? indexRootIds : indexRootIds.map((id) => `${PROJECT_ROOT}/${id}` as const);
            return {
                ...ofRun(fact, "started"),
                event: () => {
                    const planSummary = fact.planSummary === undefined ? undefined : entryText(fact.planSummary);
                    return { type: "run_started", analysisId, actor: actors.starterOf(userId), run: { runId, planSummary, startedAtMs: atMs, folders } };
                },
            };
        }
        case "run_completed": {
            const { runId, status, durationMs, atMs } = fact;
            const outcome = { runId, status, completedAtMs: atMs, durationMs };
            // The kernel writes no actor for the end of a run, because the start of the run names it. Thus the host is not asked.
            return { ...ofRun(fact, `end:${fact.endedBy}`), event: () => ({ type: "run_completed", analysisId, actor: { kind: "anonymous" }, outcome }) };
        }
        case "step_completed": {
            const { runId, stepId, status, durationMs, atMs } = fact;
            const outcome = { runId, stepId, status, completedAtMs: atMs, durationMs };
            return {
                ...ofStep(fact, "end"),
                event: () => {
                    const models = fact.models.map(madeBy);
                    const askedModel = models.flatMap((by) => by.askedModel ?? []);
                    return { type: "step_completed", analysisId, actor: actors.program(), outcome, model: models.map(({ model }) => model), askedModel };
                },
            };
        }
        case "step_reads":
            return { ...ofStep(fact, "reads"), event: () => ({ type: "step_reads", ...byStep(fact), reads: fact.reads }) };
        case "command_executed": {
            const { exitCode, durationMs, scriptPath, outputs, inputs } = fact;
            return {
                ...ofStep(fact, `command:${hashOf(fact.callId)}`),
                event: () => {
                    const [program = "", ...words] = entryCommandLine([fact.command, ...(fact.args ?? [])]);
                    return {
                        type: "command_executed",
                        ...byStep(fact),
                        ...madeBy(fact),
                        command: {
                            kind: "command",
                            callKey: callKeyOf(fact),
                            command: program,
                            args: words,
                            exitCode,
                            durationMs,
                            // The capture of the sandbox reports the files of a command, and no programs.
                            programs: "unknown",
                            scriptPath,
                            outputs: [...outputs],
                            inputs: inputs.map((input) => ({ ...readOf(input), source: isOfStep(input, fact) ? "own" : sourceOf(input) })),
                        },
                    };
                },
            };
        }
        case "step_file_written": {
            const { file, by } = fact;
            const name = ofStep(fact, `file:${hashOf(file.path, file.hash)}`);
            if (typeof by === "string") {
                // The kernel reads the model of a call only.
                const model = "unknown/unknown";
                const written = { ...file, producer: "command" } as const;
                return { ...name, event: () => ({ type: "file_written", ...byStep(fact), model, file: written, generation: by }) };
            }
            const { callId, tool } = by;
            const callRef = { callKey: callKeyOf({ ...fact, callId }), invocationId: callId, tool };
            const written = { ...file, producer: "file_tool" } as const;
            return {
                ...name,
                event: () => {
                    const call = { ...callRef, template: by.template && entryTemplate(by.template) };
                    return { type: "file_written", ...byStep(fact), ...madeBy(by), file: written, generation: "call", call };
                },
            };
        }
        case "step_file_read": {
            const { file } = fact;
            const { analysisId: maker = null, version = null } = file.identity;
            return {
                ...ofStep(fact, `read:${hashOf(maker, file.path, version)}`),
                event: () => ({ type: "input_used", ...byStep(fact), input: readOf(file) }),
            };
        }
        case "turn_file_written": {
            const { file, tool } = fact;
            const written = { ...file, producer: "file_tool" } as const;
            return {
                ...ofCall(fact, `file:${hashOf(file.path, file.hash)}`),
                event: () => {
                    const call = { ...callRefOf(fact), tool, template: fact.template && entryTemplate(fact.template) };
                    return { type: "file_written", ...byCall(fact), file: written, generation: "call", call };
                },
            };
        }
        case "turn_file_read": {
            const { file, tool, position = 0 } = fact;
            const call = { ...callRefOf(fact), tool };
            const place = [file.identity.analysisId ?? null, file.path];
            return {
                // A call that runs again after a crash can read another version of the file, thus the name has no version.
                ...ofCall(fact, `read:${position === 0 ? hashOf(...place) : hashOf(...place, String(position))}`),
                event: () => ({ type: "file_read", ...byCall(fact), call, input: readOf(file) }),
            };
        }
        case "script_run": {
            const { script, writes, tools, ok } = fact;
            return {
                ...ofCall(fact, `script:${hashOf(setOf(writes.map(({ path, hash }) => [path, hash])))}`),
                event: () => ({
                    type: "script_run",
                    ...byCall(fact),
                    script: { ...callRefOf(fact), script, reads: fact.reads.map(readOf), writes, tools, ok },
                }),
            };
        }
        case "files_downloaded": {
            const placed = setOf(fact.files.map(({ path, identity }) => [path, identity.version ?? null]));
            return {
                ...ofCall(fact, `download:${hashOf(String(fact.request), placed)}`),
                event: () => {
                    const download = { ...callRefOf(fact), files: fact.files.map((file) => ({ ...file, source: entrySource(file.source) })) };
                    if (fact.stepId === undefined) return { type: "files_downloaded", ...byCall(fact), download };
                    const { step, ...by } = byStep(fact);
                    return { type: "files_downloaded", ...by, ...madeBy(fact), download: { ...download, step } };
                },
            };
        }
        case "session_created": {
            const { threadId, kind, parentThreadId, by } = fact;
            return {
                eventId: `session:${idText(threadId)}/created`,
                scope: scopeOfTurn({ threadId, runId: null }),
                event: () => {
                    const created = { type: "session_created", ...byPerson(fact.userId), session: { threadId, kind, parentThreadId } } as const;
                    return by === undefined ? created : { ...created, ...madeBy(by) };
                },
            };
        }
        case "report_block": {
            const { act, threadId, blockId, blockKind } = fact;
            return {
                ...ofCall(fact, `${act}:${hashOf(blockId)}`),
                event: () => ({ type: BLOCK_EVENTS[act], ...byCall(fact), block: { threadId, blockId, blockKind } }),
            };
        }
        case "report_title_set": {
            const { threadId } = fact;
            return {
                ...ofCall(fact, "title"),
                event: () => ({ type: "report_title_set", ...byCall(fact), title: { threadId, title: entryText(fact.title) } }),
            };
        }
        case "report_derivation_run": {
            const { threadId, outputPath, outputHash, scriptHash, sources } = fact;
            const derivation = { threadId, outputPath, outputHash, scriptHash, sources };
            return {
                eventId: `session:${idText(threadId)}/table:${hashOf(outputPath)}`,
                scope: scopeOfTurn({ threadId, runId: null }),
                event: () => ({ type: "report_derivation_run", ...byPerson(fact.userId), ...madeBy(fact), derivation }),
            };
        }
        case "report_previewed": {
            const { threadId, documentHash } = fact;
            return { ...ofCall(fact, "preview"), event: () => ({ type: "report_previewed", ...byCall(fact), preview: { threadId, documentHash } }) };
        }
        case "report_version_recorded": {
            const { threadId, versionId, replaced } = fact;
            const version = { threadId, versionId, replaced };
            return { ...ofCall(fact, "version"), event: () => ({ type: "report_version_recorded", ...byCall(fact), version }) };
        }
        case "call_interrupted":
            return { ...ofCall(fact, "interrupted"), event: "interrupted" };
        default: {
            const exhaustive: never = fact;
            return exhaustive;
        }
    }
}

function scopeOfRun(runId: string): string {
    return `run:${idText(runId)}`;
}

function scopeOfTurn(scope: TurnScope): string {
    return scope.runId === null ? `chat:${idText(scope.threadId)}` : scopeOfRun(scope.runId);
}

function ofRun({ runId }: InRun, fact: string): Name {
    const scope = scopeOfRun(runId);
    return { eventId: `${scope}/${fact}`, scope };
}

function ofStep(step: InStep, fact: string): Name {
    return ofRun(step, `step:${hashOf(step.stepId)}/${fact}`);
}

function ofCall(call: (InTurn | InStep) & Pick<Call, "callId">, fact: string): Name {
    return { eventId: `call:${callKeyOf(call)}/${fact}`, scope: call.stepId === undefined ? scopeOfTurn(call) : scopeOfRun(call.runId) };
}

function callRefOf(call: TurnCall | StepCall): Omit<ProvCallRef, "tool" | "template"> {
    const threadId = call.stepId === undefined ? call.threadId : undefined;
    return { callKey: callKeyOf(call), startedAtMs: call.atMs, invocationId: call.callId, threadId };
}

/** A read as the kernel takes it. Each read of an entry comes from here, thus no address of a download keeps a secret. */
function readOf(file: FileRead): FileRead & { readonly source: ReturnType<typeof sourceOf> } {
    return { ...file, source: sourceOf(file), download: file.download && entrySource(file.download) };
}

function isOfStep({ path, identity }: NamedFile, { analysisId, runId, stepId }: InStep): boolean {
    return identity.analysisId === analysisId && path.startsWith(`${runStepDir(runId, stepId)}/`);
}
