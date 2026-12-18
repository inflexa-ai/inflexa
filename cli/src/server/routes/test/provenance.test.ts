import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    applyProvEvent,
    applyProvEventDelta,
    auditProvPhi,
    computeChainHash,
    PROV_UNIFY_OPTIONS,
    seedProvSeenState,
    signHexDigest,
} from "@inflexa-ai/prov-kernel";
import { Hono } from "hono";
import { z } from "zod";

import { appendPendingProvenanceEvent, commitProvenanceChainLink, insertAnchor } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { defaultOutputSubdir, invalidateWorkspaceRoot } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { writeFileSync } from "node:fs";
import { provModel, provSubject } from "../../../modules/prov/document.ts";
import { readChainHeadAnchor, resetChainHeadsForTests } from "../../../modules/prov/head_anchor.ts";
import { resetProvenanceRecorderForTests } from "../../../modules/prov/prov.ts";
import { loadOrGenerateKeypair, resetSigningForTests } from "../../../modules/prov/signing.ts";
import { resetTrustedKeysForTests } from "../../../modules/prov/trust.ts";
import { verifyExportFile } from "../../../modules/prov/verify_file.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import type { Analysis } from "../../../types/analysis.ts";
import type { ProvActor, ProvCommandRef, ProvStepRef } from "../../../types/prov.ts";
import type { ServerEnv } from "../../http.ts";
import { provenanceRoutes } from "../provenance.ts";
import { parsedJson } from "../../../test_support/json.ts";

// The routes alone, mounted at their path with no bearer check and no analysis guard: `app.test.ts`
// covers those. A test that computes on a body parses the fields that it reads.
const treeLineage = z.looseObject({ format: z.literal("tree"), text: z.string() });
const jsonLineage = z.looseObject({ format: z.literal("json"), lineage: z.looseObject({ nodes: z.record(z.string(), z.looseObject({ kind: z.string() })) }) });
const runsListSchema = z.object({
    runs: z.array(
        z.object({
            qn: z.string(),
            runId: z.string(),
            status: z.string().optional(),
            planSummary: z.string().optional(),
        }),
    ),
});
const app = new Hono<ServerEnv>().route("/api/v1/analyses/:analysisId/provenance", provenanceRoutes());

const ANALYSIS: Analysis = {
    id: "ana-1",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    name: asStr256("Prov Analysis"),
    slug: "prov-analysis",
    anchorId: "anc-1",
    projectId: "p1",
};

const PLACEHOLDER_HASH = "ab".repeat(32);
const PLACEHOLDER_SIG = "cd".repeat(64);

async function seedSignedAnalysisLink(actor: ProvActor): Promise<void> {
    const doc = provModel.freshDocument(provSubject(ANALYSIS));
    applyProvEvent(provModel, doc, { type: "analysis_created", analysisId: ANALYSIS.id, actor });
    const payloadJson = doc.unified(PROV_UNIFY_OPTIONS).serialize("json");
    const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
    const chainHash = (await computeChainHash(null, payloadJson))._unsafeUnwrap();
    const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();
    commitProvenanceChainLink({
        seq: 1,
        payloadJson,
        prevChainHash: null,
        chainHash,
        signature,
        analysisId: ANALYSIS.id,
        maxPendingId: null,
    })._unsafeUnwrap();
}

let home = "";

