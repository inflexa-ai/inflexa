import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { err, ok } from "neverthrow";
import { z } from "zod";

import { STORE_FLUSH_FLAG } from "../../../lib/child_flags.ts";
import { env } from "../../../lib/env.ts";
import { unknownRecordSchema } from "../../../lib/json_record.ts";
import * as lockModule from "../../../lib/lock.ts";
import { instanceLockPath, PACKAGE_STORE_RECLAIM_LOCK_KEY, processIdentity } from "../../../lib/lock.ts";
import { db } from "../../../db/primary.ts";
import type { DbError } from "../../../db/errors.ts";
import { getStoreFlight, listPendingStoreAdds } from "../../../db/primary_query.ts";
import {
    claimPendingStoreAdds,
    claimStoreFlight,
    deleteStoreFlight,
    promoteStoreFlightBatch,
    settleStoreFlightFailure,
    subscribeStoreFlight,
    insertAnchor,
} from "../../../db/primary_mutation.ts";
import { FARM_PARITY_FIXTURE } from "../../../test_support/fixtures.ts";
import { errnoCode } from "../../../lib/fs.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../../test_support/db.ts";
import { arrayContaining, stringContaining } from "../../../test_support/matchers.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { NEWEST_VERSION, recordVersion } from "../../../test_support/schema_version.ts";
import type { CaptureResult } from "../../../lib/container.ts";
import {
    acquireReportSchema,
    classifyPoolMiss,
    commitStagedNodes,
    describeRecordedFlightFailure,
    describeStoreFlightSpec,
    enqueueStoreAdd,
    flushPendingStoreAdds,
    packageQuery,
    readStoreFlights,
    storeFlightKey,
} from "../store_flight.ts";
import { createPendingFlushGate, DEFAULT_PENDING_FLUSH_OPTS, flushAndPrint } from "../store.ts";
import type { LoadCheckRunner, ProvisionerRunner } from "../provisioner.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { until } from "../../../test_support/until.ts";
import { withoutPrefix } from "../../../lib/text.ts";

const graphNodesSchema = z.object({ nodes: z.record(z.string(), z.json()) });
const graphSchema = z.object({
    nodes: z.record(z.string(), z.object({ edges: z.array(z.string()) })),
    by_name: z.object({ python: z.record(z.string(), z.array(z.string())), r: z.record(z.string(), z.array(z.string())) }),
});
type StagedNodes = Parameters<typeof commitStagedNodes>[1];

// The flush is the two-phase flight over the pending set: one provisioner
// `acquire` run for the whole batch, the load check inside the sandbox image,
// and the commit of the staged nodes under the metadata lock. Every container
// seam is injected, so nothing here starts an engine.

/**
 * The shared package-identity fixture, read by a path that climbs to the
 * repository root — the Python twin of the provisioner reads the same file the
 * same way. `both_hit_report` is the exact outcome the provisioner emits for an
 * unqualified `igraph` that both ecosystems hold, thus this suite and the
 * provisioner suite cannot drift on the wire shape.
 */
const IDENTITY_FIXTURE = parsedJson(
    readFileSync(join(import.meta.dir, "..", "..", "..", "..", "..", "harness", "src", "sandbox", "__fixtures__", "package-identity.json"), "utf8"),
    z.object({ both_hit_report: z.object({ spec: z.string(), outcome: z.string(), candidates: z.array(z.string()) }) }),
);

const created: string[] = [];

function tempStore(): string {
    const root = mkdtempSync(join(tmpdir(), "inflexa-flight-"));
    created.push(root);
    cpSync(FARM_PARITY_FIXTURE, root, { recursive: true });
    mkdirSync(join(root, ".inflexa-download"), { recursive: true });
    return root;
}

/** The report path a fake runner writes: the host half of the `--report /mnt/libs/<name>` argument. */
function reportPathOf(storeRoot: string, args: readonly string[]): string {
    const at = args.indexOf("--report");
    const containerPath = args[at + 1] ?? "";
    return join(storeRoot, withoutPrefix(containerPath, "/mnt/libs/"));
}

/** A runner that acquires one fake distribution: it writes the pool directory, the markers, and the report. */
function acquiringRunner(outcomesBySpec: Record<string, Record<string, unknown>>, nodes: Record<string, unknown>): ProvisionerRunner {
    return (invocation, onLine) =>
        Promise.try(() => {
            onLine("[provision] fake acquire");
            for (const dir of Object.keys(nodes)) {
                const home = join(invocation.storeRoot, "store", dir);
                mkdirSync(join(home, dir.split("-")[0] ?? "pkg"), { recursive: true });
                writeFileSync(join(home, ".inflexa-pin"), "x==1\n");
                writeFileSync(join(home, ".inflexa-hash"), `${"a".repeat(64)}\n`);
            }
            const report = {
                schema: 1,
                arch: "arm64",
                outcomes: Object.entries(outcomesBySpec).map(([spec, outcome]) => ({ spec, ...outcome })),
                nodes,
            };
            writeFileSync(reportPathOf(invocation.storeRoot, invocation.args), `${JSON.stringify(report, null, 2)}\n`);
            return ok<CaptureResult>({ code: 0, stdout: "", stderr: "" });
        });
}

/** A load check with a fixed verdict per staged directory. */
function loadCheck(failing: readonly string[]): LoadCheckRunner {
    return (params) =>
        Promise.try(() => {
            const raw = parsedJson(readFileSync(join(params.storeRoot, params.reportName), "utf8"), graphNodesSchema);
            const results = Object.keys(raw.nodes).map((dir) => ({ package: dir, track: "python", ok: !failing.includes(dir) }));
            return ok<CaptureResult>({ code: results.every((r) => r.ok) ? 0 : 1, stdout: JSON.stringify({ results }), stderr: "" });
        });
}

