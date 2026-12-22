/**
 * `registerStepArtifacts` — a registry's severity verdict is recorded, not trusted.
 *
 * A registry may keep a rejection out of `failed`/`failedCount` when it was
 * never attempted and no bytes are at risk. That judgement is the registry's to
 * make; the record of it is not. The seam is implementable by an embedder, so
 * the harness logs whatever comes back in `notCounted` rather than leaving the
 * only account of a rejection to whichever implementation happens to be wired.
 */

import { describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import type { Querier } from "../../state/db.js";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import type { AgentSession } from "../../auth/types.js";
import { ProvenanceCollector } from "../../provenance/collector.js";
import type { ArtifactManifestEntry } from "../../schemas/artifact-manifest.js";
import { registerStepArtifacts } from "../artifact-registration.js";
import type { ArtifactRegistry, ExternalRegistrationResult } from "../artifact-registry.js";
import { presentAt } from "../../lib/present.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { queryStepSummaryPaths, queryStepTemplateArtifacts } from "../../state/items.js";

const RID = "an-1";
const RUN = "run-1";
const STEP = "s1";
const OUT = `runs/${RUN}/${STEP}/output/out.csv`;
const HASH = `sha256:${"a".repeat(64)}`;
/** No test here writes a file of the step, thus no header reads. */
const STEP_FACTS = { title: "Differential expression", dir: "/absent" };

/** Every write this module makes is fire-and-forget SQL, and none of it is read back. */
const stubDb = (): Querier => ({ query: () => Promise.resolve({ rows: [], rowCount: 0 }) });

const manifest = (): ArtifactManifestEntry[] => [{ stepId: STEP, runId: RUN, path: "output/out.csv", size: 40, type: "output", hash: HASH }];

const registryReturning = (result: ExternalRegistrationResult): ArtifactRegistry => ({ register: () => okAsync(result), sync: () => okAsync(undefined) });

const run = async (result: ExternalRegistrationResult) => {
    const logger = createCapturingLogger();
    const registration = (
        await registerStepArtifacts(
            stubDb(),
            registryReturning(result),
            { resourceId: RID, runId: RUN, stepId: STEP, artifacts: manifest(), collector: new ProvenanceCollector({ stepId: STEP, runId: RUN }) },
            STEP_FACTS,
            session,
            logger,
        )
    )._unsafeUnwrap();
    const rejectionWarnings = logger.records.filter((r) => r.level === "warn" && r.msg.includes("excluded from the failure count"));
    return { registration, rejectionWarnings };
};

const accepted = { registered: [{ path: OUT, externalId: "a-1" }], failed: [], failedCount: 0 };

const session: AgentSession = {
    identity: { user: "tester", org: "org-1" },
    scope: { kind: "analysis", analysisId: RID, projectId: "p1" },
    provenance: { agentId: "artifact-registration", callPath: ["artifact-registration"] },
    auth: {},
};

describe("registerStepArtifacts — uncounted rejections", () => {
    it("logs a rejection the registry excluded, without failing the step over it", async () => {
        const { registration, rejectionWarnings } = await run({
            ...accepted,
            notCounted: [{ path: "data/unused.csv", error: "ArtifactNotReferencedError" }],
        });

        // The step's verdict is untouched: nothing was attempted, so nothing is at risk.
        expect(registration.externalFailed).toBe(0);
        expect(registration.failureDetails).toEqual([]);
        expect(registration.externalRegistered).toBe(1);

        // ...but the rejection is on the record, with enough to check the verdict
        // against what the external system actually said.
        expect(rejectionWarnings).toHaveLength(1);
        expect(presentAt(rejectionWarnings, 0).fields.rejected).toEqual([{ path: "data/unused.csv", error: "ArtifactNotReferencedError" }]);
        // Bound context, so the line is attributable without reading around it.
        expect(presentAt(rejectionWarnings, 0).fields).toMatchObject({ runId: RUN, stepId: STEP });
    });

    it("says nothing when the registry excluded nothing", async () => {
        const { rejectionWarnings } = await run(accepted);
        expect(rejectionWarnings).toEqual([]);
    });

    it("treats an empty exclusion list as nothing to say", async () => {
        const { rejectionWarnings } = await run({ ...accepted, notCounted: [] });
        expect(rejectionWarnings).toEqual([]);
    });

    it("leaves a terminal rejection counted and detailed, alongside an excluded one", async () => {
        const { registration, rejectionWarnings } = await run({
            registered: [],
            failed: [{ path: OUT, error: "leaf transaction rolled back" }],
            failedCount: 1,
            notCounted: [{ path: "data/unused.csv", error: "ArtifactNotReferencedError" }],
        });

        // The fail-fast message is built from `failureDetails`, so the harmless
        // rejection must not appear there next to the one that cost the step.
        expect(registration.externalFailed).toBe(1);
        expect(registration.failureDetails).toEqual([{ path: OUT, error: "leaf transaction rolled back" }]);
        expect(rejectionWarnings).toHaveLength(1);
    });
});

/** The rows of `cortex_items` of the analysis, in path order. */
async function itemsOf(pool: Pool): Promise<Record<string, unknown>[]> {
    const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT path, role, step_title, artifact_type, size_bytes::int AS size, format, columns, hash, artifact_id FROM cortex_items WHERE owner_id = $1 ORDER BY path`,
        [RID],
    );
    return rows;
}

describe("registerStepArtifacts — the items", () => {
    it("writes external ids for 2,500 files in three statements", async () => {
        const { pool, drop } = await withSchema("artifact-registration-pages");
        try {
            const { querier, calls } = countingQuerier(pool);
            const artifacts = Array.from({ length: 2500 }, (_, i): ArtifactManifestEntry => ({
                stepId: STEP,
                runId: RUN,
                path: `output/f${String(i).padStart(4, "0")}.txt`,
                size: 10,
                type: "output",
                hash: HASH,
            }));
            const ids = artifacts.map(({ path }, i) => ({ path: `runs/${RUN}/${STEP}/${path}`, externalId: `a-${i}` }));
            const first = presentAt(ids, 0);
            const duplicate = { ...first, externalId: "a-last" };
            const extra = { path: "data/input.txt", externalId: "a-extra" };
            let callsBeforeIds = 0;
            const registry: ArtifactRegistry = {
                ...registryReturning(accepted),
                register: () => {
                    callsBeforeIds = calls();
                    return okAsync({ registered: [first, duplicate, ...ids.slice(1), extra], failed: [], failedCount: 0 });
                },
            };

            const registration = (
                await registerStepArtifacts(
                    querier,
                    registry,
                    { resourceId: RID, runId: RUN, stepId: STEP, artifacts, collector: new ProvenanceCollector({ stepId: STEP, runId: RUN }) },
                    STEP_FACTS,
                    session,
                )
            )._unsafeUnwrap();

            expect(calls() - callsBeforeIds).toBe(3);
            expect(registration.externalRegistered).toBe(2500);
            expect((await itemsOf(pool)).map(({ artifact_id }) => artifact_id)).toEqual(["a-last", ...ids.slice(1).map(({ externalId }) => externalId)]);
        } finally {
            await drop();
        }
    });

    it("writes the item of each file with its facts and the columns of its header, and the external id that the registry gives", async () => {
        const { pool, drop } = await withSchema("artifact-registration-items");
        const dir = await mkdtemp(join(tmpdir(), "artifact-registration-"));
        try {
            await mkdir(join(dir, "output"));
            await writeFile(join(dir, "output/out.csv"), "gene,padj\nTP53,0.001\n");
            (
                await registerStepArtifacts(
                    pool,
                    registryReturning(accepted),
                    {
                        resourceId: RID,
                        runId: RUN,
                        stepId: STEP,
                        artifacts: [...manifest(), { stepId: STEP, runId: RUN, path: "output/absent.csv", size: 7, type: "output", hash: HASH }],
                        collector: new ProvenanceCollector({ stepId: STEP, runId: RUN }),
                    },
                    { title: "Differential expression", dir },
                    session,
                )
            )._unsafeUnwrap();

            const facts = { role: "output", step_title: "Differential expression", artifact_type: "output", format: "csv", hash: HASH };
            expect(await itemsOf(pool)).toEqual([
                { ...facts, path: `runs/${RUN}/${STEP}/output/absent.csv`, size: 7, columns: null, artifact_id: null },
                { ...facts, path: OUT, size: 40, columns: ["gene", "padj"], artifact_id: "a-1" },
            ]);
        } finally {
            await rm(dir, { recursive: true, force: true });
            await drop();
        }
    });

    it("a refusal of the register gate is an err, and the items stay with no external id", async () => {
        const { pool, drop } = await withSchema("artifact-registration-refusal");
        try {
            const refusing: ArtifactRegistry = { register: () => errAsync({ reason: "r", suspend: false }), sync: () => okAsync(undefined) };

            const registration = await registerStepArtifacts(
                pool,
                refusing,
                { resourceId: RID, runId: RUN, stepId: STEP, artifacts: manifest(), collector: new ProvenanceCollector({ stepId: STEP, runId: RUN }) },
                STEP_FACTS,
                session,
            );

            expect(registration._unsafeUnwrapErr()).toEqual({
                kind: "refused",
                refusal: { kind: "failed", gate: "ArtifactRegistry.register", reason: "r", transient: false },
            });
            expect(await itemsOf(pool)).toMatchObject([{ path: OUT, artifact_id: null }]);
        } finally {
            await drop();
        }
    });
});

describe("registerStepArtifacts — a failed write of the items", () => {
    it("gives the write failure as its err", async () => {
        const failing: Querier = { query: async () => Promise.reject(new Error("connection terminated")) };

        const registration = await registerStepArtifacts(
            failing,
            registryReturning(accepted),
            { resourceId: RID, runId: RUN, stepId: STEP, artifacts: manifest(), collector: new ProvenanceCollector({ stepId: STEP, runId: RUN }) },
            STEP_FACTS,
            session,
        );

        const failure = registration._unsafeUnwrapErr();
        expect(failure.kind).toBe("ledger_failed");
        expect(failure.kind === "ledger_failed" && failure.error.op).toBe("items.upsertStep");
    });
});

describe("registerStepArtifacts — the role and the template of a row", () => {
    it("registers the summary with the step_summary role, and a rendered script with the facts of its template", async () => {
        const { pool, drop } = await withSchema("artifact-registration-template");
        try {
            (await upsertAnalysis(pool, RID, null))._unsafeUnwrap();
            const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
            collector.recordFileToolWrite({
                path: `runs/${RUN}/${STEP}/work/qc.R`,
                hash: HASH,
                size: 10,
                toolName: "run_template",
                invocationId: "inv-1",
                template: {
                    template: "tpl-qc-eda@1.4.0",
                    label: "QC",
                    method: { id: "M-0001", label: "VST and PCA" },
                    snapshot: "sha256:71ac",
                    settings: [{ name: "alpha", value: 0.05, source: "plan" }],
                    overrides: [],
                    environmentMatch: "exact",
                },
            });
            const artifacts: ArtifactManifestEntry[] = [
                { stepId: STEP, runId: RUN, path: "work/qc.R", size: 10, type: "script", hash: HASH },
                { stepId: STEP, runId: RUN, path: "work/pca.csv", size: 10, type: "output", hash: HASH },
                { stepId: STEP, runId: RUN, path: "summary.md", size: 10, type: "output", hash: HASH },
            ];

            (
                await registerStepArtifacts(
                    pool,
                    registryReturning({ registered: [], failed: [], failedCount: 0 }),
                    { resourceId: RID, runId: RUN, stepId: STEP, artifacts, collector },
                    STEP_FACTS,
                    session,
                )
            )._unsafeUnwrap();

            expect((await queryStepSummaryPaths(pool, RID, RUN))._unsafeUnwrap()).toEqual(new Map([[STEP, `runs/${RUN}/${STEP}/summary.md`]]));
            expect((await queryStepTemplateArtifacts(pool, RID, RUN, STEP))._unsafeUnwrap()).toEqual([
                {
                    path: `runs/${RUN}/${STEP}/work/qc.R`,
                    template: {
                        template: "tpl-qc-eda@1.4.0",
                        label: "QC",
                        method: { id: "M-0001", label: "VST and PCA" },
                        snapshot: "sha256:71ac",
                        environmentMatch: "exact",
                    },
                },
            ]);
        } finally {
            await drop();
        }
    });
});
