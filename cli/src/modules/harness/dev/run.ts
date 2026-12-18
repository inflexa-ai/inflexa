// TODO(extend): `triggerAnalysisRun` here replicates the harness's own `executePlan`
// chat tool (`harness/src/tools/execute-plan.ts`): dedup pre-check → reserve →
// authorize → build input → launch, with the same three failure paths
// (authorize-failure marks the row failed; launch-failure revokes + marks failed; a
// dedup collision resolves to the winner). The harness keeps that flow inside a
// chat-route tool driven by a live `ToolContext` and an analysis-scoped
// `RequestSession`; `inflexa run --plan <file>` is the model-free REPLAY path with no
// chat turn to supply them, so it cannot call the tool and drives the run engine
// through this mirror instead. The mirror STANDS: #33 M2 absorbs its
// internals into the daemon's trigger endpoint, so chat-executed and file-replayed
// plans run one shared flow — the replica is folded into that endpoint, not deleted;
// file replay is a first-class capability (`plan_intake.ts`'s `TODO(extend)` and the
// `plan-intake` spec, `openspec/specs/plan-intake/spec.md`, record the same). The
// eventual inverse — a deliberate `inflexa plan export` command that serializes a
// run's plan back to the interchange format — is the named follow-up (canonical
// record in `plan_intake.ts`). Keep it a thin mirror — do not grow trigger logic
// here the harness does not also have.

import { randomUUIDv7 } from "bun";
import { intro, log, outro, spinner } from "@clack/prompts";
import { ok, err, ResultAsync, type Result } from "neverthrow";
import { resolveCatalog } from "@inflexa-ai/harness/catalog/resolve.js";
import { snapshotOfRun, type RunSetupSnapshot } from "@inflexa-ai/harness/catalog/snapshot.js";
import { MAX_MOUNTED_INDEX_ROOTS } from "@inflexa-ai/harness/sandbox/mount-plan.js";
import { readBoundedIndexRootProfiles } from "@inflexa-ai/harness/state/index-root-profiles.js";
import {
    abortRunLaunchIntent,
    deleteRunLaunchIntent,
    insertRun,
    makeLocalAuth,
    parseQuery,
    queryActiveRun,
    queryRun,
    queryStepsByRun,
    RunDedupCollisionError,
    saveRunLaunchIntent,
    StatusString,
    updateRunStatus,
    upsertAnalysis,
    upsertPlan,
    type AnalysisPlan,
    type AuthContext,
    type CortexRunRow,
    type DbError,
    type ExecuteAnalysisInput,
    type InsertRunInput,
    type PackageQuery,
    type ParseQueryError,
    type PausedWorkflow,
    type WorkSurface,
    type Pool,
    type Provenance,
    type RunAuthorizer,
    type RunSession,
    type RunStatus,
    type SaveRunLaunchIntentOpts,
    type StepExecutionRow,
} from "@inflexa-ai/harness";

import { describeCause, messageOf, errorOf } from "../../../lib/cause.ts";
import { describePausedWait } from "../../../lib/pause_words.ts";
import { fail, dieOn, failViaShutdown, type Spinner } from "../../../lib/cli.ts";
import { env } from "../../../lib/env.ts";
import { shutdown } from "../../../lib/shutdown.ts";
import { listViewSources } from "../../../db/primary_query.ts";
import { claimAnalysisOrFail, resolveSingleAnalysis, type ContextFlags } from "../../analysis/context.ts";
import { resolveOutputDir } from "../../analysis/output.ts";
import { linkPackagesIntoFarm } from "../../libs/composition.ts";
import { ensureSandboxImage } from "../../libs/pull.ts";
import { resolveHarnessConfig } from "../config.ts";
import { validatePlanFile, persistPlan, type PlanIntakeError } from "../plan_intake.ts";
import { formatElapsed, readNewestWorkflowStep, runWorkflowFamily } from "./status.ts";
import { bootHarnessRuntime, describeBootError, type RunTriggerDeps } from "../runtime.ts";

// ── The replicated trigger flow ───────────────────────

/**
 * The harness calls the trigger flow makes, injected as one seams object so the
 * unit tests run fully offline (no Postgres, no DBOS, no authorizer) — the same
 * house pattern as {@link import("./plan_intake.ts").PlanIntakeDeps} and
 * `BootSeams`. Production binds the barrel state functions + the booted
 * {@link RunTriggerDeps} via {@link defaultRunTriggerSeams}.
 */