beforeEach(() => {
    assertTestSandbox(env.locksDir);
    // The pending set and the flight rows persist in the sandboxed database;
    // every test starts empty. A `failed` row is durable by design, thus the
    // sweep alone does not clear it.
    claimPendingStoreAdds().unwrapOr([]);
    for (const flight of readStoreFlights()) deleteStoreFlight(flight.row.id).unwrapOr(0);
});

afterEach(() => {
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
    rmSync(instanceLockPath(PACKAGE_STORE_RECLAIM_LOCK_KEY), { force: true });
    claimPendingStoreAdds().unwrapOr([]);
    for (const flight of readStoreFlights()) {
        deleteStoreFlight(flight.row.id).unwrapOr(0);
        rmSync(instanceLockPath(flight.row.id), { force: true });
    }
});

describe("the dead-holder sweep", () => {
    test("deletes a flight that ran, and does not put its approval back", () => {
        const dead = Bun.spawnSync(["true"]);
        const key = "python::alpha::";
        claimStoreFlight({ id: key, ecosystem: "python", spelling: "alpha", specifier: "", holderPid: dead.pid })._unsafeUnwrap();
        subscribeStoreFlight({ flightId: key, analysisId: null })._unsafeUnwrap();
        promoteStoreFlightBatch({ ids: [key], holderPid: dead.pid, cap: 1 })._unsafeUnwrap();

        expect(readStoreFlights()).toEqual([]);

        expect(listPendingStoreAdds()._unsafeUnwrap()).toEqual([]);
    });

    test("keeps a row that a second process claimed again between the list and the delete", () => {
        const dead = Bun.spawnSync(["true"]);
        const key = "any::alpha::";
        claimStoreFlight({ id: key, ecosystem: null, spelling: "alpha", specifier: "", holderPid: dead.pid })._unsafeUnwrap();
        // The liveness probe runs between the list and the delete of the sweep. A second process that
        // sweeps the same dead row and claims the key again in that window is the race under test.
        const realIsPidAlive = lockModule.isPidAlive;
        const probe = spyOn(lockModule, "isPidAlive").mockImplementation((pid) => {
            if (pid === dead.pid) {
                deleteStoreFlight(key).unwrapOr(0);
                claimStoreFlight({ id: key, ecosystem: null, spelling: "alpha", specifier: "", holderPid: process.pid })._unsafeUnwrap();
            }
            return realIsPidAlive(pid);
        });
        try {
            readStoreFlights();
        } finally {
            probe.mockRestore();
        }

        expect(getStoreFlight(key)._unsafeUnwrap()?.holderPid).toBe(process.pid);
    });
});

describe("the pending set", () => {
    test("an enqueue lands once per query, and two spellings of one fold are two queries", () => {
        enqueueStoreAdd({ query: { spelling: "Scanpy" }, analysisId: null })._unsafeUnwrap();
        enqueueStoreAdd({ query: { spelling: "SCAN_PY" }, analysisId: null })._unsafeUnwrap();
        // The same query again is the same row: the dedupe compares the
        // spelling, the specifier, and the track.
        enqueueStoreAdd({ query: { spelling: "Scanpy" }, analysisId: null })._unsafeUnwrap();

        const pending = listPendingStoreAdds()._unsafeUnwrap();
        // A query is what a person asked, thus a caller who wrote `SCAN_PY` did
        // not ask for `Scanpy`, and the two rows stay two rows.
        expect(pending.map((entry) => entry.spelling).sort()).toEqual(["SCAN_PY", "Scanpy"]);
        expect(pending[0]?.spelling).toBe("Scanpy");
        expect(pending[0]?.ecosystem).toBeNull();
    });

    test("a version and an ecosystem key separate entries", () => {
        enqueueStoreAdd({ query: { spelling: "igraph", track: "python" }, analysisId: null })._unsafeUnwrap();
        enqueueStoreAdd({ query: { spelling: "igraph", track: "r" }, analysisId: null })._unsafeUnwrap();
        enqueueStoreAdd({ query: { spelling: "igraph", track: "python", version: "0.11" }, analysisId: null })._unsafeUnwrap();

        expect(listPendingStoreAdds()._unsafeUnwrap()).toHaveLength(3);
    });

    test("the claim takes the whole set atomically, thus a second flusher runs nothing", () => {
        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();

        const first = claimPendingStoreAdds()._unsafeUnwrap();
        const second = claimPendingStoreAdds()._unsafeUnwrap();

        expect(first).toHaveLength(1);
        expect(second).toHaveLength(0);
    });
});

