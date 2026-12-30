import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProvEvent, auditProvPhi, deriveLineageModel, PROV_UNIFY_OPTIONS, signHexDigest } from "@inflexa-ai/prov-kernel";
import { Hono } from "hono";
import { err } from "neverthrow";
import { z } from "zod";

import { db } from "../../../db/primary.ts";
import { insertAnchor, updateAnalysisProvenance } from "../../../db/primary_mutation.ts";
import { getAnalysisIntegrity, getAnalysisProvenance } from "../../../db/primary_query.ts";
import { Bus } from "../../../lib/bus.ts";
import * as fs from "../../../lib/fs.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { defaultOutputSubdir } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { provModel, provSubject } from "../../../modules/prov/document.ts";
import { flushProvenanceAsync, initProvenanceRecording, resetProvenanceRecorderForTests } from "../../../modules/prov/prov.ts";
import { loadOrGenerateKeypair, resetSigningForTests } from "../../../modules/prov/signing.ts";
import { verifyExportFile } from "../../../modules/prov/verify_file.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import type { Analysis } from "../../../types/analysis.ts";
import type { ProvActor, ProvCommandRef, ProvStepRef } from "../../../types/prov.ts";
import type { ServerEnv } from "../../http.ts";
import { provenanceRoutes } from "../provenance.ts";
import { parsedJson } from "../../../test_support/json.ts";

// The routes alone, mounted at their path with no bearer check and no analysis guard: `app.test.ts`
// covers those. Except where a test emits an event, the recorder holds no append, thus the flush before each read is a
// no-op and the stored column is what the routes read. A test that computes on a body parses the fields that it reads.
const treeLineage = z.looseObject({ format: z.literal("tree"), text: z.string() });
const jsonLineage = z.looseObject({ format: z.literal("json"), lineage: z.looseObject({ nodes: z.record(z.string(), z.looseObject({ kind: z.string() })) }) });
const runList = z.object({ runs: z.array(z.looseObject({ runId: z.string() })) });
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

let home = "";

