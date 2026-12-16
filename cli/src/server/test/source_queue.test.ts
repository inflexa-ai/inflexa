import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceProfileTrigger } from "@inflexa-ai/harness";
import { errAsync, okAsync, ResultAsync } from "neverthrow";

import { attachSources, createProject, detachSource } from "../../db/primary_mutation.ts";
import { getSource, getSourceState } from "../../db/primary_query.ts";
import { asStr256 } from "../../lib/types.ts";
import { DEFAULT_CLONE_OPTS } from "../../modules/staging/clone.ts";
import { readProtectedFolders } from "../../modules/staging/rules.ts";
import { freshDb } from "../../test_support/db.ts";
import { memorySourceStore, type MemorySourceStore } from "../../test_support/source_store.ts";
import { createSourceWork, type SourceProfilePorts, type SourceWork, type SourceWorkOpts } from "../source_queue.ts";

// The queues of the sources over real folders, a real SQLite, the records in memory, and the profile ports of the
// harness as a recorder. The timers are a list that a test fires, thus no test waits for a debounce.

type Timer = { fn: () => void; ms: number; cancelled: boolean };

const created: string[] = [];
let sourcesDir = "";
let store: MemorySourceStore;
let timers: Timer[] = [];
let triggers: string[] = [];
let removedProfiles: string[] = [];
/** The count of ids of each call of the set removal of profiles. */
let profileCalls: number[] = [];
let removedFarms: string[] = [];
let gates: { sourceId: string; byPerson: boolean }[] = [];
let refusal: string | null = null;
let triggerOutcome: SourceProfileTrigger = "started";

function tmp(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    created.push(dir);
    return dir;
}

beforeEach(() => {
    freshDb();
    sourcesDir = join(tmp("inflexa-queue-"), "sources");
    store = memorySourceStore();
    timers = [];
    triggers = [];
    removedProfiles = [];
    profileCalls = [];
    removedFarms = [];
    gates = [];
    refusal = null;
    triggerOutcome = "started";
});

