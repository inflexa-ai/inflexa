import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { readdir, lstat, rm } from "node:fs/promises";
import { randomUUIDv7 } from "bun";
import { join } from "node:path";

import { makeLocalAuth, INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS, type CoreRuntime } from "@inflexa-ai/harness";
import type { DbError as HarnessDbError } from "@inflexa-ai/harness/lib/db-result.js";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { ensureIndexRootRow, INDEX_ROOT_ID_PAGE_MAX, listIndexRootProfileIds } from "@inflexa-ai/harness/state/index-root-profiles.js";
import { err, ok, type Result, type ResultAsync } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";

import type { PassCause } from "../api/sources.ts";
import { clearProfilePending } from "../db/primary_mutation.ts";
import {
    getProjectSource,
    getSourceState,
    listFileKeys,
    listItemsOfSource,
    listSourceIds,
    listTombstonesOfAllSources,
    PASS_PAGE_SIZE,
    type WalkItem,
} from "../db/primary_query.ts";
import { env } from "../lib/env.ts";
import { getLogger } from "../lib/log.ts";
import { runAfter } from "../lib/timer.ts";
import { resolveModelConnection } from "../modules/harness/config.ts";
import { farmIdOf } from "../modules/harness/runtime.ts";
import { listConnectionModels } from "../modules/harness/model_listing.ts";
import type { ConnectionMode } from "../modules/infra/compose.ts";
import { readCredentialVerdict } from "../modules/infra/credential_state.ts";
import { removeAnalysisFarm } from "../modules/libs/composition.ts";
import { DEFAULT_LINK, type LinkCall } from "../modules/staging/link.ts";
import {
    arrivedDirOf,
    runPass,
    profileStatusOf,
    SOURCE_RECORDS,
    stageArrived,
    trashEntry,
    type ArrivedFile,
    type ArrivedOutcome,
    type PassError,
    type PassOutcome,
    type PassProgress,
    type PassSight,
    type ProfileStatusOf,
    type PublishLock,
    type SourceRecords,
} from "../modules/staging/pass.ts";
import { readProtectedFolders, type ProtectedFolders } from "../modules/staging/rules.ts";
import { settleKeysOfSource } from "../modules/project/file_keys.ts";
import type { FileKeyRow } from "../types/file_key.ts";
import { BACKGROUND_SANDBOX_GATE_OPTS, DEFAULT_SANDBOX_GATE_OPTS, sandboxRefusal } from "./sandbox_gate.ts";

// The work of the sources in the server (project-sources, "One queue for each source, and passes only on an act of
// the person"): each pass, each refresh of the facts, each profile trigger, and each cleanup of one source runs in one queue for that source,
// thus one writer changes its root and its records. At most 2 passes run at one time on the machine. The queues
// start at the ready edge of the runtime, after the start sweep, because a pass needs the Postgres of the server.

/** The rows of the profiles of the sources, in the Postgres of the server. */
export type SourceProfileRows = {
    readonly status: ProfileStatusOf;
    /** The ids of the sources that have a row, after `after`, at most `limit`. */
    readonly ids: (after: string | null, limit: number) => ResultAsync<string[], HarnessDbError>;
    /** Makes the row of a source that has none. The harness gives facts and items to a source with a row only. */
    readonly ensure: (sourceId: string) => ResultAsync<void, HarnessDbError>;
};

/** The {@link SourceProfileRows} over the pool of the runtime. */
export function sourceProfileRowsOf(pool: Querier): SourceProfileRows {
    return {
        status: profileStatusOf(pool),
        ids: (after, limit) => listIndexRootProfileIds(pool, after, limit),
        ensure: (sourceId) => ensureIndexRootRow(pool, sourceId),
    };
}

/** The profile of a source in the harness (contract H2). */
export type SourceProfilePorts = Pick<CoreRuntime, "refreshIndexRootFacts" | "triggerIndexRootProfile" | "removeIndexRootProfiles">;

/** What the queues get at the ready edge of the runtime. */
export type SourceWorkHandle = { readonly rows: SourceProfileRows; readonly profiles: SourceProfilePorts };

