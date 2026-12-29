import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { createHash } from "node:crypto";
import {
    appendFileSync,
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IndexRootFacts, IndexRootProfileTrigger } from "@inflexa-ai/harness";
import { Hono } from "hono";
import { err, errAsync, ok, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { addItems, createProject, deleteProject, markProfilePending, removeItem, writeStagedFiles } from "../../db/primary_mutation.ts";
import { getItemOverPath, getSource, getSourceState, listFileKeys, type HoldingItem } from "../../db/primary_query.ts";
import { asStr256 } from "../../lib/types.ts";
import type { ProjectId } from "../../types/project.ts";
import type { ListModelsError } from "../../modules/harness/model_listing.ts";
import { makeFileKeys } from "../../modules/project/file_keys.ts";
import { DEFAULT_LINK, type LinkCall } from "../../modules/staging/link.ts";
import type { SourceRecords } from "../../modules/staging/pass.ts";
import { readProtectedFolders, type ProtectedFolders } from "../../modules/staging/rules.ts";
import { freshDb } from "../../test_support/db.ts";
import { writeOldFile } from "../../test_support/old_file.ts";
import { memoryProfileRows, recordOf, recordsOf, watchedRecords, type MemoryProfileRows, type WatchedRecords } from "../../test_support/source_store.ts";
import { idleBoot } from "../../test_support/server.ts";
import { until } from "../../test_support/until.ts";
import type { PoolRuntime, ServerEnv } from "../http.ts";
import { DEFAULT_SOURCE_ROUTE_OPTS, sourceRoutes } from "../routes/sources.ts";
import {
    createSourceWork,
    modelConnectionWorks,
    trashTombstonesAtStart,
    type ModelConnectionOpts,
    type SourceProfilePorts,
    type SourceProfileRows,
    type SourceWork,
    type SourceWorkOpts,
} from "../source_queue.ts";

// The queues of the sources over real folders, a real SQLite, the rows of the profiles in memory, and the profile ports
// of the harness as a recorder. The timers are a list that a test fires, thus no test waits for a debounce.

type Timer = { fn: () => void; ms: number; cancelled: boolean };

const created: string[] = [];
let sourcesDir = "";
let records: WatchedRecords;
let rows: MemoryProfileRows;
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
let connected = true;
let triggerOutcome: IndexRootProfileTrigger = "started";

function tmp(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    created.push(dir);
    return dir;
}

beforeEach(() => {
    freshDb();
    sourcesDir = join(tmp("inflexa-queue-"), "sources");
    records = watchedRecords();
    rows = memoryProfileRows();
    timers = [];
    triggers = [];
    facts = [];
    factsOutcome = { kind: "updated", undescribed: 1 };
    removedProfiles = [];
    profileCalls = [];
    removedFarms = [];
    gates = [];
    refusal = null;
    connected = true;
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
            rows.states.delete(sourceId);
        }
        return okAsync(undefined);
    },
};

