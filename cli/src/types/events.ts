import type { AnalysisId } from "./analysis.ts";
import type {
    ProvActModel,
    ProvActor,
    ProvModelId,
    ProvRunRef,
    ProvRunOutcome,
    ProvPlanApprovalRef,
    ProvStepRef,
    ProvStepOutcome,
    ProvUsedInputRef,
    ProvFileRef,
    ProvCallRef,
    ProvDownloadRef,
    ProvScriptRunRef,
    ProvCommandRef,
    ProvSessionRef,
    ProvReportBlockRef,
    ProvReportTitleRef,
    ProvReportDerivationRef,
    ProvReportPreviewRef,
    ProvReportVersionRef,
} from "./prov.ts";

/**
 * A run's live shape as the embedded runtime reports it — the payload of `run.observed`.
 *
 * Structurally the harness's `RunObservation`, restated here as cli-owned primitives rather than
 * re-exported: the bus contract is the cli's, and every other member of this union is likewise a
 * cli type. Restating it also keeps the compile error at the adapter (`run_bridge.ts`) if the
 * harness widens its snapshot, rather than letting a new field silently reach subscribers.
 */
export type RunObservedSnapshot = {
    runId: string;
    /** `running` mid-flight; the run's terminal status on the last snapshot. */
    status: "running" | "completed" | "partial" | "failed" | "canceled";
    /** Every plan step, including ones not yet started — never a delta. */
    steps: readonly {
        id: string;
        /** The plan author's phrase for the step; falls back to its id when the plan has none. */
        name: string;
        agent: string;
        status: "pending" | "running" | "completed" | "failed" | "skipped" | "canceled" | "blocked";
        durationMs?: number;
        error?: string;
    }[];
};

/**
 * The cross-process event contract. Members fall in two families: analysis-scoped **provenance**
 * (`prov.*`), which closes a signed hash chain under the single-writer instance lock, and
 * analysis-scoped **run observation** (`run.*`), a lossy-tolerant channel that drives presentation.
 * Both travel this one bus, separated by type string — never a second bus instance (see the
 * event-bus spec).
 *
 * The two families are deliberately independent: a `run.*` member is never derived from or emitted
 * as a side effect of a `prov.*` one. Reusing `prov.run_completed` to drive a repaint would put
 * that repaint behind the chain's write discipline and force provenance to record step names and
 * agent ids it has no reason to hold.
 *
 * The union holds only members with a live emitter AND consumer; the harness conversation
 * path writes the Solid store directly rather than through the bus, so no session/chat
 * members belong here.
 *
 * One event type per domain action — never a single "recorded" event discriminated
 * by an interior `action` field with nullable companions. Each member carries exactly
 * the fields its action needs, no more (see "Single bus, typed events" in CLAUDE.md).
 */
