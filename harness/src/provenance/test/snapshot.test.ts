import {
    computeCommitment,
    createFoldV1,
    createKeypairSigner,
    divideDelta,
    formatLeafRecord,
    type JsonObject,
    type LeafKind,
    nextLeafRecord,
    parseLeafRecord,
    type ProvSigner,
    type ProvStatement,
    signStatement,
    trustedKey,
    type TrustedKey,
} from "@inflexa-ai/prov-kernel";
import { createMemoryLog, type MemoryLog } from "@inflexa-ai/prov-kernel/memory_log";
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { err, ok } from "neverthrow";

import manifest from "../../../package.json" with { type: "json" };
import { foldLog, PROV_DIALECT, type ProvLogLeaf, type ProvLogPage } from "../snapshot.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const origin = "prov.example.org/test";
const subject = { analysisId: A, origin };
const ZEROS = "0".repeat(64);

let signer: ProvSigner;
let key: TrustedKey;
beforeAll(async () => {
    signer = createKeypairSigner(await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]));
    const jwk = (await signer.exportPublicKeyJwk())._unsafeUnwrap();
    if (jwk === null) throw new Error("the signer has no public key");
    key = (await trustedKey(jwk))._unsafeUnwrap();
});

let log: MemoryLog;
beforeEach(() => {
    log = createMemoryLog({ origin, authorKeys: [key] });
});

const deltaOf = (name: string): JsonObject => ({ entity: { [`inflexa:${name}`]: { "inflexa:path": `/${name}` } } });
const entryOf = (order: number, analysisId = A, delta = deltaOf(`file-${String(order)}`), part?: string): ProvStatement => ({
    kind: "entry",
    predicate: { origin, analysisId, eventId: `e${String(order)}`, scope: "analysis", order, delta, part },
});
const gapOf = (order: number): ProvStatement => ({
    kind: "gap",
    predicate: { origin, analysisId: A, eventId: `e${String(order)}`, reason: "refused", eventIds: [`e${String(order)}`], scope: "analysis", orders: [order] },
});

