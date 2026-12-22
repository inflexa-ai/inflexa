import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IndexRootFacts, IndexRootProfileTrigger } from "@inflexa-ai/harness";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { addItems, createProject, deleteProject, removeItem } from "../../db/primary_mutation.ts";
import { getItemOverPath, getSource, getSourceState, type HoldingItem } from "../../db/primary_query.ts";
import { asStr256 } from "../../lib/types.ts";
import type { ProjectId } from "../../types/project.ts";
import { DEFAULT_LINK } from "../../modules/staging/link.ts";
import { readProtectedFolders } from "../../modules/staging/rules.ts";
import { freshDb } from "../../test_support/db.ts";
import { memorySourceStore, type MemorySourceStore } from "../../test_support/source_store.ts";
import { createSourceWork, trashTombstonesAtStart, type SourceProfilePorts, type SourceWork, type SourceWorkOpts } from "../source_queue.ts";

// The queues of the sources over real folders, a real SQLite, the records in memory, and the profile ports of the
// harness as a recorder. The timers are a list that a test fires, thus no test waits for a debounce.

type Timer = { fn: () => void; ms: number; cancelled: boolean };

const created: string[] = [];
let sourcesDir = "";
let store: MemorySourceStore;
let timers: Timer[] = [];
let triggers: string[] = [];
/** The sources whose facts the server refreshed. */
let facts: string[] = [];
let factsOutcome: IndexRootFacts = { kind: "updated", undescribed: 1 };
let removedProfiles: string[] = [];
/** The count of ids of each call of the set removal of profiles. */
let profileCalls: number[] = [];
let removedFarms: string[] = [];
let gates: { sourceId: string; byPerson: boolean }[] = [];
let refusal: string | null = null;
let triggerOutcome: IndexRootProfileTrigger = "started";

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
    facts = [];
    factsOutcome = { kind: "updated", undescribed: 1 };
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
    refreshIndexRootFacts: ({ indexRootId }) => {
        facts.push(indexRootId);
        return okAsync(factsOutcome);
    },
    triggerIndexRootProfile: ({ indexRootId }) => {
        triggers.push(indexRootId);
        return okAsync(triggerOutcome);
    },
    removeIndexRootProfiles: ({ indexRootIds }) => {
        profileCalls.push(indexRootIds.length);
        for (const sourceId of indexRootIds) {
            removedProfiles.push(sourceId);
            store.profiles.delete(sourceId);
        }
        return okAsync(undefined);
    },
    reconcileIndexRootProfiles: () => okAsync([]),
};

