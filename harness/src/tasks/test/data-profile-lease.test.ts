/**
 * The lease of the data profile (data-profile-init spec, "The profiler sandbox has a fixed size"): the body leases a
 * sandbox only when a header readout needs one, and the agent acquires one with `acquire_sandbox` for a command.
 * The body runs outside a workflow, thus it takes the patched path.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";

import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { RunSession } from "../../auth/types.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { presentAt } from "../../lib/present.js";
import { fakeLeases, leaseOverClient, type FakeLease } from "../../sandbox/__fixtures__/leases.js";
import { DATA_PROFILE_RESOURCES } from "../../sandbox/estimate-data-profile-resources.js";
import type { ExecRequest, ExecResult, SandboxRef } from "../../sandbox/types.js";
import type { Connectable } from "../../lib/db-result.js";
import type { Querier } from "../../state/db.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../testing.js";
import { runDataProfileBody, type DataProfileDeps } from "../data-profile.js";
import { runAuthorizerOf, workspaceOf } from "./__fixtures__/profile-deps.js";

const ANALYSIS_ID = "an-lease";
const MACHINE: SandboxRef = { sandboxId: "sb-test", host: "127.0.0.1", port: 8765, backend: "docker" };
const PARQUET = await readFile(new URL("../../report-model/__fixtures__/sample.parquet", import.meta.url));

/** A BAM: a gzip stream that opens with the magic, the length of the header text, and a SAM header. */
function bam(): Buffer {
    const header = "@HD\tVN:1.6\tSO:coordinate\n@SQ\tSN:chr1\tLN:1000\n";
    const length = Buffer.alloc(4);
    length.writeInt32LE(header.length);
    return gzipSync(Buffer.concat([Buffer.from("BAM\u0001", "latin1"), length, Buffer.from(header)]));
}

const HOST_READABLE: Record<string, Buffer> = {
    "counts.csv": Buffer.from("gene,count\nTP53,7\nBRCA1,3\n"),
    "notes.txt": Buffer.from("Sample collection notes.\nAll samples are from one site.\n"),
    "calls.vcf": Buffer.from("##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n1\t100\t.\tA\tG\t50\tPASS\t.\tGT\t0/1\n"),
    "reads.bam": bam(),
    "table.parquet": PARQUET,
};

/** An h5ad that opens with the HDF5 magic and holds nothing else: a malformed container for the sandbox decoder. */
const MALFORMED_H5AD = Buffer.concat([Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56)]);

let root: string;
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "harness-profile-lease-"));
});
afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    Reflect.set(DBOS, "writeStream", original.writeStream);
});

const original = { writeStream: DBOS.writeStream.bind(DBOS) };

async function stage(files: Record<string, Buffer>): Promise<{ count: number; totalBytes: number; signature: { count: number; digest: string } }> {
    let n = 0;
    let totalBytes = 0;
    for (const [name, bytes] of Object.entries(files)) {
        n += 1;
        const dir = join(root, ANALYSIS_ID, "data", "inputs", `f${String(n)}`);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, name), bytes);
        totalBytes += bytes.length;
    }
    return { count: n, totalBytes, signature: { count: n, digest: "d1" } };
}

function runSession(): RunSession {
    return {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
        provenance: { agentId: "data-profiler", callPath: ["data-profiler"] },
        runFrame: { runId: "data-profile", stepId: "profile" },
        auth: makeLocalAuth(),
    };
}

const answersNothing: Querier = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
const pool: Querier & Connectable = { ...answersNothing, connect: () => Promise.resolve({ ...answersNothing, release: () => undefined }) };

/** A sandbox client that records each command, and answers each decoder run with one readout line for each path. */
function recordingClient(): { client: ReturnType<typeof makeFakeSandboxClient>; commands: ExecRequest[] } {
    const commands: ExecRequest[] = [];
    const client = {
        ...makeFakeSandboxClient(),
        exec(_ref: unknown, request: ExecRequest): Promise<ExecResult> {
            commands.push(request);
            const decoder = request.command[0] === "python3" && request.command[1] === "-c";
            const stdout = decoder
                ? request.command
                      .slice(3)
                      .map((path) => JSON.stringify({ path, fields: {}, unavailable: "hdf5 read failed: truncated superblock" }))
                      .join("\n")
                : "42 total\n";
            return Promise.resolve({ execId: "wf:1", exitCode: 0, stdout, stderr: "", durationMs: 1, timedOut: false });
        },
    };
    return { client, commands };
}