/** What the work of the sources reads and starts. Tests replace each one. */
export type SourceWorkOpts = {
    readonly sourcesDir: string;
    readonly records: SourceRecords;
    readonly link: LinkCall;
    readonly protectedFolders: () => Promise<ProtectedFolders>;
    /** Why the sandbox of the profile of a source cannot start now, or `null`. `byPerson`: an add, a remove, or a refresh started it. */
    readonly sandboxRefusal: (sourceId: string, byPerson: boolean) => Promise<string | null>;
    /** False when a request to the model connection cannot succeed now. It makes no model call. */
    readonly modelConnectionWorks: () => Promise<boolean>;
    /** Remove the package farm of a source. */
    readonly removeFarm: (sourceId: string) => Promise<void>;
    /** Arm a one-shot timer, and give its cancel. */
    readonly schedule: (fn: () => void, ms: number) => () => void;
};

/** The farm of the profile of a source. */
function sourceFarmId(sourceId: string): string {
    return farmIdOf({ resourceType: "index_root", resourceId: sourceId });
}

/** What {@link modelConnectionWorks} reads. Tests replace each one. */
export type ModelConnectionOpts = {
    readonly mode: () => ConnectionMode;
    readonly listModels: () => ReturnType<typeof listConnectionModels>;
    readonly credentialVerdict: typeof readCredentialVerdict;
};

/** The production {@link ModelConnectionOpts}. */
const DEFAULT_MODEL_CONNECTION_OPTS: ModelConnectionOpts = {
    mode: () => resolveModelConnection().mode,
    listModels: () => listConnectionModels(),
    credentialVerdict: readCredentialVerdict,
};

/** The HTTP statuses of an endpoint that serves chat but has no route that lists models. */
const NO_LISTING_ROUTE: ReadonlySet<number | null> = new Set([400, 404, 405, 501]);

/**
 * Whether the model connection can serve a request, from the free listing of its models. The proxy lists models also
 * with a dead login or a spent limit, thus only its credential state shows them. A state that does not read passes:
 * a proxy that never gives it must not hold each profile with no end.
 */
export async function modelConnectionWorks(opts: ModelConnectionOpts = DEFAULT_MODEL_CONNECTION_OPTS): Promise<boolean> {
    const proxied = opts.mode() === "cliproxy";
    const listed = await opts.listModels();
    if (listed.isErr()) {
        const error = listed.error;
        switch (error.type) {
            case "connection_invalid":
            case "key_missing":
            case "key_unusable":
            case "timed_out":
            case "proxy_not_started":
                return false;
            case "unreachable":
                return !proxied && NO_LISTING_ROUTE.has(error.request.status);
            case "no_models":
                return !proxied;
            case "too_large":
                return true;
            default: {
                const exhaustive: never = error;
                throw new Error(`unhandled ListModelsError: ${JSON.stringify(exhaustive)}`);
            }
        }
    }
    if (!proxied) return true;
    const verdict = await opts.credentialVerdict();
    return verdict.isErr() || verdict.value.kind === "unknown";
}

/** The production {@link SourceWorkOpts}. */
export const DEFAULT_SOURCE_WORK_OPTS: SourceWorkOpts = {
    sourcesDir: env.sourcesDir,
    records: SOURCE_RECORDS,
    link: DEFAULT_LINK,
    protectedFolders: () => readProtectedFolders(),
    sandboxRefusal: (sourceId, byPerson) => sandboxRefusal(sourceFarmId(sourceId), byPerson ? DEFAULT_SANDBOX_GATE_OPTS : BACKGROUND_SANDBOX_GATE_OPTS),
    modelConnectionWorks: () => modelConnectionWorks(),
    removeFarm: async (sourceId) => {
        const removed = await removeAnalysisFarm({ storeRoot: env.packageStoreDir, analysisId: sourceFarmId(sourceId) });
        if (removed.isErr()) getLogger("sources").warn({ err: removed.error, sourceId }, "the farm of a deleted source was not removed");
    },
    // A half-elapsed debounce must not keep the process alive at shutdown.
    schedule: (fn, ms) => runAfter(ms, fn, { unref: true }),
};