/** The analysis row, under an anchor folder that holds its marker, thus its output folder resolves. */
async function seedAnalysis(): Promise<void> {
    (await writeMarker(home, ANALYSIS.anchorId))._unsafeUnwrap();
    insertAnchor({ id: ANALYSIS.anchorId, createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis(ANALYSIS);
}

/** A stored document in which one command of a step wrote `runs/r1/s1/out.csv`. The chain columns are placeholders unless signed. */
function storeLineageDocument(extraRuns: readonly string[] = []): void {
    const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
    const step: ProvStepRef = { runId: "r1", stepId: "s1" };
    const out = { path: "runs/r1/s1/out.csv", hash: "hashOut0001" };
    const command: ProvCommandRef = { kind: "command", command: "python make.py", exitCode: 0, outputs: [out], inputs: [] };
    const model = "anthropic/claude-sonnet-4-5";
    const doc = provModel.freshDocument(provSubject(ANALYSIS));
    applyProvEvent(provModel, doc, { type: "run_started", analysisId: ANALYSIS.id, actor: system, run: { runId: "r1", planSummary: "plan", startedAtMs: 1 } });
    applyProvEvent(provModel, doc, {
        type: "step_completed",
        analysisId: ANALYSIS.id,
        actor: system,
        outcome: { runId: "r1", stepId: "s1", status: "completed", completedAtMs: 2, durationMs: 1 },
        model,
    });
    applyProvEvent(provModel, doc, { type: "command_executed", analysisId: ANALYSIS.id, actor: system, step, command, model });
    applyProvEvent(provModel, doc, {
        type: "file_written",
        analysisId: ANALYSIS.id,
        actor: system,
        model,
        file: { ...out, size: 10, producer: "command" },
        generation: "command",
        step,
    });
    for (const runId of extraRuns) {
        applyProvEvent(provModel, doc, {
            type: "run_started",
            analysisId: ANALYSIS.id,
            actor: system,
            run: { runId, planSummary: `plan-${runId}`, startedAtMs: 2 },
        });
    }
    commitProvenanceChainLink({
        seq: 1,
        payloadJson: doc.unified(PROV_UNIFY_OPTIONS).serialize("json"),
        prevChainHash: null,
        chainHash: PLACEHOLDER_HASH,
        signature: PLACEHOLDER_SIG,
        analysisId: ANALYSIS.id,
        maxPendingId: null,
    })._unsafeUnwrap();
}

function post(path: string, body: unknown): Promise<Response> {
    return Promise.resolve(
        app.request(`/api/v1/analyses/${ANALYSIS.id}/provenance/${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }),
    );
}

function get(path: string): Promise<Response> {
    return Promise.resolve(app.request(`/api/v1/analyses/${ANALYSIS.id}/provenance/${path}`));
}

beforeEach(async () => {
    freshDb();
    resetProvenanceRecorderForTests();
    invalidateWorkspaceRoot();
    home = mkdtempSync(join(tmpdir(), "inflexa-prov-route-"));
    // Isolated signing key, trust store, and head anchor for this test only.
    resetSigningForTests(join(home, "prov_key.json"));
    resetTrustedKeysForTests(join(home, "prov_trusted_keys.json"));
    resetChainHeadsForTests(join(home, "prov_chain_heads.json"));
    await seedAnalysis();
});

afterEach(() => {
    resetProvenanceRecorderForTests();
    resetSigningForTests(null);
    resetTrustedKeysForTests(null);
    resetChainHeadsForTests(null);
    rmSync(home, { recursive: true, force: true });
});

describe("POST {A}/provenance/export", () => {
    test("a PROV-JSON export lands in the output folder with its signed attestation", async () => {
        const response = await post("export", { format: "prov-json" });

        expect(response.status).toBe(200);
        const path = join(home, defaultOutputSubdir(ANALYSIS.slug), "provenance.json");
        expect(await jsonBody(response)).toEqual({ path, attestationPath: `${path}.sig.json` });
        expect(existsSync(path)).toBe(true);
        expect(parsedJson(readFileSync(`${path}.sig.json`, "utf8"), z.json())).toHaveProperty("payloadType", "application/json; profile=prov-json");
    });

    test("a PROV-N export has no attestation, and an absolute `output` is written as given", async () => {
        const output = join(home, "elsewhere.provn");

        const response = await post("export", { format: "prov-n", output });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ path: output });
        expect(existsSync(output)).toBe(true);
        expect(existsSync(`${output}.sig.json`)).toBe(false);
    });

    test("a de-identified PROV-JSON export omits inflexa:email, signs the de-identified bytes, and passes both audit and verify-file", async () => {
        const user: ProvActor = { kind: "user", id: "researcher@hospital.org", email: "researcher@hospital.org" };
        await seedSignedAnalysisLink(user);

        const output = join(home, "zero-phi.json");
        const response = await post("export", { format: "prov-json", output, deidentify: true });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ path: output, attestationPath: `${output}.sig.json` });
        const exported = readFileSync(output, "utf8");
        expect(exported).not.toContain("researcher@hospital.org");
        expect(exported).not.toContain("inflexa:email");
        expect(auditProvPhi(exported)._unsafeUnwrap().passed).toBe(true);
        expect(await verifyExportFile(output)).toEqual({ status: "valid" });
    });

    test("POST /export refuses to attest a provenance_chain whose payload_json was tampered into forged valid PROV-JSON (23, DB-23)", async () => {
        const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
        await seedSignedAnalysisLink(system);

        // Replace payload_json offline with forged-but-valid PROV-JSON while keeping chain_hash & signature unchanged.
        const { db } = await import("../../../db/primary.ts");
        const conn = db()._unsafeUnwrap();
        conn.run("DROP TRIGGER trg_prov_chain_no_update");
        const forgedJson = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            entity: { "inflexa:analysis-ana-1": { "prov:type": "inflexa:Analysis", "inflexa:name": "Forged" } },
        });
        conn.query("UPDATE provenance_chain SET payload_json = ? WHERE analysis_id = ? AND seq = 1").run(forgedJson, ANALYSIS.id);

        const output = join(home, "forged-export.json");
        const res = await post("export", { format: "prov-json", output });
        expect(res.status).toBe(500);
        expect(z.object({ message: z.string() }).parse(await jsonBody(res)).message).toContain("Stored provenance is corrupt:");
        expect(existsSync(output)).toBe(false);
        expect(existsSync(`${output}.sig.json`)).toBe(false);
    });

    test("malformed prov_key.json fails closed on both GET /verify and POST /export without regenerating the file (30, F23)", async () => {
        const keyPath = join(home, "prov_key.json");
        writeFileSync(keyPath, "{corrupt json", { mode: 0o600 });
        resetSigningForTests(keyPath);

        // Even with a valid signed chain committed under a prior key, GET /verify and POST /export fail closed without overwriting prov_key.json.
        const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
        const doc = provModel.freshDocument(provSubject(ANALYSIS));
        applyProvEvent(provModel, doc, { type: "analysis_created", analysisId: ANALYSIS.id, actor: system });
        const payloadJson = doc.unified(PROV_UNIFY_OPTIONS).serialize("json");
        const chainHash = (await computeChainHash(null, payloadJson))._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            payloadJson,
            prevChainHash: null,
            chainHash,
            signature: PLACEHOLDER_SIG,
            analysisId: ANALYSIS.id,
            maxPendingId: null,
        })._unsafeUnwrap();

        const verifyRes = await get("verify");
        expect(verifyRes.status).toBe(200);
        expect(await jsonBody(verifyRes)).toMatchObject({ status: "verify-error" });
        expect(readFileSync(keyPath, "utf8")).toBe("{corrupt json");

        const output = join(home, "corrupt-key-export.json");
        const exportRes = await post("export", { format: "prov-json", output });
        expect(exportRes.status).toBe(500);
        expect(existsSync(output)).toBe(false);
        expect(existsSync(`${output}.sig.json`)).toBe(false);
        expect(readFileSync(keyPath, "utf8")).toBe("{corrupt json");
    });

    test("an unknown format, relative `output`, or invalid deidentify options is 400 `validation_error`", async () => {
        for (const body of [
            { format: "xml" },
            { format: "prov-json", output: "relative.json" },
            { format: "prov-json", opaqueActorId: "analyst-1" },
            { format: "prov-json", deidentify: true, opaqueActorId: "leak@hospital.org" },
            {},
        ]) {
            const response = await post("export", body);
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ error: "validation_error" });
        }
    });

    test("an analysis that does not exist is 404 `not_found`", async () => {
        const response = await app.request("/api/v1/analyses/nope/provenance/export", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ format: "prov-json" }),
        });

        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found" });
    });
});

describe("GET {A}/provenance/verify", () => {
    test("gives the verdict of the kernel on the stored chain", async () => {
        const empty = await get("verify");
        expect(empty.status).toBe(200);
        expect(await jsonBody(empty)).toEqual({ status: "empty" });

        storeLineageDocument();
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        // The placeholder chain hash cannot match the bytes, which is the verdict a changed document gets.
        expect(await jsonBody(get("verify"))).toHaveProperty("status", "tampered");
    });

    test("drains pending spool events before verifying so unsealed events seal cleanly", async () => {
        const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
        const seen = seedProvSeenState(ANALYSIS.id, [])._unsafeUnwrap();
        const delta = applyProvEventDelta(
            provModel,
            seen,
            { type: "analysis_created", analysisId: ANALYSIS.id, actor: system },
            provSubject(ANALYSIS),
        )._unsafeUnwrap();
        appendPendingProvenanceEvent(ANALYSIS.id, delta)._unsafeUnwrap();

        const res = await get("verify");
        expect(res.status).toBe(200);
        expect(await jsonBody(res)).toEqual({ status: "valid" });
    });
});

describe("GET {A}/provenance/lineage", () => {
    test("an analysis with no recorded provenance is 404 with the way forward", async () => {
        const response = await get("lineage?ref=out.csv");

        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found", message: 'No provenance recorded for "Prov Analysis" yet — run an analysis first.' });
    });

    test("walks a file back to the command that wrote it, as a tree or as the flat graph", async () => {
        storeLineageDocument();

        const tree = treeLineage.parse(await jsonBody(get("lineage?ref=runs/r1/s1/out.csv")));
        expect(tree.format).toBe("tree");
        expect(tree.text).toContain("runs/r1/s1/out.csv");
        expect(tree.text).toContain("python make.py");

        const json = jsonLineage.parse(await jsonBody(get("lineage?ref=runs/r1/s1/out.csv&format=json")));
        expect(json.format).toBe("json");
        expect(Object.values(json.lineage.nodes).some((n) => n.kind === "command")).toBe(true);
    });

    test("a ref that matches nothing is 404 with the known files", async () => {
        storeLineageDocument();

        const response = await get("lineage?ref=no-such-file.txt");

        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found", details: { knownPaths: ["runs/r1/s1/out.csv"] } });
    });

    test("a bad format, a bad depth, or no ref is 400 `validation_error` before any read", async () => {
        const format = await get("lineage?ref=x&format=svg");
        expect(format.status).toBe(400);
        expect(await format.json()).toMatchObject({ error: "validation_error", message: 'Unknown format "svg". Use "tree", "json", "dot", or "mermaid".' });

        for (const query of ["lineage?ref=x&depth=0", "lineage?ref=x&depth=two", "lineage"]) {
            const response = await get(query);
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ error: "validation_error" });
        }
    });

    test("a bad depth names the query parameter of the route, not a flag of the CLI", async () => {
        const response = await get("lineage?ref=x&depth=0");

        expect(await response.json()).toMatchObject({ error: "validation_error", message: '`depth` must be a positive integer, got "0".' });
    });
});

describe("GET {A}/provenance/runs and /runs/:runId", () => {
    test("lists empty runs when no provenance exists, and lists recorded runs when stored", async () => {
        const emptyRes = await get("runs");
        expect(emptyRes.status).toBe(200);
        expect(runsListSchema.parse(await jsonBody(emptyRes))).toEqual({ runs: [] });

        storeLineageDocument(["run-beta"]);
        const res = await get("runs");
        expect(res.status).toBe(200);
        const parsed = runsListSchema.parse(await jsonBody(res));
        expect(parsed.runs.map((r) => r.runId)).toEqual(["r1", "run-beta"]);
    });

    test("summarizes a run in tree, json, dot, and mermaid formats", async () => {
        storeLineageDocument();

        const tree = await jsonBody(get("runs/r1"));
        expect(tree).toMatchObject({ format: "tree" });
        expect(z.object({ text: z.string() }).parse(tree).text).toContain("python make.py");

        const json = await jsonBody(get("runs/r1?format=json"));
        expect(json).toMatchObject({ format: "json", summary: { run: { runId: "r1" } } });

        const dot = await jsonBody(get("runs/r1?format=dot"));
        expect(dot).toMatchObject({ format: "dot" });
        expect(z.object({ text: z.string() }).parse(dot).text).toContain("digraph run_provenance");

        const mermaid = await jsonBody(get("runs/r1?format=mermaid"));
        expect(mermaid).toMatchObject({ format: "mermaid" });
        expect(z.object({ text: z.string() }).parse(mermaid).text).toContain("flowchart LR");
    });

    test("returns 404 with knownRuns on miss, 409 on ambiguous prefix, and 400 on bad format", async () => {
        storeLineageDocument(["run-alpha", "run-amber"]);

        const runRefEntry = z.object({ runId: z.string() });
        const missing = await get("runs/no-such-run");
        expect(missing.status).toBe(404);
        const missingBody = z.object({ error: z.literal("not_found"), details: z.object({ knownRuns: z.array(runRefEntry) }) }).parse(await jsonBody(missing));
        expect(missingBody.details.knownRuns.map((r) => r.runId)).toEqual(["r1", "run-alpha", "run-amber"]);

        const ambiguous = await get("runs/run-a");
        expect(ambiguous.status).toBe(409);
        const ambiguousBody = z
            .object({ error: z.literal("conflict"), details: z.object({ candidates: z.array(runRefEntry) }) })
            .parse(await jsonBody(ambiguous));
        expect(ambiguousBody.details.candidates.map((r) => r.runId)).toEqual(["run-alpha", "run-amber"]);

        const badFmt = await get("runs/r1?format=yaml");
        expect(badFmt.status).toBe(400);
        expect(await jsonBody(badFmt)).toMatchObject({ error: "validation_error" });
    });
});

describe("fail-closed corrupt, rolled-back, and unsealed provenance routes (R3, R6, R7)", () => {
    test("all four read/export routes return an explicit corruption message when stored provenance is corrupt", async () => {
        commitProvenanceChainLink({
            seq: 1,
            payloadJson: "{corrupt-prov-json",
            prevChainHash: null,
            chainHash: PLACEHOLDER_HASH,
            signature: PLACEHOLDER_SIG,
            analysisId: ANALYSIS.id,
            maxPendingId: null,
        })._unsafeUnwrap();

        const output = join(home, "should-not-write.json");
        const responses = await Promise.all([post("export", { format: "prov-json", output }), get("lineage?ref=out.csv"), get("runs"), get("runs/r1")]);
        for (const res of responses) {
            expect(res.status).toBe(500);
            const body = z.object({ error: z.literal("internal_error"), message: z.string() }).parse(await jsonBody(res));
            expect(body.message).toContain("Stored provenance is corrupt:");
        }
        expect(existsSync(output)).toBe(false);
        expect(existsSync(`${output}.sig.json`)).toBe(false);
    });

    test("rolled-back DB against prov_chain_heads.json fails closed across export, lineage, and run routes", async () => {
        storeLineageDocument();
        // External anchor claims seq = 2 while DB only has seq = 1 -> rollback!
        writeFileSync(join(home, "prov_chain_heads.json"), JSON.stringify({ version: 1, heads: { [ANALYSIS.id]: { seq: 2, chainHash: "ff".repeat(32) } } }), {
            mode: 0o600,
        });
        expect(readChainHeadAnchor(ANALYSIS.id)._unsafeUnwrap()?.seq).toBe(2);

        const output = join(home, "rolled-back.json");
        const exportRes = await post("export", { format: "prov-json", output });
        expect(exportRes.status).toBe(500);
        expect(z.object({ message: z.string() }).parse(await jsonBody(exportRes)).message).toContain("Stored provenance is corrupt:");
        expect(existsSync(output)).toBe(false);
        expect(existsSync(`${output}.sig.json`)).toBe(false);

        const lineageRes = await get("lineage?ref=runs/r1/s1/out.csv");
        expect(lineageRes.status).toBe(500);
        expect(z.object({ message: z.string() }).parse(await jsonBody(lineageRes)).message).toContain("Stored provenance is corrupt:");

        const runsRes = await get("runs");
        expect(runsRes.status).toBe(500);
        expect(z.object({ message: z.string() }).parse(await jsonBody(runsRes)).message).toContain("Stored provenance is corrupt:");
    });

    test("unsealed pending spool rows remaining after failed drain fail closed across export, lineage, and run routes", async () => {
        const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
        await seedSignedAnalysisLink(system);

        // Corrupt local signing key (malformed JSON) so flushProvenanceAsync cannot seal the pending event.
        const corruptKeyPath = join(home, "corrupt_prov_key.json");
        writeFileSync(corruptKeyPath, "{corrupt json", { mode: 0o600 });
        resetSigningForTests(corruptKeyPath);
        appendPendingProvenanceEvent(ANALYSIS.id, JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" } }))._unsafeUnwrap();

        const output = join(home, "partial.json");
        const responses = await Promise.all([
            post("export", { format: "prov-json", output }),
            get("lineage?ref=runs/r1/s1/out.csv"),
            get("runs"),
            get("runs/r1"),
        ]);
        for (const res of responses) {
            expect(res.status).toBe(500);
            const body = z.object({ error: z.literal("internal_error"), message: z.string() }).parse(await jsonBody(res));
            expect(body.message).toContain("Provenance flush incomplete:");
        }
        expect(existsSync(output)).toBe(false);
        expect(existsSync(`${output}.sig.json`)).toBe(false);
        expect(readFileSync(corruptKeyPath, "utf8")).toBe("{corrupt json");
    });
});
