/**
 * The body of the data profile of an index root (data-profile-init spec): find and scan the files of the index root, absorb
 * an earlier profile that covers them, and run the profiler agent over the files that no template absorbs. The result
 * goes into the notes of the index root (`profile-notes.ts`) and into its ledger row. The trigger, the ledger, and the next
 * attempt are in `index-root-profile.ts`.
 */

import type { Connectable, DbError } from "../lib/db-result.js";
import type { ScriptRuntime } from "../tools/script/run-script.js";
import { errorMessageOf, errorNameOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { ok, type Result } from "neverthrow";

import { forStep, forSubAgent, type AgentSession, type RunSession } from "../auth/types.js";
import { presentFirst } from "../lib/present.js";
import { collapseWhitespace, cutText } from "../lib/text.js";
import type { EnvironmentStorePaths } from "../config/environment-stores.js";
import type { ExtendAnalysisFarm } from "../sandbox/types.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { buildProfilerAgent } from "../agents/sandbox/index.js";
import { catalogOf, type CatalogServices } from "../catalog/equip.js";
import { ownerOf } from "../catalog/owner.js";
import { blockerOf, createReportBlockerToolFor, REPORT_TOOL_ID } from "../tools/sandbox/report-blocker.js";
import type { SandboxAgentDeps } from "../agents/sandbox/shared.js";
import { runWithSalvage, type LoopStep } from "../loop/run-loop.js";
import { recordedInputOf } from "../loop/tool-adapter.js";
import type { ToolOutputStore } from "../loop/tool-output.js";
import type { Querier } from "../state/db.js";
import { deliverNotice } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { unwrapOrThrow } from "../lib/result.js";
import { defineTool, type Tool, type ToolError } from "../tools/define-tool.js";
import { findProviderError, modelFailureClass } from "../providers/errors.js";
import type { ChatProvider, EmbeddingProvider } from "../providers/types.js";
import { renderIndexRootWorkspace, renderSandbox, renderTurnBudget } from "../prompts/briefing.js";
import type { BoundLease, SandboxLeases } from "../sandbox/leases.js";
import { buildPausing, pauseReasonOf, workPause } from "../workflows/pause.js";
import {
    beginIndexRootProfile,
    claimWaitingWords,
    readIndexRootProfiles,
    readAttemptState,
    readFactsCover,
    type AttemptedListing,
    type IndexRootProfileEnding,
    type NotesLanding,
    type LastProfileAttempt,
    type WaitingWords,
} from "../state/index-root-profiles.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { resolveSessionRoot } from "../workspace/disk-roots.js";
import { toSandboxPath, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import type { ResolveProjectView } from "../workspace/project-view.js";

import { DATA_PROFILE_RESOURCES } from "../sandbox/estimate-data-profile-resources.js";
import { z } from "zod";

import { ProfileSubmissionSchema, type ProfileSubmission } from "../schemas/data-profile-schemas.js";
import { readHeaders } from "../input-scan/enrich.js";
import { renderSetMenu, type SetMenu } from "../input-scan/menu.js";
import type { ReadoutTarget } from "../input-scan/readout-budget.js";
import type { DetectedSets } from "../input-scan/set-types.js";
import { MAX_SCANNED_FILES, type TreeListing } from "../input-scan/scan.js";
import type { HeaderReadout } from "../input-scan/types.js";
import { fileKeysOf, keyedFilesOf, listIndexRoot, syncIndexRootItems, type IndexRootSyncFailure, type ListingSummary } from "./index-root-items.js";
import type { LookPorts } from "./gone-files.js";
import { canonicalRootOf } from "./listed-items.js";
import { factsProfile, headersOfListing, scanFiles } from "./profile-facts.js";
import {
    itemIdOf,
    readWordsOnFiles,
    readWordsOnLostGroups,
    saveProfileFacts,
    withKeysOfNotedFiles,
    prepareProfileNotes,
    type NotedProfile,
} from "./profile-notes.js";
import {
    absorb,
    followKeys,
    renderAbsorbDelta,
    renderLostGroups,
    replayProfile,
    replayReadoutTargets,
    type Absorbed,
    type AbsorbKind,
    type EarlierProfile,
} from "./data-profile-absorb.js";
import { formatResolutionErrors, resolveProfile, type ProfileResolution } from "./data-profile-resolve.js";
import { namedColumns, readColumns } from "./profile-columns.js";
import { notedTargetOf } from "../notes/note-targets.js";
import type { DataProfileInputSignature, DataProfileResult } from "../contracts/data-profile.js";
// The run literal is declared in `contracts/` — a consumer reads it back off recorded usage, and this
// module is unimportable to one that only wants the string (see the constant's own doc).
import { DATA_PROFILE_RUN_LITERAL } from "../contracts/data-profile.js";

export const DATA_PROFILE_STEP_LITERAL = "profile" as const;
export const DATA_PROFILE_AGENT_ID = "data-profiler" as const;

const SUBMIT_PROFILE_TOOL_ID = "submit_profile";

/** The honest exit of the profiler: the profile fails with the reason, and no profile is recorded. */
const PROFILE_REPORT_TOOL = createReportBlockerToolFor({
    blockedWhen:
        "Ends the data profile with no profile, and the profile fails with your reason. Call it when no profile can describe the data: " +
        "the inputs are corrupt or unreadable, or the sandbox cannot read them. Do not submit a profile that you do not believe.",
});

/** What one call of `submit_profile` tells the agent. */
const SubmitOutcomeSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("needs_repair"), detail: z.string() }),
    z.object({ status: z.literal("accepted"), items: z.number(), files: z.number() }),
]);