const signed = async (statement: ProvStatement): Promise<string> => (await signStatement(signer, statement))._unsafeUnwrap();
async function append(statements: readonly ProvStatement[], analysisId = A): Promise<void> {
    for (const statement of statements) (await log.append(analysisId, [await signed(statement)]))._unsafeUnwrap();
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
function pageOf(afterSeq: number, size: number, analysisId = A): ProvLogPage {
    const all = log.read(analysisId).map(({ leafIndex, leaf, envelope, nonce }): ProvLogLeaf => ({ leafIndex, leaf, envelope, nonce: hex(nonce) }));
    return { leaves: all.slice(afterSeq + 1, afterSeq + 1 + size), headSeq: all.length - 1 };
}
const fold = (size = 64): ReturnType<typeof foldLog> => foldLog(subject, (afterSeq) => Promise.resolve(ok(pageOf(afterSeq, size))));

/** The document of the deltas from the kernel, with no log. */
function documentOf(deltas: readonly JsonObject[]): string {
    const direct = createFoldV1();
    for (const [order, delta] of deltas.entries()) direct.add({ eventId: `e${String(order)}`, scope: "analysis", order, delta });
    return direct.result()._unsafeUnwrap().document;
}

describe("the fold of a log", () => {
    test.each([1, 2, 5, 64])("five entries in pages of %i give the document, its digest, and its last leaf", async (size) => {
        const orders = [0, 1, 2, 3, 4];
        await append(orders.map((order) => entryOf(order)));
        const document = documentOf(orders.map((order) => deltaOf(`file-${String(order)}`)));
        expect((await fold(size))._unsafeUnwrap()).toEqual({
            document,
            sha256: createHash("sha256").update(document).digest("hex"),
            fold: "inflexa.ai/prov/fold/v1",
            throughSeq: 4,
            throughLeafHash: log.read(A)[4]?.leafHash ?? "",
        });
    });

    test("the parts of a large entry give the document of the undivided one", async () => {
        const ids = Array.from({ length: 3 }, (_, index) => `large-${String(index)}`);
        const large = { entity: Object.fromEntries(ids.map((id) => [`inflexa:${id}`, { "inflexa:text": id.repeat(80_000) }])) };
        const parts = divideDelta(large)._unsafeUnwrap();
        expect(parts.length).toBeGreaterThan(1);
        await append(parts.map(({ part, delta }) => entryOf(0, A, delta, part)));
        expect((await fold())._unsafeUnwrap()?.document).toBe(documentOf([large]));

        // The log has only the first part yet.
        const firstPart = await foldLog(subject, (afterSeq) => Promise.resolve(ok({ ...pageOf(afterSeq, 64), headSeq: 0 })));
        expect(firstPart._unsafeUnwrap()?.document).toBe(documentOf(parts.slice(0, 1).map(({ delta }) => delta)));
    });

    test("the last leaf is the last entry, also with a gap and a wrong snapshot after it", async () => {
        await append([entryOf(0), entryOf(1)]);
        const throughLeafHash = log.read(A)[1]?.leafHash ?? "";
        const wrong = { sha256: ZEROS, throughSeq: 1, throughLeafHash, fold: "inflexa.ai/prov/fold/v1", dialect: "0.1.0" };
        await append([gapOf(2), { kind: "snapshot", predicate: { origin, analysisId: A, eventId: "snapshot:1", transform: "none", ...wrong } }]);
        const folded = (await fold())._unsafeUnwrap();
        expect(folded?.document).toBe(documentOf([deltaOf("file-0"), deltaOf("file-1")]));
        expect(folded).toMatchObject({ throughSeq: 1, throughLeafHash });

        await append([entryOf(3)]);
        const next = (await fold())._unsafeUnwrap();
        const direct = createFoldV1();
        for (const order of [0, 1, 3]) direct.add({ eventId: `e${String(order)}`, scope: "analysis", order, delta: deltaOf(`file-${String(order)}`) });
        expect(next?.document).toBe(direct.result()._unsafeUnwrap().document);
        expect(next?.throughSeq).toBe(4);
    });

    test("no entry gives no document (scenario: Only gaps)", async () => {
        await append([gapOf(0), gapOf(1)]);
        expect((await fold())._unsafeUnwrap()).toBeUndefined();
    });

    test("a writer that appends at each page does not move the end (scenario: Another writer goes on)", async () => {
        await append([entryOf(0), entryOf(1), entryOf(2)]);
        const folded = await foldLog(subject, async (afterSeq) => {
            const page = pageOf(afterSeq, 1);
            await append([entryOf(page.headSeq + 1)]);
            return ok(page);
        });
        expect(folded._unsafeUnwrap()?.throughSeq).toBe(2);
        expect(log.size()).toBe(6);
    });

    test("a page of the host after the end has no effect", async () => {
        await append([entryOf(0), entryOf(1), entryOf(2)]);
        const folded = await foldLog(subject, (afterSeq) => Promise.resolve(ok({ ...pageOf(afterSeq, 64), headSeq: 1 })));
        expect(folded._unsafeUnwrap()?.throughSeq).toBe(1);
    });

    test("a host that answers at once gives the event loop a turn between two pages", async () => {
        await append([entryOf(0), entryOf(1), entryOf(2)]);
        let turns = 0;
        const atPage: number[] = [];
        const folded = await foldLog(subject, (afterSeq) => {
            atPage.push(turns);
            setImmediate(() => turns++);
            return Promise.resolve(ok(pageOf(afterSeq, 1)));
        });
        expect(folded._unsafeUnwrap()?.throughSeq).toBe(2);
        expect(atPage).toEqual([0, 1, 2]);
    });

    test("the error of the host comes back", async () => {
        expect((await foldLog(subject, () => Promise.resolve(err("away"))))._unsafeUnwrapErr()).toBe("away");
    });
});

/** A leaf after the ones of the log, which the log itself would refuse. */
function leafAfter(kind: LeafKind, envelope: string): ProvLogLeaf {
    const head = log.read(A).at(-1);
    if (head === undefined) throw new Error("the log has no leaf");
    const { subjectKey } = parseLeafRecord(head.leaf)._unsafeUnwrap();
    const nonce = new Uint8Array(32).fill(7);
    const commitment = computeCommitment(nonce, Buffer.from(envelope))._unsafeUnwrap();
    const leaf = formatLeafRecord(nextLeafRecord(head, { kind, subjectKey, commitment }))._unsafeUnwrap();
    return { leafIndex: head.leafIndex + 1, leaf, envelope, nonce: hex(nonce) };
}

describe("a log that no snapshot can name", () => {
    beforeEach(() => append([entryOf(0), entryOf(1), entryOf(2)]));

    async function outcomeOf(page: (afterSeq: number) => ProvLogPage, over: { origin?: string; maxBytes?: number } = {}): Promise<string> {
        const folded = await foldLog({ ...subject, origin: over.origin ?? origin }, (afterSeq) => Promise.resolve(ok(page(afterSeq))), over.maxBytes);
        return folded.match(() => "a document", String);
    }
    const wholePage = (afterSeq: number): ProvLogPage => pageOf(afterSeq, 64);

    /** A page with these leaves of the log only. */
    const pageWith =
        (...indexes: number[]) =>
        (): ProvLogPage => {
            const page = pageOf(-1, 64);
            return { ...page, leaves: indexes.flatMap((index) => page.leaves.slice(index, index + 1)) };
        };
    /** The page of the log, with one changed leaf. */
    const pageWhere = (changed: number, over: (all: readonly ProvLogLeaf[]) => Partial<ProvLogLeaf>) => (): ProvLogPage => {
        const page = pageOf(-1, 64);
        return { ...page, leaves: page.leaves.map((leaf, index) => (index === changed ? { ...leaf, ...over(page.leaves) } : leaf)) };
    };

    test.each<[string, (afterSeq: number) => ProvLogPage, string]>([
        ["a leaf is absent", pageWith(0, 2), "the leaf 1 of the analysis does not follow the one before it"],
        ["the first leaf is absent", pageWith(1, 2), "the leaf 0 of the analysis does not follow the one before it"],
        ["two leaves in the wrong order", pageWith(0, 2, 1), "the leaf 1 of the analysis does not follow the one before it"],
        ["the same page again", () => pageOf(-1, 1), "the leaf 1 of the analysis does not follow the one before it"],
        ["a wrong index", pageWhere(1, () => ({ leafIndex: 0 })), "the leaf 1 of the analysis does not follow the one before it"],
        [
            "no leaf before the end",
            (afterSeq) => (afterSeq === 1 ? { leaves: [], headSeq: 2 } : pageOf(afterSeq, 1)),
            "the log has no leaf after 1, and its newest leaf is 2",
        ],
        ["the envelope of another leaf", pageWhere(0, (all) => ({ envelope: all[1]?.envelope })), "the leaf 0 of the analysis does not commit its envelope"],
        ["another nonce", pageWhere(0, () => ({ nonce: ZEROS })), "the leaf 0 of the analysis does not commit its envelope"],
        [
            "another subject key in the last leaf",
            pageWhere(2, (all) => ({ leaf: all[2]?.leaf.replace(parseLeafRecord(all[2].leaf)._unsafeUnwrap().subjectKey, ZEROS) })),
            "the leaf 2 of the analysis has another subject key than the one before it",
        ],
        ["a nonce that is not hex", pageWhere(0, () => ({ nonce: "none" })), "the leaf 0 of the analysis does not commit its envelope"],
    ])("%s", async (_name, page, message) => {
        expect(await outcomeOf(page)).toBe(`Error: ${message}`);
    });

    test.each([Number.NaN, -1, -3])("a page with %d as the number of the newest leaf (scenario: A host that does not give the end)", async (headSeq) => {
        let reads = 0;
        const page = (): ProvLogPage => {
            if (++reads > 3) throw new Error("the read has no end");
            return { ...pageOf(-1, 64), headSeq };
        };
        expect(await outcomeOf(page)).toBe(`Error: the log gives ${String(headSeq)} as the number of its newest leaf`);
    });

    test("an entry that the fold refuses (scenario: An entry that no document can hold)", async () => {
        await append([entryOf(3, A, { bundle: {} })]);
        expect(await outcomeOf(wholePage)).toBe("Error: the fold refused an entry: delta");
    });

    test("the log of another analysis (scenario: The host gives the log of another analysis)", async () => {
        await append([entryOf(0, B)], B);
        expect(await outcomeOf((afterSeq) => pageOf(afterSeq, 64, B))).toBe("Error: the leaf 0 of the analysis has a record of another kind, log, or analysis");
    });

    test("the log of another origin", async () => {
        expect(await outcomeOf(wholePage, { origin: "prov.example.org/other" })).toBe(
            "Error: the leaf 0 of the analysis has a record of another kind, log, or analysis",
        );
    });

    test.each<[string, LeafKind, () => Promise<string>, string]>([
        [
            "a record of another kind than its leaf",
            "gap",
            () => signed(entryOf(3)),
            "the leaf 3 of the analysis has a record of another kind, log, or analysis",
        ],
        [
            "an erased analysis",
            "redact",
            () => signed({ kind: "redact", predicate: { origin, subjectKey: ZEROS, throughSeq: 2, throughLeafHash: ZEROS, reason: "erased" } }),
            "the leaf 3 of the analysis has a record of the kind redact",
        ],
        ["an envelope that is not readable", "entry", () => Promise.resolve("{}"), "the leaf 3 of the analysis has an envelope with no statement"],
        [
            "an envelope with another type of payload",
            "entry",
            async () => (await signed(entryOf(3))).replace("application/vnd.in-toto+json", "application/other"),
            "the leaf 3 of the analysis has an envelope with no statement",
        ],
    ])("%s", async (_name, kind, envelope, message) => {
        const added = leafAfter(kind, await envelope());
        expect(await outcomeOf(() => ({ leaves: [...wholePage(-1).leaves, added], headSeq: 3 }))).toBe(`Error: ${message}`);
    });

    test("a document above the limit of the memory (scenario: A document that no reader takes)", async () => {
        expect(await outcomeOf(wholePage, { maxBytes: 100 })).toBe("Error: the document needs more than 100 bytes of memory");
        expect(await outcomeOf(wholePage, { maxBytes: 100_000 })).toBe("a document");
    });
});

test("the dialect is the lower end of the range of the kernel", () => {
    expect(manifest.peerDependencies["@inflexa-ai/prov-kernel"]).toBe(`^${PROV_DIALECT}`);
});