describe("flushPendingStoreAdds", () => {
    test("an empty pending set flushes to nothing, and no runner starts", async () => {
        let ran = 0;
        const run: ProvisionerRunner = () => {
            ran += 1;
            return Promise.resolve(ok({ code: 0, stdout: "", stderr: "" }));
        };

        const result = (await flushPendingStoreAdds(tempStore(), { run }))._unsafeUnwrap();

        expect(result).toEqual({ type: "empty" });
        expect(ran).toBe(0);
    });

    test("one batch, one acquire run, per-spec outcomes, and the green set commits to the graph", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "newpkg", track: "python" }, analysisId: null })._unsafeUnwrap();
        enqueueStoreAdd({ query: { spelling: "ghost" }, analysisId: null })._unsafeUnwrap();
        const NEW_DIR = "newpkg-1.0-00000000000new01";
        const invocations: string[][] = [];
        const run: ProvisionerRunner = async (invocation, onLine) => {
            invocations.push([...invocation.args]);
            expect(invocation.egressAllow).toContain("pypi.org");
            return acquiringRunner(
                {
                    "python:newpkg": { outcome: "acquired", store_dirs: [NEW_DIR] },
                    ghost: { outcome: "refused", reason: "no ecosystem holds the name" },
                },
                { [NEW_DIR]: { track: "python", name: "newpkg", version: "1.0", order: "0a", edges: [] } },
            )(invocation, onLine);
        };

        const result = (await flushPendingStoreAdds(root, { run, loadCheck: loadCheck([]) }))._unsafeUnwrap();

        // ONE provisioner run resolved the whole batch.
        expect(invocations).toHaveLength(1);
        expect(invocations[0]).toContain("python:newpkg");
        expect(invocations[0]).toContain("ghost");
        if (result.type !== "flew") throw new Error(`expected a flight, got ${result.type}`);
        const kinds = new Map(result.outcomes.map((outcome) => [outcome.spec.spelling, outcome.kind]));
        expect(kinds.get("newpkg")).toBe("acquired");
        expect(kinds.get("ghost")).toBe("refused");
        // The commit appended the staged node under the metadata lock, and the graph
        // orders the new name by its own record.
        const graph = parsedJson(readFileSync(join(root, "deps.json"), "utf8"), graphSchema);
        expect(graph.nodes[NEW_DIR]).toBeDefined();
        expect(graph.by_name.python["newpkg"]).toEqual([NEW_DIR]);
        // The acquired flight deleted its row — a success that everyone has is
        // noise. The refused spec settled as the ONE durable `failed` row, with
        // the phase and the whole reason.
        const rows = readStoreFlights();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.row.state).toBe("failed");
        expect(rows[0]?.row.spelling).toBe("ghost");
        expect(rows[0]?.row.message).toBe("resolve: no ecosystem holds the name");
        // The pending set drained.
        expect(listPendingStoreAdds()._unsafeUnwrap()).toHaveLength(0);
    });

    test("the both-hit report of the shared fixture parses through the acquire schema", () => {
        // The candidates are identity keys. A schema that wants another shape
        // makes the whole report unreadable, and every spec of the batch then
        // fails at `resolve` instead of one spec asking its question.
        const parsed = acquireReportSchema.safeParse({ schema: 1, outcomes: [IDENTITY_FIXTURE.both_hit_report], nodes: {} });

        expect(parsed.success).toBe(true);
        expect(parsed.data?.outcomes[0]?.candidates).toEqual(["python:igraph", "r:igraph"]);
    });

    test("a both-hit spec stops with its two candidates, and the rest of the set still lands", async () => {
        const root = tempStore();
        const { spec: spelling, ...emitted } = IDENTITY_FIXTURE.both_hit_report;
        enqueueStoreAdd({ query: { spelling }, analysisId: null })._unsafeUnwrap();
        const run = acquiringRunner({ [spelling]: emitted }, {});

        const result = (await flushPendingStoreAdds(root, { run, loadCheck: loadCheck([]) }))._unsafeUnwrap();

        if (result.type !== "flew") throw new Error(`expected a flight, got ${result.type}`);
        expect(result.outcomes).toEqual([
            {
                kind: "both_hit",
                spec: { ecosystem: null, spelling: "igraph", specifier: "" },
                candidates: ["python:igraph", "r:igraph"],
            },
        ]);
        // The durable row carries the ask, and its `--lang` remedy comes from
        // the tracks inside the two identity keys.
        const rows = readStoreFlights();
        expect(rows[0]?.row.state).toBe("failed");
        expect(rows[0]?.row.message).toContain("--lang python or --lang r");
    });

    test("a red load check drops the spec, commits nothing for it, and reports the refusal", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "badpkg", track: "python" }, analysisId: null })._unsafeUnwrap();
        const BAD_DIR = "badpkg-1.0-00000000000bad01";
        const run = acquiringRunner(
            { "python:badpkg": { outcome: "acquired", store_dirs: [BAD_DIR] } },
            { [BAD_DIR]: { track: "python", name: "badpkg", version: "1.0", order: "0a", edges: [] } },
        );

        const result = (await flushPendingStoreAdds(root, { run, loadCheck: loadCheck([BAD_DIR]) }))._unsafeUnwrap();

        if (result.type !== "flew") throw new Error(`expected a flight, got ${result.type}`);
        expect(result.outcomes[0]?.kind).toBe("refused");
        // No advertised state: the graph holds no node for the failed package. The
        // pool bytes stay, and the debris pass frees them.
        const graph = parsedJson(readFileSync(join(root, "deps.json"), "utf8"), graphNodesSchema);
        expect(graph.nodes[BAD_DIR]).toBeUndefined();
        expect(existsSync(join(root, "store", BAD_DIR))).toBe(true);
        // The refusal settled durably, with the load-check phase in front.
        const rows = readStoreFlights();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.row.state).toBe("failed");
        expect(rows[0]?.row.message).toStartWith("load_check: ");
        expect(rows[0]?.row.message).toContain(BAD_DIR);
    });

    test("a retry of a failed spec claims the same row, and its success clears the failure", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "flaky", track: "python" }, analysisId: null })._unsafeUnwrap();
        const refusing = acquiringRunner({ "python:flaky": { outcome: "refused", reason: "the index timed out" } }, {});
        (await flushPendingStoreAdds(root, { run: refusing, loadCheck: loadCheck([]) }))._unsafeUnwrap();
        const failedRow = readStoreFlights()[0];
        expect(failedRow?.row.state).toBe("failed");
        expect(failedRow?.row.message).toBe("resolve: the index timed out");

        const FLAKY_DIR = "flaky-1.0-0000000000flaky1";
        enqueueStoreAdd({ query: { spelling: "flaky", track: "python" }, analysisId: null })._unsafeUnwrap();
        const succeeding = acquiringRunner(
            { "python:flaky": { outcome: "acquired", store_dirs: [FLAKY_DIR] } },
            { [FLAKY_DIR]: { track: "python", name: "flaky", version: "1.0", order: "0a", edges: [] } },
        );
        const retried = (await flushPendingStoreAdds(root, { run: succeeding, loadCheck: loadCheck([]) }))._unsafeUnwrap();

        if (retried.type !== "flew") throw new Error(`expected a flight, got ${retried.type}`);
        // The retry CLAIMED the failed row (it did not read as "joined"), flew,
        // and its success deleted the row — no stale failure line stays.
        expect(retried.outcomes[0]?.kind).toBe("acquired");
        expect(readStoreFlights()).toHaveLength(0);
    });

    test("a broken flight ledger is its own refusal, never a join", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();
        let ran = 0;
        const run: ProvisionerRunner = () => {
            ran += 1;
            return Promise.resolve(ok({ code: 0, stdout: "", stderr: "" }));
        };
        const conn = db()._unsafeUnwrap();
        conn.run("ALTER TABLE package_store_flights RENAME TO package_store_flights_broken");
        try {
            const result = (await flushPendingStoreAdds(root, { run }))._unsafeUnwrap();

            if (result.type !== "flew") throw new Error(`expected a flight, got ${result.type}`);
            expect(result.outcomes).toHaveLength(1);
            const outcome = present(result.outcomes[0], "the first outcome");
            if (outcome.kind !== "refused") throw new Error(`expected a refusal, got ${outcome.kind}`);
            // The refusal names the ledger problem, and no acquire run started:
            // "joined" would promise that somebody else does the work.
            expect(outcome.reason).toContain("flight ledger");
            expect(ran).toBe(0);
        } finally {
            conn.run("ALTER TABLE package_store_flights_broken RENAME TO package_store_flights");
        }
    });

    test("a live reclamation defers the batch and puts the approvals back", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();
        const holder = Bun.spawn(["sleep", "60"]);
        mkdirSync(env.locksDir, { recursive: true });
        writeFileSync(instanceLockPath(PACKAGE_STORE_RECLAIM_LOCK_KEY), JSON.stringify(processIdentity(holder.pid)));
        let ran = 0;
        const run: ProvisionerRunner = () => {
            ran += 1;
            return Promise.resolve(ok({ code: 0, stdout: "", stderr: "" }));
        };

        try {
            const result = (await flushPendingStoreAdds(root, { run, reclaimWaitMs: 20, pollMs: 5 }))._unsafeUnwrap();

            expect(result.type).toBe("deferred");
            expect(ran).toBe(0);
            // The approval survives: the next flush takes it.
            expect(listPendingStoreAdds()._unsafeUnwrap()).toHaveLength(1);
        } finally {
            holder.kill();
            await holder.exited;
        }
    });

    test("a live reclamation starts no flush child, and its release starts one that lands the add (scenario: A reclamation holds the start of the flush)", async () => {
        const root = tempStore();
        const NEW_DIR = "newpkg-1.0-00000000000new01";
        enqueueStoreAdd({ query: { spelling: "newpkg", track: "python" }, analysisId: null })._unsafeUnwrap();
        const holder = Bun.spawn(["sleep", "60"]);
        // Only `pid` and `unref` of the child are read, thus an exited process stands in for the flush child.
        const child = Bun.spawn(["true"]);
        mkdirSync(env.locksDir, { recursive: true });
        writeFileSync(instanceLockPath(PACKAGE_STORE_RECLAIM_LOCK_KEY), JSON.stringify(processIdentity(holder.pid)));
        const spawn = spyOn(Bun, "spawn").mockImplementation(() => child);
        let now = Date.now();
        const gate = createPendingFlushGate({ ...DEFAULT_PENDING_FLUSH_OPTS, now: () => now });
        const stepFor = (ms: number) => {
            for (const end = now + ms; now < end;) {
                now += DEFAULT_PENDING_FLUSH_OPTS.pollMs;
                gate.step();
            }
        };

        try {
            stepFor(120_000);
            expect(spawn).toHaveBeenCalledTimes(0);
            expect(listPendingStoreAdds()._unsafeUnwrap()).toHaveLength(1);

            holder.kill();
            await holder.exited;
            stepFor(DEFAULT_PENDING_FLUSH_OPTS.flushAfterMs);
            expect(spawn).toHaveBeenCalledTimes(1);
            expect(spawn.mock.calls[0]).toMatchObject([{ cmd: arrayContaining(["store", "add", STORE_FLUSH_FLAG]) }]);

            // The work of the child, with no container.
            const run = acquiringRunner(
                { "python:newpkg": { outcome: "acquired", store_dirs: [NEW_DIR] } },
                { [NEW_DIR]: { track: "python", name: "newpkg", version: "1.0", order: "0a", edges: [] } },
            );
            (await flushPendingStoreAdds(root, { run, loadCheck: loadCheck([]) }))._unsafeUnwrap();
            expect(parsedJson(readFileSync(join(root, "deps.json"), "utf8"), graphSchema).nodes[NEW_DIR]).toBeDefined();
            stepFor(60_000);
            expect(spawn).toHaveBeenCalledTimes(1);
        } finally {
            spawn.mockRestore();
            holder.kill();
            await holder.exited;
        }
    });

    test("a newer CLI that migrates during the wait for a reclamation leaves the approvals in the pending set (scenario: A newer CLI migrates while a flush waits)", async () => {
        const root = tempStore();
        const conn = freshDb();
        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();
        const holder = Bun.spawn(["sleep", "60"]);
        mkdirSync(env.locksDir, { recursive: true });
        writeFileSync(instanceLockPath(PACKAGE_STORE_RECLAIM_LOCK_KEY), JSON.stringify(processIdentity(holder.pid)));

        try {
            const flush = flushPendingStoreAdds(root, { reclaimWaitMs: 5_000, pollMs: 5 });
            recordVersion(conn, NEWEST_VERSION + 1);
            holder.kill();
            await holder.exited;
            const result = (await flush)._unsafeUnwrap();

            expect(conn.query("SELECT spelling FROM pending_store_adds").all()).toEqual([{ spelling: "alpha" }]);
            expect(result).toMatchObject({ type: "deferred", reason: stringContaining(`version ${NEWEST_VERSION + 1},`) });
        } finally {
            holder.kill();
            await holder.exited;
            resetDb();
        }
    });

    test("a newer CLI cannot migrate between the claim of the approvals and their flights (scenario: A newer CLI migrates while a flush takes the adds)", async () => {
        const conn = freshDb();
        const newer = new Database(env.dbPath);
        const dead = Bun.spawnSync(["true"]);
        claimStoreFlight({ id: "any::debris::", ecosystem: null, spelling: "debris", specifier: "", holderPid: dead.pid })._unsafeUnwrap();
        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();
        // The sweep of the flush probes the dead pid after the claim and before the flights.
        const realIsPidAlive = lockModule.isPidAlive;
        const migrations: string[] = [];
        const probe = spyOn(lockModule, "isPidAlive").mockImplementation((pid) => {
            if (pid === dead.pid && listPendingStoreAdds().unwrapOr([]).length === 0) {
                try {
                    recordVersion(newer, NEWEST_VERSION + 1);
                    migrations.push("landed");
                } catch (cause) {
                    migrations.push(errnoCode(cause) ?? "no code");
                }
            }
            return realIsPidAlive(pid);
        });
        const promote: typeof promoteStoreFlightBatch = () => err<number, DbError>({ type: "query_failed", op: "test", cause: new Error("stop") });
        try {
            expect((await flushPendingStoreAdds(tempStore(), { promote, pollMs: 5 })).isErr()).toBe(true);

            expect(migrations[0]).toBe("SQLITE_BUSY");
            expect(conn.query("SELECT spelling FROM package_store_flights WHERE id = 'python::alpha::'").all()).toEqual([{ spelling: "alpha" }]);
        } finally {
            probe.mockRestore();
            newer.close();
            resetDb();
        }
    });

    test("a newer CLI that migrates during the wait for a slot returns the approvals to the pending set (scenario: A newer CLI migrates while a flush waits for a slot)", async () => {
        const conn = freshDb();
        const now = Date.now();
        insertAnchor({ id: "a1", createdAt: now, updatedAt: now, cachedPath: "/tmp/slot", markerWritten: false, lastSeen: now })._unsafeUnwrap();
        insertTestAnalysis({ id: "an1", createdAt: now, updatedAt: now, name: asStr256("slot"), slug: "slot", anchorId: "a1", projectId: "p1" });
        const holder = Bun.spawn(["sleep", "60"]);
        try {
            claimStoreFlight({ id: "any::blocker::", ecosystem: null, spelling: "blocker", specifier: "", holderPid: holder.pid })._unsafeUnwrap();
            promoteStoreFlightBatch({ ids: ["any::blocker::"], holderPid: holder.pid, cap: 1 })._unsafeUnwrap();
            enqueueStoreAdd({ query: { spelling: "alpha", track: "python", version: "1.0" }, analysisId: "an1" })._unsafeUnwrap();
            enqueueStoreAdd({ query: { spelling: "alpha", track: "python", version: "1.0" }, analysisId: null })._unsafeUnwrap();

            const flush = flushPendingStoreAdds(tempStore(), { cap: 1, pollMs: 5 });
            await until(() => listPendingStoreAdds()._unsafeUnwrap().length === 0);
            recordVersion(conn, NEWEST_VERSION + 1);
            expect((await flush).isErr()).toBe(true);

            // The newer CLI reads the database after the exit of the flush.
            conn.run("DELETE FROM _migrations WHERE version = ?", [NEWEST_VERSION + 1]);
            const realIsPidAlive = lockModule.isPidAlive;
            const probe = spyOn(lockModule, "isPidAlive").mockImplementation((pid) => pid !== process.pid && realIsPidAlive(pid));
            try {
                expect(readStoreFlights().map((flight) => flight.row.id)).toEqual(["any::blocker::"]);
            } finally {
                probe.mockRestore();
            }
            const pending = listPendingStoreAdds()._unsafeUnwrap();
            const alpha = { spelling: "alpha", specifier: "==1.0", ecosystem: "python" };
            expect(pending).toHaveLength(2);
            expect(pending).toMatchObject([alpha, alpha]);
            expect(new Set(pending.map((entry) => entry.analysisId))).toEqual(new Set(["an1", null]));
        } finally {
            holder.kill();
            await holder.exited;
            resetDb();
        }
    });

    test("a refusal at the promote settles the rows with the two versions", async () => {
        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();
        const message = "The database has the schema version 16, but this Inflexa supports only up to version 15.";
        const promote: typeof promoteStoreFlightBatch = () => err<number, DbError>({ type: "schema_too_new", message, cause: null });

        const result = await flushPendingStoreAdds(tempStore(), { promote, pollMs: 5 });

        expect(result.isErr()).toBe(true);
        expect(readStoreFlights()[0]?.row.message).toContain(message);
    });

    test("a dead holder's running flight frees its cap slot through the per-poll sweep", async () => {
        const root = tempStore();
        // The cap blocker must land AFTER the pre-claim sweep, thus it rides
        // in through the promote seam: the first promote seeds a RUNNING
        // flight whose holder is dead, and answers "no slot". A headless
        // flush child has no TUI poll beside it, thus only the sweep inside
        // the promote loop frees the slot. Without that sweep this test hangs.
        const dead = Bun.spawnSync(["true"]);
        let calls = 0;
        const promote: typeof promoteStoreFlightBatch = (params) => {
            calls += 1;
            if (calls === 1) {
                claimStoreFlight({
                    id: "any::blocker::",
                    ecosystem: null,
                    spelling: "blocker",
                    specifier: "",
                    holderPid: dead.pid,
                })._unsafeUnwrap();
                promoteStoreFlightBatch({ ids: ["any::blocker::"], holderPid: dead.pid, cap: 1 })._unsafeUnwrap();
            }
            return promoteStoreFlightBatch(params);
        };

        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();
        const DIR = "alpha-1.0-0000000000alpha1";
        const run = acquiringRunner(
            { "python:alpha": { outcome: "acquired", store_dirs: [DIR] } },
            { [DIR]: { track: "python", name: "alpha", version: "1.0", order: "0a", edges: [] } },
        );

        const result = (await flushPendingStoreAdds(root, { run, loadCheck: loadCheck([]), cap: 1, pollMs: 5, promote }))._unsafeUnwrap();

        if (result.type !== "flew") throw new Error(`expected a flight, got ${result.type}`);
        expect(result.outcomes.map((outcome) => outcome.kind)).toEqual(["acquired"]);
        // The first poll found the slot held, and the second poll ran only
        // because the sweep freed it.
        expect(calls).toBeGreaterThanOrEqual(2);
        expect(readStoreFlights().map((flight) => flight.row.id)).not.toContain("any::blocker::");
    });

    test("a promote that cannot read the ledger fails the batch and settles the rows failed", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "alpha", track: "python" }, analysisId: null })._unsafeUnwrap();
        let ran = 0;
        const run: ProvisionerRunner = () => {
            ran += 1;
            return Promise.resolve(ok({ code: 0, stdout: "", stderr: "" }));
        };
        // The ledger refuses every promote — the SQLITE_BUSY shape past the
        // busy timeout. The loop must fail the batch, not spin on it.
        const promote: typeof promoteStoreFlightBatch = () =>
            err<number, DbError>({ type: "mutation_failed", op: "promoteStoreFlightBatch", cause: new Error("SQLITE_BUSY") });

        const result = await flushPendingStoreAdds(root, { run, promote, pollMs: 5 });

        expect(result.isErr()).toBe(true);
        expect(ran).toBe(0);
        // The row is the durable surface of a detached flush: it must read
        // `failed` with the ledger reason, not stay `queued` under a live pid.
        const flights = readStoreFlights();
        expect(flights).toHaveLength(1);
        expect(flights[0]?.row.state).toBe("failed");
        expect(flights[0]?.row.message ?? "").toContain("flight ledger");
    });
});