/** The work of the sources of one server process. */
export type SourceWork = {
    /**
     * The ready edge of the runtime: the start sweep, then the queues. A failed sweep logs its error, and the queues
     * start in each case. It triggers no profile: a pending mark waits for the next message of a person or the next
     * open of a chat. The promise settles when the queues started.
     */
    start(handle: SourceWorkHandle): Promise<void>;
    /**
     * Queue a pass of the source after each queued work of it. The promise settles when the pass ran. After the pass of
     * a chat open or of a refresh, a pending profile starts in the background. After each other pass it waits for the
     * next message of a person or the next open.
     */
    pass(sourceId: string, cause: PassCause): Promise<Result<PassOutcome, PassError>>;
    /**
     * The project page lists a source that no pass reported on yet: queue its first pass. The page asks again and again
     * while a source has no report. Thus a call starts nothing when the last pass of the source failed, which waits for
     * an act of the person, and nothing while the first read of a source waits or runs, which leaves the other passes to
     * the acts of a person. It starts no model, because no person opened a chat.
     */
    firstRead(sourceId: string): void;
    /**
     * Stage the complete files of a download below `item`, with no wait for the queue: a first pass of a large folder can
     * take minutes, and the agent that asked for the files waits. A pass that queues behind it counts them and refreshes the facts.
     */
    arrive(sourceId: string, item: WalkItem, files: readonly ArrivedFile[]): Promise<Result<ArrivedOutcome[], PassError>>;
    /** A person sent a message in the project: trigger the profile of its source when it is pending, after each queued work of it. */
    message(projectId: string): void;
    /** Queue the cleanup of a source whose row the delete of its project removed, after each queued pass of it. */
    remove(sourceId: string): Promise<void>;
    /** The publish lock of each source: a pass and the remove of an item share it. */
    readonly publish: PublishLock;
    /** Move `files/{entry}` of a source to its trash under the publish lock. `false`: the rename failed, and the entry stays. */
    trash(sourceId: string, entry: string): Promise<boolean>;
    /** The progress of the pass of the source that runs or waits, or `null`. */
    progress(sourceId: string): PassProgress | null;
    /** True while the server holds work of the source that the ledger of the harness does not show: a pass or a cleanup that waits or runs, or an armed trigger. */
    pending(sourceId: string): boolean;
};

/** The trailing-edge debounce of a pending profile: a burst of passes gives one trigger. */
const TRIGGER_DEBOUNCE_MS = 500;

/** How long a pending profile waits before it asks again for the sandbox and the model connection. No event tells the server that a download ended or that a login came back. */
const PROFILE_RETRY_MS = 30_000;

/** How long the facts of a source wait while its profile runs. No event tells the server that the profile ended. */
const FACTS_RETRY_MS = 30_000;

/** How many passes run at one time on the machine. */
const PASS_WIDTH = 2;

/** How many ids of the sources dir the sweep looks up in one statement. */
const SWEEP_CHUNK = 500;

/** The name of the root of a source: a UUIDv7. Each other entry of the sources dir is not a root, for example the probe of a clone. */
const sourceRootName = z.uuid({ version: "v7" });

/**
 * What the person did for a trigger. `byPerson`: the trigger takes a recorded farm failure. `refresh`: the person asked
 * for this profile and reads its state, thus it runs also with no model connection, and its failure names the cause.
 */
type TriggerAct = { readonly byPerson: boolean; readonly refresh: boolean };
type ArmedTrigger = { readonly cancel: () => void; readonly act: TriggerAct };
const NO_ACT: TriggerAct = { byPerson: false, refresh: false };