export type RunTriggerSeams = {
    /** Dedup pre-check + collision recovery: the active run for `(analysisId, planId)`, if any. */
    readonly queryActiveRun: (analysisId: string, planId: string) => ReturnType<typeof queryActiveRun>;
    /** Reserve the run row; throws `RunDedupCollisionError` on the partial-unique race. */
    readonly insertRun: (input: InsertRunInput) => ReturnType<typeof insertRun>;
    /** Mark the reserved row on the authorize/launch failure paths (releases the dedup slot). */
    readonly updateRunStatus: (runId: string, status: RunStatus, error: string) => ReturnType<typeof updateRunStatus>;
    /** Authorize the run at the async edge; `revoke` ends the mandate of the run on launch failure. */
    readonly runAuthorizer: RunAuthorizer;
    /** Persist the post-authorization workflow input so a crash before DBOS launch resumes on next boot. */
    readonly saveRunLaunchIntent: (runId: string, input: ExecuteAnalysisInput, opts?: SaveRunLaunchIntentOpts) => ReturnType<typeof saveRunLaunchIntent>;
    /** Remove the persisted launch intent once DBOS launch succeeds. */
    readonly deleteRunLaunchIntent: (runId: string) => ReturnType<typeof deleteRunLaunchIntent>;
    /** Atomically delete the launch intent and fail `cortex_runs` (when still `running`) before revoking authorization. */
    readonly abortRunLaunchIntent: (runId: string, error: string) => ReturnType<typeof abortRunLaunchIntent>;
    /** Launch `executeAnalysis` under `workflowId = runId` — fire-and-forget. */
    readonly launch: (input: ExecuteAnalysisInput, runId: string) => Promise<void>;
    /** Mint the run id — the bare UUID that IS the DBOS workflowId (see below). Injected so tests pin it. */
    readonly newRunId: () => string;
};

/**
 * Bind the trigger seams to the booted runtime's {@link RunTriggerDeps} and the
 * harness's barrel state functions. `newRunId` is the cli's house `randomUUIDv7()`:
 * the run id IS the DBOS `workflowId` (`runLauncher.launch(..., { workflowId: runId
 * }, ...)`), and a v7 UUID is a valid workflowId just as the v4 the harness's
 * `execute-plan.ts` mints — the cli owns this id for its own runs, so there is no
 * interop reason to deviate from the single house id scheme.
 */
export function defaultRunTriggerSeams(deps: RunTriggerDeps): RunTriggerSeams {
    return {
        queryActiveRun: (analysisId, planId) => queryActiveRun(deps.pool, analysisId, planId),
        insertRun: (input) => insertRun(deps.pool, input),
        updateRunStatus: (runId, status, error) => updateRunStatus(deps.pool, runId, status, error),
        runAuthorizer: deps.runAuthorizer,
        saveRunLaunchIntent: (runId, input, opts) => saveRunLaunchIntent(deps.pool, runId, input, opts),
        deleteRunLaunchIntent: (runId) => deleteRunLaunchIntent(deps.pool, runId),
        abortRunLaunchIntent: (runId, error) => abortRunLaunchIntent(deps.pool, runId, error),
        launch: (input, runId) => deps.runLauncher.launch(deps.executeAnalysis, { workflowId: runId }, input),
        newRunId: () => randomUUIDv7(),
    };
}

/** Identity + validated plan the trigger builds the workflow input from. */
export type TriggerAnalysisRunParams = {
    /** Opaque local auth capability (`makeLocalAuth()`) — the authorizer turns it into a `RunSession`. */
    readonly auth: AuthContext;
    readonly analysisId: string;
    readonly projectId: string;
    /** Deterministic plan id from intake — the dedup key on `cortex_runs`. */
    readonly planId: string;
    /** Display summary (title or narrative slice) already derived by intake. */
    readonly planSummary: string;
    readonly plan: AnalysisPlan;
    /** The setup of the run, as `runSetupOf` snapshots it at the launch. */
    readonly setup: RunSetupSnapshot;
};

/**
 * The setup of a run of `plan`, from the one catalog of the install: each executor of the plan and the run agent, with
 * the model of the step agents. A step whose agent the catalog does not hold gets no setup, and the run fails it.
 */
export async function runSetupOf(deps: Pick<RunTriggerDeps, "catalog" | "model">, analysisId: string, plan: AnalysisPlan): Promise<RunSetupSnapshot> {
    const owned = { owner: { kind: "analysis" as const, analysisId }, catalog: deps.catalog };
    const resolved = await resolveCatalog(deps.catalog);
    const executors = new Map(
        plan.steps.flatMap((step) => {
            const agent = resolved.agents.get(step.agent ?? "");
            return agent === undefined ? [] : [[agent.id, agent] as const];
        }),
    );
    const setup = await snapshotOfRun(owned, resolved, executors, plan.steps, { executor: deps.model, run: deps.model });
    // The catalog of the install holds only the templates of its user, thus no template refuses the snapshot.
    if (setup.isErr()) throw new Error(`the catalog of the install refused the template ${setup.error.name}`);
    return setup.value;
}

/** Outcome of a successful trigger: a fresh launch, or a join onto an already-active run. */
export type TriggerAnalysisRunResult =
    { readonly kind: "started"; readonly runId: string } | { readonly kind: "already_active"; readonly runId: string; readonly status: RunStatus };