/** Each part that the body wrote to its stream, as JSON. */
function recordActivity(): string[] {
    const parts: string[] = [];
    Reflect.set(
        DBOS,
        "writeStream",
        mock((_key: string, part: unknown) => {
            parts.push(JSON.stringify(part));
            return Promise.resolve();
        }),
    );
    return parts;
}

async function profile(
    files: Record<string, Buffer>,
    lease: FakeLease,
    script: readonly ScriptStep[],
): Promise<{ firstMessage: string; requests: string[]; revoked: string[]; activity: string[] }> {
    const inputSummary = await stage(files);
    const revoked: string[] = [];
    const activity = recordActivity();
    const { provider, calls } = scriptedModel(script);
    const deps: DataProfileDeps = {
        logger: silentLogger,
        provider,
        pool,
        leases: fakeLeases(lease),
        ...workspaceOf(root),
        model: "test-model",
        runAuthorizer: runAuthorizerOf(revoked),
        services: testCatalogServices(createInMemoryCatalog()),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
    };
    await runDataProfileBody({ analysisId: ANALYSIS_ID, runSession: runSession(), inputSummary }, deps);
    return { firstMessage: JSON.stringify(presentAt(calls, 0).prompt[1]), requests: calls.map((call) => JSON.stringify(call.prompt)), revoked, activity };
}

const stop: ScriptStep[] = [callTools(toolCall("r1", "report", { reason: "stop" }))];

describe("the lease of the data profile", () => {
    it("a profile of host-readable inputs leases no sandbox", async () => {
        const { client, commands } = recordingClient();
        const lease = leaseOverClient(client, MACHINE, { held: false });

        const run = await profile(HOST_READABLE, lease, stop);

        expect(lease.acquired).toEqual([]);
        expect(commands).toEqual([]);
        expect(run.firstMessage).toContain("No sandbox is held");
        expect(run.firstMessage).not.toContain("Resources (hard limits)");
        expect(run.firstMessage).toContain("columns=gene, score, rank");
        expect(run.firstMessage).toContain("sortOrder=coordinate");
        expect(run.firstMessage).toContain("fileformat=VCFv4.2");
        expect(run.firstMessage).toContain("columns=gene, count");
        const scanning = run.activity.findIndex((part) => part.includes("Scanning input files"));
        expect(scanning).toBeGreaterThanOrEqual(0);
        expect(run.activity.findIndex((part) => part.includes("Running data-profiler"))).toBeGreaterThan(scanning);
    });

    it("a profile with an HDF5 input and a PDF leases no sandbox by itself, and tells the agent that a sandbox can read them", async () => {
        const { client, commands } = recordingClient();
        const lease = leaseOverClient(client, MACHINE, { held: false });

        const run = await profile({ "cells.h5ad": MALFORMED_H5AD, "paper.pdf": Buffer.from("%PDF-1.7\n%%EOF\n") }, lease, stop);

        expect(lease.acquired).toEqual([]);
        expect(commands).toEqual([]);
        expect(run.firstMessage.split("acquire a sandbox to read this file")).toHaveLength(3);
        expect(run.firstMessage).toContain("No sandbox is held");
    });

    it("the agent of a profile with no lease acquires a sandbox for a command, and the body releases it when the profile fails", async () => {
        const { client, commands } = recordingClient();
        const lease = leaseOverClient(client, MACHINE, { held: false });
        const command = { command: "wc -l /an-lease/data/inputs/f1/counts.csv" };

        const run = await profile({ "counts.csv": HOST_READABLE["counts.csv"] ?? Buffer.alloc(0) }, lease, [
            callTools(toolCall("c1", "execute_command", command)),
            callTools(toolCall("a1", "acquire_sandbox", { cpu: 32, memoryGb: 256, gpuCount: 1 })),
            callTools(toolCall("c2", "execute_command", command)),
            callTools(toolCall("r1", "report", { reason: "The count table has no sample columns." })),
        ]);

        expect(lease.acquired).toEqual([{ cpu: 2, memoryGb: 4 }]);
        expect(commands.map((request) => request.command)).toEqual([[command.command]]);
        expect(presentAt(run.requests, 1)).toContain("No sandbox is held. Call acquire_sandbox");
        expect(lease.released.count).toBeGreaterThan(0);
        expect(run.revoked).toEqual(["data-profile-failed"]);
    });
});