type SubmitOutcome = z.infer<typeof SubmitOutcomeSchema>;

/**
 * The first message of the profiler. No scheduler composes a briefing for it, thus this message is its briefing: the
 * system prompt names no paths, because it is static for each agent type. The workspace frame and the resource budget
 * use the same words as the step briefing.
 */
export function composeProfilerSeed(args: {
    readonly indexRootId: string;
    /** The in-sandbox working directory of the profiler. */
    readonly workingDir: string;
    /** The request cap of the loop of the profiler. */
    readonly maxRequests: number;
    readonly menu: SetMenu;
    readonly absorbed: Exclude<Absorbed, { kind: "full" }>;
}): string {
    const { absorbed } = args;
    const lostGroups = absorbed.kind === "partial" ? absorbed.replay.lostGroups : absorbed.lostGroups;
    return [
        `Profile the files of this source: say what the dataset is, so planning can proceed.`,
        ``,
        renderIndexRootWorkspace({ indexRootId: args.indexRootId, workingDir: args.workingDir }),
        ``,
        renderSandbox({ of: "profile", size: DATA_PROFILE_RESOURCES }),
        ``,
        renderTurnBudget(args.maxRequests),
        ``,
        renderSetMenu(args.menu, canonicalRootOf(args.indexRootId)),
        ``,
        absorbed.kind === "partial"
            ? renderAbsorbDelta(absorbed)
            : "Say what these files are, then call `submit_profile`. The harness computes the members, the counts, and the values of what you name.",
        ...(lostGroups.length === 0 ? [] : ["", renderLostGroups(lostGroups)]),
    ].join("\n");
}

/** Resolve a submission: read the columns that it names, then resolve its targets and its overview over the scan. */
export async function resolveSubmission(submission: ProfileSubmission, scan: ProfileScan, final: boolean): Promise<ProfileResolution> {
    const { notes, ...overview } = submission;
    const columns = await readColumns(scan, namedColumns(overview.varies));
    const { detected, menu, fileKeys, leftOut } = scan;
    return resolveProfile({ entries: notes.map(notedTargetOf), overview }, { detected, menu, columns, fileKeys, final, leftOut });
}

/** What the submissions of one profile resolve against. */
export type ProfileScan = {
    readonly fs: WorkspaceFilesystem;
    readonly session: AgentSession;
    readonly detected: DetectedSets;
    readonly menu: SetMenu;
    readonly fileKeys: ReadonlyMap<string, string>;
    /** The files that the earlier profile left out. The agent sees only the new files, thus these need no note. */
    readonly leftOut: ReadonlySet<string>;
};

/** The terminal tool of the profiler. */
export function createSubmitProfileTool(scan: ProfileScan): Tool<ProfileSubmission, SubmitOutcome> {
    return defineTool({
        id: SUBMIT_PROFILE_TOOL_ID,
        description:
            "Submit the profile: your notes on the files, the summary, the organism, and what varies. " +
            "The harness finds the files of each note, counts them, and reads the values of each column and slot that you name. " +
            "It gives back each fault, and then you submit the whole profile again. The last accepted submission is the profile.",
        inputSchema: ProfileSubmissionSchema,
        view: "none",
        describeCall: "none",
        execute: async (input): Promise<Result<SubmitOutcome, ToolError>> => {
            const resolution = await resolveSubmission(input, scan, false);
            if (resolution.errors.length > 0 || resolution.unclaimed.length > 0)
                return ok({ status: "needs_repair", detail: formatResolutionErrors(resolution) });
            return ok({ status: "accepted", items: resolution.items.length, files: resolution.partition.keptFiles });
        },
    });
}