describe("the graph commit", () => {
    test("a held node keeps its published edges, and a staged rewrite of it drops", async () => {
        const root = tempStore();
        // The fixture publishes beta with an edge to alpha 1.2.0. A later
        // batch re-stages beta with a MOVED edge — the shape every add
        // produces, because an add stages its whole closure, the reused
        // members too. The first resolution must stand, or a farm composed
        // under the old edge refuses every later extension.
        const staged: StagedNodes = {
            "beta-0.4.1-000000000000bbbb": { track: "python", name: "beta", version: "0.4.1", order: "0b", edges: ["alpha-2.0.0-00000000000a2222"] },
            "newpkg-1.0-000000000new0001": { track: "python", name: "newpkg", version: "1.0", order: "0b", edges: [] },
        };

        const outcome = (await commitStagedNodes(root, staged))._unsafeUnwrap();

        // Both count as committed: the caller still links the subscriber
        // farms, and "already advertised" is a success, not a refusal.
        expect(outcome.committed).toContain("beta-0.4.1-000000000000bbbb");
        expect(outcome.committed).toContain("newpkg-1.0-000000000new0001");
        expect(outcome.refused).toEqual([]);
        const graph = parsedJson(readFileSync(join(root, "deps.json"), "utf8"), graphSchema);
        expect(graph.nodes["beta-0.4.1-000000000000bbbb"]?.edges).toEqual(["alpha-1.2.0-000000000000aaaa"]);
        expect(graph.nodes["newpkg-1.0-000000000new0001"]).toBeDefined();
        // The shelf gains no duplicate entry for the kept node.
        expect(graph.by_name.python["beta"]).toEqual(["beta-0.4.1-000000000000bbbb"]);
    });

    test("a commit keeps each shelf newest first, as the emitter writes it", async () => {
        const root = tempStore();
        // An unversioned link and a bare edge take the head of the shelf, thus
        // the head must stay the newest version after each commit.
        const newer: StagedNodes = {
            "newpkg-2.0-000000000new0002": { track: "python", name: "newpkg", version: "2.0", order: "0b", edges: [] },
        };
        const older: StagedNodes = {
            "newpkg-1.0-000000000new0001": { track: "python", name: "newpkg", version: "1.0", order: "0a", edges: [] },
        };

        (await commitStagedNodes(root, newer))._unsafeUnwrap();
        (await commitStagedNodes(root, older))._unsafeUnwrap();

        const graph = parsedJson(readFileSync(join(root, "deps.json"), "utf8"), graphSchema);
        expect(graph.by_name.python["newpkg"]).toEqual(["newpkg-2.0-000000000new0002", "newpkg-1.0-000000000new0001"]);
    });

    test("a bare R edge resolves against the exact key of the R shelf", async () => {
        const root = tempStore();
        // The fixture shelf keys `Rpkga`, the DESCRIPTION spelling. A staged
        // node names that dependency bare, and the commit must read the shelf
        // under the SAME spelling — a fold would reach `rpkga`, which no shelf
        // holds, and the node would drop with a false dangling-edge refusal.
        const staged: StagedNodes = {
            "rpkgc-3.0-000000000000fff2": { track: "r", name: "Rpkgc", version: "3.0", order: "0b", edges: ["Rpkga"] },
        };

        const outcome = (await commitStagedNodes(root, staged))._unsafeUnwrap();

        expect(outcome.refused).toEqual([]);
        expect(outcome.committed).toEqual(["rpkgc-3.0-000000000000fff2"]);
        const graph = parsedJson(readFileSync(join(root, "deps.json"), "utf8"), graphSchema);
        expect(graph.nodes["rpkgc-3.0-000000000000fff2"]?.edges).toEqual(["rpkga-1.0-000000000000fff0"]);
        // The commit writes the shelf under the node name, thus the R shelf
        // keys the DESCRIPTION spelling here too.
        expect(graph.by_name.r["Rpkgc"]).toEqual(["rpkgc-3.0-000000000000fff2"]);
    });

    test("a graph of another version refuses the commit, and it names the remedy of its direction", async () => {
        const root = tempStore();
        const graphPath = join(root, "deps.json");
        const published = parsedJson(readFileSync(graphPath, "utf8"), unknownRecordSchema);
        const staged: StagedNodes = {
            "newpkg-1.0-000000000new0001": { track: "python", name: "newpkg", version: "1.0", order: "0b", edges: [] },
        };

        // A version-1 shelf keys the R track in lower case. The commit reads
        // that shelf to resolve a bare edge, thus it must stop instead of
        // writing version-2 nodes beside version-1 keys.
        writeFileSync(graphPath, JSON.stringify({ ...published, version: 1 }));
        const older = (await commitStagedNodes(root, staged))._unsafeUnwrapErr();
        expect(older.message).toContain("version 1");
        expect(older.message).toContain("version 2");
        expect(older.message).toContain("inflexa store download --update");

        writeFileSync(graphPath, JSON.stringify({ ...published, version: 3 }));
        const newer = (await commitStagedNodes(root, staged))._unsafeUnwrapErr();
        expect(newer.message).toContain("version 3");
        expect(newer.message).toContain("Upgrade `inflexa`");
        // The refused commit left the graph exactly as it found it.
        expect(parsedJson(readFileSync(graphPath, "utf8"), graphNodesSchema).nodes["newpkg-1.0-000000000new0001"]).toBeUndefined();
    });
});

