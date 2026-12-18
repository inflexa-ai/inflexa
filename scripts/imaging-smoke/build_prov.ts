#!/usr/bin/env bun
/**
 * Feed observed sandbox-server provenance frames from `smoke.py` through the
 * harness `ProvenanceCollector` + `feedExecFrame` and `@inflexa-ai/prov-kernel`
 * to produce, sign, and verify a PROV-JSON document with hashed `used` entities
 * for the synthetic DICOM and pyramidal TIFF inputs.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ProvenanceCollector } from "../../harness/src/provenance/collector.ts";
import { feedExecFrame, stripMountPrefix } from "../../harness/src/provenance/exec-frame.ts";
import type { ProvenanceFrame } from "../../harness/src/sandbox/types.ts";
import {
    PROV_UNIFY_OPTIONS,
    applyProvEvent,
    auditProvPhi,
    buildAttestation,
    computeChainHash,
    computeLineage,
    createKeypairSigner,
    createProvDocumentModel,
    deriveLineageModel,
    signHexDigest,
    verifyAttestation,
    verifyProvenance,
    type ProvActor,
    type ProvCommandInputRef,
    type ProvModelId,
} from "../../prov-kernel/src/index.ts";

type InputMeta = {
    readonly hash: string;
    readonly size: number;
};

type ExecutionRecord = {
    readonly execId: string;
    readonly command: readonly string[];
    readonly exitCode: number;
    readonly durationMs: number;
    readonly provenance: ProvenanceFrame;
    readonly expectedInput: string;
    readonly output: {
        readonly path: string;
        readonly hash: string;
        readonly size: number;
        readonly features: Record<string, unknown>;
    };
};

type SmokeBundle = {
    readonly analysisId: string;
    readonly runId: string;
    readonly stepId: string;
    readonly mountRoot: string;
    readonly inputs: Record<string, InputMeta>;
    readonly executions: readonly ExecutionRecord[];
};

function parseArgs(argv: readonly string[]): { bundlePath: string; outDir?: string } {
    let bundlePath = "";
    let outDir: string | undefined;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--bundle") {
            bundlePath = argv[++i] ?? "";
        } else if (arg === "--out-dir") {
            outDir = argv[++i];
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (!bundlePath) throw new Error("Missing required argument: --bundle <path>");
    return { bundlePath, outDir };
}

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`PROV assertion failed: ${message}`);
}

const { bundlePath, outDir } = parseArgs(process.argv.slice(2));
const bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as SmokeBundle;

// 1. Feed every observed sandbox-server provenance frame into the harness collector.
const collector = new ProvenanceCollector({
    stepId: bundle.stepId,
    runId: bundle.runId,
    dependsOn: [],
});

for (const exec of bundle.executions) {
    feedExecFrame({
        collector,
        mountRoot: bundle.mountRoot,
        command: exec.command,
        exitCode: exec.exitCode,
        durationMs: exec.durationMs,
        provenance: exec.provenance,
    });
}

// 2. Reconcile observed writes and input reads with the exact disk SHA-256 digests.
const outputByPath = new Map(bundle.executions.map((e) => [e.output.path, e.output]));
const records = collector.getRecords();
assert(records.length >= bundle.executions.length, `expected at least ${bundle.executions.length} collector records, got ${records.length}`);

// 3. Build the W3C PROV-JSON document through `@inflexa-ai/prov-kernel`.
const provModel = createProvDocumentModel();
const doc = provModel.freshDocument({
    analysisId: bundle.analysisId,
    name: "medical-imaging-smoke",
    slug: "medical-imaging-smoke",
});

const actor: ProvActor = { kind: "system", label: "inflexa-imaging-smoke", version: "1.0.0" };
const modelId: ProvModelId = "inflexa/imaging-smoke";
const step = { runId: bundle.runId, stepId: bundle.stepId };
const startMs = Date.now();

applyProvEvent(provModel, doc, { type: "analysis_created", analysisId: bundle.analysisId, actor });
applyProvEvent(provModel, doc, {
    type: "run_started",
    analysisId: bundle.analysisId,
    actor,
    run: { runId: bundle.runId, planSummary: "Offline synthetic DICOM and pyramidal TIFF smoke run", startedAtMs: startMs },
});

const stepPrefix = `runs/${bundle.runId}/${bundle.stepId}/`;
const stepSeenInputs = new Set<string>();
for (const exec of bundle.executions) {
    const stepRelOutput = exec.output.path.startsWith(stepPrefix) ? exec.output.path.slice(stepPrefix.length) : exec.output.path;
    const rec = records.find((r) => r.outputPath === stepRelOutput);
    assert(rec !== undefined, `collector has no record for output ${exec.output.path} (step-rel: ${stepRelOutput})`);
    assert(rec.producer.type === "command", `expected command producer for ${exec.output.path}, got ${rec.producer.type}`);

    // Keep observed inputs whose SHA-256 is known from the synthetic fixture store.
    const cmdInputs: ProvCommandInputRef[] = [];
    for (const input of rec.inputs) {
        const relInput = stripMountPrefix(bundle.mountRoot, input.path);
        const meta = bundle.inputs[relInput];
        if (!meta) continue;
        if (input.source !== "input" && input.source !== "project" && input.source !== "artifact" && input.source !== "own") {
            continue;
        }
        cmdInputs.push({ path: relInput, hash: meta.hash, source: input.source });
        if (input.source !== "own" && !stepSeenInputs.has(relInput)) {
            stepSeenInputs.add(relInput);
            applyProvEvent(provModel, doc, {
                type: "input_used",
                analysisId: bundle.analysisId,
                actor,
                step,
                input: { path: relInput, hash: meta.hash, source: input.source },
            });
        }
    }

    assert(
        cmdInputs.some((i) => i.path === exec.expectedInput),
        `collector did not attach observed read ${exec.expectedInput} to output ${exec.output.path} (saw: ${cmdInputs.map((i) => i.path).join(", ")})`,
    );

    const outMeta = outputByPath.get(exec.output.path);
    assert(outMeta !== undefined, `missing output digest for ${exec.output.path}`);

    applyProvEvent(provModel, doc, {
        type: "command_executed",
        analysisId: bundle.analysisId,
        actor,
        step,
        model: modelId,
        command: {
            kind: "command",
            command: rec.producer.command,
            args: [...rec.producer.args],
            exitCode: rec.producer.exitCode,
            durationMs: rec.producer.durationMs,
            outputs: [{ path: outMeta.path, hash: outMeta.hash }],
            inputs: cmdInputs,
        },
    });
    applyProvEvent(provModel, doc, {
        type: "file_written",
        analysisId: bundle.analysisId,
        actor,
        model: modelId,
        generation: "command",
        step,
        file: { path: outMeta.path, hash: outMeta.hash, size: outMeta.size, producer: "command" },
    });
}

const endMs = Date.now();
applyProvEvent(provModel, doc, {
    type: "step_completed",
    analysisId: bundle.analysisId,
    actor,
    model: modelId,
    outcome: { runId: bundle.runId, stepId: bundle.stepId, status: "completed", completedAtMs: endMs, durationMs: endMs - startMs },
});
applyProvEvent(provModel, doc, {
    type: "run_completed",
    analysisId: bundle.analysisId,
    actor,
    outcome: { runId: bundle.runId, status: "completed", completedAtMs: endMs, durationMs: endMs - startMs },
});

const provJson = doc.unified(PROV_UNIFY_OPTIONS).serialize("json");

// 4. Sign and verify the PROV-JSON document with an ephemeral Ed25519 keypair.
const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
if (!("privateKey" in kp)) throw new Error("Ed25519 generateKey did not return a key pair");
const signer = createKeypairSigner(kp);

const chainHashRes = await computeChainHash(null, provJson);
if (chainHashRes.isErr()) throw new Error(`computeChainHash failed: ${chainHashRes.error.type}`);
const sigRes = await signHexDigest(kp.privateKey, chainHashRes.value);
if (sigRes.isErr()) throw new Error(`signHexDigest failed: ${sigRes.error.type}`);

const verifyChain = await verifyProvenance(provJson, null, chainHashRes.value, sigRes.value, kp.publicKey);
assert(verifyChain.status === "valid", `verifyProvenance returned ${verifyChain.status}`);

const attestationRes = await buildAttestation(signer, provJson, { kid: "imaging-smoke-ephemeral" });
if (attestationRes.isErr()) throw new Error(`buildAttestation failed: ${attestationRes.error.type}`);
const verifyAtt = await verifyAttestation(provJson, attestationRes.value);
assert(verifyAtt.status === "valid", `verifyAttestation returned ${verifyAtt.status}`);

// 5. Run the zero-PHI audit gate over the signed PROV document.
const phiAudit = auditProvPhi(provJson);
if (phiAudit.isErr()) throw new Error(`auditProvPhi failed: ${phiAudit.error.type}`);
assert(phiAudit.value.findings.length === 0, `expected 0 PHI audit findings, got ${phiAudit.value.findings.length}`);

// 6. Verify hashed `used` entities and backward lineage walks in the signed PROV-JSON.
const parsedDoc = JSON.parse(provJson) as {
    entity?: Record<string, Record<string, unknown>>;
    used?: Record<string, Record<string, unknown>>;
    wasGeneratedBy?: Record<string, Record<string, unknown>>;
};
const entities = parsedDoc.entity ?? {};
const usedEdges = Object.values(parsedDoc.used ?? {});

const lineageModelRes = deriveLineageModel(provJson);
if (lineageModelRes.isErr()) throw new Error(`deriveLineageModel failed: ${lineageModelRes.error.type}`);
const lineageModel = lineageModelRes.value;

for (const [inputPath, inputMeta] of Object.entries(bundle.inputs)) {
    const expectedQn = provModel.fileQName({ path: inputPath, hash: inputMeta.hash });
    const entity = entities[expectedQn];
    assert(entity !== undefined, `PROV document is missing entity ${expectedQn} for ${inputPath}`);
    assert(entity["inflexa:path"] === inputPath, `entity ${expectedQn} has wrong inflexa:path: ${String(entity["inflexa:path"])}`);
    assert(entity["inflexa:hash"] === inputMeta.hash, `entity ${expectedQn} has wrong inflexa:hash: ${String(entity["inflexa:hash"])}`);
    assert(
        usedEdges.some((edge) => edge["prov:entity"] === expectedQn),
        `PROV document has no 'used' edge referencing ${expectedQn} (${inputPath})`,
    );
}

for (const exec of bundle.executions) {
    const outQn = provModel.fileQName({ path: exec.output.path, hash: exec.output.hash });
    const inMeta = bundle.inputs[exec.expectedInput];
    assert(inMeta !== undefined, `missing input digest for ${exec.expectedInput}`);
    const inQn = provModel.fileQName({ path: exec.expectedInput, hash: inMeta.hash });
    const walk = computeLineage(lineageModel, [outQn], { direction: "backward" });
    assert(
        walk.nodes.some((node) => node.qn === inQn),
        `backward lineage from ${exec.output.path} does not reach ${exec.expectedInput} (${inQn})`,
    );
}

const summary = {
    analysisId: bundle.analysisId,
    runId: bundle.runId,
    stepId: bundle.stepId,
    chainHash: chainHashRes.value,
    verifyProvenance: verifyChain.status,
    verifyAttestation: verifyAtt.status,
    phiAuditFindings: phiAudit.value.findings.length,
    verifiedInputs: Object.entries(bundle.inputs).map(([path, meta]) => ({
        path,
        hash: meta.hash,
        size: meta.size,
        qname: provModel.fileQName({ path, hash: meta.hash }),
    })),
    verifiedOutputs: bundle.executions.map((exec) => ({
        execId: exec.execId,
        path: exec.output.path,
        hash: exec.output.hash,
        size: exec.output.size,
        qname: provModel.fileQName({ path: exec.output.path, hash: exec.output.hash }),
        usedInput: exec.expectedInput,
    })),
};

if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "provenance.prov.json"), provJson, "utf8");
    writeFileSync(join(outDir, "attestation.json"), JSON.stringify(attestationRes.value, null, 2) + "\n", "utf8");
    writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
    for (const exec of bundle.executions) {
        const filename = exec.output.path.split("/").pop() ?? `${exec.execId}.json`;
        writeFileSync(join(outDir, filename), JSON.stringify(exec.output.features, null, 2) + "\n", "utf8");
    }
}

console.log(`  ok   signed PROV verified (chain=${chainHashRes.value.slice(0, 16)}..., attestation=valid, phiFindings=0)`);
for (const inp of summary.verifiedInputs) {
    console.log(`  ok   PROV used entity ${inp.qname} -> ${inp.path} (${inp.hash.slice(0, 23)}...)`);
}
for (const out of summary.verifiedOutputs) {
    console.log(`  ok   PROV lineage ${out.path} <- ${out.usedInput}`);
}