/**
 * Why the trigger could not launch. Mirrors `executePlan`'s failure surface: a
 * dedup read failure, a reservation failure, and the two post-reserve failures
 * (authorize / launch) that leave the row marked `failed` so a retry can re-run.
 */
export type TriggerAnalysisRunError =
    | { readonly type: "dedup_failed"; readonly cause: DbError }
    | { readonly type: "reserve_failed"; readonly cause: unknown }
    | { readonly type: "authorize_failed"; readonly runId: string; readonly cause: unknown }
    | { readonly type: "launch_failed"; readonly runId: string; readonly cause: unknown };

/**
 * Provenance stamped on a cli-launched run. The cli has no conversation-agent
 * session to inherit one from (unlike `executePlan`, which reads
 * `session.provenance`), so this is a synthetic origin label. It is read-only
 * metadata for events/logs/OTel — control flow never branches on it — so a fixed
 * literal is correct.
 */
const RUN_LAUNCH_PROVENANCE: Provenance = { agentId: "cli-run-launch", callPath: ["cli-run-launch"] };

/** `RunDedupCollisionError` recognizer robust to a cross-realm instance (name check), mirroring `execute-plan.ts`. */
function isDedupCollision(cause: unknown): boolean {
    return cause instanceof RunDedupCollisionError || errorOf(cause)?.name === "RunDedupCollisionError";
}

/**
 * Build the workflow input from the plan exactly as `execute-plan.ts` does: the
 * step DATA and agent map per step, and `steps` reduced to the scheduler's
 * `{ id, depends_on }` shape.
 * The `runSession` comes from the authorization.
 *
 * `planStepById` carries each step's instruction data, NOT a prompt string: the
 * harness composes a step's seed at dispatch, when its dependencies have actually
 * produced something to tell it about. Prompt composition is the harness's — an
 * embedder supplies values (the plan and the seams), it does not render
 * the core's prompts.
 */
function buildExecuteAnalysisInput(params: TriggerAnalysisRunParams, runSession: RunSession): ExecuteAnalysisInput {
    const { analysisId, planId, planSummary, plan } = params;
    return {
        analysisId,
        planId,
        planSummary,
        threadId: null,
        steps: plan.steps.map((s) => ({ id: s.id, depends_on: s.depends_on })),
        planStepById: Object.fromEntries(plan.steps.map((s) => [s.id, s])),
        // The request and the claim views of the plan ride with the steps, as on the chat path. Without them
        // the seed of a step loses the request, and the briefing and the summary lose the claims of the plan.
        request: plan.request,
        claims: plan.claims,
        agentByStepId: Object.fromEntries(plan.steps.map((s) => [s.id, s.agent ?? "unknown"])),
        setup: params.setup,
        runSession,
    };
}

/**
 * Launch the `executeAnalysis` run for a validated plan, replicating
 * `execute-plan.ts` step for step. See the file-level `TODO(extend)` for why this
 * lives in the cli. Returns a `Result` (the cli's default error channel): the
 * throwing harness calls (dedup collision, authorize, launch) are bridged into it.
 */