describe("the flush tail", () => {
    // The trigger of the silent debris pass: only a flush that ended with
    // refusals starts one, and the pass itself is tested in `store.test.ts`.

    test("a refusal triggers the debris pass over the refused bytes", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "badpkg", track: "python" }, analysisId: null })._unsafeUnwrap();
        const BAD_DIR = "badpkg-1.0-00000000000bad02";
        const run = acquiringRunner(
            { "python:badpkg": { outcome: "acquired", store_dirs: [BAD_DIR] } },
            { [BAD_DIR]: { track: "python", name: "badpkg", version: "1.0", order: "0a", edges: [] } },
        );
        const debrisInvocations: (readonly string[])[] = [];
        const debrisRun: ProvisionerRunner = (invocation) => {
            debrisInvocations.push([...invocation.args]);
            return Promise.resolve(ok<CaptureResult>({ code: 0, stdout: "", stderr: "" }));
        };

        try {
            await flushAndPrint(root, { flush: { run, loadCheck: loadCheck([BAD_DIR]) }, debris: { run: debrisRun } });
        } finally {
            // The refusal prints through the CLI error path, which marks the
            // process failed; the test process must not keep that mark. Bun
            // ignores an `undefined` assignment as a reset, thus zero it is.
            process.exitCode = 0;
        }

        expect(debrisInvocations).toEqual([["reclaim", "--debris"]]);
    });

    test("a clean flush starts no debris pass", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "goodpkg", track: "python" }, analysisId: null })._unsafeUnwrap();
        const GOOD_DIR = "goodpkg-1.0-0000000000good1";
        const run = acquiringRunner(
            { "python:goodpkg": { outcome: "acquired", store_dirs: [GOOD_DIR] } },
            { [GOOD_DIR]: { track: "python", name: "goodpkg", version: "1.0", order: "0a", edges: [] } },
        );
        const debrisInvocations: (readonly string[])[] = [];
        const debrisRun: ProvisionerRunner = (invocation) => {
            debrisInvocations.push([...invocation.args]);
            return Promise.resolve(ok<CaptureResult>({ code: 0, stdout: "", stderr: "" }));
        };

        await flushAndPrint(root, { flush: { run, loadCheck: loadCheck([]) }, debris: { run: debrisRun } });

        expect(debrisInvocations).toHaveLength(0);
    });
});