/** Make the work of the sources of one server process. */
export function createSourceWork(opts: SourceWorkOpts = DEFAULT_SOURCE_WORK_OPTS): SourceWork {
    const log = getLogger("sources");
    let markReady: (handle: SourceWorkHandle) => void = () => undefined;
    const ready = new Promise<SourceWorkHandle>((resolve) => {
        markReady = resolve;
    });
    const tails = new Map<string, Promise<unknown>>();
    const passes = new PQueue({ concurrency: PASS_WIDTH });
    const running = new Map<string, PassProgress>();
    // The sources whose last pass failed.
    const failed = new Set<string>();
    let firstReadHeld = false;
    const armed = new Map<string, ArmedTrigger>();
    // The sources that an add or a remove of a person changed after the last message. The next message takes a recorded farm failure for them.
    const touched = new Set<string>();
    // The sources with a queued refresh of the facts that has not started: it reads the files as they are at its start.
    const factsQueued = new Set<string>();
    // The sources whose items hold the versions of their last pass. It starts empty, because a stop of the server can come between a pass and its refresh.
    const factsFresh = new Set<string>();
    // The record paths of the downloads that arrived while a pass of the source runs, and the count of the stages that run.
    const arrivals = new Map<string, { readonly paths: Set<string>; staging: number }>();
    // The sources whose profile trigger runs, and whether a stage of arrived files ended during it.
    const triggering = new Map<string, { staged: boolean }>();
    const passing = new Set<string>();
    // The newest pass of each source that waits in its queue and has not started. `opened`: a person opened a chat for it.
    const waiting = new Map<string, { pass: Promise<Result<PassOutcome, PassError>>; opened: boolean }>();
    // The tail of the publish lock of each source. It is apart from the queue, because the remove of an item runs in a route.
    const publishTails = new Map<string, Promise<unknown>>();

    const publish: PublishLock = <T>(sourceId: string, fn: () => Promise<T>): Promise<T> => {
        const tail = publishTails.get(sourceId) ?? Promise.resolve();
        const next = tail.then(fn, fn);
        const settled = next.then(
            () => undefined,
            () => undefined,
        );
        publishTails.set(sourceId, settled);
        void settled.then(() => {
            if (publishTails.get(sourceId) === settled) publishTails.delete(sourceId);
        });
        return next;
    };

    /** Run `work` after each queued work of the source. A rejected predecessor still lets its successors run. */
    function serialize<T>(sourceId: string, work: () => Promise<T>): Promise<T> {
        const tail = tails.get(sourceId) ?? Promise.resolve();
        const next = tail.then(work, work);
        const settled = next.then(
            () => undefined,
            () => undefined,
        );
        tails.set(sourceId, settled);
        void settled.then(() => {
            if (tails.get(sourceId) === settled) tails.delete(sourceId);
        });
        return next;
    }

    function cancelTrigger(sourceId: string): void {
        armed.get(sourceId)?.cancel();
        armed.delete(sourceId);
    }

    /** Arm the trigger of a pending profile. The act of a person stays across the burst. */
    function arm(sourceId: string, asked: TriggerAct, delayMs = TRIGGER_DEBOUNCE_MS): void {
        const earlier = armed.get(sourceId)?.act ?? NO_ACT;
        const act: TriggerAct = { byPerson: asked.byPerson || earlier.byPerson, refresh: asked.refresh || earlier.refresh };
        cancelTrigger(sourceId);
        const trigger: ArmedTrigger = { act, cancel: opts.schedule(() => void check(sourceId, trigger), delayMs) };
        armed.set(sourceId, trigger);
    }

    /**
     * Queue the trigger when the model connection works, and else arm it again. The check runs outside the queue, because
     * an endpoint that hangs must not hold a pass. The trigger stays in `armed` until the check ends, thus a later act
     * or a cancel replaces it.
     */
    async function check(sourceId: string, trigger: ArmedTrigger): Promise<void> {
        const works = trigger.act.refresh || (await opts.modelConnectionWorks().catch(() => false));
        if (armed.get(sourceId) !== trigger) return;
        armed.delete(sourceId);
        if (works) {
            void serialize(sourceId, () =>
                fire(sourceId, trigger.act).catch((cause: unknown) =>
                    log.error({ err: cause, sourceId }, "the profile trigger of a source threw, and its mark stays"),
                ),
            );
            return;
        }
        // A pass that waits or runs can still set the mark.
        const state = getSourceState(sourceId);
        const wanted = state.isErr() || state.value?.state.profilePending === true || tails.has(sourceId);
        if (!wanted) return;
        log.info({ sourceId }, "the profile of a source waits for the model connection");
        arm(sourceId, trigger.act, PROFILE_RETRY_MS);
    }

    /**
     * Whether a person removed each item of the source. The harness keeps the notes of an empty root, because a folder that
     * is not mounted looks the same. An item that is left can be such a folder.
     */
    function hasNoItem(sourceId: string): boolean {
        const items = listItemsOfSource(sourceId, "", 1);
        return items.isOk() && items.value.length === 0;
    }

    /** Queue a refresh of the facts of the source: no model and no sandbox. */
    function refreshFacts(sourceId: string): void {
        if (factsQueued.has(sourceId)) return;
        factsQueued.add(sourceId);
        void serialize(sourceId, async () => {
            factsQueued.delete(sourceId);
            const { profiles, rows } = await ready;
            const state = getSourceState(sourceId);
            if (state.isErr()) {
                log.warn({ err: state.error, sourceId }, "the state of a source was not read, thus its facts were not refreshed");
                return;
            }
            // A person can remove the source while a refresh waits, and the row must not come back.
            if (state.value === null) return;
            const facts = await rows
                .ensure(sourceId)
                .mapErr((cause) => ({ kind: "store_failed" as const, cause }))
                .andThen(() => profiles.refreshIndexRootFacts({ identity: { user: "local", org: "local" }, auth: makeLocalAuth(), indexRootId: sourceId }));
            if (facts.isErr() && facts.error.kind === "emptied" && hasNoItem(sourceId)) {
                const removed = await profiles.removeIndexRootProfiles({ indexRootIds: [sourceId] });
                if (removed.isErr()) log.warn({ err: removed.error, sourceId }, "the profile of a source with no item was not removed");
            } else if (facts.isErr()) log.warn({ refusal: facts.error, sourceId }, "the facts of a source were not refreshed");
            else if (facts.value.kind === "running") opts.schedule(() => refreshFacts(sourceId), FACTS_RETRY_MS);
            else if (facts.value.kind !== "absent") factsFresh.add(sourceId);
        }).catch((cause: unknown) => log.error({ err: cause, sourceId }, "the refresh of the facts of a source threw"));
    }

    /** The key rows of a source before its pass, or `null` when they do not read. */
    function keyRowsOf(sourceId: string): readonly FileKeyRow[] | null {
        return listFileKeys({ kind: "index_root", id: sourceId }).match(
            (rows) => rows,
            (cause) => {
                log.warn({ err: cause, sourceId }, "the keys of the files of a source were not read, thus this pass settles none");
                return null;
            },
        );
    }

    /** Bring the keys of the files of a source up to date after its pass. `before` are the rows at its start. */
    async function settleKeys(sourceId: string, before: readonly FileKeyRow[], sight: PassSight): Promise<void> {
        const settled = await settleKeysOfSource(sourceId, before, sight);
        if (settled.isErr()) log.warn({ err: settled.error, sourceId }, "the keys of the files of a source did not settle, and the next pass tries again");
    }

    /** Forget the arrived paths when no pass can remove them and no stage adds to them. */
    function settleArrivals(sourceId: string): void {
        if (!passing.has(sourceId) && arrivals.get(sourceId)?.staging === 0) arrivals.delete(sourceId);
    }

    /**
     * Trigger the profile of a pending source, and clear the mark when the harness started or requested
     * it. A stop before the clear keeps the mark for the next message or open.
     */
    async function fire(sourceId: string, act: TriggerAct): Promise<void> {
        const handle = await ready;
        const state = getSourceState(sourceId);
        if (state.isErr()) {
            log.warn({ err: state.error, sourceId }, "the state of a pending source was not read");
            return;
        }
        if (state.value?.state.profilePending !== true) return;
        const refusal = await opts.sandboxRefusal(sourceId, act.byPerson);
        if (refusal !== null) {
            log.info({ sourceId, refusal }, "the profile of a source waits for the sandbox");
            arm(sourceId, { byPerson: false, refresh: act.refresh }, PROFILE_RETRY_MS);
            return;
        }
        const during = { staged: false };
        triggering.set(sourceId, during);
        const triggered = await handle.profiles.triggerIndexRootProfile({ auth: makeLocalAuth(), indexRootId: sourceId });
        triggering.delete(sourceId);
        if (triggered.isErr()) {
            log.warn({ refusal: triggered.error, sourceId }, "the profile of a source did not start, and its mark stays");
            return;
        }
        // A stage is not in the queue of the source, thus the profile can start before the records of a file that arrives now.
        if (during.staged || (arrivals.get(sourceId)?.staging ?? 0) > 0) return;
        const cleared = clearProfilePending(sourceId);
        if (cleared.isErr()) log.warn({ err: cleared.error, sourceId }, "the pending mark of a source was not cleared");
    }

    /**
     * Remove the profiles of `sourceIds`, one call for each chunk of ids that the harness takes, and give the ids whose
     * profiles are gone. The ids of a failed call are not given: their profile workflow can still run and read the
     * root, thus the caller keeps them, and the next start sweep removes them.
     */
    async function removeProfiles(handle: SourceWorkHandle, sourceIds: readonly string[]): Promise<string[]> {
        const gone: string[] = [];
        for (let start = 0; start < sourceIds.length; start += INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS) {
            const chunk = sourceIds.slice(start, start + INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS);
            const removed = await handle.profiles.removeIndexRootProfiles({ indexRootIds: chunk });
            if (removed.isOk()) gone.push(...chunk);
            else log.warn({ err: removed.error, count: chunk.length }, "the profiles of deleted sources were not removed; their leftovers stay");
        }
        return gone;
    }

    /**
     * Remove the profile, the farm, and the root of each source whose row is gone. The records of its staged files went
     * with that row. The profiles go in one call for each chunk of ids, and the root goes last. A source whose profile
     * removal failed keeps its farm and its root.
     */
    async function removeLeftovers(handle: SourceWorkHandle, sourceIds: readonly string[]): Promise<void> {
        for (const sourceId of sourceIds) cancelTrigger(sourceId);
        const gone = await removeProfiles(handle, sourceIds);
        for (const sourceId of gone) {
            await opts.removeFarm(sourceId);
            const root = join(opts.sourcesDir, sourceId);
            // A link in the sources dir is not followed: only a real folder is a root.
            const facts = await lstat(root).catch(() => null);
            if (facts?.isDirectory() === true) await rm(root, { recursive: true, force: true });
        }
    }

    /**
     * The start sweep: end each disagreement of SQLite, the Postgres of the server, and the sources dir. Each root with no
     * row goes with its profile and its farm, and each id of Postgres that SQLite does not hold loses its profile. A source row always has its project (the foreign key cascades), thus no row is an orphan.
     */
    async function sweep(handle: SourceWorkHandle): Promise<void> {
        const entries = await readdir(opts.sourcesDir, { withFileTypes: true }).catch(() => []);
        const roots = entries.filter((entry) => entry.isDirectory() && sourceRootName.safeParse(entry.name).success).map((entry) => entry.name);
        for (let start = 0; start < roots.length; start += SWEEP_CHUNK) {
            const chunk = roots.slice(start, start + SWEEP_CHUNK);
            const held = listSourceIds(chunk);
            if (held.isErr()) {
                log.warn({ err: held.error }, "the roots of the sources dir were not looked up");
                break;
            }
            const gone = chunk.filter((sourceId) => !held.value.has(sourceId));
            if (gone.length > 0) await removeLeftovers(handle, gone);
        }

        for (let after: string | null = null; ;) {
            const page = await handle.rows.ids(after, INDEX_ROOT_ID_PAGE_MAX);
            if (page.isErr()) {
                log.warn({ err: page.error }, "the source ids of the profiles were not read");
                return;
            }
            const held = listSourceIds(page.value);
            if (held.isErr()) {
                log.warn({ err: held.error }, "the source ids of the profiles were not looked up");
                return;
            }
            const unheld = page.value.filter((sourceId) => !held.value.has(sourceId));
            await removeProfiles(handle, unheld);
            if (page.value.length < INDEX_ROOT_ID_PAGE_MAX) return;
            after = page.value.at(-1) ?? null;
        }
    }

    /** The pass of {@link SourceWork.pass}. `opened`: a person opened a chat. A download queues the same pass with no open, and starts no model. */
    function queuePass(sourceId: string, cause: PassCause, opened: boolean): Promise<Result<PassOutcome, PassError>> {
        // A chat open takes a pass of the source that has not started: that pass reads the source as it is when
        // it starts. Thus repeated chat opens queue at most one pass of a source behind the one that runs.
        const queued = waiting.get(sourceId);
        if (cause === "chat_open" && queued !== undefined) {
            queued.opened ||= opened;
            return queued.pass;
        }
        const progress: PassProgress = { done: 0, total: null };
        running.set(sourceId, progress);
        const pass = serialize(sourceId, async () => {
            const handle = await ready;
            const passOpts = {
                sourcesDir: opts.sourcesDir,
                records: opts.records,
                profileStatus: handle.rows.status,
                link: opts.link,
                protectedFolders: opts.protectedFolders,
                publish,
                arrived: (rel: string) => arrivals.get(sourceId)?.paths.has(rel) === true,
            };
            // A throw of a file system call or of a store becomes the error of the pass: a route drops the promise,
            // and an unhandled rejection ends the server.
            const outcome = await passes.add(async () => {
                // The pass reads the source from here on, thus a chat open can join it until now. `serialize` starts this
                // work in a later microtask (`tail.then`), thus `entry` is assigned and in `waiting`.
                if (waiting.get(sourceId) === entry) waiting.delete(sourceId);
                passing.add(sourceId);
                const keysBefore = keyRowsOf(sourceId);
                try {
                    // A server that stopped during a stage left its temp files.
                    if (!arrivals.has(sourceId)) await rm(arrivedDirOf(opts.sourcesDir, sourceId), { recursive: true, force: true });
                    const passed = await runPass(sourceId, cause, passOpts, progress);
                    // The refresh of the facts reads the keys, thus they settle before it.
                    if (passed.isOk() && passed.value.kind !== "gone" && keysBefore !== null) await settleKeys(sourceId, keysBefore, passed.value.sight);
                    return passed;
                } catch (thrown) {
                    return err<PassOutcome, PassError>({ type: "io_failed", op: "pass", cause: thrown });
                } finally {
                    passing.delete(sourceId);
                    settleArrivals(sourceId);
                }
            });
            failed.delete(sourceId);
            if (outcome.isErr()) {
                failed.add(sourceId);
                log.warn({ err: outcome.error, sourceId }, "a pass of a source failed");
            } else if (outcome.value.kind === "gone") cancelTrigger(sourceId);
            else {
                const { pending, retagged, report } = outcome.value;
                if (pending || retagged) factsFresh.delete(sourceId);
                if (!factsFresh.has(sourceId)) refreshFacts(sourceId);
                if (pending) {
                    const { staged, unchanged } = report.counts;
                    if (cause === "refresh") arm(sourceId, { byPerson: true, refresh: true });
                    else if (cause !== "chat_open") touched.add(sourceId);
                    if (entry.opened && staged + unchanged > 0) arm(sourceId, NO_ACT);
                }
            }
            return outcome;
        }).finally(() => {
            if (running.get(sourceId) === progress) running.delete(sourceId);
        });
        const entry = { pass, opened };
        waiting.set(sourceId, entry);
        return pass;
    }

    const work: SourceWork = {
        async start(handle) {
            await sweep(handle).catch((cause: unknown) => log.error({ err: cause }, "the start sweep of the sources failed"));
            markReady(handle);
        },

        pass(sourceId, cause) {
            return queuePass(sourceId, cause, cause === "chat_open");
        },

        firstRead(sourceId) {
            if (firstReadHeld || failed.has(sourceId) || running.has(sourceId)) return;
            firstReadHeld = true;
            void queuePass(sourceId, "chat_open", false).finally(() => {
                firstReadHeld = false;
            });
        },

        async arrive(sourceId, item, files) {
            const current = arrivals.get(sourceId) ?? { paths: new Set<string>(), staging: 0 };
            arrivals.set(sourceId, current);
            current.staging += 1;
            for (const file of files) current.paths.add(`${item.entry}/${file.below}`);
            try {
                const staged = await stageArrived(sourceId, item, files, {
                    sourcesDir: opts.sourcesDir,
                    link: opts.link,
                    publish,
                    protectedFolders: opts.protectedFolders,
                    records: opts.records,
                });
                // The pass counts the new files in the state of the source, and it refreshes the facts. No person opened a chat, thus it starts no model.
                if (staged.isOk() && staged.value.some((outcome) => outcome.kind === "staged")) void queuePass(sourceId, "chat_open", false);
                return staged;
            } catch (cause) {
                return err({ type: "io_failed", op: "stage a download", cause });
            } finally {
                current.staging -= 1;
                const trigger = triggering.get(sourceId);
                if (trigger !== undefined) trigger.staged = true;
                settleArrivals(sourceId);
            }
        },

        message(projectId) {
            const source = getProjectSource(projectId);
            if (source.isErr()) {
                log.warn({ err: source.error, projectId }, "the source of a project was not read at a message");
                return;
            }
            if (source.value === null) return;
            const sourceId = source.value.source.id;
            // A pass that waits or runs can set the mark after this read, and the trigger waits for it in the queue.
            if (source.value.state?.profilePending === true || tails.has(sourceId)) arm(sourceId, { byPerson: touched.delete(sourceId), refresh: false });
        },

        remove(sourceId) {
            cancelTrigger(sourceId);
            return serialize(sourceId, async () => {
                failed.delete(sourceId);
                await removeLeftovers(await ready, [sourceId]).catch((cause: unknown) =>
                    log.error({ err: cause, sourceId }, "the cleanup of a deleted source threw"),
                );
            });
        },

        publish,

        trash(sourceId, entry) {
            return trashEntry(opts.sourcesDir, sourceId, entry, publish);
        },

        progress(sourceId) {
            return running.get(sourceId) ?? null;
        },

        pending(sourceId) {
            return armed.has(sourceId) || tails.has(sourceId);
        },
    };
    return work;
}

