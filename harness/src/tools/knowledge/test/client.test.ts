import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { CheckResponseSchema, createHttpKnowledgeClient, RecommendResponseSchema, type KnowledgeSituation } from "../client.js";
import { SituationFieldsSchema } from "../situation.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import {
    contractAnswer,
    fakeKnowledgeClient,
    limitAnswer,
    notAssessedCheckAnswer,
    outsideWalkCheckAnswer,
    recommendAnswer,
    SNAPSHOT,
    substituteRenderAnswer,
    substitutionAnswer,
} from "../__fixtures__/fake-client.js";
import { presentAt, presentFind } from "../../../lib/present.js";

const SITUATION: KnowledgeSituation = {
    question: "differential_expression",
    modality: "bulk_rna_seq",
    data_state: "counts",
    organism: "human",
    n_groups: 2,
    n_per_group_min: 6,
    n_per_group_max: 6,
    paired: false,
    batch: "none",
};

/** The requests the stub served, for the assertions on the route, the method, and the body. */
const served: { method: string; pathname: string; body?: Record<string, unknown> }[] = [];

const OTHER_DIGEST = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

/** A contract whose slot states `"default": null`, the wire form of a slot with no default. */
function nullDefaultContract() {
    return {
        ...contractAnswer(),
        parameters: [{ name: "label_column", type: "string", description: "The sample table column with the label.", adaptable: true, default: null }],
    };
}

/** A stub of the service: one route per behavior the client must classify. */
function stubService() {
    return Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
            const url = new URL(request.url);
            const body = request.method === "POST" ? parseUnknownRecord(await request.clone().json()) : undefined;
            served.push({ method: request.method, pathname: url.pathname, body });
            if (request.headers.get("authorization") !== "Bearer secret") return Response.json({ error: "unauthorized" }, { status: 401 });
            // A pin on another release refuses every operation with the served digest, before any work.
            if (body?.expected_snapshot === OTHER_DIGEST) {
                return Response.json(
                    { error: "snapshot_mismatch", message: "the service serves another snapshot", expected: OTHER_DIGEST, served: SNAPSHOT },
                    { status: 409 },
                );
            }
            const templatePath = "/v1/templates/";
            const templateId = url.pathname.startsWith(templatePath) ? url.pathname.slice(templatePath.length) : undefined;
            if (request.method === "GET" && templateId !== undefined && templateId.length > 0) {
                const id = decodeURIComponent(templateId);
                if (id === "tpl-boom") return Response.json({ error: "server", message: "boom" }, { status: 500 });
                if (id === "tpl-null-default") return Response.json(nullDefaultContract());
                if (id !== "tpl-deseq2-two-group") return Response.json({ error: "not_found", message: "no such template in this snapshot" }, { status: 404 });
                return Response.json({ ...contractAnswer(), step_types: ["model_design"], environment: [] });
            }
            if (url.pathname === "/v1/recommend") {
                const body = z.object({ situation: SituationFieldsSchema }).parse(await request.json());
                if (body.situation.n_groups === 99) {
                    return Response.json(
                        { error: "validation", message: "bad field", issues: [{ field: "n_groups", message: "too many", permitted: ["2"] }] },
                        { status: 400 },
                    );
                }
                return Response.json(recommendAnswer());
            }
            if (url.pathname === "/v1/check") {
                const body = z.object({ steps: z.array(z.object({ step_type: z.string() })) }).parse(await request.json());
                const draftsEnrichment = body.steps.some((step) => step.step_type === "enrichment");
                return Response.json(draftsEnrichment ? outsideWalkCheckAnswer() : notAssessedCheckAnswer());
            }
            if (url.pathname === "/v1/template/render") {
                const body = z.object({ template: z.string() }).parse(await request.json());
                if (body.template === "tpl-x") return Response.json({ error: "server", message: "boom" }, { status: 500 });
                return Response.json(substituteRenderAnswer());
            }
            return Response.json({ error: "not_found" }, { status: 404 });
        },
    });
}