describe("describeRecordedFlightFailure", () => {
    test("translates each phase into its plain sentence, with a bounded head of the raw reason", () => {
        expect(describeRecordedFlightFailure("resolve: nothing provides scipy==99")).toBe(
            "the version did not resolve against the index (nothing provides scipy==99)",
        );
        expect(describeRecordedFlightFailure("load_check: ImportError: no module named x\ntraceback line")).toBe(
            "the package failed its import proof inside the sandbox image (ImportError: no module named x)",
        );
        expect(describeRecordedFlightFailure('commit: the dependency "a-1" resolves to nothing in the pool')).toBe(
            'a dependency of it did not land in the pool (the dependency "a-1" resolves to nothing in the pool)',
        );
    });

    test("an unknown or absent record degrades to a head, never to a throw", () => {
        expect(describeRecordedFlightFailure(null)).toBe("no reason was recorded");
        expect(describeRecordedFlightFailure("something odd happened")).toBe("something odd happened");
        const long = `resolve: ${"x".repeat(300)}`;
        expect(describeRecordedFlightFailure(long).length).toBeLessThan(200);
    });
});

describe("classifyPoolMiss", () => {
    test("a pending add and a live flight read as in flight", () => {
        enqueueStoreAdd({ query: { spelling: "Scanpy", track: "python" }, analysisId: null })._unsafeUnwrap();
        expect(classifyPoolMiss({ spelling: "Scanpy", track: "python" })).toContain("in flight");

        claimStoreFlight({
            id: "python::igraph::",
            ecosystem: "python",
            spelling: "igraph",
            specifier: "",
            holderPid: process.pid,
        })._unsafeUnwrap();
        expect(classifyPoolMiss({ spelling: "igraph", track: "python" })).toContain("in flight");
    });

    test("a failed row carries its translated reason, and an unknown name carries nothing", () => {
        claimStoreFlight({
            id: "python::numba::",
            ecosystem: "python",
            spelling: "numba",
            specifier: "",
            holderPid: process.pid,
        })._unsafeUnwrap();
        settleStoreFlightFailure({ id: "python::numba::", message: "resolve: the index timed out" })._unsafeUnwrap();

        const detail = classifyPoolMiss({ spelling: "numba", track: "python" });
        expect(detail).toContain("its last flight failed");
        expect(detail).toContain("the version did not resolve against the index");
        expect(classifyPoolMiss({ spelling: "nonesuch", track: "python" })).toBeUndefined();
    });

    test("a row and a query that both carry a track match by identity, and never across a track", () => {
        claimStoreFlight({ id: "python::seurat::", ecosystem: "python", spelling: "seurat", specifier: "", holderPid: process.pid })._unsafeUnwrap();

        // The Python identity folds, thus a second spelling of the same
        // distribution reads the same live flight.
        expect(classifyPoolMiss({ spelling: "Seurat", track: "python" })).toContain("in flight");
        // The two tracks hold two identities. A Python flight for `seurat` must
        // NOT answer an R miss of `Seurat`, or the launch defers for ever on a
        // package that nothing acquires.
        expect(classifyPoolMiss({ spelling: "Seurat", track: "r" })).toBeUndefined();
    });

    test("a row and a query that name no track match by spelling, and a mixed pair matches nothing", () => {
        enqueueStoreAdd({ query: { spelling: "polars" }, analysisId: null })._unsafeUnwrap();

        expect(classifyPoolMiss({ spelling: "polars" })).toContain("in flight");
        // Neither side folds here, thus a second spelling reads as its own ask.
        expect(classifyPoolMiss({ spelling: "Polars" })).toBeUndefined();
        // One side names a track and the other stands for both ecosystems. No
        // row holds the knowledge that would settle the pair.
        expect(classifyPoolMiss({ spelling: "polars", track: "python" })).toBeUndefined();
    });
});