export async function triggerAnalysisRun(
    seams: RunTriggerSeams,
    params: TriggerAnalysisRunParams,
): Promise<Result<TriggerAnalysisRunResult, TriggerAnalysisRunError>> {
    const { auth, analysisId, projectId, planId } = params;

    // (1) Dedup pre-check — the common case is a re-run of the same plan file
    // while its run is still in flight. A hit skips both authorize and launch.
    const preCheck = await seams.queryActiveRun(analysisId, planId);
    if (preCheck.isErr()) return err({ type: "dedup_failed", cause: preCheck.error });
    if (preCheck.value) return ok({ kind: "already_active", runId: preCheck.value.runId, status: preCheck.value.status });

    // (2) Reserve the dedup slot by inserting the row BEFORE authorizing. The
    // partial-unique index is the race backstop: a collision means a concurrent
    // caller won, and we recover its runId via `queryActiveRun` (nothing to revoke
    // — we never authorized).
    //
    // A hard kill after `saveRunLaunchIntent` commits and before `seams.launch` writes the DBOS
    // workflow row is resumed automatically on the next `bootHarness` (`resumePendingRunLaunches`).
    // A hard kill before the launch intent commits is cleaned up by `reconcileOrphanedRuns` once
    // the grace window elapses, releasing the dedup slot.
    const runId = seams.newRunId();
    try {
        const inserted = await seams.insertRun({ runId, analysisId, threadId: null, workflowName: "executeAnalysis", planId, userId: "local" });
        if (inserted.isErr()) return err({ type: "reserve_failed", cause: inserted.error });
    } catch (cause) {
        if (isDedupCollision(cause)) {
            const winner = await seams.queryActiveRun(analysisId, planId);
            if (winner.isErr()) return err({ type: "dedup_failed", cause: winner.error });
            if (winner.value) return ok({ kind: "already_active", runId: winner.value.runId, status: winner.value.status });
        }
        return err({ type: "reserve_failed", cause });
    }

    // (3) Authorize the run. The row exists, so the authorizer's persisted handle
    // lands. On a refusal, mark the reserved row `failed` — releasing the slot so a
    // retry can re-run — and surface it.
    const authorized = await seams.runAuthorizer.authorize({
        auth,
        scope: { kind: "analysis", analysisId, projectId },
        provenance: RUN_LAUNCH_PROVENANCE,
        frame: { runId },
    });
    if (authorized.isErr()) {
        await seams.updateRunStatus(runId, "failed", "run authorization failed").match(
            () => {},
            () => {},
        );
        return err({ type: "authorize_failed", runId, cause: authorized.error });
    }
    const runSession = authorized.value;

    // (4) Build the durable workflow input and persist the launch intent BEFORE invoking DBOS
    // launch so a SIGKILL in the post-authorization launch window resumes cleanly on next boot.
    let input: ExecuteAnalysisInput;
    try {
        input = buildExecuteAnalysisInput(params, runSession);
    } catch (cause) {
        await seams.runAuthorizer.revoke(runSession, "workflow-start-failed").match(
            () => {},
            () => {},
        );
        await seams.updateRunStatus(runId, "failed", "workflow start failed").match(
            () => {},
            () => {},
        );
        return err({ type: "launch_failed", runId, cause });
    }

    const intentSaved = await seams.saveRunLaunchIntent(runId, input, { ownerExecutorId: "local" });
    if (intentSaved.isErr()) {
        await seams.runAuthorizer.revoke(runSession, "workflow-start-failed").match(
            () => {},
            () => {},
        );
        await seams.updateRunStatus(runId, "failed", "workflow start failed").match(
            () => {},
            () => {},
        );
        return err({ type: "launch_failed", runId, cause: intentSaved.error });
    }

    // (5) Launch under `workflowId = runId`. On throw, atomically abort the launch intent and fail
    // the run row BEFORE revoking authorization so boot recovery never resumes a revoked mandate.
    try {
        await seams.launch(input, runId);
    } catch (cause) {
        const aborted = await seams.abortRunLaunchIntent(runId, "workflow start failed");
        if (aborted.isOk() && aborted.value) {
            await seams.runAuthorizer.revoke(runSession, "workflow-start-failed").match(
                () => {},
                () => {},
            );
        }
        return err({ type: "launch_failed", runId, cause });
    }

    // Best-effort delete: the workflow row is now durable in DBOS, and `validateAndInit` / boot
    // pruning also clean up the intent if this delete is interrupted.
    await seams.deleteRunLaunchIntent(runId).match(
        () => {},
        () => {},
    );

    return ok({ kind: "started", runId });
}

// ── The `inflexa run` command ────────────────────────

/** The `empty`-context hint specific to `inflexa run` (see {@link resolveSingleAnalysis}). */
const RUN_EMPTY_HINT = "No analysis here. Run `inflexa` to start one, add inputs, then `inflexa run`.";

