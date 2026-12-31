/** The scenarios of the artifact-manifest spec for the version of each file that a step read. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import type { GateFailure } from "../../lib/hooks.js";
import { textOf } from "../../lib/unknown-text.js";
import { ProvenanceCollector } from "../../provenance/collector.js";
import { feedExecFrame } from "../../provenance/exec-frame.js";
import { createWorkspaceReadLineage, type WorkspaceReadLineage, workspaceReadOf } from "../../provenance/workspace-reads.js";
import { writeDownloads } from "../../state/downloads.js";
import type { Querier } from "../../state/db.js";
import { recordStoredFiles, replaceStepOutputs } from "../../state/outputs.js";
import { memoryHost } from "../../workspace/__fixtures__/read-access.js";
import type { HostFiles } from "../../workspace/host-files.js";
import type { ProjectView } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";
import type { VersionRead } from "../artifact-registry.js";
import { __clearInputHashCacheForTest, attestInputs } from "../reconcile-manifest.js";

const STEP = { resourceId: "A", runId: "r2", stepId: "de" };
const UNKNOWN_HASH = "unknown:r2/de";
const DE = "/B/runs/r1/qc/work/de.csv";

const session: AgentSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "A", projectId: "P" },
    provenance: { agentId: "step-agent", callPath: ["step-agent"] },
    auth: makeLocalAuth(),
};

const view: ProjectView = {
    project: { indexRoots: [{ indexRootId: "s1", name: "Raw", root: { hostPath: "/unused" }, protected: false }] },
    output: null,
    outputsProtected: false,
    siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
};

let workspaceRoot: string;
let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("attest_inputs"));
    workspaceRoot = await mkdtemp(join(tmpdir(), "attest-inputs-"));
    await mkdir(join(workspaceRoot, "runs"));
});

afterAll(async () => {
    await drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

beforeEach(__clearInputHashCacheForTest);

const version = (name: string, size: number): VersionRead => ({ kind: "version", version: name, size });
const sha = (content: string): string => computeSha256(Buffer.from(content));

type Given = {
    /** The answer of the registry for each path that a command opened. */
    readonly answers?: Readonly<Record<string, VersionRead>>;
    readonly refusal?: GateFailure;
    /** The reads of the tools of the step, before its command. */
    readonly tools?: (lineage: WorkspaceReadLineage) => void;
    /** The reads of the tools of the step, after its command. */
    readonly laterTools?: (lineage: WorkspaceReadLineage) => void;
    /** The files that the host holds now, by their path below their root, and their versions. */
    readonly held?: Readonly<Record<string, string>>;
    readonly versions?: Readonly<Record<string, string>>;
    readonly host?: Partial<HostFiles>;
    readonly db?: Querier;
};

async function attest({ answers = {}, refusal, tools, laterTools, held = {}, versions = {}, host = {}, db = pool }: Given) {
    const collector = new ProvenanceCollector(STEP);
    tools?.(createWorkspaceReadLineage({ collector, analysisId: "A" }));
    feedExecFrame({
        callId: "c1",
        by: { model: "test-model" },
        collector,
        mountRoot: "/A",
        command: ["python3", "de.py"],
        exitCode: 0,
        durationMs: 1,
        provenance: { disabled: false, reads: Object.keys(answers).map((path) => ({ path, layers: ["python"] })), writes: [], deletes: [] },
    });
    laterTools?.(createWorkspaceReadLineage({ collector, analysisId: "A" }));
    const logger = createCapturingLogger();
    const asked: string[] = [];
    const memory = memoryHost(held, versions);
    const files = { ...memory.host, ...host };
    const outcome = await attestInputs(
        {
            pool: db,
            registry: {
                versionsRead: (_step, paths) => {
                    asked.push(...paths);
                    return refusal === undefined ? okAsync(paths.map((path) => answers[path] ?? { kind: "absent" })) : errAsync(refusal);
                },
            },
            readAccess: createReadAccess({ files, resolveProjectView: () => Promise.resolve(view) }),
        },
        { workspaceRoot, step: STEP, agentId: "step-agent", session, view, startedAtFsMs: 0, collector, logger },
    );
    return {
        outcome,
        inputs: collector.getTrackedInputs().map(({ path, hash, size, download }) => ({ path, hash, size, download })),
        warnings: logger.records.filter(({ level }) => level === "warn").map(({ fields }) => textOf(fields.path)),
        ranges: memory.calls.ranges.map(({ path }) => path),
        asked,
    };
}

