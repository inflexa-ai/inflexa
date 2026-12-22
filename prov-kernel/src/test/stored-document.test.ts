import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { createProvDocumentModel, PROV_UNIFY_OPTIONS } from "../document.js";
import { deriveLineageModel, findFileEntity } from "../lineage.js";
import { importPublicKeyJwk } from "../signing.js";
import { verifyProvenance } from "../verify.js";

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
const golden = readFileSync(new URL("../__fixtures__/golden-document.json", import.meta.url), "utf8");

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

    test("gives the golden bytes after a load and a write", () => {
        const doc = createProvDocumentModel().loadDocument({ analysisId: "a-golden" }, stored.document)._unsafeUnwrap();
        expect(doc.unified(PROV_UNIFY_OPTIONS).serialize("json")).toBe(golden);
    });
});