describe("createHttpKnowledgeClient", () => {
    let server: ReturnType<typeof stubService>;
    beforeAll(() => {
        server = stubService();
    });
    afterAll(async () => {
        await server.stop(true);
    });

    function client(apiKey = "secret") {
        return createHttpKnowledgeClient({ baseUrl: `http://127.0.0.1:${String(server.port)}/`, apiKey, maxRetries: 0, timeoutMs: 5_000 });
    }

    it("posts the situation with the bearer key and parses the answer", async () => {
        const answer = await client().recommend({ ...SITUATION, import_state: "unknown", classifier: false });
        expect(answer.match).toBe("applicable");
        if (answer.match !== "applicable") return;
        expect(answer.claims.map((view) => view.id)).toContain("R-0001@e7d0");
        const de = presentFind(answer.procedure, (step) => step.step === "differential_expression");
        expect(de.alternatives?.[0]?.rules).toEqual(["R-0001@e7d0"]);
        const adjust = presentFind(answer.procedure, (step) => step.step === "multiple_testing");
        expect(adjust.conflicts).toEqual([
            {
                parameter: "independent_filtering",
                entries: [
                    { rule: "R-0010@2b3c", value: true },
                    { rule: "R-0166@4d5e", value: false },
                ],
            },
        ]);
    });

    it("parses a substitution and a language limit on a step", () => {
        const substituted = RecommendResponseSchema.parse(substitutionAnswer());
        const enrichment = presentFind(substituted.procedure, (step) => step.step === "enrichment");
        expect(enrichment.substitution).toEqual({
            for: "M-0034",
            label: "Per-sample set scores with a linear model",
            template: "tpl-decoupler-scores@1.0.0",
        });
        const limited = RecommendResponseSchema.parse(limitAnswer());
        const de = presentFind(limited.procedure, (step) => step.step === "differential_expression");
        expect(de.limit).toEqual({
            requested_language: "python",
            reason: "no Python template of M-0001 honors pairing",
            skipped: [{ template: "tpl-pydeseq2-two-group@1.0.0", missing: ["pairing"] }],
        });
        expect(
            RecommendResponseSchema.safeParse({ ...limitAnswer(), procedure: [{ ...de, limit: { ...de.limit, requested_language: "julia" } }] }).success,
        ).toBe(false);
        // A slot refusal of the rules rides beside the missing requirements.
        const refused = RecommendResponseSchema.parse({
            ...limitAnswer(),
            procedure: [
                {
                    ...de,
                    limit: {
                        ...de.limit,
                        skipped: [{ template: "tpl-pydeseq2-two-group@1.0.0", missing: [], refused: "the slot lfc_shrink takes one of apeglm, none" }],
                    },
                },
            ],
        });
        expect(presentAt(refused.procedure, 0).limit?.skipped[0]?.refused).toBe("the slot lfc_shrink takes one of apeglm, none");
    });

    it("parses the render answer with the method and the method of record of a substitute", async () => {
        const answer = await client().render("tpl-decoupler-scores@1.0.0", {});
        expect("ok" in answer && answer.ok).toBe(true);
        if (!("ok" in answer)) return;
        expect(answer.template.method).toEqual({ id: "M-0059", label: "Per-sample activity scores with a two-sample test" });
        expect(answer.template.substitute_for).toEqual({ id: "M-0034", label: "Per-sample set scores with a linear model" });
        expect(answer.template.language).toBe("python");
    });

    it("sends the pin of the plan on each operation, and classifies a 409 as a snapshot mismatch with the served digest", async () => {
        const pinned = await client().recommend(SITUATION, "concise", undefined, SNAPSHOT.digest);
        expect(pinned.match).toBe("applicable");
        expect(served.at(-1)?.body?.expected_snapshot).toBe(SNAPSHOT.digest);
        const check = await client().check(SITUATION, [{ step_type: "differential_expression", method: "DESeq2 Wald" }], SNAPSHOT.digest);
        expect("ok" in check).toBe(true);
        expect(served.at(-1)?.body?.expected_snapshot).toBe(SNAPSHOT.digest);

        const mismatch = await client().render("tpl-deseq2-two-group", {}, undefined, { expectedSnapshot: OTHER_DIGEST });
        expect(mismatch).toEqual({ match: "snapshot_mismatch", message: "the service serves another snapshot", expected: OTHER_DIGEST, served: SNAPSHOT });
        const checkMismatch = await client().check(SITUATION, [{ step_type: "differential_expression", method: "DESeq2 Wald" }], OTHER_DIGEST);
        expect(checkMismatch.match).toBe("snapshot_mismatch");
        const recommendMismatch = await client().recommend(SITUATION, undefined, undefined, OTHER_DIGEST);
        expect(recommendMismatch.match).toBe("snapshot_mismatch");
    });

    it("sends the step and the claims of a render, and parses the local slots of the answer and of the contract", async () => {
        const answer = await client().render("tpl-decoupler-scores@1.0.0", { lfc_shrink: "ashr" }, undefined, { step: "T1S2", claims: ["R-0001@e7d0"] });
        expect(served.at(-1)?.body).toMatchObject({
            template: "tpl-decoupler-scores@1.0.0",
            slots: { lfc_shrink: "ashr" },
            step: "T1S2",
            claims: ["R-0001@e7d0"],
        });
        expect(served.at(-1)?.body?.expected_snapshot).toBeUndefined();
        if (!("ok" in answer)) throw new Error("expected a render");
        expect(answer.local_slots).toEqual(["counts_path"]);
        expect(answer.slots[0]).toMatchObject({ name: "counts_path", source: "local" });
        const contract = await client().contract("tpl-deseq2-two-group");
        if (!("parameters" in contract)) throw new Error("expected a contract");
        expect(contract.parameters.find((slot) => slot.name === "counts_path")?.local).toBe(true);
        expect(contract.parameters.find((slot) => slot.name === "lfc_shrink")?.local).toBeUndefined();
    });

    it("classifies a 400 as rejected with the field and the permitted values", async () => {
        const answer = await client().recommend({ ...SITUATION, n_groups: 99 });
        expect(answer).toEqual({ match: "rejected", message: "bad field", issues: [{ field: "n_groups", message: "too many", permitted: ["2"] }] });
    });

    it("classifies a 401, a 500, and an unreachable host as unavailable", async () => {
        const unauthorized = await client("wrong").check(SITUATION, [{ step_type: "differential_expression", method: "DESeq2" }]);
        expect(unauthorized.match).toBe("unavailable");
        const failed = await client().render("tpl-x", {});
        expect(failed.match).toBe("unavailable");
        const dead = createHttpKnowledgeClient({ baseUrl: "http://127.0.0.1:9", apiKey: "k", maxRetries: 0, timeoutMs: 2_000 });
        const answer = await dead.recommend(SITUATION);
        expect(answer.match).toBe("unavailable");
    });

    it("classifies a service that takes the connection and never answers as unavailable, for each operation", async () => {
        // A refused connection fails fast. A service that hangs is the case that can stop a run, thus each
        // operation must come back at the timeout.
        // With no hostname, macOS gives a port that another server holds on 127.0.0.1, and that server gets the requests.
        const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
        try {
            const hung = createHttpKnowledgeClient({ baseUrl: `http://127.0.0.1:${String(silent.port)}`, apiKey: "k", maxRetries: 0, timeoutMs: 200 });
            const answers = await Promise.all([
                hung.recommend(SITUATION),
                hung.check(SITUATION, [{ step_type: "differential_expression", method: "DESeq2" }]),
                hung.render("tpl-x", {}),
                hung.contract("tpl-x"),
            ]);
            expect(answers.map((answer) => ("match" in answer ? answer.match : "answered"))).toEqual([
                "unavailable",
                "unavailable",
                "unavailable",
                "unavailable",
            ]);
        } finally {
            await silent.stop(true);
        }
    });

    it("gets the contract by the template id with the bearer key and parses every slot", async () => {
        served.length = 0;
        const answer = await client().contract("tpl-deseq2-two-group@1.0.0");
        expect(served).toEqual([{ method: "GET", pathname: "/v1/templates/tpl-deseq2-two-group" }]);
        expect("id" in answer).toBe(true);
        if (!("id" in answer)) return;
        expect(answer.id).toBe("tpl-deseq2-two-group");
        expect(answer.version).toBe("1.0.0");
        expect(answer.method).toBe("M-0001");
        expect(answer.parameters.map((slot) => slot.name)).toEqual([
            "counts_path",
            "metadata_path",
            "condition_column",
            "design",
            "min_count",
            "min_samples",
            "alpha",
            "lfc_shrink",
            "covariates",
        ]);
        expect(answer.parameters.find((slot) => slot.name === "alpha")).toMatchObject({ adaptable: false, default: 0.05 });
        expect(answer.parameters.find((slot) => slot.name === "lfc_shrink")?.enum).toEqual(["apeglm", "ashr", "none"]);
        expect(answer.parameters.find((slot) => slot.name === "design")?.pattern).toBe("condition\\s*$");
        expect(answer.parameters.find((slot) => slot.name === "min_samples")?.required).toBe(false);
        expect(answer.inputs?.map((input) => input.path)).toEqual(["{{counts_path}}", "{{metadata_path}}"]);
        expect(answer.outputs).toEqual([{ name: "results", path: "output/de_results.csv", description: "One row per tested gene." }]);
        // The fields the service adds beside the typed ones pass through the loose remainder.
        expect(answer).toMatchObject({ step_types: ["model_design"] });
    });

    it("reads a null default of a slot as no default, thus the slot is required", async () => {
        const answer = await client().contract("tpl-null-default@1.0.0");
        expect("id" in answer).toBe(true);
        if (!("id" in answer)) return;
        const parameter = answer.parameters[0];
        expect(parameter?.name).toBe("label_column");
        expect(parameter?.default).toBeUndefined();
        expect(parameter?.required).toBeUndefined();
    });

    it("classifies a 404 on the contract route as rejected naming the template field", async () => {
        const answer = await client().contract("tpl-missing@1.0.0");
        expect(answer).toEqual({
            match: "rejected",
            message: "no such template in this snapshot",
            issues: [{ field: "template", message: "no such template in this snapshot" }],
        });
    });

    it("classifies a 500 on the contract route as unavailable", async () => {
        const answer = await client().contract("tpl-boom");
        expect(answer.match).toBe("unavailable");
    });

    it("exposes the same contract operation on the fake client and records the call", async () => {
        const { client: fake, calls } = fakeKnowledgeClient();
        const answer = await fake.contract("tpl-deseq2-two-group@1.0.0");
        expect(calls.contract).toEqual([{ template: "tpl-deseq2-two-group@1.0.0" }]);
        expect(answer).toEqual(contractAnswer());
        const { client: rejecting } = fakeKnowledgeClient({ contract: { match: "rejected", message: "no such template", issues: [{ field: "template" }] } });
        expect((await rejecting.contract("tpl-missing")).match).toBe("rejected");
    });

    it("parses the check answer with the steps it did not assess", async () => {
        const answer = await client().check(SITUATION, [
            { step_type: "differential_expression", method: "DESeq2", method_id: "M-0001" },
            { step_type: "shrink_lfc", method: "apeglm" },
        ]);
        expect(answer).toMatchObject({ ok: true, snapshot: SNAPSHOT });
        if (!("ok" in answer)) return;
        expect(answer.not_assessed).toEqual([
            {
                step_type: "shrink_lfc",
                reason: "no_rule",
                message: "No rule of the snapshot covers shrink_lfc in this situation. The check did not assess it.",
            },
        ]);
    });

    it("parses the steps outside the walk of the question in a check answer, and an answer with no such key", async () => {
        const answer = await client().check(SITUATION, [{ step_type: "enrichment", method: "Over-representation analysis", method_id: "M-0011" }]);
        if (!("ok" in answer)) throw new Error("expected a check answer");
        expect(answer.outside_walk).toEqual(outsideWalkCheckAnswer().outside_walk);
        // A service that does not know the key sends none.
        const older = await client().check(SITUATION, [{ step_type: "shrink_lfc", method: "apeglm" }]);
        if (!("ok" in older)) throw new Error("expected a check answer");
        expect(older.ok).toBe(true);
        expect(older.outside_walk).toBeUndefined();
        // An entry names the extra analysis only when one adds the step, and it always carries its message.
        const noRequest = { step_type: "cohort_assembly", message: "No request adds the step." };
        expect(CheckResponseSchema.parse({ ...outsideWalkCheckAnswer(), outside_walk: [noRequest] }).outside_walk).toEqual([noRequest]);
        expect(CheckResponseSchema.safeParse({ ...outsideWalkCheckAnswer(), outside_walk: [{ step_type: "enrichment" }] }).success).toBe(false);
    });

    it("sends preferences on POST /v1/check when provided and omits them when absent", async () => {
        await client().check(SITUATION, [{ step_type: "differential_expression", method: "DESeq2" }], SNAPSHOT.digest, { language: "python" });
        expect(served.at(-1)?.body?.preferences).toEqual({ language: "python" });
        expect(served.at(-1)?.body?.expected_snapshot).toBe(SNAPSHOT.digest);
        await client().check(SITUATION, [{ step_type: "differential_expression", method: "DESeq2" }]);
        expect(served.at(-1)?.body?.preferences).toBeUndefined();
    });

    it("parses template_label, settings_not_declared_by_template, and required conflicts on a recommend response", () => {
        const base = recommendAnswer();
        const procedure = base.procedure.map((step) =>
            step.step === "differential_expression"
                ? {
                      ...step,
                      template_label: "Two-group DESeq2 Wald test",
                      settings_not_declared_by_template: ["contrast_plan"],
                  }
                : step.step === "multiple_testing"
                  ? {
                        ...step,
                        conflicts: [
                            {
                                parameter: "independent_filtering",
                                entries: [
                                    { rule: "R-0010@2b3c", value: true },
                                    { rule: "R-0166@4d5e", value: false },
                                ],
                                required: true,
                            },
                        ],
                    }
                  : step,
        );
        const parsed = RecommendResponseSchema.parse({ ...base, procedure });
        const de = presentFind(parsed.procedure, (step) => step.step === "differential_expression");
        expect(de.template_label).toBe("Two-group DESeq2 Wald test");
        expect(de.settings_not_declared_by_template).toEqual(["contrast_plan"]);
        const mt = presentFind(parsed.procedure, (step) => step.step === "multiple_testing");
        expect(mt.conflicts?.[0]?.required).toBe(true);
    });
});