/** The submissions of a run, in call order, with the outcome that the tool gave each one. */
function profileSubmissions(steps: readonly LoopStep[]): { readonly submission: ProfileSubmission; readonly accepted: boolean }[] {
    const submissions: { submission: ProfileSubmission; accepted: boolean }[] = [];
    for (const step of steps) {
        for (const call of step.calls) {
            if (call.toolName !== SUBMIT_PROFILE_TOOL_ID || call.output?.outcome !== "ok") continue;
            const submission = recordedInputOf(ProfileSubmissionSchema, call.input);
            const outcome = SubmitOutcomeSchema.safeParse(call.output.value);
            if (submission === undefined || !outcome.success) continue;
            submissions.push({ submission, accepted: outcome.data.status === "accepted" });
        }
    }
    return submissions;
}

/**
 * The submission that the profile records: the last accepted one, else the last one. A repair is a FULL
 * resubmit — nothing merges into the prior attempt. The last submission of a run with no accepted one
 * resolves as final: a target that still does not resolve gives no item, and its files land in the
 * visible rest rather than blocking a profile that gates planning.
 */
function selectedSubmission(
    steps: readonly LoopStep[],
): { readonly submission: ProfileSubmission; readonly accepted: boolean; readonly count: number } | undefined {
    const submissions = profileSubmissions(steps);
    const chosen = submissions.filter((entry) => entry.accepted).at(-1) ?? submissions.at(-1);
    return chosen === undefined ? undefined : { ...chosen, count: submissions.length };
}

/** The body's construction-time deps — closed over at registration. */
export type DataProfileDeps = EnvironmentStorePaths &
    LookPorts & {
        /** Operational logging seam; omitted falls back to no-op. */
        readonly logger?: Logger;
        readonly provider: ChatProvider;
        readonly pool: Querier & Connectable;
        /** The sandbox module. The profile acquires its lease from it, and its agent runs commands on that lease. */
        readonly leases: SandboxLeases;
        readonly workspaceFs: WorkspaceFilesystem;
        /** Workspace-root resolution seam (see workspace/paths.ts). */
        readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
        /** The view of the index root scope gives the root of the index root. */
        readonly resolveProjectView: ResolveProjectView;
        /** Model id — provenance / metric label; the provider owns the wire model. */
        readonly model: string;
        readonly runAuthorizer: RunAuthorizer;
        /** The agent catalog: the profiler takes its attachments from it. */
        readonly services: CatalogServices;
        /**
         * The embedder of the notes. An instance, not endpoint
         * config: the host composes its own realization (cloud endpoint, local
         * in-process model, …) — matching every other write-side workflow dep.
         */
        readonly embedding: EmbeddingProvider;
        /** LLM usage-accounting seam for the profiler agent loop; omitted falls back to the no-op recorder. */
        readonly usageRecorder?: UsageRecorder;
        /** The store of the profiler loop and of its read tool. */
        readonly toolOutputStore?: ToolOutputStore;
        /**
         * The farm-extension seam of the embedder. Bound, it rides into the
         * profiler agent deps, and the substrate attaches `link_packages`. Thus
         * the profiler links a reader by need before the first plan exists.
         * Unbound keeps the current shape: no link tool, and no error.
         */
        readonly extendAnalysisFarm?: ExtendAnalysisFarm;
        /** The delays of the timer of an outage. Absent: the default of the pause. */
        readonly pauseRetryDelaysMs?: readonly number[];
        /** Where the VM of `run_script` comes from, for the lookups of the profiler. */
        readonly scriptRuntime?: ScriptRuntime;
    };

/** The stored result of a resolution. */
export function buildDataProfileResult(resolution: ProfileResolution, inputSignature: DataProfileInputSignature, profiledAt: string): DataProfileResult {
    return { overview: resolution.overview, items: [...resolution.items], partition: resolution.partition, inputSignature, profiledAt };
}

/**
 * Read one header for each set and each leftover, in this process. A container that only a sandbox opens gives the reason,
 * and the agent decides whether it needs the content. A readout that fails is logged and dropped, because the menu holds
 * each fact that the notes rest on without it.
 */
async function readSetHeaders(args: {
    readonly session: RunSession;
    readonly deps: DataProfileDeps;
    readonly indexRootId: string;
    readonly targets: readonly ReadoutTarget[];
    readonly skipHostParquet: boolean;
    readonly logger: Logger;
}): Promise<ReadonlyMap<string, HeaderReadout>> {
    const { session, deps, indexRootId, targets, skipHostParquet, logger } = args;
    try {
        return await readHeaders({ targets, skipHostParquet, session, fs: deps.workspaceFs, mountRoot: `/${indexRootId}`, emit: async () => {} });
    } catch (err) {
        if (isWorkflowCancellation(err)) throw err;
        logger.warn("input-scan header readout failed (non-fatal)", logger.errorFields(err));
        return new Map();
    }
}