describe("a read of a file of the project", () => {
    it("scenario: A file of the project, A file that changed during the step, and A member of a dataset", async () => {
        const { inputs, ranges } = await attest({
            answers: { "/project/s1/raw/a.fastq": version("v7", 10), "/project/s1/changed.csv": version("v1", 4), "/project/s1/cells/c/0/0": version("v3", 2) },
            held: { "raw/a.fastq": "0123456789", "changed.csv": "new bytes", "cells/c/0/0": "01" },
            versions: { "changed.csv": "v2" },
        });

        expect(inputs).toEqual([
            { path: "/project/s1/raw/a.fastq", hash: "version:v7", size: 10, download: undefined },
            { path: "/project/s1/changed.csv", hash: "version:v1", size: 4, download: undefined },
            { path: "/project/s1/cells/c/0/0", hash: "version:v3", size: 2, download: undefined },
        ]);
        expect(ranges).toEqual([]);
    });

    it("scenario: An open that failed", async () => {
        expect((await attest({ answers: { "/project/s1/none.pxi": { kind: "absent" } } })).inputs).toEqual([]);
    });

    it("scenario: A host with no record", async () => {
        const path = "/project/s1/lost.csv";

        const { inputs, warnings } = await attest({ answers: { [path]: { kind: "unknown" } } });

        expect(inputs).toEqual([{ path, hash: UNKNOWN_HASH, size: undefined, download: undefined }]);
        expect(warnings).toEqual([path]);
    });

    const answersOfTool: readonly VersionRead[] = [{ kind: "absent" }, { kind: "unknown" }, version("v1", 3)];
    it.each(answersOfTool.map((answer) => [answer.kind, answer] as const))(
        "scenario: A file that a read tool read, and the registry gives %s",
        async (_kind, answer) => {
            const path = "/project/s1/a.csv";
            const target = { kind: "ok", root: { kind: "index_root", indexRootId: "s1" }, relative: "a.csv", canonical: path } as const;

            const track = (lineage: WorkspaceReadLineage): void => lineage.track([workspaceReadOf({ target, version: "v2", size: 9, part: {} }, false)]);

            const before = await attest({ answers: { [path]: answer }, tools: track });
            const after = await attest({ answers: { [path]: answer }, laterTools: track });

            const read = [{ path, hash: "version:v2", size: undefined, download: undefined }];
            expect({ before: before.inputs, after: after.inputs }).toEqual({ before: read, after: read });
        },
    );

    it("scenario: A download during the step", async () => {
        const source = { kind: "url", url: "https://example.org/x.fa" } as const;
        const row = { indexRootId: "s1", version: "v1", sizeBytes: 9, requestPath: "x", requestFiles: 1, source, analysisId: "A", reason: "A reference" };
        const names = ["during.fa", "edited.fa", "before.fa"];
        (
            await writeDownloads(
                pool,
                names.map((path) => ({ ...row, fileKey: path, path, requestKey: path })),
            )
        )._unsafeUnwrap();

        const { inputs } = await attest({
            answers: {
                "/project/s1/during.fa": { kind: "unknown", now: { version: "v1", size: 9 } },
                "/project/s1/edited.fa": { kind: "unknown", now: { version: "v2", size: 5 } },
                "/project/s1/before.fa": version("v1", 9),
            },
        });

        expect(inputs).toEqual([
            { path: "/project/s1/during.fa", hash: "version:v1", size: 9, download: source },
            { path: "/project/s1/edited.fa", hash: UNKNOWN_HASH, size: 5, download: undefined },
            { path: "/project/s1/before.fa", hash: "version:v1", size: 9, download: source },
        ]);
    });

    it("asks the registry for no path that is not canonical, and for no record of the harness", async () => {
        const odd = [
            "/project/s1/../s2/a.csv",
            "/B/../C/runs/r1/qc/a.csv",
            "/project/s1/./a.csv",
            "/project/s1//a.csv",
            "/B/.sandbox/r1/log.json",
            "/B//.sandbox/r1/log.json",
        ];

        const { asked, inputs, warnings } = await attest({
            answers: Object.fromEntries([...odd, "/project/s1/a.csv"].map((path) => [path, version("v1", 1)])),
        });

        expect(asked).toEqual(["/project/s1/a.csv"]);
        expect(inputs.map(({ path }) => path)).toEqual(["/project/s1/a.csv"]);
        expect(warnings).toEqual(odd);
    });

    it("loses its edge outside the view of the start of the step", async () => {
        const answers = { "/project/s9/a.csv": version("v1", 1), "/D/runs/r1/qc/work/qc.csv": version("v1", 1) };

        const { inputs, warnings } = await attest({ answers });

        expect(inputs).toEqual([]);
        expect(warnings).toEqual(Object.keys(answers));
    });
});