afterEach(() => {
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const profiles: SourceProfilePorts = {
    triggerSourceProfile: ({ sourceId }) => {
        triggers.push(sourceId);
        return okAsync(triggerOutcome);
    },
    removeSourceProfiles: ({ sourceIds }) => {
        profileCalls.push(sourceIds.length);
        for (const sourceId of sourceIds) {
            removedProfiles.push(sourceId);
            store.profiles.delete(sourceId);
        }
        return okAsync(undefined);
    },
    reconcileSourceProfiles: () => okAsync([]),
};

function optsWith(over: Partial<SourceWorkOpts> = {}): SourceWorkOpts {
    return {
        channel: "production",
        sourcesDir,
        clone: DEFAULT_CLONE_OPTS,
        protectedFolders: () => readProtectedFolders(),
        sandboxRefusal: (sourceId, byPerson) => {
            gates.push({ sourceId, byPerson });
            return Promise.resolve(refusal);
        },
        removeFarm: (sourceId) => {
            removedFarms.push(sourceId);
            return Promise.resolve();
        },
        schedule: (fn, ms) => {
            const timer: Timer = { fn, ms, cancelled: false };
            timers.push(timer);
            return () => {
                timer.cancelled = true;
            };
        },
        ...over,
    };
}

/** Fire each armed timer, and wait for the work that it queued. */
async function fireTimers(): Promise<void> {
    const due = timers.filter((timer) => !timer.cancelled);
    timers = [];
    for (const timer of due) timer.fn();
    await Promise.sleep(20);
}

async function started(opts: SourceWorkOpts = optsWith()): Promise<SourceWork> {
    const work = createSourceWork(opts);
    await work.start({ store, profiles });
    return work;
}

/** A folder source of a new project, with a file. Gives the id of the source and of the project. */
function folderSource(): { id: string; projectId: string; dir: string } {
    const dir = tmp("inflexa-queue-src-");
    writeFileSync(join(dir, "counts.csv"), "a");
    const project = createProject({ name: asStr256(`p-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap();
    const outcome = attachSources(project.id, [{ id: randomUUIDv7(), path: dir, isDir: true }])._unsafeUnwrap();
    const source = outcome.type === "attached" ? outcome.sources[0] : undefined;
    if (source === undefined) throw new Error("no attach");
    return { id: source.id, projectId: project.id, dir };
}

function pending(sourceId: string): boolean {
    return getSourceState(sourceId, "production")._unsafeUnwrap()?.state.profilePending ?? false;
}

describe("the profile trigger of a source", () => {
    test("a pass that marks the profile triggers it after the debounce, and the trigger clears the mark", async () => {
        const work = await started();
        const { id } = folderSource();

        (await work.pass(id, "attach"))._unsafeUnwrap();
        expect(triggers).toEqual([]);
        expect(timers.map((timer) => timer.ms)).toEqual([500]);

        expect(work.pending(id)).toBe(true);
        await fireTimers();

        expect(triggers).toEqual([id]);
        expect(pending(id)).toBe(false);
        expect(work.pending(id)).toBe(false);
    });

    test("a burst of passes gives one trigger", async () => {
        const work = await started();
        const { id, dir } = folderSource();

        (await work.pass(id, "attach"))._unsafeUnwrap();
        writeFileSync(join(dir, "more.csv"), "b");
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([id]);
    });

    test("scenario: an open with no change triggers nothing", async () => {
        const work = await started();
        const { id } = folderSource();
        (await work.pass(id, "attach"))._unsafeUnwrap();
        await fireTimers();
        store.profiles.set(id, "completed");
        triggers = [];

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([]);
    });

    test("scenario: a stop between the pass and the trigger starts the profile after the start sweep", async () => {
        const before = await started();
        const { id } = folderSource();
        (await before.pass(id, "attach"))._unsafeUnwrap();
        // The process stops here: its armed timer never fires.
        timers = [];

        await started();
        await fireTimers();

        expect(triggers).toEqual([id]);
        expect(pending(id)).toBe(false);
    });

    test("scenario: a stop during a pass keeps the mark, and the profile starts after the start sweep", async () => {
        const { id } = folderSource();
        // The write of the records fails after the mark, as a stop in the middle of a pass leaves it.
        const stopping: MemorySourceStore = { ...store, write: () => errAsync({ type: "mutation_failed", op: "sourceFiles.write", cause: new Error("stop") }) };
        const before = createSourceWork(optsWith());
        await before.start({ store: stopping, profiles });
        expect((await before.pass(id, "attach")).isErr()).toBe(true);
        expect(pending(id)).toBe(true);

        await started();
        await fireTimers();

        expect(triggers).toEqual([id]);
    });

    test("scenario: a refused source starts no profile, also after a start", async () => {
        const { id, dir } = folderSource();
        const folders = await readProtectedFolders();
        // The source is now the data root: the rules refuse it.
        const own = statSync(dir);
        const refusing = { ...folders, cliFolders: new Set([`${own.dev}:${own.ino}`]), cliFoldersAndAbove: new Set([`${own.dev}:${own.ino}`]) };
        const work = await started(optsWith({ protectedFolders: () => Promise.resolve(refusing) }));

        expect((await work.pass(id, "attach"))._unsafeUnwrap()).toEqual({ kind: "refused", rule: "protected_folder" });
        await fireTimers();
        await started();
        await fireTimers();

        expect(triggers).toEqual([]);
    });

    test("scenario: a refresh retries a failed profile, and a chat open does not", async () => {
        const work = await started();
        const { id } = folderSource();
        (await work.pass(id, "attach"))._unsafeUnwrap();
        await fireTimers();
        store.profiles.set(id, "failed");
        triggers = [];

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        expect(triggers).toEqual([]);

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        expect(triggers).toEqual([id]);
    });

    test("a trigger waits for the sandbox, and asks the gate again after 30 s", async () => {
        const work = await started();
        const { id } = folderSource();
        refusal = "The sandbox image is not installed.";

        (await work.pass(id, "attach"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(true);
        expect(timers.map((timer) => timer.ms)).toEqual([30_000]);

        refusal = null;
        await fireTimers();
        expect(triggers).toEqual([id]);
    });

    test("an attach or a refresh takes the recorded farm failure, and a chat open and a retry of the timer leave it for a person", async () => {
        const work = await started();
        const { id, dir } = folderSource();
        refusal = "The package farm of the profile could not be composed.";

        (await work.pass(id, "attach"))._unsafeUnwrap();
        await fireTimers();
        await fireTimers();
        writeFileSync(join(dir, "more.csv"), "b");
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(gates.map((gate) => gate.byPerson)).toEqual([true, false, false]);
    });

    test("a trigger that the harness refuses keeps the mark", async () => {
        const failing: SourceProfilePorts = {
            ...profiles,
            triggerSourceProfile: () => errAsync({ kind: "store_failed", cause: { type: "query_failed", op: "x", cause: new Error("down") } }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ store, profiles: failing });
        const { id } = folderSource();

        (await work.pass(id, "attach"))._unsafeUnwrap();
        await fireTimers();

        expect(pending(id)).toBe(true);
    });
});

describe("the passes of a chat open", () => {
    test("scenario: repeated chat opens queue one pass of a source, and a refresh queues its own", async () => {
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let first = true;
        let reached = (): void => {};
        const atPage = new Promise<void>((resolve) => {
            reached = resolve;
        });
        // The first pass holds at its first page read, thus each later pass of the source waits behind it.
        const held: MemorySourceStore = {
            ...store,
            page: (sourceId, after) => {
                if (!first) return store.page(sourceId, after);
                first = false;
                reached();
                return ResultAsync.fromSafePromise(gate).andThen(() => store.page(sourceId, after));
            },
        };
        const work = createSourceWork(optsWith());
        await work.start({ store: held, profiles });
        const { id } = folderSource();

        const attach = work.pass(id, "attach");
        await atPage;
        const opens = [work.pass(id, "chat_open"), work.pass(id, "chat_open"), work.pass(id, "chat_open")];
        release();
        (await attach)._unsafeUnwrap();
        for (const open of opens) (await open)._unsafeUnwrap();
        expect(store.pageReads).toBe(2);

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        expect(store.pageReads).toBe(3);
    });
});

describe("a throw in the work of a source", () => {
    test("a pass whose store throws gives an error, and the queue of the source runs its next pass", async () => {
        const throwing: MemorySourceStore = {
            ...store,
            write: () => {
                throw new Error("the pool is gone");
            },
        };
        const work = createSourceWork(optsWith());
        await work.start({ store: throwing, profiles });
        const { id } = folderSource();

        const failed = await work.pass(id, "attach");
        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "io_failed", op: "pass" });

        const next = await work.pass(id, "refresh");
        expect(next.isErr()).toBe(true);
    });

    test("a cleanup whose removal throws settles, and the next work of the source runs", async () => {
        const failing: SourceProfilePorts = {
            ...profiles,
            removeSourceProfiles: () => {
                throw new Error("the runtime stopped");
            },
        };
        const work = createSourceWork(optsWith());
        await work.start({ store, profiles: failing });
        const { id, projectId } = folderSource();
        detachSource(projectId, id)._unsafeUnwrap();

        await work.remove(id);

        expect((await work.pass(id, "attach"))._unsafeUnwrap()).toEqual({ kind: "gone" });
    });

    test("a trigger whose sandbox gate throws keeps the mark", async () => {
        const work = await started(
            optsWith({
                sandboxRefusal: () => {
                    throw new Error("the engine does not answer");
                },
            }),
        );
        const { id } = folderSource();

        (await work.pass(id, "attach"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(true);
    });
});

describe("the delete of a source", () => {
    test("scenario: the last detach deletes the source: its profile, its records, its farm, and its root go after its queued pass", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        store.profiles.set(id, "completed");
        const passed = work.pass(id, "attach");
        expect(detachSource(projectId, id)._unsafeUnwrap()).toEqual({ deletedSourceId: id });
        const removed = work.remove(id);

        (await passed)._unsafeUnwrap();
        await removed;

        expect(removedProfiles).toEqual([id]);
        expect(removedFarms).toEqual([id]);
        expect([...store.rows.keys()]).toEqual([]);
        expect(existsSync(join(sourcesDir, id))).toBe(false);
    });

    test("a failed removal of the profile keeps the records, the farm, and the root of the source", async () => {
        const refusing: SourceProfilePorts = {
            ...profiles,
            removeSourceProfiles: () =>
                errAsync({ kind: "store_failed", cause: { type: "query_failed", op: "sourceProfiles.remove", cause: new Error("down") } }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ store, profiles: refusing });
        const { id, projectId } = folderSource();
        (await work.pass(id, "attach"))._unsafeUnwrap();
        detachSource(projectId, id)._unsafeUnwrap();

        await work.remove(id);

        // The profile workflow can still run, and it reads the records and the root: a later removal does the rest.
        expect([...store.rows.keys()].length).toBeGreaterThan(0);
        expect(removedFarms).toEqual([]);
        expect(existsSync(join(sourcesDir, id))).toBe(true);
    });

    test("the cleanup cancels the armed trigger of the source", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        (await work.pass(id, "attach"))._unsafeUnwrap();
        detachSource(projectId, id)._unsafeUnwrap();

        await work.remove(id);
        await fireTimers();

        expect(triggers).toEqual([]);
    });
});

describe("the start sweep", () => {
    test("deletes each source row with no project, and removes its leftovers", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        (await work.pass(id, "attach"))._unsafeUnwrap();
        // A process that stopped after the commit of a detach and before its cleanup leaves the leftovers.
        detachSource(projectId, id)._unsafeUnwrap();

        await started();

        expect(getSource(id)._unsafeUnwrap()).toBeNull();
        expect(existsSync(join(sourcesDir, id))).toBe(false);
        expect([...store.rows.keys()]).toEqual([]);
    });

    test("a failed removal of the profiles keeps the records of the ids that SQLite does not hold, and the next sweep removes them", async () => {
        const stray = randomUUIDv7();
        store.profiles.set(stray, "completed");
        store.rows.set(`${stray}\0a.csv`, { path: "a.csv", versionTag: "1:1:1", sizeBytes: 1, sha256: null, stagedAt: null });
        const refusing: SourceProfilePorts = {
            ...profiles,
            removeSourceProfiles: () =>
                errAsync({ kind: "store_failed", cause: { type: "query_failed", op: "sourceProfiles.remove", cause: new Error("down") } }),
        };

        await createSourceWork(optsWith()).start({ store, profiles: refusing });
        expect([...store.rows.keys()]).toEqual([`${stray}\0a.csv`]);

        await started();
        expect([...store.rows.keys()]).toEqual([]);
        expect(removedProfiles).toEqual([stray]);
    });

    test("removes the profiles of the ids that SQLite does not hold in calls of at most 500 ids", async () => {
        const strays = Array.from({ length: 1001 }, () => randomUUIDv7());
        for (const stray of strays) store.profiles.set(stray, "completed");

        await started();

        expect(profileCalls).toEqual([500, 500, 1]);
        expect(removedProfiles.toSorted()).toEqual(strays.toSorted());
        expect([...store.profiles.keys()]).toEqual([]);
    });

    test("scenario: removes a root of the sources dir that names no source, with its profile, its records, and its farm", async () => {
        const stray = randomUUIDv7();
        mkdirSync(join(sourcesDir, stray, "files"), { recursive: true });
        writeFileSync(join(sourcesDir, stray, "files", "a.csv"), "a");
        store.rows.set(`${stray}\0a.csv`, { path: "a.csv", versionTag: "1:1:1", sizeBytes: 1, sha256: null, stagedAt: null });

        await started();

        expect(existsSync(join(sourcesDir, stray))).toBe(false);
        expect(removedProfiles).toContain(stray);
        expect(removedFarms).toEqual([stray]);
        expect([...store.rows.keys()]).toEqual([]);
    });

    test("removes the records of each root with no row in one call for the chunk", async () => {
        const strays = [randomUUIDv7(), randomUUIDv7()];
        for (const stray of strays) {
            mkdirSync(join(sourcesDir, stray), { recursive: true });
            store.rows.set(`${stray}\0a.csv`, { path: "a.csv", versionTag: "1:1:1", sizeBytes: 1, sha256: null, stagedAt: null });
        }
        const calls: string[][] = [];
        const counting: MemorySourceStore = {
            ...store,
            removeOfSources: (ids) => {
                calls.push([...ids]);
                return store.removeOfSources(ids);
            },
        };
        const work = createSourceWork(optsWith());

        await work.start({ store: counting, profiles });

        expect(calls.map((ids) => [...ids].sort())).toEqual([[...strays].sort()]);
        expect([...store.rows.keys()]).toEqual([]);
    });

    test("scenario: removes the records and the profile of a source id that SQLite does not hold, with no folder", async () => {
        const stray = randomUUIDv7();
        store.rows.set(`${stray}\0a.csv`, { path: "a.csv", versionTag: "1:1:1", sizeBytes: 1, sha256: null, stagedAt: null });
        store.profiles.set(stray, "completed");

        await started();

        expect([...store.rows.keys()]).toEqual([]);
        expect(removedProfiles).toEqual([stray]);
    });

    test("keeps a source row with no root folder, and its records", async () => {
        const { id } = folderSource();
        store.rows.set(`${id}\0a.csv`, { path: "a.csv", versionTag: "1:1:1", sizeBytes: 1, sha256: null, stagedAt: null });

        await started();

        expect(getSource(id)._unsafeUnwrap()).not.toBeNull();
        expect([...store.rows.keys()]).toEqual([`${id}\0a.csv`]);
    });

    test("does not follow a symbolic link in the sources dir", async () => {
        const outside = tmp("inflexa-queue-outside-");
        writeFileSync(join(outside, "keep.csv"), "k");
        mkdirSync(sourcesDir, { recursive: true });
        symlinkSync(outside, join(sourcesDir, randomUUIDv7()));

        await started();

        expect(existsSync(join(outside, "keep.csv"))).toBe(true);
    });

    test("scenario: a failed sweep logs its error, and the pass of an attach runs", async () => {
        const failing: MemorySourceStore = {
            ...store,
            storedIds: () => errAsync({ type: "query_failed", op: "sourceFiles.listStoredSourceIds", cause: new Error("down") }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ store: failing, profiles });
        const { id } = folderSource();

        const outcome = (await work.pass(id, "attach"))._unsafeUnwrap();

        expect(outcome.kind).toBe("passed");
    });

    test("a pass that a client asks for before the ready edge runs after the sweep", async () => {
        const work = createSourceWork(optsWith());
        const { id } = folderSource();
        const passed = work.pass(id, "attach");
        await Promise.sleep(20);
        expect(work.progress(id)).toEqual({ done: 0, total: null });
        expect(existsSync(join(sourcesDir, id))).toBe(false);

        await work.start({ store, profiles });

        expect((await passed)._unsafeUnwrap().kind).toBe("passed");
        expect(work.progress(id)).toBeNull();
    });
});
