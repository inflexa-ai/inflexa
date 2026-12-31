// Post-build smoke test: the published artifact must actually *load* under
// Node before it may ship. A type-correct `tsc` build can still be
// runtime-broken — a relative import missing its `.js` extension, a path that
// resolves under bun but not Node, a dependency that throws at import time —
// and bun (the dev/test runtime here) is more permissive than the Node
// resolver consumers actually use. This loads the exact file the `exports`
// map's `.` entry points at, derives one QName, runs one sign/verify
// roundtrip, appends one log entry, audits one long argument, and verifies one bundle, exiting non-zero so `prepublishOnly`
// and the release workflow
// refuse to publish a broken build.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const distEsm = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

try {
  console.log("smoke: loading dist/index.js under node…");
  const mod = await import(pathToFileURL(distEsm).href);

  const required = [
    "createProvDocumentModel",
    "defaultProvDigest",
    "deriveLineageModel",
    "computeLineage",
    "computeReachable",
    "createKeypairSigner",
    "computeChainHash",
    "buildAttestation",
    "verifyAttestation",
    "signStatement",
    "signHeadClaim",
    "openStatement",
    "trustedKey",
    "parseTrustFile",
    "verifyBundle",
    "formatBundleVerdict",
  ];
  const missing = required.filter((name) => typeof mod[name] !== "function");
  if (missing.length > 0) {
    throw new Error(`dist/index.js loaded, but exports are missing or not functions: ${missing.join(", ")}`);
  }

  // One QName derivation through the default digest.
  const model = mod.createProvDocumentModel();
  const qn = model.fileQName({ path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" });
  if (!/^inflexa:file-[0-9a-z]+$/.test(qn)) {
    throw new Error(`fileQName produced an unexpected shape: ${qn}`);
  }

  // One sign/verify roundtrip through the attestation path.
  const keypair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const signer = mod.createKeypairSigner(keypair);
  const provJson = `{"prefix":{"inflexa":"https://inflexa.ai/prov#"}}`;
  const attestationResult = await mod.buildAttestation(signer, provJson);
  if (attestationResult.isErr()) {
    throw new Error(`buildAttestation failed: ${JSON.stringify(attestationResult.error)}`);
  }
  const verdict = await mod.verifyAttestation(provJson, attestationResult.value);
  if (verdict.status !== "valid") {
    throw new Error(`attestation roundtrip did not verify: ${JSON.stringify(verdict)}`);
  }

  // One log entry through the in-memory log, at its own import path.
  const { createMemoryLog } = await import(pathToFileURL(join(dirname(distEsm), "memory_log.js")).href);
  const authorKey = (await mod.trustedKey((await signer.exportPublicKeyJwk())._unsafeUnwrap()))._unsafeUnwrap();
  const origin = "inflexa.ai/prov/org/smoke";
  const analysisId = "00000000-0000-7000-8000-000000000001";
  const entry = { kind: "entry", predicate: { origin, analysisId, eventId: "e1", scope: "run:r1", order: 0, delta: {} } };
  const envelope = (await mod.signStatement(signer, entry))._unsafeUnwrap();
  const appended = await createMemoryLog({ origin, authorKeys: [authorKey] }).append(analysisId, [envelope]);
  if (appended.isErr() || appended.value.results[0].leafIndex !== 0) {
    throw new Error(`the log entry roundtrip failed: ${JSON.stringify(appended)}`);
  }

  // One event through its delta and the fold.
  const event = { type: "run_started", analysisId, actor: { kind: "anonymous" }, run: { runId: "r1", startedAtMs: 0 } };
  const fold = mod.createFoldV1();
  fold.add({ eventId: "e1", scope: "run:r1", order: 0, delta: mod.applyProvEventDelta(model, event, mod.keepAllTexts)._unsafeUnwrap() });
  if (!fold.result()._unsafeUnwrap().document.includes(`"inflexa:run-r1"`)) {
    throw new Error("the fold lost the run");
  }

  // The audit of a long argument. A pattern that recurses for each character passes under bun and throws under node.
  const command = { kind: "command", command: "x", args: ["/".repeat(20_000_000)], exitCode: 0, outputs: [], inputs: [] };
  const run = { type: "command_executed", analysisId, actor: { kind: "anonymous" }, model: "v/m", step: { runId: "r1", stepId: "s1" }, command };
  const audit = mod.auditProvPhi(JSON.stringify(mod.applyProvEventDelta(model, run, mod.keepAllTexts)._unsafeUnwrap()));
  if (audit.isErr() || !audit.value.passed) {
    throw new Error("the audit of a long argument failed");
  }

  // One bundle of the log service, with its document and a receipt.
  const { ResultAsync } = await import("neverthrow");
  const fixture = JSON.parse(readFileSync(new URL("../src/__fixtures__/log-service-bundle.json", import.meta.url), "utf8"));
  const utf8 = new TextEncoder();
  const read = (path) => ResultAsync.fromSafePromise(Promise.resolve(path in fixture.files ? utf8.encode(fixture.files[path]) : null));
  const trustFile = mod.parseTrustFile(JSON.stringify(fixture.trust))._unsafeUnwrap();
  const bundle = await mod.verifyBundle({ read }, { trustFile, receipts: fixture.receipts.map((text) => utf8.encode(text)) });
  const text = mod.formatBundleVerdict(bundle._unsafeUnwrap());
  if (!text.startsWith("Confirmed.\n")) {
    throw new Error(`the bundle did not verify: ${text}`);
  }

  console.log(`smoke: OK — barrel loads under node, and the QName derivation, the sign/verify roundtrip, the log entry roundtrip, the fold, the audit, and the bundle pass.`);
} catch (err) {
  console.error("smoke: FAILED —", err?.stack ?? err);
  process.exit(1);
}
