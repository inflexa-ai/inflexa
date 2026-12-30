import type { ProvDocument } from "@inflexa-ai/tsprov";
import { err, ok, type Result } from "neverthrow";

import { canonicalText } from "./canonical.js";
import { PROV_UNIFY_OPTIONS, type ProvDocumentModel, type ProvDocumentModelInternal } from "./document.js";
import { filterTexts, type PhiFilter } from "./phi_filter.js";
import { type JsonObject, jsonObject } from "./predicates.js";
import type {
    ProvActor,
    ProvCallRef,
    ProvCommandRef,
    ProvFileRef,
    ProvActModel,
    ProvModelId,
    ProvPlanApprovalRef,
    ProvReportBlockRef,
    ProvReportDerivationRef,
    ProvReportPreviewRef,
    ProvReportTitleRef,
    ProvReportVersionRef,
    ProvRunOutcome,
    ProvRunRef,
    ProvDownloadRef,
    ProvScriptRunRef,
    ProvSessionRef,
    ProvStepOutcome,
    ProvStepRef,
    ProvSubject,
    ProvUsedInputRef,
} from "./types.js";

/**
 * The core provenance event union — the facts every Inflexa producer records, in three families:
 * the analysis lifecycle, the execution, and the session and report acts. Each event carries the
 * owning `analysisId` and the responsible {@link ProvActor}; a model-driven event also carries the
 * {@link ProvActModel} that names the model of the act. A host records its own extension event kinds through
 * `appendLifecycleAction` and the QName derivations, outside this union.
 */
export type ProvEvent =
    | { type: "analysis_created"; analysisId: string; actor: ProvActor }
    | { type: "run_started"; analysisId: string; actor: ProvActor; run: ProvRunRef }
    | { type: "run_completed"; analysisId: string; actor: ProvActor; outcome: ProvRunOutcome }
    | { type: "plan_approved"; analysisId: string; actor: ProvActor; approval: ProvPlanApprovalRef }
    | {
          type: "step_completed";
          analysisId: string;
          actor: ProvActor;
          outcome: ProvStepOutcome;
          /**
           * The model that answered, or each of them. `null` is a reply whose model nobody recorded. Empty for a step that ended
           * before the first reply of a model.
           */
          model: ProvModelId | readonly (ProvModelId | null)[];
          /** The model that the requests asked for, or each of them: a step can go on after a change of the configured model. */
          askedModel?: ProvModelId | readonly ProvModelId[] | undefined;
      }
    | {
          type: "step_reads";
          analysisId: string;
          actor: ProvActor;
          step: ProvStepRef;
          /** `complete` when the log holds each read of the step, else the reason: a word of lowercase letters, hyphens, and underscores. */
          reads: string;
      }
    | ({
          type: "command_executed";
          analysisId: string;
          actor: ProvActor;
          step: ProvStepRef;
          command: ProvCommandRef;
      } & ProvActModel)
    | ({
          type: "file_written";
          analysisId: string;
          actor: ProvActor;
          file: ProvFileRef;
          /** Which activity owns the file's generation edge: a producing command, the bare step, or a file-tool call. */
          generation: "command" | "step" | "call";
          /** The generating file-tool call — required when `generation` is `"call"`. */
          call?: ProvCallRef;
          /** The owning step — required when `generation` is `"step"`; scopes a step-side call QName when present. */
          step?: ProvStepRef;
      } & ProvActModel)
    | { type: "input_used"; analysisId: string; actor: ProvActor; step: ProvStepRef; input: ProvUsedInputRef }
    /** A file that an agent read with a file tool outside a step. */
    | ({ type: "file_read"; analysisId: string; actor: ProvActor; call: ProvCallRef; input: ProvUsedInputRef } & ProvActModel)
    | ({ type: "script_run"; analysisId: string; actor: ProvActor; script: ProvScriptRunRef } & ProvActModel)
    | ({ type: "files_downloaded"; analysisId: string; actor: ProvActor; download: ProvDownloadRef } & ProvActModel)
    /** `model` is absent for a session that a person opened. */
    | ({ type: "session_created"; analysisId: string; actor: ProvActor; session: ProvSessionRef } & (
          | ProvActModel
          | { model?: undefined; askedModel?: undefined }
      ))
    | ({ type: "report_block_added"; analysisId: string; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "report_block_changed"; analysisId: string; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "report_block_removed"; analysisId: string; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "report_block_moved"; analysisId: string; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "report_title_set"; analysisId: string; actor: ProvActor; title: ProvReportTitleRef } & ProvActModel)
    | ({ type: "report_derivation_run"; analysisId: string; actor: ProvActor; derivation: ProvReportDerivationRef } & ProvActModel)
    | ({ type: "report_previewed"; analysisId: string; actor: ProvActor; preview: ProvReportPreviewRef } & ProvActModel)
    | ({ type: "report_version_recorded"; analysisId: string; actor: ProvActor; version: ProvReportVersionRef } & ProvActModel);

/**
 * Apply one core event to `doc` through the model's builders — the sole supported producer of
 * core statements. The event-to-statements mapping determines the serialized document bytes — the
 * same bytes the chain hash signs — thus the mapping is format and lives in the kernel. Hosts map
 * extension events onto `appendLifecycleAction`, the QName derivations, and tsprov interop
 * themselves.
 */
/**
 * The runtime half of {@link createProvDocumentModel}'s contract: every model a program can hold
 * comes from that constructor, which returns `buildDocumentModel`'s full model — the public type
 * only narrows the static view. The membership check below is what proves it at this boundary.
 */