describe("the flight key", () => {
    test("carries the track (or `any`), the spelling, and the specifier", () => {
        expect(storeFlightKey({ ecosystem: "python", spelling: "scanpy", specifier: "==1.10" })).toBe("python::scanpy::==1.10");
        expect(storeFlightKey({ ecosystem: null, spelling: "scanpy", specifier: "" })).toBe("any::scanpy::");
        // The key carries the SPELLING, thus `GO.db` keys its own flight and the
        // address `go-db` keys nothing.
        expect(storeFlightKey({ ecosystem: "r", spelling: "GO.db", specifier: "" })).toBe("r::GO.db::");
    });
});

describe("the spelling of a request", () => {
    test("a flush of GO.db --lang r hands the provisioner the spelling, and the row keeps it", async () => {
        const root = tempStore();
        enqueueStoreAdd({ query: { spelling: "GO.db", track: "r" }, analysisId: null })._unsafeUnwrap();
        const invocations: string[][] = [];
        const acquire = acquiringRunner({ "r:GO.db": { outcome: "refused", reason: "offline test" } }, {});
        const run: ProvisionerRunner = async (invocation, onLine) => {
            invocations.push([...invocation.args]);
            return acquire(invocation, onLine);
        };

        (await flushPendingStoreAdds(root, { run, loadCheck: loadCheck([]) }))._unsafeUnwrap();

        // The installer ref is the spelling — pak resolves `GO.db`, and `go-db` names nothing.
        expect(invocations[0]).toContain("r:GO.db");
        expect(invocations[0]?.join(" ")).not.toContain("go-db");
        const flight = readStoreFlights().find((entry) => entry.row.id === "r::GO.db::");
        expect(flight?.row.spelling).toBe("GO.db");
        expect(describeStoreFlightSpec(present(flight).row)).toBe("GO.db (r)");
    });

    test("two spellings of one fold are two rows, because they are two queries", () => {
        enqueueStoreAdd({ query: { spelling: "GO.db", track: "r" }, analysisId: null })._unsafeUnwrap();
        enqueueStoreAdd({ query: { spelling: "go.db", track: "r" }, analysisId: null })._unsafeUnwrap();

        const pending = listPendingStoreAdds()._unsafeUnwrap();
        expect(pending.map((entry) => entry.spelling).sort()).toEqual(["GO.db", "go.db"]);
    });
});

describe("packageQuery", () => {
    test("a query with no track and no version has neither key", () => {
        const query = packageQuery("igraph", undefined, undefined);

        expect(query.spelling).toBe("igraph");
        expect(Object.hasOwn(query, "track")).toBe(false);
        expect(Object.hasOwn(query, "version")).toBe(false);
    });

    test("a track and a version keep their keys and values", () => {
        const query = packageQuery("igraph", "r", "2.0");

        expect(query).toStrictEqual({ spelling: "igraph", track: "r", version: "2.0" });
    });

    test("each key stands on its own", () => {
        const trackOnly = packageQuery("igraph", "python", undefined);
        const versionOnly = packageQuery("igraph", undefined, "0.11");

        expect(Object.hasOwn(trackOnly, "track")).toBe(true);
        expect(Object.hasOwn(trackOnly, "version")).toBe(false);
        expect(Object.hasOwn(versionOnly, "track")).toBe(false);
        expect(Object.hasOwn(versionOnly, "version")).toBe(true);
    });
});