describe("a read of an output of an analysis that the disk of the step does not hold", () => {
    async function stored(content: string, storedVersion: string): Promise<void> {
        const owner = { kind: "analysis", analysisId: "B", projectId: "P" } as const;
        const path = "runs/r1/qc/work/de.csv";
        const origin = { by: "step", runId: "r1", stepId: "qc", stepTitle: "QC", role: "output", hash: sha(content), artifactType: "output" } as const;
        const item = {
            kind: "file",
            path,
            sizeBytes: content.length,
            format: null,
            columns: null,
            origin: { ...origin, template: null, linkTarget: null },
        } as const;
        (await replaceStepOutputs(pool, owner, { runId: "r1", stepId: "qc" }, [item]))._unsafeUnwrap();
        const place = { analysisId: "B", indexRootId: "s1", folder: "out/B" };
        (await recordStoredFiles(pool, place, [{ path, version: storedVersion, sizeBytes: content.length, fileKey: null }]))._unsafeUnwrap();
    }

    it("scenario: An output of another analysis", async () => {
        await stored("gene,p\n", "v5");

        const { inputs, ranges } = await attest({ answers: { [DE]: version("v5", 7) } });

        expect(inputs).toEqual([{ path: DE, hash: sha("gene,p\n"), size: 7, download: undefined }]);
        expect(ranges).toEqual([]);
    });

    it("scenario: An output with another stored version", async () => {
        await stored("the bytes of now", "v6");
        const relative = DE.slice("/B/".length);
        const answers = { [DE]: version("v5", 7) };

        const readable = await attest({ answers, held: { [relative]: "gene,q\n" }, versions: { [relative]: "v5" } });
        const replaced = await attest({ answers, held: { [relative]: "the bytes of now" }, versions: { [relative]: "v6" } });

        expect(readable.inputs).toEqual([{ path: DE, hash: sha("gene,q\n"), size: 7, download: undefined }]);
        expect(replaced.inputs).toEqual([{ path: DE, hash: UNKNOWN_HASH, size: 7, download: undefined }]);
    });

    it("an output of an earlier run of the own analysis goes the same way", async () => {
        const path = "/A/runs/r1/qc/work/own.csv";

        const { inputs } = await attest({ answers: { [path]: version("1", 3) }, held: { "runs/r1/qc/work/own.csv": "own" } });

        expect(inputs).toEqual([{ path, hash: sha("own"), size: 3, download: undefined }]);
    });

    it("keeps its path when the host cannot give its bytes", async () => {
        const fault = { type: "read_failed", op: "test", cause: new Error("down") } as const;

        const { inputs } = await attest({ answers: { [DE]: version("v9", 7) }, host: { list: () => errAsync(fault) } });

        expect(inputs).toEqual([{ path: DE, hash: UNKNOWN_HASH, size: 7, download: undefined }]);
    });

    it("keeps its path when a tool read a part of it and the registry does not have it", async () => {
        const target = { kind: "ok", root: { kind: "sibling", analysisId: "B" }, relative: "imports/a.csv", canonical: "/B/imports/a.csv" } as const;

        const { inputs } = await attest({ tools: (lineage) => lineage.track([workspaceReadOf({ target, version: "1", size: 9, part: {} }, false)]) });

        expect(inputs).toEqual([{ path: "/B/imports/a.csv", hash: UNKNOWN_HASH, size: undefined, download: undefined }]);
    });
});

describe("a question that fails", () => {
    it("gives the refusal of the registry and changes no input, thus the caller can ask again", async () => {
        const path = "/project/s1/a.csv";
        const { outcome, inputs } = await attest({
            answers: { [path]: { kind: "unknown" } },
            refusal: { reason: "the storage does not answer", suspend: false, transient: true, code: "storage" },
        });

        expect(outcome._unsafeUnwrapErr()).toEqual({
            kind: "failed",
            gate: "ArtifactRegistry.versionsRead",
            reason: "the storage does not answer",
            transient: true,
            code: "storage",
        });
        expect(inputs).toEqual([{ path, hash: "", size: undefined, download: undefined }]);
    });

    it("fails the step when the database does not answer", async () => {
        const broken: Querier = { query: () => Promise.reject(new Error("the database is down")) };

        await expect(attest({ answers: { "/project/s1/a.csv": version("v1", 1) }, db: broken })).rejects.toThrow(
            "the downloads of the project inputs could not be read",
        );
    });
});