/** The work of the sources of this server process. */
export const sourceWork: SourceWork = createSourceWork();

/** A tombstone whose staged entry did not move to the trash: a server that listened would mount a removed file. */
export type TombstoneRenameError = { type: "tombstone_rename_failed"; sourceId: string; entry: string } | { type: "store_failed"; cause: unknown };

/**
 * Before the server listens: move the staged entry of each tombstone that still has `files/{entry}` to `.trash/` of its
 * root (design decision 4, "The tombstones at the start"). A stop between the tombstone of a remove and its rename thus
 * leaves no removed file for the first turn. It reads only SQLite and the sources dir, thus it needs no runtime. It is
 * synchronous and takes no publish lock: it runs before the bind, when no route serves and no queue of a source runs,
 * thus `runServe` reaches its bind with no wait.
 */
export function trashTombstonesAtStart(sourcesDir: string = env.sourcesDir): Result<number, TombstoneRenameError> {
    let moved = 0;
    for (let after: { sourceId: string; removedAt: number; id: string } | null = null; ;) {
        const page = listTombstonesOfAllSources(after, PASS_PAGE_SIZE);
        if (page.isErr()) return err({ type: "store_failed", cause: page.error });
        for (const tombstone of page.value) {
            const root = join(sourcesDir, tombstone.sourceId);
            const from = join(root, "files", tombstone.entry);
            try {
                if (lstatSync(from, { throwIfNoEntry: false }) === undefined) continue;
                mkdirSync(join(root, ".trash"), { recursive: true });
                renameSync(from, join(root, ".trash", randomUUIDv7()));
                moved += 1;
            } catch {
                return err({ type: "tombstone_rename_failed", sourceId: tombstone.sourceId, entry: tombstone.entry });
            }
        }
        const last = page.value.at(-1);
        if (page.value.length < PASS_PAGE_SIZE || last === undefined) return ok(moved);
        after = { sourceId: last.sourceId, removedAt: last.removedAt, id: last.id };
    }
}