function optsWith(over: Partial<SourceWorkOpts> = {}): SourceWorkOpts {
    return {
        sourcesDir,
        link: DEFAULT_LINK,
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

/** The Local files source of a new project, with one folder item `trial` that holds a file. */
function folderSource(): { id: string; projectId: ProjectId; dir: string; itemId: string } {
    const dir = join(tmp("inflexa-queue-src-"), "trial");
    mkdirSync(dir);
    writeFileSync(join(dir, "counts.csv"), "a");
    const project = createProject({ name: asStr256(`p-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap();
    const outcome = addItems(project.id, [{ id: randomUUIDv7(), path: dir, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
    const item = outcome.items[0];
    if (outcome.sourceId === null || item === undefined) throw new Error("no add");
    return { id: outcome.sourceId, projectId: project.id, dir, itemId: item.id };
}

function pending(sourceId: string): boolean {
    return getSourceState(sourceId)._unsafeUnwrap()?.state.profilePending ?? false;
}

describe("the profile trigger of a source", () => {
    test("scenario: an open starts no model, and refreshes the facts", async () => {
        const work = await started();
        const { id } = folderSource();

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(facts).toEqual([id]);
        expect(triggers).toEqual([]);
        expect(gates).toEqual([]);
        expect(pending(id)).toBe(true);
    });

    test("scenario: the first message starts the profile after the debounce, and the trigger clears the mark", async () => {
        const work = await started();
        const { id, projectId } = folderSource();

        (await work.pass(id, "add"))._unsafeUnwrap();
        expect(timers).toEqual([]);
        work.message(projectId);
        expect(triggers).toEqual([]);
        expect(timers.map((timer) => timer.ms)).toEqual([500]);

        expect(work.pending(id)).toBe(true);
        await fireTimers();

        expect(triggers).toEqual([id]);
        expect(pending(id)).toBe(false);
        expect(work.pending(id)).toBe(false);
    });

    test("scenario: a message during a pass starts the profile after that pass", async () => {
        const work = await started();
        const { id, projectId } = folderSource();

        const passed = work.pass(id, "chat_open");
        work.message(projectId);
        await fireTimers();
        (await passed)._unsafeUnwrap();
        await Promise.sleep(20);

        expect(triggers).toEqual([id]);
        expect(pending(id)).toBe(false);
    });

    test("a message with no pending profile, and a message of a project with no source, start nothing", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        triggers = [];

        work.message(projectId);
        work.message("no-such-project");

        expect(timers.filter((timer) => !timer.cancelled)).toEqual([]);
        expect(triggers).toEqual([]);
    });

    test("the facts wait while the profile runs, and refresh again after 30 s", async () => {
        const work = await started();
        const { id } = folderSource();
        factsOutcome = { kind: "running" };
        (await work.pass(id, "add"))._unsafeUnwrap();
        await Promise.sleep(20);
        expect(timers.map((timer) => timer.ms)).toEqual([30_000]);

        factsOutcome = { kind: "updated", undescribed: 0 };
        await fireTimers();

        expect(facts).toEqual([id, id]);
        expect(timers).toEqual([]);
    });

    test("a burst of passes gives one trigger", async () => {
        const work = await started();
        const { id, dir } = folderSource();

        (await work.pass(id, "add"))._unsafeUnwrap();
        writeFileSync(join(dir, "more.csv"), "b");
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([id]);
    });

    test("scenario: an open with no change triggers nothing", async () => {
        const work = await started();
        const { id } = folderSource();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        store.profiles.set(id, "completed");
        triggers = [];

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([]);
    });

    test("scenario: a stop between the pass and the trigger waits for the next message", async () => {
        const before = await started();
        const { id, projectId } = folderSource();
        (await before.pass(id, "add"))._unsafeUnwrap();
        before.message(projectId);
        // The process stops here: its armed timer never fires.
        timers = [];

        const after = await started();
        await fireTimers();
        expect(triggers).toEqual([]);

        after.message(projectId);
        await fireTimers();
        expect(triggers).toEqual([id]);
        expect(pending(id)).toBe(false);
    });

    test("scenario: a stop during a pass keeps the mark for the next message", async () => {
        const { id, projectId } = folderSource();
        // The write of the records fails after the mark, as a stop in the middle of a pass leaves it.
        const stopping: MemorySourceStore = { ...store, write: () => errAsync({ type: "mutation_failed", op: "sourceFiles.write", cause: new Error("stop") }) };
        const before = createSourceWork(optsWith());
        await before.start({ store: stopping, profiles });
        expect((await before.pass(id, "add")).isErr()).toBe(true);
        expect(pending(id)).toBe(true);

        const after = await started();
        await fireTimers();
        expect(triggers).toEqual([]);

        after.message(projectId);
        await fireTimers();
        expect(triggers).toEqual([id]);
    });

    test("scenario: a refresh retries a failed profile, and a chat open does not", async () => {
        const work = await started();
        const { id } = folderSource();
        (await work.pass(id, "add"))._unsafeUnwrap();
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

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(true);
        expect(timers.map((timer) => timer.ms)).toEqual([30_000]);

        refusal = null;
        await fireTimers();
        expect(triggers).toEqual([id]);
    });

    test("a refresh, and the first message after an add, take the recorded farm failure; a later message and a retry of the timer leave it", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        refusal = "The package farm of the profile could not be composed.";

        (await work.pass(id, "add"))._unsafeUnwrap();
        work.message(projectId);
        await fireTimers();
        await fireTimers();
        work.message(projectId);
        await fireTimers();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(gates.map((gate) => gate.byPerson)).toEqual([true, false, false, true]);
    });

    test("a trigger that the harness refuses keeps the mark", async () => {
        const failing: SourceProfilePorts = {
            ...profiles,
            triggerIndexRootProfile: () => errAsync({ kind: "store_failed", cause: { type: "query_failed", op: "x", cause: new Error("down") } }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ store, profiles: failing });
        const { id } = folderSource();

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(pending(id)).toBe(true);
    });
});

/** The live item of the source, as the download port reads it. */
function itemOver(projectId: ProjectId, dir: string): HoldingItem {
    const item = getItemOverPath(projectId, dir)._unsafeUnwrap();
    if (item === null) throw new Error("no item");
    return item;
}

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

/** The number of files in the report of the last pass of the source. */
function filesOf(sourceId: string): number {
    const report = JSON.parseWith(getSourceState(sourceId)._unsafeUnwrap()?.reportJson ?? "null", z.object({ counts: z.object({ files: z.number() }) }));
    if (report === null) throw new Error("no report");
    return report.counts.files;
}

describe("a download that arrives", () => {
    test("scenario: a download during a long pass is staged at once, and the pass does not remove it", async () => {
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let reached = (): void => {};
        const atPage = new Promise<void>((resolve) => {
            reached = resolve;
        });
        // The record read of the pass waits after the pass listed the folder, thus the listing is older than the download.
        const held: MemorySourceStore = {
            ...store,
            page: (sourceId, after) => {
                reached();
                return ResultAsync.fromSafePromise(gate).andThen(() => store.page(sourceId, after));
            },
        };
        const work = createSourceWork(optsWith());
        await work.start({ store: held, profiles });
        const { id, projectId, dir } = folderSource();

        const passed = work.pass(id, "chat_open");
        await atPage;
        mkdirSync(join(dir, "downloads"));
        writeFileSync(join(dir, "downloads", "z.csv"), "gene");
        const outcome = await work.arrive(id, itemOver(projectId, dir), [{ below: "downloads/z.csv", sizeBytes: 4, sha256: sha256("gene") }]);

        expect(outcome._unsafeUnwrap()).toEqual([{ kind: "staged", rel: "trial/downloads/z.csv" }]);
        const staged = join(sourcesDir, id, "files", "trial", "downloads", "z.csv");
        expect(readFileSync(staged, "utf8")).toBe("gene");
        release();
        const report = (await passed)._unsafeUnwrap();

        expect(report).toMatchObject({ kind: "passed", report: { counts: { removed: 0 } } });
        expect(readFileSync(staged, "utf8")).toBe("gene");
        expect(store.rows.get(`${id}\0trial/downloads/z.csv`)?.sha256).toBe(sha256("gene"));
        expect(existsSync(join(sourcesDir, id, ".arrived"))).toBe(true);

        // No pass and no stage runs now, thus a pass removes the file when the person deletes it.
        rmSync(join(dir, "downloads", "z.csv"));
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        expect(existsSync(staged)).toBe(false);
        expect(existsSync(join(sourcesDir, id, ".arrived"))).toBe(false);
    });

    test("it marks the profile, refreshes the facts, and starts no model", async () => {
        const work = await started();
        const { id, projectId, dir } = folderSource();
        writeFileSync(join(dir, "a.csv"), "gene");

        (await work.arrive(id, itemOver(projectId, dir), [{ below: "a.csv", sizeBytes: 4, sha256: sha256("gene") }]))._unsafeUnwrap();
        await fireTimers();

        expect(facts).toEqual([id]);
        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(true);
    });

    test("a file that arrives during the trigger of the profile keeps the mark for the next message", async () => {
        let work: SourceWork | null = null;
        const { id, projectId, dir } = folderSource();
        const arriving: SourceProfilePorts = {
            ...profiles,
            // The profile read the files before the download came.
            triggerIndexRootProfile: ({ indexRootId }) => {
                writeFileSync(join(dir, "a.csv"), "gene");
                const arrived = work?.arrive(indexRootId, itemOver(projectId, dir), [{ below: "a.csv", sizeBytes: 4, sha256: sha256("gene") }]);
                return ResultAsync.fromSafePromise(Promise.resolve(arrived)).map(() => "started" as const);
            },
        };
        work = createSourceWork(optsWith());
        await work.start({ store, profiles: arriving });
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        // A pass marks a source whose profile is absent, thus the profile must be there.
        store.profiles.set(id, "completed");
        work.message(projectId);
        await fireTimers();
        while (work.pending(id)) await Promise.sleep(1);

        expect(store.rows.has(`${id}\0trial/a.csv`)).toBe(true);
        expect(pending(id)).toBe(true);
    });

    test("the counts of the source hold the file with no other chat open", async () => {
        const work = await started();
        const { id, projectId, dir } = folderSource();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        const before = filesOf(id);
        writeFileSync(join(dir, "a.csv"), "gene");

        (await work.arrive(id, itemOver(projectId, dir), [{ below: "a.csv", sizeBytes: 4, sha256: sha256("gene") }]))._unsafeUnwrap();
        while (work.pending(id)) await Promise.sleep(1);

        expect(filesOf(id)).toBe(before + 1);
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

        const added = work.pass(id, "add");
        await atPage;
        const opens = [work.pass(id, "chat_open"), work.pass(id, "chat_open"), work.pass(id, "chat_open")];
        release();
        (await added)._unsafeUnwrap();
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

        const failed = await work.pass(id, "add");
        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "io_failed", op: "pass" });

        const next = await work.pass(id, "refresh");
        expect(next.isErr()).toBe(true);
    });

    test("a cleanup whose removal throws settles, and the next work of the source runs", async () => {
        const failing: SourceProfilePorts = {
            ...profiles,
            removeIndexRootProfiles: () => {
                throw new Error("the runtime stopped");
            },
        };
        const work = createSourceWork(optsWith());
        await work.start({ store, profiles: failing });
        const { id, projectId } = folderSource();
        deleteProject(projectId)._unsafeUnwrap();

        await work.remove(id);

        expect((await work.pass(id, "add"))._unsafeUnwrap()).toEqual({ kind: "gone" });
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

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(true);
    });
});

describe("the delete of a source", () => {
    test("scenario: The delete of an empty project deletes its source: its profile, its records, its farm, and its root go after its queued pass", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        store.profiles.set(id, "completed");
        const passed = work.pass(id, "add");
        expect(deleteProject(projectId)._unsafeUnwrap()).toEqual({ deleted: 1, deletedSourceIds: [id] });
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
            removeIndexRootProfiles: () =>
                errAsync({ kind: "store_failed", cause: { type: "query_failed", op: "sourceProfiles.remove", cause: new Error("down") } }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ store, profiles: refusing });
        const { id, projectId } = folderSource();
        (await work.pass(id, "add"))._unsafeUnwrap();
        deleteProject(projectId)._unsafeUnwrap();

        await work.remove(id);

        // The profile workflow can still run, and it reads the records and the root: a later removal does the rest.
        expect([...store.rows.keys()].length).toBeGreaterThan(0);
        expect(removedFarms).toEqual([]);
        expect(existsSync(join(sourcesDir, id))).toBe(true);
    });

    test("the cleanup cancels the armed trigger of the source", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        deleteProject(projectId)._unsafeUnwrap();

        await work.remove(id);
        await fireTimers();

        expect(triggers).toEqual([]);
    });
});

describe("the start sweep", () => {
    test("a failed removal of the profiles keeps the records of the ids that SQLite does not hold, and the next sweep removes them", async () => {
        const stray = randomUUIDv7();
        store.profiles.set(stray, "completed");
        store.rows.set(`${stray}\0a.csv`, { path: "a.csv", versionTag: "1:1:1", sizeBytes: 1, sha256: null, stagedAt: null });
        const refusing: SourceProfilePorts = {
            ...profiles,
            removeIndexRootProfiles: () =>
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

    test("scenario: a failed sweep logs its error, and the pass of an add runs", async () => {
        const failing: MemorySourceStore = {
            ...store,
            storedIds: () => errAsync({ type: "query_failed", op: "sourceFiles.listStoredSourceIds", cause: new Error("down") }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ store: failing, profiles });
        const { id } = folderSource();

        const outcome = (await work.pass(id, "add"))._unsafeUnwrap();

        expect(outcome.kind).toBe("passed");
    });

    test("a pass that a client asks for before the ready edge runs after the sweep", async () => {
        const work = createSourceWork(optsWith());
        const { id } = folderSource();
        const passed = work.pass(id, "add");
        await Promise.sleep(20);
        expect(work.progress(id)).toEqual({ done: 0, total: null });
        expect(existsSync(join(sourcesDir, id))).toBe(false);

        await work.start({ store, profiles });

        expect((await passed)._unsafeUnwrap().kind).toBe("passed");
        expect(work.progress(id)).toBeNull();
    });
});

describe("the tombstones at the start", () => {
    test("each staged entry of a tombstone moves to the trash before the server listens, and the next pass deletes the tombstone", async () => {
        const work = await started();
        const { id, projectId, itemId } = folderSource();
        (await work.pass(id, "add"))._unsafeUnwrap();
        // A stop between the tombstone of a remove and its rename leaves the staged entry.
        removeItem(projectId, itemId, Date.now())._unsafeUnwrap();
        expect(existsSync(join(sourcesDir, id, "files", "trial", "counts.csv"))).toBe(true);

        expect(trashTombstonesAtStart(sourcesDir)._unsafeUnwrap()).toBe(1);

        expect(existsSync(join(sourcesDir, id, "files", "trial"))).toBe(false);
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        expect([...store.rows.keys()]).toEqual([]);
        expect(existsSync(join(sourcesDir, id, ".trash"))).toBe(false);
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a rename that fails stops the start with the entry", async () => {
        const work = await started();
        const { id, projectId, itemId } = folderSource();
        (await work.pass(id, "add"))._unsafeUnwrap();
        removeItem(projectId, itemId, Date.now())._unsafeUnwrap();
        // A root that the server cannot write: the rename of the entry fails.
        chmodSync(join(sourcesDir, id), 0o500);
        try {
            expect(trashTombstonesAtStart(sourcesDir)._unsafeUnwrapErr()).toEqual({
                type: "tombstone_rename_failed",
                sourceId: id,
                entry: "trial",
            });
        } finally {
            chmodSync(join(sourcesDir, id), 0o700);
        }
    });
});

describe("the publish lock", () => {
    test("the work of one source under the lock runs one at a time, in the order of the calls", async () => {
        const work = createSourceWork(optsWith());
        const order: string[] = [];
        let release = (): void => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });

        const first = work.publish("s1", async () => {
            order.push("first start");
            await held;
            order.push("first end");
        });
        const second = work.publish("s1", () => {
            order.push("second");
            return Promise.resolve();
        });
        const other = work.publish("s2", () => {
            order.push("other source");
            return Promise.resolve();
        });
        await other;
        release();
        await Promise.all([first, second]);

        expect(order).toEqual(["first start", "other source", "first end", "second"]);
    });
});