/**
 * The counters that show how the kinds and the groups fit real data — one structured
 * event per completed profile, emitted whether or not anything went wrong.
 */
function logProfileMonitoring(
    logger: Logger,
    args: {
        /** Absent on a profile of no file. */
        readonly result?: DataProfileResult;
        readonly repairRounds: number;
        readonly absorb: AbsorbKind;
    },
): void {
    const { result, repairRounds, absorb } = args;
    logger.info("profile monitoring", {
        absorb,
        repairRounds,
        items: result?.items.length ?? 0,
        otherKinds: (result?.items ?? []).filter((item) => item.note?.kind === "other").length,
        contestedFiles: result?.partition.contested.files ?? 0,
        unclassifiedFiles: result?.partition.unclassifiedFiles ?? 0,
        keptFiles: result?.partition.keptFiles ?? 0,
        scanTruncated: result?.partition.scanTruncated ?? false,
    });
}

/**
 * Project the workflow deps onto the profiler agent bag. The farm-extension
 * seam rides only when the embedder bound one, and the substrate then gates
 * `link_packages` on its presence (the data-profile-init spec).
 */
export function profilerSandboxAgentDeps(deps: DataProfileDeps, step: SandboxAgentDeps["step"]): SandboxAgentDeps {
    return {
        provider: deps.provider,
        pool: deps.pool,
        toolchainSource: deps.leases.toolchainSource,
        workspaceFs: deps.workspaceFs,
        embedding: deps.embedding,
        model: deps.model,
        farmLockFile: deps.farmLockFile,
        imagePackagesFile: deps.imagePackagesFile,
        extendAnalysisFarm: deps.extendAnalysisFarm,
        toolOutputStore: deps.toolOutputStore,
        scriptRuntime: deps.scriptRuntime,
        step,
    };
}

/** One attempt of the profile of an index root. */
export type ProfileAttempt = {
    readonly indexRootId: string;
    /** The run session of the index root scope, from the run authorizer at the trigger. The body never mints. */
    readonly runSession: RunSession;
    /** The DBOS workflow that the body runs in. */
    readonly workflowId: string;
    readonly deps: DataProfileDeps;
    readonly logger: Logger;
    /** Settle the row of the profile, with the notes that `land` writes in the same transaction, and give up its run session. */
    readonly settle: (end: IndexRootProfileEnding, land?: NotesLanding) => Promise<void>;
};

/** The revoke of the run authorization of a profile. */
export function profileRevoke(deps: Pick<DataProfileDeps, "runAuthorizer">, runSession: RunSession, logger: Logger): (reason: string) => Promise<boolean> {
    return (reason) => deliverNotice(logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(runSession, reason));
}

/** The failure of a profile whose files did not list. A host shows its message to a person. */
function syncError(failure: IndexRootSyncFailure): Error {
    switch (failure.kind) {
        case "scan_failed":
            return new Error("This drive is not reachable: its files did not list. Its notes stay.", { cause: failure.cause });
        case "store_failed":
            return new Error("the items of the index root were not written", { cause: failure.cause });
        case "too_large":
            return new Error(
                `This drive is too large to refresh: more than ${MAX_SCANNED_FILES.toLocaleString("en-US")} of its known files are past the part that one listing reaches.`,
            );
        case "emptied":
            return new Error("This drive shows no file now, but it had files. Its notes stay, because a drive that is not mounted looks the same.");
        default: {
            const unhandled: never = failure;
            throw new Error(`unhandled failure: ${JSON.stringify(unhandled)}`);
        }
    }
}

/**
 * Whether the files of the last attempt still have nothing to do: nothing changed, and no words started to wait for a
 * rewrite. A completed profile whose notes did not all land goes on, because its next attempt repairs them with no model.
 */
function restsAfter(last: LastProfileAttempt | null, digest: string): boolean {
    if (last === null || last.digest !== digest || last.hasNewerItem || last.wordsWait) return false;
    return last.failures === 0 || last.failed;
}

/** The items whose words wait for this attempt, as the step of the look records them. */
type ClaimedWords = readonly string[] | "all" | null;

function claimedWordsOf(indexRootId: string, waiting: WaitingWords): ClaimedWords {
    if (waiting === null) return null;
    return waiting.groups === "all" ? "all" : [...waiting.groups].map((key) => itemIdOf(indexRootId, key));
}

const END_NOT_STORED = "ProfileEndNotStored";