export type BusEvent =
    | {
          type: "run.observed";
          analysisId: AnalysisId;
          /**
           * The whole run, not a transition. The embedded runtime re-delivers this after a durable
           * recovery, so a subscriber that only renders needs no dedupe — the newest snapshot is the
           * whole truth. A subscriber taking a DURABLE action must key it by `runId` and `status`.
           */
          snapshot: RunObservedSnapshot;
      }
    | { type: "prov.analysis_created"; analysisId: AnalysisId; actor: ProvActor }
    | { type: "prov.run_started"; analysisId: AnalysisId; actor: ProvActor; run: ProvRunRef }
    | { type: "prov.run_completed"; analysisId: AnalysisId; actor: ProvActor; outcome: ProvRunOutcome }
    | { type: "prov.plan_approved"; analysisId: AnalysisId; actor: ProvActor; approval: ProvPlanApprovalRef }
    | {
          type: "prov.step_completed";
          analysisId: AnalysisId;
          actor: ProvActor;
          outcome: ProvStepOutcome;
          /**
           * Each model that answered in the step, in order. REQUIRED, thus a forgotten wiring is a compile error at the
           * emit site and never a silent gap. Null is a reply whose model nobody recorded, and an empty list is a step
           * that ended before its first reply.
           */
          model: readonly (ProvModelId | null)[];
          /** The models that the requests asked for, where another one answered. */
          askedModel: readonly ProvModelId[];
      }
    /** The model is the one that wrote the call of the command. */
    | ({ type: "prov.command_executed"; analysisId: AnalysisId; actor: ProvActor; step: ProvStepRef; command: ProvCommandRef } & ProvActModel)
    /** The kernel records the model in the `call` arm only. A `step` file has no known call, thus its model is null. */
    | ({
          type: "prov.file_written";
          analysisId: AnalysisId;
          actor: ProvActor;
          file: ProvFileRef;
          /**
           * Which activity owns this file's generation edge: `"command"` when a producer group's
           * `prov.command_executed` writes it (the bridge bucketed the file as produced), `"step"` for
           * a leaf file (no producer record — e.g. an inotify-only observation) that keeps the
           * step-level generation fallback, `"call"` for a file-tool write (a step-scoped file-tool
           * producer group, or a conversation-turn write with no run and no step). The bridge's
           * bucket decision rides the event so the recorder never has to infer it across events.
           */
          generation: "command" | "step" | "call";
          /** The generating file-tool call — present exactly when `generation` is `"call"`. */
          call?: ProvCallRef;
          /** The producing step — required for `"step"`; scopes a step-side call; absent on a session write. */
          step?: ProvStepRef;
      } & ProvActModel)
    | { type: "prov.input_used"; analysisId: AnalysisId; actor: ProvActor; step: ProvStepRef; input: ProvUsedInputRef }
    /** A script of `run_script` that read or wrote a file: the script, the files it read, and the files it derived. */
    | ({ type: "prov.script_run"; analysisId: AnalysisId; actor: ProvActor; script: ProvScriptRunRef } & ProvActModel)
    /** A download into the project: each file with its source. */
    | ({ type: "prov.files_downloaded"; analysisId: AnalysisId; actor: ProvActor; download: ProvDownloadRef } & ProvActModel)
    /**
     * The report family. The agent performs each of these acts, so every member stamps the SYSTEM
     * actor and carries the model that wrote the tool call of the act. A session that no agent
     * started names no model. The user steers the agent; recording that steering is a separate
     * concern from recording who acted.
     *
     * Every payload ref is a kernel shape, `ProvReportBlockRef`'s `blockKind` included, so the
     * recorder hands the whole family straight to the kernel dispatch. A widened kernel shape thus
     * reaches this contract only through the pin, never silently.
     */
    | ({ type: "prov.session_created"; analysisId: AnalysisId; actor: ProvActor; session: ProvSessionRef } & (
          ProvActModel | { model?: undefined; askedModel?: undefined }
      ))
    | ({ type: "prov.report_block_added"; analysisId: AnalysisId; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "prov.report_block_changed"; analysisId: AnalysisId; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "prov.report_block_removed"; analysisId: AnalysisId; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "prov.report_block_moved"; analysisId: AnalysisId; actor: ProvActor; block: ProvReportBlockRef } & ProvActModel)
    | ({ type: "prov.report_title_set"; analysisId: AnalysisId; actor: ProvActor; title: ProvReportTitleRef } & ProvActModel)
    | ({ type: "prov.report_derivation_run"; analysisId: AnalysisId; actor: ProvActor; derivation: ProvReportDerivationRef } & ProvActModel)
    | ({ type: "prov.report_previewed"; analysisId: AnalysisId; actor: ProvActor; preview: ProvReportPreviewRef } & ProvActModel)
    | ({ type: "prov.report_version_recorded"; analysisId: AnalysisId; actor: ProvActor; version: ProvReportVersionRef } & ProvActModel);

/** A {@link BusEvent} stamped with a unique id by the bus on emit (for telemetry correlation). */
export type StampedEvent = BusEvent & { __infId: string };