function optsWith(over: Partial<SourceWorkOpts> = {}): SourceWorkOpts {
    return {
        sourcesDir,
        records,
        link: DEFAULT_LINK,
        protectedFolders: () => readProtectedFolders(),
        sandboxRefusal: (sourceId, byPerson) => {
            gates.push({ sourceId, byPerson });
            return Promise.resolve(refusal);
        },
        modelConnectionWorks: () => Promise.resolve(connected),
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
    await work.start({ rows, profiles });
    return work;
}

/** The Local files source of a new project, with one folder item `trial` that holds a file. */
function folderSource(): { id: string; projectId: ProjectId; dir: string; itemId: string } {
    const dir = join(tmp("inflexa-queue-src-"), "trial");
    mkdirSync(dir);
    writeOldFile(join(dir, "counts.csv"), "a");
    const project = createProject({ name: asStr256(`p-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap();
    const outcome = addItems(project.id, [{ id: randomUUIDv7(), path: dir, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
    const item = outcome.items[0];
    if (outcome.sourceId === null || item === undefined) throw new Error("no add");
    return { id: outcome.sourceId, projectId: project.id, dir, itemId: item.id };
}

function pending(sourceId: string): boolean {
    return getSourceState(sourceId)._unsafeUnwrap()?.state.profilePending ?? false;
}

describe("a source whose staged folder is empty", () => {
    const emptied: SourceProfilePorts = {
        ...profiles,
        refreshIndexRootFacts: ({ indexRootId }) => {
            facts.push(indexRootId);
            return errAsync({ kind: "emptied" });
        },
    };

    test("scenario: a person removes the last item, and the profile goes with it", async () => {
        const work = createSourceWork(optsWith());
        await work.start({ rows, profiles });
        const { id, projectId, itemId } = folderSource();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        expect(removedProfiles).toEqual([]);
        const removing = createSourceWork(optsWith());
        await removing.start({ rows, profiles: emptied });
        removeItem(projectId, itemId, Date.now())._unsafeUnwrap();

        (await removing.pass(id, "remove"))._unsafeUnwrap();
        await Promise.sleep(20);

        expect(removedProfiles).toEqual([id]);
    });

    test("scenario: a person removes an item, and another item shows no file: the profile stays", async () => {
        const work = createSourceWork(optsWith());
        await work.start({ rows, profiles: emptied });
        const { id, projectId, dir, itemId } = folderSource();
        const other = join(tmp("inflexa-queue-src-"), "unmounted");
        mkdirSync(other);
        addItems(projectId, [{ id: randomUUIDv7(), path: other, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        removeItem(projectId, itemId, Date.now())._unsafeUnwrap();

        (await work.pass(id, "remove"))._unsafeUnwrap();
        await Promise.sleep(20);

        expect(existsSync(dir)).toBe(true);
        expect(facts).not.toEqual([]);
        expect(removedProfiles).toEqual([]);
    });

    test("scenario: the folder of an item shows no file, and the profile stays", async () => {
        const work = createSourceWork(optsWith());
        await work.start({ rows, profiles: emptied });
        const { id, dir } = folderSource();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        rmSync(join(dir, "counts.csv"));

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await Promise.sleep(20);

        expect(facts).not.toEqual([]);
        expect(removedProfiles).toEqual([]);
    });
});

describe("the profile trigger of a source", () => {
    test("scenario: an open starts the profile with no message, after the row and the facts", async () => {
        const order: string[] = [];
        const work = createSourceWork(optsWith());
        await work.start({
            rows: {
                ...rows,
                ensure: () => {
                    order.push("row");
                    return okAsync(undefined);
                },
            },
            profiles: {
                ...profiles,
                refreshIndexRootFacts: (params) => {
                    order.push("facts");
                    return profiles.refreshIndexRootFacts(params);
                },
                triggerIndexRootProfile: (params) => {
                    order.push("profile");
                    return profiles.triggerIndexRootProfile(params);
                },
            },
        });
        const { id } = folderSource();

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        expect(timers.map((timer) => timer.ms)).toEqual([500]);
        await fireTimers();

        expect(order).toEqual(["row", "facts", "profile"]);
        expect(triggers).toEqual([id]);
        expect(gates).toEqual([{ sourceId: id, byPerson: false }]);
        expect(pending(id)).toBe(false);
    });

    test("scenario: the open of an empty folder starts nothing", async () => {
        const work = await started();
        const { id, dir } = folderSource();
        rmSync(join(dir, "counts.csv"));

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(gates).toEqual([]);
        expect(triggers).toEqual([]);
    });

    test("scenario: a later change waits for the next message or the next open", async () => {
        const work = await started();
        const { id, projectId, dir } = folderSource();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        rows.states.set(id, "completed");
        triggers = [];

        const added = join(tmp("inflexa-queue-more-"), "more");
        mkdirSync(added);
        writeFileSync(join(added, "meta.csv"), "m");
        addItems(projectId, [{ id: randomUUIDv7(), path: added, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
        (await work.pass(id, "add"))._unsafeUnwrap();
        await fireTimers();
        expect(facts).toEqual([id, id]);
        expect(triggers).toEqual([]);

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        expect(triggers).toEqual([id]);

        writeFileSync(join(dir, "more.csv"), "b");
        (await work.pass(id, "remove"))._unsafeUnwrap();
        await fireTimers();
        expect(triggers).toEqual([id]);
        work.message(projectId);
        await fireTimers();
        expect(triggers).toEqual([id, id]);
    });

    test("scenario: with no model connection nothing starts, and the profile starts when the connection comes", async () => {
        const work = await started();
        const { id } = folderSource();
        connected = false;

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(true);
        expect(timers.map((timer) => timer.ms)).toEqual([30_000]);

        connected = true;
        await fireTimers();
        expect(triggers).toEqual([id]);
        expect(pending(id)).toBe(false);
    });

    test("a message during the wait for the connection starts the profile one time", async () => {
        const work = await started();
        const { id, projectId } = folderSource();
        connected = false;
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        connected = true;
        work.message(projectId);
        await fireTimers();
        await fireTimers();

        expect(triggers).toEqual([id]);
    });

    test("a slow check of the connection holds no pass of the source", async () => {
        let answer = (_works: boolean): void => {};
        const work = await started(
            optsWith({
                modelConnectionWorks: () =>
                    new Promise((resolve) => {
                        answer = resolve;
                    }),
            }),
        );
        const { id } = folderSource();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        // A pass that waits for the check never ends, because the test answers the check only after it.
        (await work.pass(id, "add"))._unsafeUnwrap();
        expect(work.pending(id)).toBe(true);
        answer(true);
        await until(() => triggers.length > 0);
        expect(triggers).toEqual([id]);
    });

    test("the delete of a source during the check of its connection starts no profile", async () => {
        let answer = (_works: boolean): void => {};
        const work = await started(
            optsWith({
                modelConnectionWorks: () =>
                    new Promise((resolve) => {
                        answer = resolve;
                    }),
            }),
        );
        const { id, projectId } = folderSource();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        deleteProject(projectId)._unsafeUnwrap();
        await work.remove(id);
        answer(false);
        await Promise.sleep(20);

        expect(timers).toEqual([]);
        expect(triggers).toEqual([]);
        expect(work.pending(id)).toBe(false);
    });

    test("a refresh that waited for the sandbox still runs the profile with no model connection", async () => {
        const work = await started();
        const { id } = folderSource();
        connected = false;
        refusal = "The sandbox image is not installed.";
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        expect(triggers).toEqual([]);

        refusal = null;
        await fireTimers();
        expect(triggers).toEqual([id]);
        expect(gates.map((gate) => gate.byPerson)).toEqual([true, false]);
    });

    test("an open that joins the newest of the queued passes starts the profile of what that pass finds", async () => {
        let release = (): void => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let holds = false;
        const protectedFolders = async (): Promise<ProtectedFolders> => {
            if (holds) await held;
            return readProtectedFolders();
        };
        const work = createSourceWork(optsWith({ protectedFolders }));
        const { id, projectId } = folderSource();
        await work.start({ rows, profiles });
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        rows.states.set(id, "completed");
        triggers = [];

        holds = true;
        const running = work.pass(id, "remove");
        const unchanged = work.pass(id, "remove");
        const newest = work.pass(id, "remove");
        const open = work.pass(id, "chat_open");
        release();
        (await running)._unsafeUnwrap();
        (await unchanged)._unsafeUnwrap();
        const added = join(tmp("inflexa-queue-more-"), "more");
        mkdirSync(added);
        writeFileSync(join(added, "meta.csv"), "m");
        addItems(projectId, [{ id: randomUUIDv7(), path: added, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
        (await newest)._unsafeUnwrap();
        (await open)._unsafeUnwrap();
        await fireTimers();

        expect(pending(id)).toBe(false);
        expect(triggers).toEqual([id]);
    });

    test("a refresh with no model connection runs the profile, whose failure names the cause", async () => {
        const work = await started();
        const { id } = folderSource();
        connected = false;

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([id]);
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

    test("a refresh that waits for a profile makes no row for a source that a person removed", async () => {
        const made: string[] = [];
        const work = createSourceWork(optsWith());
        const ensure = (sourceId: string) => {
            made.push(sourceId);
            return okAsync(undefined);
        };
        await work.start({ rows: { ...rows, ensure }, profiles });
        const { id, projectId } = folderSource();
        factsOutcome = { kind: "running" };
        (await work.pass(id, "add"))._unsafeUnwrap();
        await Promise.sleep(20);
        expect(made).toEqual([id]);

        deleteProject(projectId)._unsafeUnwrap();
        await work.remove(id);
        await fireTimers();

        expect(made).toEqual([id]);
        expect(facts).toEqual([id]);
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
        rows.states.set(id, "completed");
        triggers = [];

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([]);
    });

    test("scenario: Another name of the file changes only its change time: the items get the new version, and no profile starts", async () => {
        const work = await started();
        const { id, dir } = folderSource();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        rows.states.set(id, "completed");
        triggers = [];
        facts = [];
        linkSync(join(dir, "counts.csv"), join(tmp("inflexa-queue-other-"), "second-name.csv"));

        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(facts).toEqual([id]);
        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(false);
    });

    test("scenario: A server that stops before the refresh: the first pass after the start refreshes the facts one time", async () => {
        const before = await started();
        const { id } = folderSource();
        (await before.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        rows.states.set(id, "completed");
        facts = [];
        triggers = [];

        const after = await started();
        (await after.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        (await after.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();

        expect(facts).toEqual([id]);
        expect(triggers).toEqual([]);
        expect(pending(id)).toBe(false);
    });

    test("a refresh of the facts that failed runs again after the next pass", async () => {
        const work = createSourceWork(optsWith());
        let failures = 1;
        await work.start({
            rows,
            profiles: {
                ...profiles,
                refreshIndexRootFacts: (params) => {
                    facts.push(params.indexRootId);
                    return failures-- > 0 ? errAsync({ kind: "scan_failed", cause: new Error("no listing") }) : okAsync(factsOutcome);
                },
            },
        });
        const { id } = folderSource();
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        rows.states.set(id, "completed");

        for (let i = 0; i < 2; i++) {
            (await work.pass(id, "chat_open"))._unsafeUnwrap();
            await fireTimers();
        }

        expect(facts).toEqual([id, id]);
    });

    test("scenario: a stop between the pass and the trigger waits for the next message or open", async () => {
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
        const stopping: SourceRecords = { ...records, write: () => err({ type: "mutation_failed", op: "writeStagedFiles", cause: new Error("stop") }) };
        const before = createSourceWork(optsWith({ records: stopping }));
        await before.start({ rows, profiles });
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
        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();
        rows.states.set(id, "failed");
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
        await work.start({ rows, profiles: failing });
        const { id } = folderSource();

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        await fireTimers();

        expect(pending(id)).toBe(true);
    });
});

describe("the model connection of a profile that no person asked for", () => {
    const request = (status: number | null) => ({ method: "GET" as const, path: "/v1/models", status });
    const served: ModelConnectionOpts = {
        mode: () => "direct",
        listModels: () => Promise.resolve(ok([{ id: "m", efforts: [], releasedAt: null }])),
        credentialVerdict: () => Promise.resolve(ok({ kind: "unknown" })),
    };
    const failing = (error: ListModelsError): Pick<ModelConnectionOpts, "listModels"> => ({ listModels: () => Promise.resolve(err(error)) });
    const refused = (status: number | null) => failing({ type: "unreachable", detail: "x", request: request(status) });
    const proxy = { mode: () => "cliproxy" as const };

    test.each<[string, Partial<ModelConnectionOpts>, boolean]>([
        ["a direct endpoint that lists its models", {}, true],
        ["a direct endpoint that refuses the key", refused(401), false],
        ["a direct endpoint that does not answer", refused(null), false],
        ["a direct endpoint with no key", failing({ type: "key_missing" }), false],
        ["a direct endpoint with no listing route", refused(404), true],
        ["a direct endpoint that lists nothing", failing({ type: "no_models", request: request(200) }), true],
        ["the proxy with a live login", proxy, true],
        ["the proxy with a dead login that still lists models", { ...proxy, credentialVerdict: () => Promise.resolve(ok({ kind: "login_dead" })) }, false],
        [
            "the proxy whose account waits for its limit",
            { ...proxy, credentialVerdict: () => Promise.resolve(ok({ kind: "rate_limited", retryAt: new Date(0) })) },
            false,
        ],
        ["the proxy with no login", { ...proxy, ...failing({ type: "no_models", request: request(200) }) }, false],
        ["the proxy whose credential state does not read", { ...proxy, credentialVerdict: () => Promise.resolve(err({ type: "no_key" })) }, true],
    ])("%s", async (_name, over, works) => {
        expect(await modelConnectionWorks({ ...served, ...over })).toBe(works);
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

describe("the first read of a source that the project page lists", () => {
    /** The list request that `fetch` of the page sends. The app sets the credential after it proves the request. */
    const PAGE: ListRequest = { credential: "cookie", method: "GET", destination: "empty", mode: "cors", query: "" };
    type ListRequest = { credential: "bearer" | "cookie"; method: "GET" | "HEAD"; destination: string; mode: string; query: string };

    /** List the sources of the project through the real route and the queue `work`, and give the state of the first source. */
    async function list(work: SourceWork, projectId: string, over: Partial<ListRequest> = {}): Promise<unknown> {
        const { credential, method, destination, mode, query } = { ...PAGE, ...over };
        const app = new Hono<ServerEnv<PoolRuntime>>();
        app.use("*", async (c, next) => {
            c.set("credential", credential);
            await next();
        });
        app.route("/api/v1/projects/:projectId/sources", sourceRoutes(idleBoot<PoolRuntime>(), { ...DEFAULT_SOURCE_ROUTE_OPTS, work }));
        const response = await app.request(`/api/v1/projects/${projectId}/sources${query}`, {
            method,
            headers: { "Sec-Fetch-Dest": destination, "Sec-Fetch-Mode": mode },
        });
        expect(response.status).toBe(200);
        return method === "HEAD" ? null : listedStates.parse(await response.json()).sources[0]?.state;
    }
    const listedStates = z.object({ sources: z.array(z.object({ state: z.looseObject({ kind: z.string() }) })) });

    /** Options whose pass of each source fails while `denied` holds, with the count of the passes that started. */
    function failingOpts(): { opts: SourceWorkOpts; tries: () => number; allow: () => void } {
        let tries = 0;
        let denied = true;
        const protectedFolders = (): Promise<ProtectedFolders> => {
            tries += 1;
            return denied ? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })) : readProtectedFolders();
        };
        return { opts: optsWith({ protectedFolders }), tries: () => tries, allow: () => (denied = false) };
    }

    test("scenario: The first view of a source after an update", async () => {
        const work = await started();
        const { id, projectId } = folderSource();

        expect(await list(work, projectId)).toEqual({ kind: "staging", done: 0, total: null });
        await list(work, projectId);
        await until(() => work.progress(id) === null, 4_000);
        await fireTimers();

        expect(await list(work, projectId)).toEqual({ kind: "ready" });
        expect(work.pending(id)).toBe(false);
        expect(filesOf(id)).toBe(1);
        expect(facts).toEqual([id]);
        expect(triggers).toEqual([]);
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        await fireTimers();
        expect(triggers).toEqual([id]);
    });

    test.each<[string, Partial<ListRequest>]>([
        ["a command with the bearer token", { credential: "bearer" }],
        ["an image of the page", { destination: "image" }],
        ["a prefetch of the browser", { mode: "no-cors" }],
        ["a HEAD request", { method: "HEAD" }],
        ["a page of the list with no source", { query: "?page=1" }],
    ])("scenario: %s starts no read", async (_name, over) => {
        const work = await started();
        const { id, projectId } = folderSource();

        await list(work, projectId, over);

        expect(work.pending(id)).toBe(false);
        expect(work.progress(id)).toBeNull();
    });

    test("scenario: Lists of many projects hold one first read", async () => {
        const work = createSourceWork(optsWith());
        const sources = Array.from({ length: 5 }, () => folderSource());

        // A pass that a stop of the server cut left its mark and no report.
        markProfilePending(sources[1]?.id ?? "")._unsafeUnwrap();

        for (const { projectId } of sources) expect(await list(work, projectId)).toMatchObject({ kind: "staging" });
        expect(sources.map(({ id }) => work.pending(id))).toEqual([true, false, false, false, false]);

        await work.start({ rows, profiles });
        for (const { id, projectId } of sources) {
            await list(work, projectId);
            await until(() => work.progress(id) === null, 4_000);
            expect(filesOf(id)).toBe(1);
        }
    });

    test("scenario: A first read that fails", async () => {
        const { opts, tries, allow } = failingOpts();
        const work = await started(opts);
        const { id, projectId } = folderSource();

        await list(work, projectId);
        await until(() => work.progress(id) === null, 4_000);
        expect(tries()).toBe(1);
        await list(work, projectId);
        expect(work.pending(id)).toBe(false);
        expect(tries()).toBe(1);

        allow();
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        expect(filesOf(id)).toBe(1);
    });

    test("a pass of an add that fails is not tried again by the next lists", async () => {
        const { opts, tries } = failingOpts();
        const work = await started(opts);
        const { id, projectId } = folderSource();

        const added = work.pass(id, "add");
        await list(work, projectId);
        expect((await added)._unsafeUnwrapErr()).toMatchObject({ type: "io_failed", op: "pass", cause: { code: "EACCES" } });
        await list(work, projectId);

        expect(work.pending(id)).toBe(false);
        expect(tries()).toBe(1);
    });

    test("scenario: a chat open before the runtime is ready takes the first read that waits, and starts the profile", async () => {
        let passesOfDisk = 0;
        const work = createSourceWork(
            optsWith({
                protectedFolders: () => {
                    passesOfDisk += 1;
                    return readProtectedFolders();
                },
            }),
        );
        const { id, projectId } = folderSource();
        await list(work, projectId);
        await Promise.sleep(20);

        const open = work.pass(id, "chat_open");
        await work.start({ rows, profiles });
        (await open)._unsafeUnwrap();
        await until(() => work.progress(id) === null, 4_000);
        await fireTimers();

        expect(passesOfDisk).toBe(1);
        expect(triggers).toEqual([id]);
    });
});

describe("a download that arrives", () => {
    test("scenario: a download during a long pass is staged at once, and the pass does not remove it", async () => {
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let reached = (): void => {};
        const atLink = new Promise<void>((resolve) => {
            reached = resolve;
        });
        // The first link of the pass waits after the pass listed the folder, thus the listing is older than the download.
        let first = true;
        const link: LinkCall = async (from, to) => {
            if (first) {
                first = false;
                reached();
                await gate;
            }
            return DEFAULT_LINK(from, to);
        };
        const work = createSourceWork(optsWith({ link }));
        await work.start({ rows, profiles });
        const { id, projectId, dir } = folderSource();

        const passed = work.pass(id, "chat_open");
        await atLink;
        mkdirSync(join(dir, "downloads"));
        writeFileSync(join(dir, "downloads", "z.csv"), "gene");
        const outcome = await work.arrive(id, itemOver(projectId, dir), [{ below: "downloads/z.csv", sizeBytes: 4, sha256: sha256("gene") }]);

        expect(outcome._unsafeUnwrap()).toMatchObject([{ kind: "staged", rel: "trial/downloads/z.csv" }]);
        const staged = join(sourcesDir, id, "files", "trial", "downloads", "z.csv");
        expect(readFileSync(staged, "utf8")).toBe("gene");
        release();
        const report = (await passed)._unsafeUnwrap();

        expect(report).toMatchObject({ kind: "passed", report: { counts: { removed: 0 } } });
        expect(readFileSync(staged, "utf8")).toBe("gene");
        expect(recordOf(id, "trial/downloads/z.csv")?.sha256).toBe(sha256("gene"));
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
        // The arrival queues a pass that no caller awaits. The pass ends with the refresh of the facts.
        await until(() => facts.length > 0, 4_000);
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
        await work.start({ rows, profiles: arriving });
        (await work.pass(id, "chat_open"))._unsafeUnwrap();
        // A pass marks a source whose profile is absent, thus the profile must be there.
        rows.states.set(id, "completed");
        work.message(projectId);
        await fireTimers();
        while (work.pending(id)) await Promise.sleep(1);

        expect(recordOf(id, "trial/a.csv")).toBeDefined();
        expect(pending(id)).toBe(true);
    });

    test("an open that takes the queued pass of a download starts the profile", async () => {
        const work = createSourceWork(optsWith());
        const { id, projectId, dir } = folderSource();
        writeFileSync(join(dir, "a.csv"), "gene");
        // The first pass holds the queue, thus the pass of the download waits when the open comes.
        const first = work.pass(id, "add");
        const arrived = work.arrive(id, itemOver(projectId, dir), [{ below: "a.csv", sizeBytes: 4, sha256: sha256("gene") }]);
        await work.start({ rows, profiles });
        (await arrived)._unsafeUnwrap();
        const opened = work.pass(id, "chat_open");
        (await first)._unsafeUnwrap();
        (await opened)._unsafeUnwrap();
        await fireTimers();

        expect(triggers).toEqual([id]);
    });

    test("the counts of the source hold the file with no other chat open", async () => {
        const work = await started();
        const { id, projectId, dir } = folderSource();
        (await work.pass(id, "add"))._unsafeUnwrap();
        const before = filesOf(id);
        writeFileSync(join(dir, "a.csv"), "gene");

        (await work.arrive(id, itemOver(projectId, dir), [{ below: "a.csv", sizeBytes: 4, sha256: sha256("gene") }]))._unsafeUnwrap();
        while (work.pending(id)) await Promise.sleep(1);

        expect(filesOf(id)).toBe(before + 1);
    });
});

describe("the keys of the files with a region", () => {
    const pathOfKey = (id: string): string[] =>
        listFileKeys({ kind: "index_root", id })
            ._unsafeUnwrap()
            .filter((row) => row.goneAt === null)
            .map((row) => row.path);

    /** A source after its first pass, with a region on its file. */
    async function drawn(work: SourceWork): Promise<{ id: string; dir: string }> {
        const { id, dir } = folderSource();
        (await work.pass(id, "remove"))._unsafeUnwrap();
        (await makeFileKeys({ kind: "index_root", id }, ["trial/counts.csv"]))._unsafeUnwrap();
        return { id, dir };
    }

    test("a pass after a stop of the server brings the key to the renamed file, before the refresh of the facts (scenario: A stop after a pass)", async () => {
        const { id, dir } = await drawn(await started());
        renameSync(join(dir, "counts.csv"), join(dir, "moved.csv"));
        const seen: string[][] = [];
        const work = createSourceWork(optsWith());
        await work.start({
            rows,
            profiles: {
                ...profiles,
                refreshIndexRootFacts: (params) => {
                    seen.push(pathOfKey(id));
                    return profiles.refreshIndexRootFacts(params);
                },
            },
        });
        (await work.pass(id, "remove"))._unsafeUnwrap();
        await until(() => seen.length > 0);
        expect(seen[0]).toEqual(["trial/moved.csv"]);
    });

    test("a clock that goes back hides no renamed file", async () => {
        const work = await started();
        const { id, dir } = await drawn(work);
        (await work.pass(id, "remove"))._unsafeUnwrap();
        renameSync(join(dir, "counts.csv"), join(dir, "moved.csv"));
        // The content differs too, thus only the look at the new record finds the file.
        appendFileSync(join(dir, "moved.csv"), "more");
        const clock = spyOn(Date, "now").mockImplementation(() => 1_000);
        try {
            (await work.pass(id, "remove"))._unsafeUnwrap();
        } finally {
            clock.mockRestore();
        }
        expect(pathOfKey(id)).toEqual(["trial/moved.csv"]);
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
        const atStart = new Promise<void>((resolve) => {
            reached = resolve;
        });
        // The first pass holds before its walk, thus each later pass of the source waits behind it.
        const protectedFolders = async (): Promise<ProtectedFolders> => {
            if (first) {
                first = false;
                reached();
                await gate;
            }
            return readProtectedFolders();
        };
        const work = createSourceWork(optsWith({ protectedFolders }));
        await work.start({ rows, profiles });
        const { id } = folderSource();

        const added = work.pass(id, "add");
        await atStart;
        const opens = [work.pass(id, "chat_open"), work.pass(id, "chat_open"), work.pass(id, "chat_open")];
        release();
        (await added)._unsafeUnwrap();
        for (const open of opens) (await open)._unsafeUnwrap();
        expect(records.pageReads).toBe(2);

        (await work.pass(id, "refresh"))._unsafeUnwrap();
        expect(records.pageReads).toBe(3);
    });
});

describe("a throw in the work of a source", () => {
    test("a pass whose store throws gives an error, and the queue of the source runs its next pass", async () => {
        const throwing: SourceRecords = {
            ...records,
            write: () => {
                throw new Error("the disk is full");
            },
        };
        const work = createSourceWork(optsWith({ records: throwing }));
        await work.start({ rows, profiles });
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
        await work.start({ rows, profiles: failing });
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
        rows.states.set(id, "completed");
        const passed = work.pass(id, "add");
        expect(deleteProject(projectId)._unsafeUnwrap()).toEqual({ deleted: 1, deletedSourceIds: [id] });
        const removed = work.remove(id);

        (await passed)._unsafeUnwrap();
        await removed;

        expect(removedProfiles).toEqual([id]);
        expect(removedFarms).toEqual([id]);
        expect(recordsOf(id)).toEqual([]);
        expect(existsSync(join(sourcesDir, id))).toBe(false);
    });

    test("a failed removal of the profile keeps the farm and the root of the source", async () => {
        const refusing: SourceProfilePorts = {
            ...profiles,
            removeIndexRootProfiles: () =>
                errAsync({ kind: "store_failed", cause: { type: "query_failed", op: "sourceProfiles.remove", cause: new Error("down") } }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ rows, profiles: refusing });
        const { id, projectId } = folderSource();
        (await work.pass(id, "add"))._unsafeUnwrap();
        deleteProject(projectId)._unsafeUnwrap();

        await work.remove(id);

        // The profile workflow can still run, and it reads the root: a later removal does the rest.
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
    test("the next sweep removes a profile that SQLite does not hold and whose removal failed", async () => {
        const stray = randomUUIDv7();
        rows.states.set(stray, "completed");
        const refusing: SourceProfilePorts = {
            ...profiles,
            removeIndexRootProfiles: () =>
                errAsync({ kind: "store_failed", cause: { type: "query_failed", op: "sourceProfiles.remove", cause: new Error("down") } }),
        };

        await createSourceWork(optsWith()).start({ rows, profiles: refusing });
        expect([...rows.states.keys()]).toEqual([stray]);

        await started();
        expect(removedProfiles).toEqual([stray]);
    });

    test("removes the profiles of the ids that SQLite does not hold in calls of at most 500 ids", async () => {
        const strays = Array.from({ length: 1001 }, () => randomUUIDv7());
        for (const stray of strays) rows.states.set(stray, "completed");

        await started();

        expect(profileCalls).toEqual([500, 500, 1]);
        expect(removedProfiles.toSorted()).toEqual(strays.toSorted());
        expect([...rows.states.keys()]).toEqual([]);
    });

    test("scenario: removes a root of the sources dir that names no source, with its profile and its farm", async () => {
        const stray = randomUUIDv7();
        mkdirSync(join(sourcesDir, stray, "files"), { recursive: true });
        writeFileSync(join(sourcesDir, stray, "files", "a.csv"), "a");

        await started();

        expect(existsSync(join(sourcesDir, stray))).toBe(false);
        expect(removedProfiles).toContain(stray);
        expect(removedFarms).toEqual([stray]);
    });

    test("keeps a source row with no root folder, and its records", async () => {
        const { id } = folderSource();
        writeStagedFiles(id, [{ path: "a.csv", versionTag: "1:1:1", sizeBytes: 1, sha256: sha256("a"), identity: null }])._unsafeUnwrap();

        await started();

        expect(getSource(id)._unsafeUnwrap()).not.toBeNull();
        expect(recordsOf(id).map((record) => record.path)).toEqual(["a.csv"]);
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
        const failing: SourceProfileRows = {
            ...rows,
            ids: () => errAsync({ type: "query_failed", op: "indexRootProfiles.listIds", cause: new Error("down") }),
        };
        const work = createSourceWork(optsWith());
        await work.start({ rows: failing, profiles });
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

        await work.start({ rows, profiles });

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
        expect(recordsOf(id)).toEqual([]);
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