/** Each plan-intake rejection, as one actionable line naming the offending file and the verbatim errors. */
function describePlanIntakeError(e: PlanIntakeError): string {
    switch (e.type) {
        case "read_failed":
            return `Could not read the plan file ${e.path}: ${messageOf(e.cause)}.`;
        case "invalid_json":
            return `The plan file ${e.path} is not valid JSON: ${messageOf(e.cause)}.`;
        case "schema_invalid":
            return `The plan file ${e.path} does not match the plan schema:\n${e.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`;
        case "plan_invalid":
            return `The plan in ${e.path} failed validation:\n${e.errors.map((m) => `  - ${m}`).join("\n")}`;
        case "persist_failed":
            return `Could not persist the plan from ${e.path} (${e.cause.type}). Is Postgres reachable?`;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled plan-intake error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * One line that names why a plan entry is not a package query.
 *
 * The plan speaks the full grammar `[python:|r:]<spelling>[==<version>]`, thus
 * the remedy of an unknown prefix names the two prefixes and not the `--lang`
 * flag of the command surface: a plan file carries no flag.
 */
function describePlanEntryError(error: ParseQueryError): string {
    switch (error.type) {
        case "empty":
            return "A step of the plan names an empty package. Remove it, or write the package name.";
        case "location":
            return `The plan names "${error.entry}", which is a path or a URL. Write the package name, because the pool answers names.`;
        case "unknown_prefix":
            return `The plan names "${error.entry}", whose prefix "${error.prefix}:" names no ecosystem. Write \`python:\` or \`r:\`, or the bare name.`;
        case "unsupported_specifier":
            return `The plan names "${error.entry}", whose specifier "${error.specifier}" is not \`==\`. The pool pins one exact version only.`;
        default: {
            // The union is closed, thus the compiler proves that this is unreachable.
            const unreachable: never = error;
            throw new Error(`unhandled plan entry parse error: ${JSON.stringify(unreachable)}`);
        }
    }
}

/** Each trigger failure, as one actionable line. The post-reserve failures note the row was released for retry. */
function describeTriggerError(e: TriggerAnalysisRunError): string {
    switch (e.type) {
        case "dedup_failed":
            return `Could not check for an existing run (${e.cause.type}). Is Postgres reachable?`;
        case "reserve_failed":
            return `Could not reserve the run row: ${describeCause(e.cause)}.`;
        case "authorize_failed":
            return `Run authorization failed for ${e.runId}: ${describeCause(e.cause)}. The row was marked failed — re-run to retry.`;
        case "launch_failed":
            return `Could not start the run workflow for ${e.runId}: ${describeCause(e.cause)}. The row was marked failed — re-run to retry.`;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled trigger error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * `inflexa run <analysis> --plan <file>` — the deliberate action that stages
 * files, boots the embedded harness, and launches a full `executeAnalysis` run
 * (no-litter: passive flows never reach any of this). Flow mirrors `inflexa
 * profile` beat for beat: resolve analysis → pre-flight (incl. pure plan
 * validation) → boot → stage → seed ledger → persist plan → trigger → block to
 * terminal.
 */
export async function runAnalysis(flags: ContextFlags, planPath: string | undefined): Promise<void> {
    const analysis = await resolveSingleAnalysis(flags, RUN_EMPTY_HINT);
    if (!planPath) {
        fail("Provide a plan file with `--plan <file>` (a JSON analysis plan to execute). Use `inflexa run --status` to view existing runs.");
    }
    const cfg = resolveHarnessConfig();

    intro(`inflexa run — ${analysis.name}`);

    // Surface an invalid `harness` config block before the image check: a config error collapses every
    // field to its default, so a later check would fail misleadingly.
    if (cfg.configError) fail(describeBootError({ type: "harness_config_invalid", issues: cfg.configError.issues }));

    // The run reads the staged sources of the project as they are, and stages nothing (analysis-run-launch). A
    // project with no staged source short-circuits before the boot: a read of SQLite, no write.
    const staged = listViewSources(analysis.projectId).match((sources) => sources, dieOn("Failed to read the sources of the project"));
    if (staged.length === 0) {
        fail(
            `The project of "${analysis.name}" has no staged Local files. Add an item with \`inflexa source add\`, refresh the source, then re-run \`inflexa run --plan <file>\`.`,
        );
    }

    // Gate the workspace root BEFORE booting (spec: analysis-run-launch — an
    // unresolvable or non-writable workspace short-circuits like any other failed
    // prerequisite; there is no fallback location). Resolution only.
    await resolveOutputDir(analysis).match(
        () => undefined,
        (e) => fail(e.type === "workspace_unavailable" ? e.message : `Failed to resolve the analysis workspace (${e.type})`),
    );

    // Gate the plan file BEFORE booting. `validatePlanFile` is pure (read + parse +
    // schema + `validatePlan`), so a malformed/invalid plan is rejected here with no
    // side effect — no boot, no staging, no ledger row — per the plan-intake spec's
    // "rejected before any side effect". The derived `intake` is carried to the
    // post-boot `persistPlan` so the file is read exactly once and its deterministic
    // id cannot shift if the file is edited mid-run. (`planPath` is narrowed to a
    // string by the `!planPath` guard above, whose `fail` returns `never`.)
    const intake = validatePlanFile(analysis.id, planPath).match(
        (i) => i,
        (e) => fail(describePlanIntakeError(e)),
    );

    await ensureSandboxImage(cfg.sandboxImage);

    // Claim the per-analysis instance lock before boot, so this analysis stays
    // single-process for the whole run — the interim two-recorder fix of #37, the
    // same guard the TUI takes on open (app.launch.tsx). Acquired after the fail-fast
    // pre-flight gates and before the runtime boots or any input is staged; the
    // read-only `--status` path never reaches here, so it observes without a lock. The
    // process-exit hook (src/index.ts) releases it on every exit, so a bail-out below
    // leaks nothing.
    claimAnalysisOrFail(analysis, "Wait for it to finish or stop that process, then re-run.");

    const s = spinner();
    s.start("Booting the harness runtime (Postgres, callback listener, DBOS)");
    const bootResult = await bootHarnessRuntime({ config: cfg });
    const runtime = bootResult.match(
        (r) => r,
        (e) => {
            s.error("Harness runtime boot failed");
            return fail(describeBootError(e));
        },
    );
    s.stop(`Runtime ready — model ${runtime.sandbox.model}`);

    // Link the packages of the plan into the farm BEFORE the launch — the same
    // pre-launch pass the chat's `execute_analysis` tool runs. The replay path
    // launches the workflow directly, thus nothing else runs the pass here. A
    // pool miss refuses the launch, and the text names the exact remedy command
    // (the harness error deliberately names none, because a managed host has no
    // `inflexa` binary — the CLI wrapper owns the command).
    const planPackages = [...new Set(intake.plan.steps.flatMap((step) => step.packages ?? []))];
    if (planPackages.length > 0) {
        s.start(`Linking ${planPackages.length} plan package(s) into the farm`);
        // The one grammar reads a plan entry, the same as the launch of the chat
        // reads it. A replay that parsed a prefix its own way would link a
        // package that the validation of the plan never accepted.
        const queries: PackageQuery[] = [];
        const unreadable: string[] = [];
        for (const entry of planPackages) {
            parseQuery(entry).match(
                (query) => queries.push(query),
                (error) => unreadable.push(describePlanEntryError(error)),
            );
        }
        if (unreadable.length > 0) {
            s.error("The packages of this plan cannot link");
            fail(unreadable.join("\n"));
        }
        const outcomes = await linkPackagesIntoFarm(env.packageStoreDir, analysis.id, queries);
        // An `unavailable` outcome preempts the per-package lists: the pass
        // could not answer at all, and one reason covers the batch.
        const unavailable = outcomes.find((o) => o.kind === "unavailable");
        if (unavailable !== undefined) {
            s.error("The packages of this plan cannot link");
            fail(`The store cannot answer: ${unavailable.reason}.`);
        }
        const missing = outcomes.filter((o) => o.kind === "absent").map((o) => o.spelling);
        const collided = outcomes.filter((o) => o.kind === "collision").map((o) => (o.detail === undefined ? o.spelling : `${o.spelling} — ${o.detail}`));
        if (missing.length > 0 || collided.length > 0) {
            s.error("The packages of this plan cannot link");
            const remedy = missing.map((name) => `  inflexa store add ${name}`).join("\n");
            const lines = [
                missing.length > 0 ? `The pool does not hold: ${missing.join(", ")}. Add each one first:\n${remedy}` : null,
                collided.length > 0 ? `A collision refused: ${collided.join(", ")} — drop or re-pin the dependent that pulls the extra version.` : null,
            ].filter((line) => line !== null);
            fail(lines.join("\n"));
        }
        s.stop(`Linked ${planPackages.length} plan package(s)`);
    }

    // Seed the harness ledger row the trigger's CAS transitions read. Context stays
    // null: the cli has no goal text at run time (the plan carries the intent).
    (await upsertAnalysis(runtime.pool, analysis.id, null)).match(
        () => {},
        (e) => fail("Failed to seed the harness analysis state", e),
    );

    // Agents orient on the profile of each source that the run mounts, but nothing hard-fails without one: warn and
    // proceed (spec: warns but does not block). A failed read stays distinct from a profile that is absent, because a
    // DbError read as "no profile" would hide an unreachable Postgres behind a data-quality hint. The pool-backed
    // `persistPlan` just below still fails hard when the database is down.
    const mounted = listViewSources(analysis.projectId).match(
        (sources) => sources.slice(0, MAX_MOUNTED_INDEX_ROOTS).map((source) => source.id),
        (e) => fail("Failed to read the sources of the project", e),
    );
    (await readBoundedIndexRootProfiles(runtime.pool, mounted, 0)).match(
        (profiles) => {
            const completed = new Set(profiles.filter((profile) => profile.status === "completed").map((profile) => profile.indexRootId));
            const missing = mounted.filter((sourceId) => !completed.has(sourceId)).length;
            if (mounted.length === 0) log.warn("The project has no staged source, so steps read no data of the project.");
            else if (missing > 0) log.warn(`${missing} of ${mounted.length} sources of the project have no completed data profile, so steps get less context.`);
        },
        (e) => {
            log.warn(
                `Could not read the data profiles of the sources (${e.type}) — proceeding without them, so steps may get less context. Is Postgres reachable?`,
            );
        },
    );

    // Persist the pre-validated plan under its deterministic id — the plan was
    // already gated before boot; only this pool-backed write needs the runtime. The
    // `cortex_plans` row FK-references the analysis row seeded just above.
    (await persistPlan(analysis.id, planPath, intake, { upsertPlan: (input) => upsertPlan(runtime.pool, input) })).match(
        () => {},
        (e) => fail(describePlanIntakeError(e)),
    );

    // Trigger — the replicated `executePlan` flow.
    const outcome = (
        await triggerAnalysisRun(defaultRunTriggerSeams(runtime.runTriggerDeps), {
            auth: makeLocalAuth(),
            analysisId: analysis.id,
            projectId: analysis.projectId,
            planId: intake.planId,
            planSummary: intake.planSummary,
            plan: intake.plan,
            setup: await runSetupOf(runtime.runTriggerDeps, analysis.id, intake.plan),
        })
    ).match(
        (o) => o,
        (e) => fail(describeTriggerError(e)),
    );

    switch (outcome.kind) {
        case "started":
            log.step(`Run started — ${outcome.runId}`);
            break;
        case "already_active":
            log.info(`A run for this plan is already active (${outcome.runId} · ${outcome.status}) — watching it`);
            break;
        default: {
            const exhaustive: never = outcome;
            throw new Error(`unhandled trigger outcome: ${JSON.stringify(exhaustive)}`);
        }
    }

    // The workflow runs inside THIS process's DBOS runtime — exiting now would
    // orphan it until a future boot adopts it. Block until terminal; Ctrl+C is
    // safe (DBOS marks the run recoverable and the next boot resumes it).
    log.info("Ctrl+C detaches; the run resumes on the next `inflexa run` boot — check it with `inflexa run --status`");
    s.start("Running");
    const runId = outcome.runId;
    const final = await waitForRunTerminal(runtime.pool, runId, s, () => readRunWaits(runtime.work, analysis.id, runId));
    await reportTerminal(runtime.pool, final, s);
}

/**
 * One-line progress narration from the per-step ledger, the newest child workflow's DBOS step, and the waits of the
 * run. A paused run is not terminal: its row stays `running`, thus the line names each wait with its state and cause.
 */
export function renderRunProgress(
    steps: StepExecutionRow[],
    detail: { step: number; label: string } | null,
    startedAt: number,
    waiting: readonly PausedWorkflow[] = [],
): string {
    const total = steps.length;
    const done = steps.filter((st) => st.status === "completed").length;
    const active = steps.filter((st) => st.status === "running").map((st) => st.stepId);
    const head = total > 0 ? `Running — ${done}/${total} step(s) complete` : "Running";
    const activeTail = active.length > 0 ? ` · active: ${active.join(", ")}` : "";
    const detailTail = detail ? ` · ${detail.label}` : "";
    const pauseTail = waiting.map((wait) => ` · ${describePausedWait(wait)}`).join("");
    return `${head}${activeTail}${detailTail}${pauseTail} · ${formatElapsed(startedAt)}`;
}

/**
 * The waits of the run: each of its workflows that waits in a pause. A best-effort progress read, thus a failed read
 * gives no wait and never aborts the wait for the terminal status.
 */
async function readRunWaits(work: WorkSurface, analysisId: string, runId: string): Promise<readonly PausedWorkflow[]> {
    const listed = await ResultAsync.fromPromise(work.list(analysisId), (cause) => cause);
    return listed.match(
        (works) => works.find((candidate) => candidate.kind === "run" && candidate.workId === runId)?.waiting ?? [],
        () => [],
    );
}

/**
 * Terminal DBOS workflow statuses (`dbos.workflow_status.status`), as opposed to the
 * live ones (`PENDING`/`ENQUEUED`/`DELAYED`). The parent run body writes its terminal
 * `cortex_runs` status from inside itself (`collectAndComplete`) BEFORE it returns,
 * so a workflow that has reached one of these while the ledger still reads `running`
 * died before that write — e.g. an infra throw in the parent's `validateAndInit`,
 * which DBOS records as `ERROR` and recovery never reclaims. That is a wedge the wait
 * must break out of, not poll forever.
 *
 * The members are the SDK's own `StatusString` values (re-exported via the harness
 * barrel — the cli must never import `@dbos-inc/dbos-sdk` directly, whose module-
 * singleton state a second copy would fork; see the barrel note), so an engine-side
 * status rename can't silently drift a hand-kept literal. Choosing WHICH statuses are
 * terminal is still ours: this is a deliberate SUBSET of `WorkflowStatusString` with
 * the live members (`PENDING`/`ENQUEUED`/`DELAYED`) excluded.
 */
// Typed `ReadonlySet<string>` (not `<WorkflowStatusString>`) so the membership test below takes the raw
// `dbos.workflow_status` string directly, with no cast. The ELEMENTS are still the SDK's `StatusString`
// constants, so an engine-side status rename still breaks this list at build time.
const DBOS_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
    StatusString.SUCCESS,
    StatusString.ERROR,
    StatusString.MAX_RECOVERY_ATTEMPTS_EXCEEDED,
    StatusString.CANCELLED,
]);

/**
 * The parent run workflow's DBOS status (`workflow_uuid = runId`, the PK), or `null`
 * if the row is not yet written or the read fails. A best-effort liveness signal for
 * {@link waitForRunTerminal}; a hiccup here just defers the verdict one poll tick.
 */
async function readParentWorkflowDbosStatus(pool: Pool, runId: string): Promise<string | null> {
    try {
        const result = await pool.query<{ status: string }>({
            text: `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`,
            values: [runId],
        });
        return result.rows[0]?.status ?? null;
    } catch {
        // Liveness is a backstop, not the primary signal: on a read error keep
        // polling (the top-of-loop queryRun fails fatally if the DB is truly down).
        return null;
    }
}

/**
 * Poll `cortex_runs` until the run leaves `running`, narrating step-level progress
 * on the spinner. A run with a paused step stays `running` and its workflows stay
 * live, thus the wait continues through a pause, and the progress names each wait.
 * Progress reads (steps + newest DBOS step + waits) are best-effort and
 * NEVER abort the wait. Two conditions do end it as a fault: losing the run row
 * itself (the row was reserved before launch, so its disappearance is a genuine
 * fault, not routine desync), and a WEDGE — the durable workflow reaching a terminal
 * DBOS status while the ledger row is still `running` (see {@link DBOS_TERMINAL_STATUSES}),
 * which would otherwise poll forever with no timeout.
 */
async function waitForRunTerminal(pool: Pool, runId: string, s: Spinner, readWaits: () => Promise<readonly PausedWorkflow[]>): Promise<CortexRunRow> {
    const startedAt = Date.now();
    for (;;) {
        const run = (await queryRun(pool, runId)).match(
            (r) => r,
            (e) => {
                s.error("Lost the ledger connection");
                return fail("Lost the ledger connection while waiting", e);
            },
        );
        if (run === null) {
            s.error("The run row disappeared");
            return fail("The run row disappeared from the ledger while waiting.");
        }
        if (run.status !== "running") return run;

        // Liveness backstop against an indefinitely wedged wait: a terminal workflow
        // whose ledger row is still `running` failed before writing its terminal
        // status. Re-read the row once to rule out the benign race where the workflow
        // terminalized the ledger and finished between this iteration's two reads;
        // only a fresh, still-`running` row under a terminal workflow is a real wedge.
        // A read error or a vanished row falls through to be settled on the next tick.
        const dbosStatus = await readParentWorkflowDbosStatus(pool, runId);
        if (dbosStatus !== null && DBOS_TERMINAL_STATUSES.has(dbosStatus)) {
            const settled = await queryRun(pool, runId);
            if (settled.isOk() && settled.value !== null) {
                if (settled.value.status !== "running") return settled.value;
                s.error("The run stopped without recording a terminal status");
                return fail(
                    `Run ${runId} is wedged — its durable workflow reached DBOS status ${dbosStatus} but the ledger still reads \`running\`, so it failed before writing a terminal status. Inspect it with \`inflexa run --status\`; run recovery lands with #28.`,
                );
            }
        }

        const steps = (await queryStepsByRun(pool, runId)).unwrapOr([]);
        const detail = await readNewestWorkflowStep(pool, runWorkflowFamily(runId));
        s.message(renderRunProgress(steps, detail, startedAt, await readWaits()));
        await Promise.sleep(2000);
    }
}

/** Join step ids for a report line; `none` when the set is empty. */
function fmtSteps(ids: string[]): string {
    return ids.length > 0 ? ids.join(", ") : "none";
}

/**
 * Map the terminal `RunStatus` (minus `running`) to a distinct outcome, naming the
 * failed/canceled steps where relevant. `completed` drains cleanly and exits 0 —
 * the runtime's live handles (pools, DBOS admin) otherwise keep the event
 * loop busy and the process would never exit on its own. Every other terminal
 * status exits non-zero.
 */
async function reportTerminal(pool: Pool, final: CortexRunRow, s: Spinner): Promise<void> {
    const steps = (await queryStepsByRun(pool, final.runId)).unwrapOr([]);
    const done = steps.filter((st) => st.status === "completed").map((st) => st.stepId);
    const failed = steps.filter((st) => st.status === "failed").map((st) => st.stepId);
    const canceled = steps.filter((st) => st.status === "canceled").map((st) => st.stepId);
    const errTail = final.error ? ` (${final.error})` : "";

    switch (final.status) {
        case "completed":
            s.stop(`Run completed — ${done.length} step(s)`);
            outro("Done — inspect details with `inflexa run --status`");
            return shutdown(0);
        case "partial":
            s.error("Run partially completed");
            return failViaShutdown(
                `Run partial — completed: ${fmtSteps(done)}; failed: ${fmtSteps(failed)}${canceled.length > 0 ? `; canceled: ${fmtSteps(canceled)}` : ""}.${errTail}`,
            );
        case "failed":
            s.error("Run failed");
            return failViaShutdown(
                `Run failed — failed step(s): ${fmtSteps(failed)}${canceled.length > 0 ? `; canceled: ${fmtSteps(canceled)}` : ""}.${errTail}`,
            );
        case "canceled":
            s.error("Run canceled");
            return failViaShutdown(`Run canceled — canceled step(s): ${fmtSteps(canceled)}.${errTail}`);
        case "running":
            // Unreachable: `waitForRunTerminal` returns only on a non-running
            // status. `running` is a member of `RunStatus`, so the switch must
            // still handle it to stay exhaustive; if we ever get here it is a
            // logic fault — bail at the CLI boundary rather than looping.
            return fail("Internal error: reached the terminal report with a still-running row — please report this.");
        default: {
            const exhaustive: never = final.status;
            throw new Error(`unhandled terminal status: ${JSON.stringify(exhaustive)}`);
        }
    }
}