/** The analysis row, under an anchor folder that holds its marker, thus its output folder resolves. */
async function seedAnalysis(): Promise<void> {
    (await writeMarker(home, ANALYSIS.anchorId))._unsafeUnwrap();
    insertAnchor({ id: ANALYSIS.anchorId, createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis(ANALYSIS);
}

/** A stored document in which one command of a step wrote `runs/r1/s1/out.csv`. Each of `laterRuns` only started. The chain columns are placeholders: the lineage reads only the document. */
function storeLineageDocument(laterRuns: readonly string[] = []): void {
    const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
    const step: ProvStepRef = { runId: "r1", stepId: "s1" };
    const out = { path: "runs/r1/s1/out.csv", hash: "hashOut0001" };
    const command: ProvCommandRef = { kind: "command", command: "python make.py", exitCode: 0, outputs: [out], inputs: [] };
    const model = "anthropic/claude-sonnet-4-5";
    const doc = provModel.freshDocument(provSubject(ANALYSIS));
    applyProvEvent(provModel, doc, { type: "run_started", analysisId: ANALYSIS.id, actor: system, run: { runId: "r1", planSummary: "plan", startedAtMs: 1 } });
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
    for (const runId of laterRuns) {
        applyProvEvent(provModel, doc, { type: "run_started", analysisId: ANALYSIS.id, actor: system, run: { runId, startedAtMs: 2 } });
    }
    updateAnalysisProvenance(ANALYSIS.id, doc.unified(PROV_UNIFY_OPTIONS).serialize("json"), "chain", "signature")._unsafeUnwrap();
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
    home = mkdtempSync(join(tmpdir(), "inflexa-prov-route-"));
    // A signing key of this test only: the export signs with the key of this machine.
    resetSigningForTests(join(home, "prov_key.json"));
    await seedAnalysis();
});

afterEach(() => {
    resetSigningForTests(null);
    rmSync(home, { recursive: true, force: true });
});

describe("GET {A}/provenance/document", () => {
    test("scenario: The signed document", async () => {
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        initProvenanceRecording();
        try {
            Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: ANALYSIS.id, actor: { kind: "anonymous" } });
            expect(getAnalysisIntegrity(ANALYSIS.id)._unsafeUnwrap()?.provenance).toBeNull();

            const response = await get("document");

            expect(response.status).toBe(200);
            const stored = present(getAnalysisIntegrity(ANALYSIS.id)._unsafeUnwrap());
            expect(stored.provenance).toContain(ANALYSIS.id);
            expect(stored.signature).not.toBeNull();
            expect(await jsonBody(response)).toEqual({ provJson: stored.provenance, chainHash: stored.chainHash, signature: stored.signature });
        } finally {
            resetProvenanceRecorderForTests();
        }
    });

    test("scenario: A document with no signature, and its text stays as it is stored", async () => {
        const text = '{ "entity": {},\n  "agent": {} }\n';
        db()._unsafeUnwrap().run("UPDATE analyses SET provenance = ? WHERE id = ?", [text, ANALYSIS.id]);

        const response = await get("document");

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ provJson: text, chainHash: "", signature: "" });
    });

    test("scenario: No record yet", async () => {
        const response = await get("document");

        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toEqual({ error: "not_found", message: "The analysis has no provenance yet." });
    });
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

    test("a de-identified PROV-JSON export omits inflexa:email, signs the de-identified bytes, passes audit, and verifies as legacy integrity-only", async () => {
        const user: ProvActor = { kind: "user", id: "researcher_hospital_org" };
        const doc = provModel.freshDocument(provSubject(ANALYSIS));
        applyProvEvent(provModel, doc, { type: "analysis_created", analysisId: ANALYSIS.id, actor: user });
        // The kernel 0.12.0 and each earlier one could write this attribute, and a stored document keeps it.
        doc.agent("inflexa:agent-user-researcher_hospital_org", { "inflexa:email": "researcher@hospital.org" });
        updateAnalysisProvenance(ANALYSIS.id, doc.unified(PROV_UNIFY_OPTIONS).serialize("json"), "chain", "sig")._unsafeUnwrap();
        expect(getAnalysisProvenance(ANALYSIS.id)._unsafeUnwrap()).toContain("inflexa:email");

        const output = join(home, "zero-phi.json");
        const response = await post("export", { format: "prov-json", output, deidentify: true });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ path: output, attestationPath: `${output}.sig.json` });
        const exported = readFileSync(output, "utf8");
        expect(exported).not.toContain("researcher@hospital.org");
        expect(exported).not.toContain("inflexa:email");
        expect(auditProvPhi(exported)._unsafeUnwrap().passed).toBe(true);
        const verified = (await verifyExportFile(output))._unsafeUnwrap();
        expect(verified.kind).toBe("legacy");
        if (verified.kind === "legacy") expect(verified.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["LEGACY_FORMAT"]);
    });

    test.each([{}, { deidentify: true }])(
        "a value that PROV-N cannot hold refuses that export by name, writes nothing, and leaves PROV-JSON (%p)",
        async (mode) => {
            // A plan summary that a length limit cut inside a surrogate pair.
            const activity = { "inflexa:run-r1": { "prov:type": "inflexa:Run", "inflexa:planSummary": "plan \ud83d" } };
            const document = JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" }, activity });
            updateAnalysisProvenance(ANALYSIS.id, document, "chain", "signature")._unsafeUnwrap();
            const provn = join(home, "refused.provn");
            const json = join(home, "written.json");

            const refused = await post("export", { format: "prov-n", output: provn, ...mode });

            expect(refused.status).toBe(500);
            const { message } = z.object({ message: z.string() }).parse(await refused.json());
            expect(message).toStartWith("PROV-N cannot hold a value of this provenance document, thus nothing was written.");
            expect(message).toContain("inflexa:planSummary");
            expect(message).toEndWith("Export PROV-JSON instead: it holds each value.");
            expect(existsSync(provn)).toBe(false);
            expect((await post("export", { format: "prov-json", output: json, ...mode })).status).toBe(200);
            const verified = (await verifyExportFile(json))._unsafeUnwrap();
            expect(verified.kind).toBe("legacy");
            if (verified.kind === "legacy") expect(verified.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["LEGACY_FORMAT"]);
        },
    );

    test("a damaged signing key refuses the export, writes nothing, and names the file and the remedy", async () => {
        const key = join(home, "prov_key.json");
        writeFileSync(key, "not json");
        const output = join(home, "refused.json");

        const response = await post("export", { format: "prov-json", output });

        expect(response.status).toBe(500);
        const { message } = z.object({ message: z.string() }).parse(await response.json());
        expect(message).toStartWith("Signing failed (keypair_corrupt) — provenance is never exported unsigned.");
        expect(message).toContain(`${key} is damaged`);
        expect(message).toContain("Restore the file from a backup");
        expect(existsSync(output)).toBe(false);
        expect(readFileSync(key, "utf8")).toBe("not json");
    });

    test("a new key whose folder does not sync refuses the export, writes nothing, and the log has the reason", async () => {
        const output = join(home, "refused.json");
        const sync = spyOn(fs, "syncFolderResult").mockImplementation((_dir, op) => err({ type: "io_failed", op, cause: new Error("the drive is gone") }));
        const log = captureLog();
        try {
            expect((await post("export", { format: "prov-json", output })).status).toBe(500);
        } finally {
            await log.stop();
            sync.mockRestore();
        }
        expect(existsSync(output)).toBe(false);
        expect(log.lines.find((text) => text.includes("could not sign a provenance export"))).toContain('"message":"the drive is gone"');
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

    test("names the stored document that it checked with its chain hash, for each status (scenarios: The verdict names its document, The document has no signature)", async () => {
        const both = async (): Promise<{ verified: unknown; shown: unknown }> => {
            const verified = await jsonBody(get("verify"));
            const shown = z.object({ chainHash: z.string() }).parse(await jsonBody(get("document")));
            return { verified, shown: shown.chainHash };
        };
        updateAnalysisProvenance(ANALYSIS.id, "{}", "first", "00")._unsafeUnwrap();
        expect(await both()).toEqual({ verified: { status: "no-key", chainHash: "first" }, shown: "first" });

        (await loadOrGenerateKeypair())._unsafeUnwrap();
        updateAnalysisProvenance(ANALYSIS.id, "{}", "second", "00")._unsafeUnwrap();
        const detail = "chain hash mismatch: the PROV-JSON has been modified since it was signed";
        expect(await both()).toEqual({ verified: { status: "tampered", detail, chainHash: "second" }, shown: "second" });

        db()._unsafeUnwrap().run("UPDATE analyses SET provenance_chain_hash = NULL, provenance_signature = NULL WHERE id = ?", [ANALYSIS.id]);
        expect(await both()).toEqual({ verified: { status: "unsigned", chainHash: "" }, shown: "" });
    });

    test("gives no chain hash without a document (scenario: No document)", async () => {
        expect(await jsonBody(get("verify"))).toEqual({ status: "empty" });
        writeFileSync(join(home, "prov_key.json"), "not json");
        const damaged = await jsonBody(get("verify"));
        expect(damaged).toHaveProperty("status", "verify-error");
        expect(damaged).not.toHaveProperty("chainHash");
    });

    test("a damaged key gives `verify-error` with the file and the remedy, for each state of the chain", async () => {
        const key = join(home, "prov_key.json");
        writeFileSync(key, "not json");
        const verdict = z.strictObject({ status: z.literal("verify-error"), detail: z.string(), chainHash: z.string().optional() });

        expect(verdict.parse(await jsonBody(get("verify"))).detail).toContain(`${key} is damaged`);
        storeLineageDocument();
        const withDocument = verdict.parse(await jsonBody(get("verify")));
        expect(withDocument.detail).toContain(`${key} is damaged`);
        expect(withDocument.chainHash).toBe("chain");
        expect(readFileSync(key, "utf8")).toBe("not json");
    });

    test("a verification after the repair of a damaged key saves the held history first", async () => {
        const key = join(home, "prov_key.json");
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        const good = readFileSync(key, "utf8");
        resetSigningForTests(key);
        writeFileSync(key, "not json");
        initProvenanceRecording();
        try {
            Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: ANALYSIS.id, actor: { kind: "anonymous" } });
            await flushProvenanceAsync();
            writeFileSync(key, good);

            expect(await jsonBody(get("verify"))).toEqual({
                status: "valid",
                chainHash: present(getAnalysisIntegrity(ANALYSIS.id)._unsafeUnwrap()?.chainHash),
            });
        } finally {
            resetProvenanceRecorderForTests();
        }
    });

    test("an absent key gives `no-key`, and the check makes no key", async () => {
        storeLineageDocument();

        expect(await jsonBody(get("verify"))).toEqual({ status: "no-key", chainHash: "chain" });
        expect(existsSync(join(home, "prov_key.json"))).toBe(false);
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

describe("GET {A}/provenance/runs", () => {
    test("lists empty runs when no provenance exists, and lists recorded runs when stored", async () => {
        const emptyRes = await get("runs");
        expect(emptyRes.status).toBe(200);
        expect(runList.parse(await jsonBody(emptyRes))).toEqual({ runs: [] });

        storeLineageDocument(["run-beta"]);
        const res = await get("runs");
        expect(res.status).toBe(200);
        const parsed = runList.parse(await jsonBody(res));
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

    test("a run of an analysis with no provenance is 404, and a document that does not parse is 500", async () => {
        const none = await get("runs/r1");
        expect(none.status).toBe(404);
        expect(await jsonBody(none)).toMatchObject({ error: "not_found", message: 'No provenance recorded for "Prov Analysis" yet — run an analysis first.' });

        insertTestAnalysis({ ...ANALYSIS, id: "ana-2", slug: "hostile", name: asStr256("li\u001b[2Jver") });
        const hostile = await app.request("/api/v1/analyses/ana-2/provenance/runs/r1");
        expect(await jsonBody(hostile)).toMatchObject({ message: 'No provenance recorded for "li[2Jver" yet — run an analysis first.' });

        updateAnalysisProvenance(ANALYSIS.id, "{not json", "chain", "signature")._unsafeUnwrap();
        for (const path of ["runs", "runs/r1"]) {
            const corrupt = await get(path);
            expect(corrupt.status).toBe(500);
            expect(await jsonBody(corrupt)).toMatchObject({ error: "internal_error" });
        }
    });
});

describe("a stored document of tsprov 0.6.0", () => {
    // Frozen output of the kernel with tsprov 0.6.0: its text, its chain hash, and the lineage model that it derived.
    const fixturePath = join(import.meta.dir, "..", "..", "..", "..", "..", "prov-kernel", "src", "__fixtures__", "stored-document-0.6.0.json");
    const stored = parsedJson(
        readFileSync(fixturePath, "utf8"),
        z.object({ document: z.string(), chainHash: z.string(), lineage: z.object({ nodes: z.array(z.json()), edges: z.array(z.json()) }) }),
    );

    async function storeSigned(): Promise<void> {
        const { privateKey } = (await loadOrGenerateKeypair())._unsafeUnwrap();
        // The private key of the fixture does not exist, thus the key of this test signs the chain hash that the fixture stores.
        const signature = (await signHexDigest(privateKey, stored.chainHash))._unsafeUnwrap();
        updateAnalysisProvenance(ANALYSIS.id, stored.document, stored.chainHash, signature)._unsafeUnwrap();
    }

    test("verifies, and gives the same lineage with each size, duration, and exit code", async () => {
        await storeSigned();

        expect(await jsonBody(get("verify"))).toEqual({ status: "valid", chainHash: stored.chainHash });
        expect<object>(deriveLineageModel(stored.document)._unsafeUnwrap()).toEqual(stored.lineage);
        expect(await jsonBody(get("lineage?ref=runs/r1/s1/output/result.csv&format=json"))).toMatchObject({
            lineage: {
                nodes: {
                    "inflexa:file-18bvqsvo19q9p": { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" },
                    "inflexa:cmd-r1-s1-302d2bs8ad5ko": { command: "python run.py", exitCode: 0 },
                    "inflexa:file-2cl35k0tb4udj": { path: "data/inputs/counts.csv", source: "input" },
                },
                edges: [
                    { from: "inflexa:file-18bvqsvo19q9p", to: "inflexa:cmd-r1-s1-302d2bs8ad5ko", kind: "wasGeneratedBy" },
                    { from: "inflexa:file-monvuc8rxoat", to: "inflexa:cmd-r1-s1-302d2bs8ad5ko", kind: "wasGeneratedBy" },
                    { from: "inflexa:cmd-r1-s1-302d2bs8ad5ko", to: "inflexa:file-2cl35k0tb4udj", kind: "used" },
                    { from: "inflexa:cmd-r1-s1-302d2bs8ad5ko", to: "inflexa:file-monvuc8rxoat", kind: "used" },
                ],
            },
        });
        expect(await jsonBody(get("runs/r1?format=json"))).toMatchObject({
            summary: {
                run: { runId: "r1", durationMs: 200_000 },
                steps: [
                    {
                        stepId: "s1",
                        durationMs: 100_000,
                        commands: [
                            { command: "python run.py", exitCode: 0, durationMs: 1200 },
                            { command: "Rscript analyze.R", exitCode: 1 },
                        ],
                        fileTools: [{ tool: "write_file", outputs: [{ size: 7 }] }],
                        leafOutputs: [{ path: "runs/r1/s1/logs/run.log", size: 3 }],
                    },
                ],
            },
        });
    });

    test("exports as PROV-N with each digit of its sizes", async () => {
        await storeSigned();
        const output = join(home, "stored.provn");

        expect((await post("export", { format: "prov-n", output })).status).toBe(200);

        const provn = readFileSync(output, "utf8");
        expect(provn).toContain("inflexa:size=10,");
        expect(provn).toContain('inflexa:size="3000000000" %% xsd:long');
    });

    test("a write after it continues the chain, and keeps the numbers of the run", async () => {
        await storeSigned();
        const before = await jsonBody(get("runs/r1?format=json"));
        initProvenanceRecording();
        try {
            Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: ANALYSIS.id, actor: { kind: "anonymous" } });
            await flushProvenanceAsync();

            const integrity = getAnalysisIntegrity(ANALYSIS.id)._unsafeUnwrap();
            expect(integrity).toMatchObject({ prevChainHash: stored.chainHash });
            expect(integrity?.provenance).toContain('"inflexa:durationMs":{"$":"200000","type":"xsd:int"}');
            expect(await jsonBody(get("verify"))).toEqual({
                status: "valid",
                chainHash: present(getAnalysisIntegrity(ANALYSIS.id)._unsafeUnwrap()?.chainHash),
            });
            expect(await jsonBody(get("runs/r1?format=json"))).toEqual(before);
        } finally {
            resetProvenanceRecorderForTests();
        }
    });
});
