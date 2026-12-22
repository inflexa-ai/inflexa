import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { readdir, lstat, rm } from "node:fs/promises";
import { randomUUIDv7 } from "bun";
import { join } from "node:path";

import { makeLocalAuth, INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS, type CoreRuntime } from "@inflexa-ai/harness";
import type { DbError as HarnessDbError } from "@inflexa-ai/harness/lib/db-result.js";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import {
    deleteIndexRootFilesOfIndexRoot,
    deleteIndexRootFilesOfIndexRoots,
    listStoredIndexRootIds,
    STORED_INDEX_ROOT_ID_PAGE_MAX,
} from "@inflexa-ai/harness/state/index-root-files.js";
import { err, ok, type Result, type ResultAsync } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";

import type { PassCause } from "../api/sources.ts";
import { clearProfilePending } from "../db/primary_mutation.ts";
import { getProjectSource, getSourceState, listSourceIds, listTombstonesOfAllSources, PASS_PAGE_SIZE, type WalkItem } from "../db/primary_query.ts";
import { env } from "../lib/env.ts";
import { getLogger } from "../lib/log.ts";
import { runAfter } from "../lib/timer.ts";
import { farmIdOf } from "../modules/harness/runtime.ts";
import { removeAnalysisFarm } from "../modules/libs/composition.ts";
import { DEFAULT_LINK, type LinkCall } from "../modules/staging/link.ts";
import {
    arrivedDirOf,
    runPass,
    sourceRecordsOf,
    stageArrived,
    trashEntry,
    type ArrivedFile,
    type ArrivedOutcome,
    type PassError,
    type PassOutcome,
    type PassProgress,
    type PublishLock,
    type SourceRecords,
} from "../modules/staging/pass.ts";
import { readProtectedFolders, type ProtectedFolders } from "../modules/staging/rules.ts";
import { BACKGROUND_SANDBOX_GATE_OPTS, DEFAULT_SANDBOX_GATE_OPTS, sandboxRefusal } from "./sandbox_gate.ts";

// The work of the sources in the server (project-sources, "One queue for each source, and passes only on an act of
// the person"): each pass, each refresh of the facts, each profile trigger, and each cleanup of one source runs in one queue for that source,
// thus one writer changes its root and its records. At most 2 passes run at one time on the machine. The queues
// start at the ready edge of the runtime, after the start sweep, because a pass needs the Postgres of the server.

/** The records of the staged files in Postgres: the reads and writes of a pass, and the deletes of a cleanup and of the sweep. */
export type SourceStore = SourceRecords & {
    /** Delete each record of a source. */
    readonly removeAll: (sourceId: string) => ResultAsync<number, HarnessDbError>;
    /** The ids of the sources that the records or the profiles hold, after `after`, at most `limit`. */
    readonly storedIds: (after: string | null, limit: number) => ResultAsync<string[], HarnessDbError>;
    /** Delete the records of the sources, in chunks of ids. */
    readonly removeOfSources: (sourceIds: readonly string[]) => ResultAsync<number, HarnessDbError>;
};

/** The {@link SourceStore} of the accessors of the harness over the pool of the runtime. */
export function sourceStoreOf(pool: Querier): SourceStore {
    return {
        ...sourceRecordsOf(pool),
        removeAll: (sourceId) => deleteIndexRootFilesOfIndexRoot(pool, sourceId),
        storedIds: (after, limit) => listStoredIndexRootIds(pool, after, limit),
        removeOfSources: (sourceIds) => deleteIndexRootFilesOfIndexRoots(pool, sourceIds),
    };
}

/** The profile of a source in the harness (contract H2). */
export type SourceProfilePorts = Pick<
    CoreRuntime,
    "refreshIndexRootFacts" | "triggerIndexRootProfile" | "removeIndexRootProfiles" | "reconcileIndexRootProfiles"
>;

/** What the queues get at the ready edge of the runtime. */
export type SourceWorkHandle = { readonly store: SourceStore; readonly profiles: SourceProfilePorts };

