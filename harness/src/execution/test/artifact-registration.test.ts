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
import type { Querier } from "../../state/db.js";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import type { AgentSession } from "../../auth/types.js";
import { ProvenanceCollector } from "../../provenance/collector.js";
import type { ArtifactManifestEntry } from "../../schemas/artifact-manifest.js";
import { registerStepArtifacts } from "../artifact-registration.js";
import type { ArtifactRegistry, ExternalRegistrationResult } from "../artifact-registry.js";
import { presentAt } from "../../lib/present.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { queryStepSummaryPaths, queryStepTemplateArtifacts } from "../../state/artifacts.js";

const RID = "an-1";
const RUN = "run-1";
const STEP = "s1";
const OUT = `runs/${RUN}/${STEP}/output/out.csv`;
const HASH = `sha256:${"a".repeat(64)}`;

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
    scope: { kind: "analysis", analysisId: "analysis-1", projectId: "p1" },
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

describe("registerStepArtifacts — a refusal of the register gate", () => {
    it("returns the refusal as its err, throws nothing, and writes no external id", async () => {
        const statements: string[] = [];
        const db: Querier = {
            query: (query) => {
                statements.push(typeof query === "string" ? query : query.text);
                return Promise.resolve({ rows: [], rowCount: 0 });
            },
        };
        const refusing: ArtifactRegistry = { register: () => errAsync({ reason: "r", suspend: false }), sync: () => okAsync(undefined) };

        const registration = await registerStepArtifacts(
            db,
            refusing,
            { resourceId: RID, runId: RUN, stepId: STEP, artifacts: manifest(), collector: new ProvenanceCollector({ stepId: STEP, runId: RUN }) },
            session,
        );

        expect(registration._unsafeUnwrapErr()).toEqual({
            kind: "refused",
            refusal: { kind: "failed", gate: "ArtifactRegistry.register", reason: "r", transient: false },
        });
        expect(statements.some((sql) => sql.includes("INSERT INTO cortex_artifacts"))).toBe(true);
        expect(statements.some((sql) => sql.includes("SET artifact_id"))).toBe(false);
    });
});

describe("registerStepArtifacts — a failed ledger write", () => {
    it("gives the write failure as its err", async () => {
        const failing: Querier = { query: async () => Promise.reject(new Error("connection terminated")) };

        const registration = await registerStepArtifacts(
            failing,
            registryReturning(accepted),
            { resourceId: RID, runId: RUN, stepId: STEP, artifacts: manifest(), collector: new ProvenanceCollector({ stepId: STEP, runId: RUN }) },
            session,
        );

        const failure = registration._unsafeUnwrapErr();
        expect(failure.kind).toBe("ledger_failed");
        expect(failure.kind === "ledger_failed" && failure.error.op).toBe("artifacts.upsertArtifacts");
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