/** The database did not take the end of a profile, and a later try can pass. It says nothing about the files. */
export function profileEndNotStored(cause: DbError): Error {
    return Object.assign(new Error("The database did not take the end of the profile.", { cause }), { name: END_NOT_STORED });
}

/** Whether an error is a {@link profileEndNotStored}. A replay of the failed step gives an error of no class, and its name stays. */
export function isProfileEndNotStored(err: unknown): boolean {
    return errorNameOf(err) === END_NOT_STORED;
}

/** Whether a failure after the first model request counts against the files (index-root-data-profile spec). */
function countsAsFailure(err: unknown, hasPaidCall: boolean): boolean {
    if (isProfileEndNotStored(err)) return false;
    const reason = pauseReasonOf(err);
    return reason === undefined || (reason.timeRepairs && hasPaidCall);
}

/**
 * Run one attempt: find and scan the files, absorb an earlier profile when it covers them, and run the profiler agent over
 * the files that no template absorbs. The facts of the files are saved before a model runs. An attempt over the files of the
 * last one asks no model ({@link restsAfter}). `settle` ends each path but a cancel.
 */
export async function runProfileBody({ indexRootId, runSession, workflowId, deps, logger, settle }: ProfileAttempt): Promise<void> {
    const prepareNotes = (
        profile: NotedProfile,
        older: { readonly keepsOlder: boolean; readonly outputFolders: readonly string[]; readonly skipParquet?: boolean },
    ): Promise<NotesLanding> =>
        prepareProfileNotes({
            pool: deps.pool,
            embedding: deps.embedding,
            readAccess: deps.workspaceFs.readAccess,
            indexRootId,
            session: runSession,
            profile,
            ...older,
            logger,
        });
    /** The listing since the first model request, and whether a model call finished. */
    const asked: { listing: AttemptedListing | null; hasPaidCall: boolean } = { listing: null, hasPaidCall: false };

    try {
        // The listing of the sync, for the scan after it. A recovery replays the step of the sync, thus it lists again.
        let described: TreeListing | undefined;
        const summary = await DBOS.runStep(
            // The output of the earlier release has none of the optional fields.
            async (): Promise<
                ListingSummary & {
                    readonly listedAt?: string;
                    readonly rests?: boolean;
                    readonly hasFacts?: boolean;
                    readonly outputFolders?: readonly string[];
                    readonly waiting?: ClaimedWords;
                }
            > => {
                unwrapOrThrow(await beginIndexRootProfile(deps.pool, indexRootId, workflowId));
                const synced = await syncIndexRootItems({ ...deps, logger }, runSession, indexRootId);
                if (synced.isErr()) throw syncError(synced.error);
                ({ described } = synced.value);
                const { summary, outputFolders } = synced.value;
                const { digest } = summary.signature;
                const { now, last } = unwrapOrThrow(await readAttemptState(deps.pool, indexRootId, { digest, outputFolders, workflowId }));
                const rests = restsAfter(last, digest);
                // After the look, thus one attempt takes each file that left before it.
                const waiting = rests ? null : unwrapOrThrow(await claimWaitingWords(deps.pool, indexRootId, workflowId));
                const hasFacts = unwrapOrThrow(await readFactsCover(deps.pool, indexRootId, { digest, outputFolders }));
                return { ...summary, listedAt: now, rests, hasFacts, outputFolders, waiting: claimedWordsOf(indexRootId, waiting) };
            },
            { name: "index-root-profile.items" },
        );
        // A step of the earlier release recorded no `provesGone` or no `outputFolders`, thus its profile keeps the notes too.
        let older = { keepsOlder: !summary.provesGone || summary.outputFolders === undefined, outputFolders: summary.outputFolders ?? [] };
        logger.info("the files of the profile", { count: summary.count, totalBytes: summary.totalBytes });
        if (summary.count === 0) {
            logger.warn("no file to describe");
            logProfileMonitoring(logger, { repairRounds: 0, absorb: "none" });
            const land = await prepareNotes("empty", older);
            const held = older.keepsOlder ? unwrapOrThrow(await readIndexRootProfiles(deps.pool, [indexRootId]))[0]?.result : undefined;
            await settle({ status: "completed", result: held ?? null, attempt: null, rewritten: !older.keepsOlder }, land);
            return;
        }
        // The step of the earlier release recorded no `hasFacts`, and its attempt with nothing to do ended here.
        if (summary.rests && summary.hasFacts !== false) {
            logger.info("the files did not change since the last attempt, thus the profile starts no work");
            await settle({ status: "unchanged" });
            return;
        }
        // An attempt whose listing has no time records nothing, thus the next trigger runs.
        const listing: AttemptedListing | null = summary.listedAt === undefined ? null : { digest: summary.signature.digest, listedAt: summary.listedAt };

        // An outage waits in place, with the row `running`. No person resumes the profile, thus each other cause fails it.
        const pause = workPause({
            pool: deps.pool,
            workId: workflowId,
            workKind: "profile",
            waiter: { kind: "profile" },
            indexRootId,
            resumable: false,
            userId: runSession.identity.user,
            emit: (part) => DBOS.writeStream("events", part),
            retryDelaysMs: deps.pauseRetryDelaysMs,
            run: { session: runSession, authorizer: deps.runAuthorizer },
            logger,
        });
        const session = forSubAgent(runSession, DATA_PROFILE_AGENT_ID);
        const workspaceRoot = await resolveSessionRoot(
            { resolveWorkspaceRoot: deps.resolveWorkspaceRoot, resolveProjectView: deps.resolveProjectView, logger },
            runSession,
        );
        const profileWritePrefix = `${workspaceRoot}/runs/${DATA_PROFILE_RUN_LITERAL}/${DATA_PROFILE_STEP_LITERAL}`;

        // The scan runs before a sandbox, because the absorb below can complete the profile with none.
        if (described === undefined) {
            const listed = await listIndexRoot(deps, session, indexRootId);
            if (listed.isErr()) throw syncError(listed.error);
            ({ described } = listed.value);
            // The notes come from this listing, thus it must prove the delete too.
            older = { keepsOlder: older.keepsOlder || !listed.value.provesGone, outputFolders: listed.value.places.map(({ folder }) => folder) };
        }
        const root = canonicalRootOf(indexRootId);
        const { detected, menu: scannedMenu, truncated } = await scanFiles({ session, fs: deps.workspaceFs, root }, described);
        logger.info("input scan complete", {
            files: detected.fileCount,
            kept: detected.keptFileCount,
            sets: detected.sets.length,
            listedSets: scannedMenu.sets.length,
            leftovers: detected.leftovers.memberCount,
            quarantined: detected.quarantine.count,
            truncated,
        });
        const files = keyedFilesOf(indexRootId, described);
        const fileKeys = fileKeysOf(files);
        let marksReads = false;
        const readout = { first: false };
        const completeWith = async (
            resolution: ProfileResolution,
            monitoring: { readonly repairRounds: number; readonly absorb: AbsorbKind },
            /** The resolution holds none of the words that wait. */
            rewrites: boolean,
        ): Promise<void> => {
            const resolved = buildDataProfileResult(resolution, summary.signature, new Date().toISOString());
            const { result, madeKeys, isWhole } = await withKeysOfNotedFiles({
                readAccess: deps.workspaceFs.readAccess,
                session,
                result: resolved,
                files,
                logger,
            });
            // The same mark as before the readouts: a recovery that replays it comes after a stop in the reads below. An
            // attempt of the earlier release has no such mark, and only the one of the readouts tells its recovery.
            const reads = { first: !marksReads && readout.first };
            if (marksReads) {
                await DBOS.runStep(
                    () => {
                        reads.first = true;
                        return Promise.resolve();
                    },
                    { name: PROFILE_NOTES_READ_STEP },
                );
            }
            const land = await prepareNotes({ result, memberPaths: resolution.memberPaths, madeKeys }, { ...older, skipParquet: !reads.first });
            logProfileMonitoring(logger, { result, ...monitoring });
            await settle({ status: "completed", result, attempt: listing === null ? null : { ...listing, succeeded: isWhole }, rewritten: rewrites }, land);
        };

        // The scan kept nothing, thus no file is there to describe. The accounting of the quarantine is the whole finding.
        if (detected.keptFileCount === 0) {
            logger.warn("every scanned file was quarantined", { scanned: detected.fileCount, quarantined: detected.quarantine.count });
            const resolution = resolveProfile(
                { entries: [], overview: null },
                { detected, menu: scannedMenu, columns: new Map(), fileKeys, final: true, leftOut: new Set() },
            );
            await completeWith(resolution, { repairRounds: 0, absorb: "none" }, true);
            return;
        }

        // The headers come before the replay: a file can change in place, thus the header of a stored item can be old.
        // A step, because the end of this attempt replaces the stored result and the words: a recovery after that write must
        // not read them as the earlier profile.
        const earlier = await DBOS.runStep(
            async (): Promise<Omit<EarlierProfile, "waiting" | "groups"> & { readonly groups?: EarlierProfile["groups"] }> => {
                const result = unwrapOrThrow(await readIndexRootProfiles(deps.pool, [indexRootId]))[0]?.result ?? null;
                return {
                    result,
                    words: unwrapOrThrow(await readWordsOnFiles(deps.pool, indexRootId)),
                    groups: unwrapOrThrow(await readWordsOnLostGroups(deps.pool, indexRootId, result)),
                };
            },
            { name: "index-root-profile.earlier" },
        );
        const prior = earlier.result === null ? null : followKeys(earlier.result, fileKeys);
        const targets = replayReadoutTargets(detected, prior);
        // The readouts run in the body, not in a step, and a step records their result. A recovery that replays the
        // step before them comes after a stop during or after them, thus it skips the host decode that can stop the
        // process. A recovery after their end gets the recorded result, thus the seed of the agent stays the same.
        await DBOS.runStep(
            () => {
                readout.first = true;
                return Promise.resolve();
            },
            { name: PROFILE_HEADER_READOUT_STEP },
        );
        if (!readout.first) logger.warn("profile recovered after it reached its readouts: the host Parquet readout does not run again");
        const read = await readSetHeaders({ session, deps, indexRootId, targets, skipHostParquet: !readout.first, logger });
        const headers = new Map(await DBOS.runStep(() => Promise.resolve([...read]), { name: PROFILE_HEADER_RESULT_STEP }));
        const menu: SetMenu = { ...scannedMenu, headers };

        // When the stored items of the earlier profile cover every kept file, the profile completes with no model.
        const scanned = { fs: deps.workspaceFs, session, detected };
        const columns = await readColumns(scanned, namedColumns(prior?.overview?.varies ?? []), (path) => files.get(path)?.version);
        const claimed = summary.waiting ?? null;
        const waiting = claimed === null || claimed === "all" ? claimed : new Set(claimed);
        const replayed = { detected, menu, columns, fileKeys };
        // A step of the earlier release recorded no groups.
        const { words, groups = [] } = earlier;
        const saveFacts = async (): Promise<void> => {
            const facts = factsProfile({
                prior: { result: prior, words, groups, waiting: null },
                scanned: { ...replayed, menu: { ...menu, headers: headersOfListing(headers, files) } },
                root,
                inputSignature: summary.signature,
                profiledAt: new Date().toISOString(),
            });
            const save = { pool: deps.pool, readAccess: deps.workspaceFs.readAccess, indexRootId, session, holder: { workflowId }, files, logger };
            const skipParquet = !readout.first;
            await DBOS.runStep(async () => void unwrapOrThrow(await saveProfileFacts({ ...save, skipParquet }, facts)), { name: "index-root-profile.facts" });
        };
        if (summary.rests) {
            await saveFacts();
            await settle({ status: "unchanged" });
            return;
        }
        const savesFactsFirst = await DBOS.patch(FACTS_FIRST_PATCH);
        marksReads = savesFactsFirst;
        const replay = replayProfile({ result: prior, words, groups, waiting }, replayed);
        // The earlier release asked the model about a drive with no described item, thus its attempt goes on with that request.
        const asksAgain = !savesFactsFirst && replay?.replayed.entries.length === 0;
        const absorbed: Absorbed = asksAgain ? { kind: "none", lostGroups: replay.lostGroups } : absorb(replay);
        if (absorbed.kind === "full") {
            const { resolution } = absorbed.replay;
            logger.info("absorbed the earlier profile", { items: resolution.items.length, keptFiles: resolution.partition.keptFiles });
            await completeWith(resolution, { repairRounds: 0, absorb: absorbed.kind }, false);
            return;
        }

        if (savesFactsFirst) await saveFacts();

        // Only a call of the agent acquires the lease of the profile, by the key of this workflow.
        const bound = deps.leases.bind({
            leaseKey: workflowId,
            session: forStep(runSession, DATA_PROFILE_STEP_LITERAL),
            indexRootPath: workspaceRoot,
            work: { kind: "profile", id: workflowId },
            pause,
            emit: (part) => DBOS.writeStream("events", part),
        });
        // The size of a profile is fixed: it reads headers and one example of each group, never a whole file.
        const lease: BoundLease = { ...bound, acquire: () => bound.acquire(DATA_PROFILE_RESOURCES) };
        try {
            const sandboxAgentDeps: SandboxAgentDeps = profilerSandboxAgentDeps(deps, {
                lease,
                workspaceRoot,
                analysisId: indexRootId,
                allowedWritePrefix: profileWritePrefix,
            });

            const profileScan: ProfileScan = { ...scanned, menu, fileKeys, leftOut: absorbed.kind === "partial" ? absorbed.replay.leftOut : new Set() };
            const submitProfileTool = createSubmitProfileTool(profileScan);

            const owned = catalogOf(deps.services, ownerOf("profiler", runSession), runSession);
            const signal = new AbortController().signal;
            const baseAgent = await buildPausing({
                pause,
                signal,
                build: () => buildProfilerAgent(deps.services, owned, sandboxAgentDeps),
            });
            const agentDef = { ...baseAgent, tools: [...baseAgent.tools, submitProfileTool, PROFILE_REPORT_TOOL] };

            const prompt = composeProfilerSeed({
                indexRootId,
                workingDir: toSandboxPath(workspaceRoot, indexRootId, profileWritePrefix),
                maxRequests: agentDef.maxIterations,
                menu,
                absorbed,
            });

            asked.listing = listing;
            const run = await runWithSalvage(
                agentDef,
                [{ role: "user", content: prompt }],
                session,
                {
                    provider: deps.provider,
                    signal,
                    // The loop gives an iteration for each finished call of the model, also for a reply with no tool call.
                    emit: ({ type }) => {
                        asked.hasPaidCall ||= type === "iteration";
                        return Promise.resolve();
                    },
                    invocationId: workflowId,
                    usageRecorder: deps.usageRecorder,
                    toolOutputStore: deps.toolOutputStore,
                    pause: pause.afterFailure,
                    stopWhen: (done) => blockerOf(done) !== null,
                },
                {
                    tools: [SUBMIT_PROFILE_TOOL_ID, REPORT_TOOL_ID],
                    nudge:
                        "You stopped without an accepted submit_profile, so no profile was " +
                        "recorded. Call submit_profile now with your notes, the summary, the organism, " +
                        "and what varies — base it on the scan and the work you already did. " +
                        "If no profile can describe the data, call report with the reason.",
                    hasOutcome: (steps) => profileSubmissions(steps).some((entry) => entry.accepted) || blockerOf(steps) !== null,
                    stopWhen: (done) => blockerOf(done) !== null,
                },
            );

            const selected = selectedSubmission(run.steps);
            const blocker = blockerOf(run.steps);
            if (blocker !== null && selected?.accepted !== true) {
                throw new Error(`The profiler reported a problem: ${blocker.reason}`);
            }
            if (selected === undefined) {
                throw new Error("Data profiling failed: agent did not call submit_profile");
            }
            // A submission that no call accepted resolves as final: nothing that follows can repair it, so a contested
            // file goes into the rest rather than to whichever group the agent happened to write first.
            const resolution = await resolveSubmission(selected.submission, profileScan, !selected.accepted);
            await completeWith(resolution, { repairRounds: selected.count - 1, absorb: absorbed.kind }, true);
        } finally {
            try {
                await lease.release();
            } catch (releaseErr) {
                // The sweep of the leases releases a lease that this release missed.
                logger.warn("release failed (non-fatal)", { workflowId, ...logger.errorFields(releaseErr) });
            }
        }
    } catch (err) {
        if (isWorkflowCancellation(err)) {
            // The canceler owns the row, but only the body holds the run session.
            await profileRevoke(deps, runSession, logger)("data-profile-stopped");
            throw err;
        }
        // A failure with a cause of a pause waited in the loop, thus this one fails the profile.
        logger.error("profile failed", logger.errorFields(err));
        const failedListing = countsAsFailure(err, asked.hasPaidCall) ? asked.listing : null;
        await settle({ status: "failed", reason: profileFailureReason(err), failedListing });
    }
}