function hasCoreBuilders(model: ProvDocumentModel): model is ProvDocumentModelInternal {
    return "appendCreation" in model;
}

export function applyProvEvent(model: ProvDocumentModel, doc: ProvDocument, event: ProvEvent): void {
    // Every model comes from `createProvDocumentModel`, so the builders exist at runtime; the
    // public type omits them to keep this switch the only core-statement producer.
    if (!hasCoreBuilders(model)) throw new Error("applyProvEvent requires a model from createProvDocumentModel");
    const m = model;
    switch (event.type) {
        case "analysis_created":
            m.appendCreation(doc, event.analysisId, event.actor);
            return;
        case "run_started":
            m.appendRunStarted(doc, event.analysisId, event.actor, event.run);
            return;
        case "run_completed":
            m.appendRunCompleted(doc, event.analysisId, event.actor, event.outcome);
            return;
        case "plan_approved":
            m.appendPlanApproved(doc, event.analysisId, event.actor, event.approval);
            return;
        case "step_completed":
            m.appendStepCompleted(
                doc,
                event.analysisId,
                event.actor,
                event.outcome,
                typeof event.model === "string" ? [event.model] : event.model,
                typeof event.askedModel === "string" ? [event.askedModel] : event.askedModel,
            );
            return;
        case "step_reads":
            m.appendStepReads(doc, event.analysisId, event.actor, event.step, event.reads);
            return;
        case "command_executed":
            m.appendCommandExecuted(doc, event.analysisId, event.actor, event.step, event.command, event);
            return;
        case "file_written":
            // The optionality of `call` and `step` is per-generation, not global: a step-anchored
            // generation without its step (or a call without its call ref) has no activity to draw
            // the edge to, and silently skipping the edge would drop the file's sole generation.
            if (event.generation === "step" && event.step === undefined) {
                throw new Error('file_written with generation "step" requires a step ref');
            }
            if (event.generation === "call" && event.call === undefined) {
                throw new Error('file_written with generation "call" requires a call ref');
            }
            m.appendFileWritten(doc, event.analysisId, event.actor, event.file, event.generation, event, event.call, event.step);
            return;
        case "input_used":
            m.appendInputUsed(doc, event.analysisId, event.actor, event.step, event.input);
            return;
        case "file_read":
            m.appendFileRead(doc, event.analysisId, event.actor, event.call, event.input, event);
            return;
        case "script_run":
            m.appendScriptRun(doc, event.analysisId, event.actor, event.script, event);
            return;
        case "files_downloaded":
            m.appendFilesDownloaded(doc, event.analysisId, event.actor, event.download, event);
            return;
        case "session_created":
            m.appendSessionCreated(
                doc,
                event.analysisId,
                event.actor,
                event.session,
                event.model === undefined ? undefined : { model: event.model, askedModel: event.askedModel },
            );
            return;
        case "report_block_added":
            m.appendReportBlockAdded(doc, event.analysisId, event.actor, event.block, event);
            return;
        case "report_block_changed":
            m.appendReportBlockChanged(doc, event.analysisId, event.actor, event.block, event);
            return;
        case "report_block_removed":
            m.appendReportBlockRemoved(doc, event.analysisId, event.actor, event.block, event);
            return;
        case "report_block_moved":
            m.appendReportBlockMoved(doc, event.analysisId, event.actor, event.block, event);
            return;
        case "report_title_set":
            m.appendReportTitleSet(doc, event.analysisId, event.actor, event.title, event);
            return;
        case "report_derivation_run":
            m.appendReportDerivationRun(doc, event.analysisId, event.actor, event.derivation, event);
            return;
        case "report_previewed":
            m.appendReportPreviewed(doc, event.analysisId, event.actor, event.preview, event);
            return;
        case "report_version_recorded":
            m.appendReportVersionRecorded(doc, event.analysisId, event.actor, event.version, event);
            return;
        default: {
            const never: never = event;
            throw new Error(`unhandled prov event type: ${String(never)}`);
        }
    }
}

/** The kernel cannot write the statements of the event. */
export type ProvEventError = { type: "prov_apply_failed"; cause: unknown };

/**
 * The delta of one event, for the `delta` of a log entry. It depends on the options of the model, the event, the filter, and
 * `names` only. Two filters give one set of records and relations, thus a host can change its filter and keep its log.
 * A log refuses a retry with another delta, thus the recorder gives a model whose `mintActionId` and `now` come from the event,
 * and it gives `names` only for an event whose stored state holds them.
 */
export function applyProvEventDelta(
    model: ProvDocumentModel,
    event: ProvEvent,
    phiFilter: PhiFilter,
    names: Pick<ProvSubject, "name" | "slug"> = {},
): Result<JsonObject, ProvEventError> {
    try {
        // A name holds the digest of a text, and the digest reads each lone surrogate as U+FFFD. Thus two paths can have one name.
        if (canonicalText(event) === null) throw new Error("the event has no canonical text");
        const doc = model.freshDocument({ ...names, analysisId: event.analysisId });
        // The builder gives a version its generation when the document does not hold the version. This document is new, and
        // `replaced` says that an earlier entry holds the version.
        if (hasCoreBuilders(model) && event.type === "report_version_recorded" && event.version.replaced)
            doc.entity(model.reportVersionQName(event.version.versionId));
        applyProvEvent(model, doc, event);
        return ok(filterTexts(jsonObject.parse(JSON.parse(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))), phiFilter));
    } catch (cause) {
        return err({ type: "prov_apply_failed", cause });
    }
}