/** What the work of the sources reads and starts beyond SQLite. Tests replace each one. */
export type SourceWorkOpts = {
    readonly sourcesDir: string;
    readonly link: LinkCall;
    readonly protectedFolders: () => Promise<ProtectedFolders>;
    /** Why the sandbox of the profile of a source cannot start now, or `null`. `byPerson`: an add, a remove, or a refresh started it. */
    readonly sandboxRefusal: (sourceId: string, byPerson: boolean) => Promise<string | null>;
    /** Remove the package farm of a source. */
    readonly removeFarm: (sourceId: string) => Promise<void>;
    /** Arm a one-shot timer, and give its cancel. */
    readonly schedule: (fn: () => void, ms: number) => () => void;
};

/** The farm of the profile of a source. */
function sourceFarmId(sourceId: string): string {
    return farmIdOf({ resourceType: "index_root", resourceId: sourceId });
}

/** The production {@link SourceWorkOpts}. */
export const DEFAULT_SOURCE_WORK_OPTS: SourceWorkOpts = {
    sourcesDir: env.sourcesDir,
    link: DEFAULT_LINK,
    protectedFolders: () => readProtectedFolders(),
    sandboxRefusal: (sourceId, byPerson) => sandboxRefusal(sourceFarmId(sourceId), byPerson ? DEFAULT_SANDBOX_GATE_OPTS : BACKGROUND_SANDBOX_GATE_OPTS),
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
     * start in each case. It triggers no profile: a pending mark waits for the next message of a person. The promise
     * settles when the queues started.
     */
    start(handle: SourceWorkHandle): Promise<void>;
    /** Queue a pass of the source after each queued work of it. The promise settles when the pass ran. */
    pass(sourceId: string, cause: PassCause): Promise<Result<PassOutcome, PassError>>;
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

/** How long a pending profile waits before it asks the sandbox gate again. No event tells the server that a download ended. */
const SANDBOX_RETRY_MS = 30_000;

/** How long the facts of a source wait while its profile runs. No event tells the server that the profile ended. */
const FACTS_RETRY_MS = 30_000;

/** How many passes run at one time on the machine. */
const PASS_WIDTH = 2;

/** How many ids of the sources dir the sweep looks up in one statement. */
const SWEEP_CHUNK = 500;

/** The name of the root of a source: a UUIDv7. Each other entry of the sources dir is not a root, for example the probe of a clone. */
const sourceRootName = z.uuid({ version: "v7" });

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
    const armed = new Map<string, { cancel: () => void; byPerson: boolean }>();
    // The sources that an add or a remove of a person changed after the last message. The next message takes a recorded farm failure for them.
    const touched = new Set<string>();
    // The sources with a queued refresh of the facts that has not started: it reads the files as they are at its start.
    const factsQueued = new Set<string>();
    // The record paths of the downloads that arrived while a pass of the source runs, and the count of the stages that run.
    const arrivals = new Map<string, { readonly paths: Set<string>; staging: number }>();
    // The sources whose profile trigger runs, and whether a stage of arrived files ended during it.
    const triggering = new Map<string, { staged: boolean }>();
    const passing = new Set<string>();
    // The newest pass of each source that waits in its queue and has not started.
    const waiting = new Map<string, Promise<Result<PassOutcome, PassError>>>();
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

    /** Arm the trigger of a pending profile. A person keeps the take of a recorded farm failure across the burst. */
    function arm(sourceId: string, byPerson: boolean, delayMs = TRIGGER_DEBOUNCE_MS): void {
        const person = byPerson || armed.get(sourceId)?.byPerson === true;
        cancelTrigger(sourceId);
        const cancel = opts.schedule(() => {
            armed.delete(sourceId);
            void serialize(sourceId, () =>
                fire(sourceId, person).catch((cause: unknown) =>
                    log.error({ err: cause, sourceId }, "the profile trigger of a source threw, and its mark stays"),
                ),
            );
        }, delayMs);
        armed.set(sourceId, { cancel, byPerson: person });
    }

    /** Queue a refresh of the facts of the source: no model and no sandbox. */
    function refreshFacts(sourceId: string): void {
        if (factsQueued.has(sourceId)) return;
        factsQueued.add(sourceId);
        void serialize(sourceId, async () => {
            factsQueued.delete(sourceId);
            const { profiles } = await ready;
            const facts = await profiles.refreshIndexRootFacts({ identity: { user: "local", org: "local" }, auth: makeLocalAuth(), indexRootId: sourceId });
            if (facts.isErr()) log.warn({ refusal: facts.error, sourceId }, "the facts of a source were not refreshed");
            else if (facts.value.kind === "running") opts.schedule(() => refreshFacts(sourceId), FACTS_RETRY_MS);
        }).catch((cause: unknown) => log.error({ err: cause, sourceId }, "the refresh of the facts of a source threw"));
    }

    /** Forget the arrived paths when no pass can remove them and no stage adds to them. */
    function settleArrivals(sourceId: string): void {
        if (!passing.has(sourceId) && arrivals.get(sourceId)?.staging === 0) arrivals.delete(sourceId);
    }

    /**
     * Trigger the profile of a pending source, and clear the mark when the harness started, requested, or completed
     * it. A stop before the clear keeps the mark for the next message.
     */
    async function fire(sourceId: string, byPerson: boolean): Promise<void> {
        const handle = await ready;
        const state = getSourceState(sourceId);
        if (state.isErr()) {
            log.warn({ err: state.error, sourceId }, "the state of a pending source was not read");
            return;
        }
        if (state.value?.state.profilePending !== true) return;
        const refusal = await opts.sandboxRefusal(sourceId, byPerson);
        if (refusal !== null) {
            log.info({ sourceId, refusal }, "the profile of a source waits for the sandbox");
            arm(sourceId, false, SANDBOX_RETRY_MS);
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
     * records and the root, thus the caller keeps them, and the next start sweep removes them.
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
     * Remove the profile, the records, the farm, and the root of each source whose row is gone. The root goes last. The
     * profiles and the records of more sources go in one call for each chunk of ids, and the records of one source by
     * their key. A source whose profile removal failed keeps its records, its farm, and its root.
     */
    async function removeLeftovers(handle: SourceWorkHandle, sourceIds: readonly string[]): Promise<void> {
        for (const sourceId of sourceIds) cancelTrigger(sourceId);
        const gone = await removeProfiles(handle, sourceIds);
        if (gone.length === 0) return;
        const [only] = gone;
        const records = gone.length === 1 && only !== undefined ? await handle.store.removeAll(only) : await handle.store.removeOfSources(gone);
        if (records.isErr()) log.warn({ err: records.error, count: gone.length }, "the records of deleted sources were not removed");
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
     * row goes with its profile, its records, and its farm, and each id of Postgres that SQLite does not hold loses its
     * profile and its records. A source row always has its project (the foreign key cascades), thus no row is an orphan.
     */
    async function sweep(handle: SourceWorkHandle): Promise<void> {
        const reconciled = await handle.profiles.reconcileIndexRootProfiles();
        if (reconciled.isErr()) log.warn({ err: reconciled.error }, "the orphan reconcile of the source profiles failed");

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
            const page = await handle.store.storedIds(after, STORED_INDEX_ROOT_ID_PAGE_MAX);
            if (page.isErr()) {
                log.warn({ err: page.error }, "the source ids of the records were not read");
                return;
            }
            const held = listSourceIds(page.value);
            if (held.isErr()) {
                log.warn({ err: held.error }, "the source ids of the records were not looked up");
                return;
            }
            const unheld = page.value.filter((sourceId) => !held.value.has(sourceId));
            const gone = await removeProfiles(handle, unheld);
            if (gone.length > 0) {
                const deleted = await handle.store.removeOfSources(gone);
                if (deleted.isErr()) log.warn({ err: deleted.error }, "the records of the sources with no row were not removed");
            }
            if (page.value.length < STORED_INDEX_ROOT_ID_PAGE_MAX) return;
            after = page.value.at(-1) ?? null;
        }
    }

    const work: SourceWork = {
        async start(handle) {
            await sweep(handle).catch((cause: unknown) => log.error({ err: cause }, "the start sweep of the sources failed"));
            markReady(handle);
        },

        pass(sourceId, cause) {
            // A chat open takes a pass of the source that has not started: that pass reads the source as it is when
            // it starts. Thus repeated chat opens queue at most one pass of a source behind the one that runs.
            const queued = waiting.get(sourceId);
            if (cause === "chat_open" && queued !== undefined) return queued;
            const progress: PassProgress = { done: 0, total: null };
            running.set(sourceId, progress);
            const pass = serialize(sourceId, async () => {
                // `serialize` starts this work in a later microtask (`tail.then`), thus `pass` is assigned and in
                // `waiting` when it runs. A call of `work` in the same tick would read `pass` before its assignment.
                if (waiting.get(sourceId) === pass) waiting.delete(sourceId);
                const handle = await ready;
                const passOpts = {
                    sourcesDir: opts.sourcesDir,
                    records: handle.store,
                    link: opts.link,
                    protectedFolders: opts.protectedFolders,
                    publish,
                    arrived: (rel: string) => arrivals.get(sourceId)?.paths.has(rel) === true,
                };
                // A throw of a file system call or of a store becomes the error of the pass: a route drops the promise,
                // and an unhandled rejection ends the server.
                const outcome = await passes.add(async () => {
                    passing.add(sourceId);
                    try {
                        // A server that stopped during a stage left its temp files.
                        if (!arrivals.has(sourceId)) await rm(arrivedDirOf(opts.sourcesDir, sourceId), { recursive: true, force: true });
                        return await runPass(sourceId, cause, passOpts, progress);
                    } catch (thrown) {
                        return err<PassOutcome, PassError>({ type: "io_failed", op: "pass", cause: thrown });
                    } finally {
                        passing.delete(sourceId);
                        settleArrivals(sourceId);
                    }
                });
                if (outcome.isErr()) log.warn({ err: outcome.error, sourceId }, "a pass of a source failed");
                else if (outcome.value.kind === "gone") cancelTrigger(sourceId);
                else if (outcome.value.pending) {
                    refreshFacts(sourceId);
                    if (cause === "refresh") arm(sourceId, true);
                    else if (cause !== "chat_open") touched.add(sourceId);
                }
                return outcome;
            }).finally(() => {
                if (running.get(sourceId) === progress) running.delete(sourceId);
            });
            waiting.set(sourceId, pass);
            return pass;
        },

        async arrive(sourceId, item, files) {
            const current = arrivals.get(sourceId) ?? { paths: new Set<string>(), staging: 0 };
            arrivals.set(sourceId, current);
            current.staging += 1;
            for (const file of files) current.paths.add(`${item.entry}/${file.below}`);
            try {
                const { store } = await ready;
                const staged = await stageArrived(sourceId, item, files, { sourcesDir: opts.sourcesDir, link: opts.link, publish, records: store });
                // The pass counts the new files in the state of the source, and it refreshes the facts. As a pass of a chat open, it starts no model.
                if (staged.isOk() && staged.value.some((outcome) => outcome.kind === "staged")) void work.pass(sourceId, "chat_open");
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
            if (source.value.state?.profilePending === true || tails.has(sourceId)) arm(sourceId, touched.delete(sourceId));
        },

        remove(sourceId) {
            cancelTrigger(sourceId);
            return serialize(sourceId, async () =>
                removeLeftovers(await ready, [sourceId]).catch((cause: unknown) =>
                    log.error({ err: cause, sourceId }, "the cleanup of a deleted source threw"),
                ),
            );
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