/** Set for a profile that saves the facts of its files before its model runs. */
const FACTS_FIRST_PATCH = "profile-facts-first";

/** The step that a run of the body records before its header readouts. */
const PROFILE_HEADER_READOUT_STEP = "profile-header-readout";

/** The step that a run of the body records before it reads the headers for the notes. */
const PROFILE_NOTES_READ_STEP = "profile-notes-read";

/** The step that records the result of the header readouts. */
const PROFILE_HEADER_RESULT_STEP = "profile-header-result";

/**
 * Concise, UI-safe failure reason. A host shows the error of the row, so raw errors — K8s API response bodies,
 * multi-line stack traces — must never reach it. The full error is preserved in the logs; this
 * collapses to a single bounded line for display.
 */
const PROFILE_ERROR_MAX_LEN = 200;
export function profileFailureReason(err: unknown): string {
    const model = findProviderError(err);
    // The message of a request that the host refused holds the reason of the host.
    const refused = model !== undefined && (model.type !== "provider" || model.refusedByHost === true);
    const raw = (refused ? modelFailureClass(err) : errorMessageOf(err)) ?? textOf(err);
    const firstLine = collapseWhitespace(presentFirst(raw.split("\n", 1), "the first line of the error"));
    return cutText(firstLine, PROFILE_ERROR_MAX_LEN) || "Data profiling failed";
}
