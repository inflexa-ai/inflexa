import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { createProvDocumentModel, PROV_UNIFY_OPTIONS } from "../document.js";
import { applyProvEvent } from "../events.js";
import { deriveLineageModel, findFileEntity } from "../lineage.js";
import { importPublicKeyJwk } from "../signing.js";
import { verifyProvenance } from "../verify.js";
import { storedDocument } from "./prov-json.js";

// Frozen output of the kernel with tsprov 0.6.0: the golden history as the text that it stored, the
// signature over that text, and the lineage model that it derived. Never regenerate it with a later
// tsprov, because the test then compares the later version with itself.
const stored = z
    .object({
        document: z.string(),
        chainHash: z.string(),
        signature: z.string(),
        publicKeyJwk: z.object({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() }),
        lineage: z.object({
            nodes: z.array(z.looseObject({ qn: z.string() })),
            edges: z.array(z.object({ id: z.string(), kind: z.string(), from: z.string(), to: z.string() })),
        }),
    })
    .parse(JSON.parse(readFileSync(new URL("../__fixtures__/stored-document-0.6.0.json", import.meta.url), "utf8")));
// Frozen output of the kernel 0.12.0 for the same history. A later kernel cannot make it, because it writes no input and no email.
const stored012 = storedDocument("0.12.0");

describe("a signed document of tsprov 0.6.0", () => {
    test("verifies against its stored chain hash and signature", async () => {
        const publicKey = (await importPublicKeyJwk(stored.publicKeyJwk))._unsafeUnwrap();
        expect(await verifyProvenance(stored.document, null, stored.chainHash, stored.signature, publicKey)).toEqual({ status: "valid" });
    });

    test("gives the lineage model that tsprov 0.6.0 gave", () => {
        const model = deriveLineageModel(stored.document)._unsafeUnwrap();
        expect<object>(model).toEqual(stored.lineage);
        expect(model.nodes.find((node) => node.qn === "inflexa:cmd-r1-s1-302d2bs8ad5ko")).toMatchObject({ exitCode: 0, durationMs: 1200 });
        expect(findFileEntity(model, { path: "/project/s1/downloads/GSE1/GSE1.txt.gz", hash: "sha256:555" })).toMatchObject({ size: 3_000_000_000 });
    });

    test("gives the bytes of the kernel 0.12.0 after a load and a write", () => {
        const doc = createProvDocumentModel().loadDocument({ analysisId: "a-golden" }, stored.document)._unsafeUnwrap();
        expect(doc.unified(PROV_UNIFY_OPTIONS).serialize("json")).toBe(stored012);
    });
});

describe("a document of the kernel 0.12.0", () => {
    test("gives the lineage model that tsprov 0.6.0 gave for the same history", () => {
        expect<object>(deriveLineageModel(stored012)._unsafeUnwrap()).toEqual(stored.lineage);
    });

    test("gives its input and the email of its user", () => {
        const { nodes, edges } = deriveLineageModel(stored012)._unsafeUnwrap();
        expect(nodes.find((node) => node.kind === "input")).toMatchObject({ path: "data/inputs/counts.csv", isDir: false });
        expect(nodes.find((node) => node.qn === "inflexa:agent-user-u-42")).toMatchObject({ agent: "user", email: "golden@example.com" });
        expect(edges.filter((edge) => edge.kind === "invalidated")).toHaveLength(1);
    });

    test("has one edge from a downloaded file to its source after a later kernel records a read of the file", () => {
        const model = createProvDocumentModel();
        const doc = model.loadDocument({ analysisId: "a-golden" }, stored012)._unsafeUnwrap();
        const file = { path: "/project/s1/downloads/GSE1/GSE1.txt.gz", hash: "sha256:555" };
        applyProvEvent(model, doc, {
            type: "input_used",
            analysisId: "a-golden",
            actor: { kind: "system", label: "golden-host", version: "1.0.0" },
            step: { runId: "r1", stepId: "s1" },
            input: { ...file, source: "project", download: { kind: "geo", accession: "GSE1", url: "https://example.org/GSE1/GSE1.txt.gz" } },
        });
        const { edges } = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
        const toSource = edges.filter((edge) => edge.kind === "derived" && edge.from === model.fileQName(file) && edge.to.startsWith("inflexa:source-"));
        expect(toSource).toHaveLength(1);
        expect(toSource[0]?.id).toMatch(/^inflexa:deriv-source-[0-9a-z]+-[0-9a-z]+$/);
    });
});
