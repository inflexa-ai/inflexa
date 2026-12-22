import { intro, log, outro, spinner } from "@clack/prompts";
import { ResultAsync } from "neverthrow";
import { MAX_MOUNTED_INDEX_ROOTS } from "@inflexa-ai/harness/sandbox/mount-plan.js";
import { readBoundedIndexRootProfiles } from "@inflexa-ai/harness/state/index-root-profiles.js";
import {
    makeLocalAuth,
    queryRun,
    queryStepsByRun,
    StatusString,
    upsertAnalysis,
    upsertPlan,
    type AgentSession,
    type CortexRunRow,
    type LaunchPlanRunRefusal,
    type PausedWorkflow,
    type WorkSurface,
    type Pool,
    type StepExecutionRow,
} from "@inflexa-ai/harness";

import { describeCause, messageOf } from "../../../lib/cause.ts";
import { describePausedWait } from "../../../lib/pause_words.ts";
import { fail, dieOn, failViaShutdown, type Spinner } from "../../../lib/cli.ts";
import { shutdown } from "../../../lib/shutdown.ts";
import { listViewSources } from "../../../db/primary_query.ts";
import { claimAnalysisOrFail, resolveSingleAnalysis, type ContextFlags } from "../../analysis/context.ts";
import { resolveOutputDir } from "../../analysis/output.ts";
import { ensureSandboxImage } from "../../libs/pull.ts";
import { resolveHarnessConfig } from "../config.ts";
import { validatePlanFile, persistPlan, type PlanIntakeError } from "../plan_intake.ts";
import { formatElapsed, readNewestWorkflowStep, runWorkflowFamily } from "./status.ts";
import { bootHarnessRuntime, describeBootError } from "../runtime.ts";

/** The session of a replay: the local person, with no thread. A replay has no chat turn, thus the label names the command. */
export function replaySession(analysisId: string, projectId: string): AgentSession {
    return {
        identity: { user: "local", org: "local" },
        auth: makeLocalAuth(),
        scope: { kind: "analysis", analysisId, projectId },
        provenance: { agentId: "cli-run-launch", callPath: ["cli-run-launch"] },
    };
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

/** Each refusal of the launch, as an actionable text. No refusal leaves a run, thus the person can run the command again. */
export function describeLaunchRefusal(refusal: LaunchPlanRunRefusal): string {
    switch (refusal.type) {
        case "plan_not_found":
            return `The analysis has no plan ${refusal.planId}.`;
        case "plan_invalid":
            return `Plan ${refusal.planId} is not valid:\n${refusal.errors.map((line) => `  - ${line}`).join("\n")}`;
        case "agent_unavailable":
            return `The plan names an agent that is not available: ${refusal.steps.map((step) => `${step.stepId} (${step.agentId})`).join(", ")}.`;
        case "packages_missing": {
            if (refusal.unavailable !== undefined) return `The store cannot answer: ${refusal.unavailable}.`;
            const lines = [...refusal.missing, ...refusal.collisions.map((entry) => `${entry} — drop or re-pin the dependent that pulls the extra version`)];
            return `The packages of this plan cannot link:\n${lines.map((line) => `  - ${line}`).join("\n")}`;
        }
        case "template_not_shared":
            return `The plan uses the template ${refusal.name} of ${refusal.owner}, which is not shared.`;
        case "thread_not_found":
            return "The thread of the run is not there any more.";
        case "run_not_found":
            return `The analysis has no run ${refusal.runId} of this plan.`;
        case "not_authorized":
            return `The run was not authorized: ${refusal.reason}.`;
        case "suspended":
            return `The analysis is suspended: ${refusal.reason}.`;
        case "scope_refused":
            return `The run was refused: ${refusal.reason}.`;
        case "store_failed":
            return `Could not read the runs of the plan: ${describeCause(refusal.cause)}. Is Postgres reachable?`;
        case "launch_failed":
            return `Could not start the run: ${describeCause(refusal.cause)}. Nothing is running — re-run to retry.`;
        default: {
            const exhaustive: never = refusal;
            throw new Error(`unhandled launch refusal: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * `inflexa run <analysis> --plan <file>` — the deliberate action that stages
 * files, boots the embedded harness, and launches a full `executeAnalysis` run
 * (no-litter: passive flows never reach any of this). Flow mirrors `inflexa
 * profile` beat for beat: resolve analysis → pre-flight (incl. pure plan
 * validation) → boot → seed ledger → persist plan → launch → block to terminal.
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

    // Seed the harness ledger row that the plan and the run reference. Context stays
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

    s.start("Starting the run");
    const launched = (await runtime.launchPlanRun({ session: replaySession(analysis.id, analysis.projectId), planId: intake.planId })).match(
        (launch) => launch,
        (refusal) => {
            s.error("The run did not start");
            return fail(describeLaunchRefusal(refusal));
        },
    );
    s.stop(launched.started ? `Run started — ${launched.runId}` : `A run for this plan is already active (${launched.runId}) — watching it`);

    // The workflow runs inside THIS process's DBOS runtime — exiting now would
    // orphan it until a future boot adopts it. Block until terminal; Ctrl+C is
    // safe (DBOS marks the run recoverable and the next boot resumes it).
    log.info("Ctrl+C detaches; the run resumes on the next `inflexa run` boot — check it with `inflexa run --status`");
    s.start("Running");
    const { runId } = launched;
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
 * itself (the row commits with its workflow, so its disappearance is a genuine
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