describe("the recovery of a profile that reached its readouts", () => {
    const original = { isInWorkflow: DBOS.isInWorkflow.bind(DBOS), runStep: DBOS.runStep.bind(DBOS), patch: DBOS.patch.bind(DBOS) };

    afterEach(() => {
        Reflect.set(DBOS, "isInWorkflow", original.isInWorkflow);
        Reflect.set(DBOS, "runStep", original.runStep);
        Reflect.set(DBOS, "patch", original.patch);
    });

    it("skips the Parquet readout in the host, and reads the other headers again", async () => {
        // The stopped run recorded the step that starts the readouts, thus the recovery returns it from the record.
        Reflect.set(
            DBOS,
            "isInWorkflow",
            mock(() => true),
        );
        Reflect.set(
            DBOS,
            "patch",
            mock(() => Promise.resolve(true)),
        );
        Reflect.set(
            DBOS,
            "runStep",
            mock((fn: () => Promise<unknown>, config?: { name?: string }) => (config?.name === "profile-header-readout" ? Promise.resolve(undefined) : fn())),
        );
        const { client, commands } = recordingClient();
        const lease = leaseOverClient(client, MACHINE, { held: false });

        const run = await profile({ "table.parquet": PARQUET, "counts.csv": HOST_READABLE["counts.csv"] ?? Buffer.alloc(0) }, lease, stop);

        expect(lease.acquired).toEqual([]);
        expect(commands).toEqual([]);
        expect(run.firstMessage).toContain("readout skipped after a restart: acquire a sandbox to read this file");
        expect(run.firstMessage).not.toContain("columns=gene, score, rank");
        expect(run.firstMessage).toContain("columns=gene, count");
    });

    it("gives the profiler the same first message when the readouts ended before the stop", async () => {
        Reflect.set(
            DBOS,
            "isInWorkflow",
            mock(() => true),
        );
        Reflect.set(
            DBOS,
            "patch",
            mock(() => Promise.resolve(true)),
        );
        const recorded = new Map<string, unknown>();
        Reflect.set(
            DBOS,
            "runStep",
            mock(async (fn: () => Promise<unknown>, config?: { name?: string }) => {
                const value = await fn();
                if (config?.name !== undefined) recorded.set(config.name, value);
                return value;
            }),
        );
        const files = { "table.parquet": PARQUET, "counts.csv": HOST_READABLE["counts.csv"] ?? Buffer.alloc(0) };
        const first = await profile(files, leaseOverClient(recordingClient().client, MACHINE, { held: false }), stop);

        // The stop came in the agent loop, thus each step of the body before the agent returns from its record.
        Reflect.set(
            DBOS,
            "runStep",
            mock((fn: () => Promise<unknown>, config?: { name?: string }) =>
                config?.name?.startsWith("profile-header") === true ? Promise.resolve(recorded.get(config.name)) : fn(),
            ),
        );
        const recovered = await profile(files, leaseOverClient(recordingClient().client, MACHINE, { held: false }), stop);

        expect(first.firstMessage).toContain("columns=gene, score, rank");
        expect(recovered.firstMessage).toBe(first.firstMessage);
    });
});

describe("the first message of the profiler", () => {
    it("tells the agent how to get a sandbox when none is held", async () => {
        const run = await profile(
            { "counts.csv": HOST_READABLE["counts.csv"] ?? Buffer.alloc(0) },
            leaseOverClient(makeFakeSandboxClient(), MACHINE, { held: false }),
            [reply([text("no profile")]), reply([text("still none")])],
        );

        expect(run.firstMessage).toContain("acquire_sandbox");
        expect(run.firstMessage).toContain(`${String(DATA_PROFILE_RESOURCES.cpu)} CPU and ${String(DATA_PROFILE_RESOURCES.memoryGb)} GB`);
    });
});
