import { heapStats } from "bun:jsc";
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { proveConsistency, proveInclusion, storedHashes, leafHash, type Hash } from "@inflexa-ai/tlog";

import { BUNDLE_LIMITS, verifyBundle, type VerifyBundleOpts, verifyLegacyCopy } from "../bundle.js";
import { type BundleFiles, proofLength } from "../chain_folder.js";
import { consistencyLength } from "../checkpoint.js";
import { createKeypairSigner } from "../signing.js";
import { parseTrustFile, type TrustFile } from "../trust_file.js";
import { type BundleVerdict, createReasons, emptyVerdict, QUESTIONS, type ReasonCode, SEVERITY, type State } from "../verdict.js";
import { formatBundleVerdict } from "../verdict_text.js";
import { buildAttestation, type ProvAttestation } from "../verify.js";

const result = z.strictObject({ state: z.enum(SEVERITY), reasons: z.array(z.string()) });
const bundleFile = z.strictObject({
    trust: z.looseObject({}),
    base: z.record(z.string(), z.string()),
    cases: z
        .array(
            z.strictObject({
                name: z.string(),
                rule: z.string(),
                trust: z.looseObject({}).optional(),
                receipts: z.array(z.string()).optional(),
                change: z.record(z.string(), z.string().nullable()),
                results: z.strictObject({
                    inclusion: result,
                    authorship: result,
                    completeness: result,
                    freshness: result,
                    bytes: result.optional(),
                    receipts: result.optional(),
                }),
            }),
        )
        .min(1),
});

const { trust, base, cases } = bundleFile.parse(JSON.parse(readFileSync(new URL("../../vectors/bundle.json", import.meta.url), "utf8")));
type Files = Record<string, string | null>;
type RandomBundle = { files: Files; receipts: string[] };
type HeavyBundle = { name: string; question: "inclusion" | "bytes"; kept: number; files: Files };
const program = z.object({
    randomBundles: z.custom<(seed: number, count: number) => RandomBundle[]>((value) => typeof value === "function"),
    heavyBundles: z.custom<() => HeavyBundle[]>((value) => typeof value === "function"),
    treesOf: z.custom<(count: number, size: number, isOfOtherLog?: boolean) => string[]>((value) => typeof value === "function"),
    longReplays: z.custom<(count: number, digits: number) => Files>((value) => typeof value === "function"),
});
const { randomBundles, heavyBundles, treesOf, longReplays } = program.parse(await import(new URL("../../scripts/vectors/bundle.mjs", import.meta.url).href));

const utf8 = new TextEncoder();
const trustFile = (value: unknown): TrustFile => parseTrustFile(JSON.stringify(value))._unsafeUnwrap();
const hostOf = (files: Files): BundleFiles<never> => ({
    read: (path) => {
        const text = files[path];
        return okAsync(typeof text === "string" ? utf8.encode(text) : null);
    },
});
const verify = async (files: Files, opts: Partial<VerifyBundleOpts> = {}): Promise<BundleVerdict> =>
    (await verifyBundle(hostOf(files), { trustFile: trustFile(trust), ...opts }))._unsafeUnwrap();

const optsOf = ({ trust: own, receipts = [] }: { trust?: unknown; receipts?: string[] }): VerifyBundleOpts => ({
    receipts: receipts.map((text) => utf8.encode(text)),
    trustFile: trustFile(own ?? trust),
});

const logService = z
    .strictObject({ trust: z.looseObject({}), receipts: z.array(z.string()), files: z.record(z.string(), z.string()) })
    .parse(JSON.parse(readFileSync(new URL("../__fixtures__/log-service-bundle.json", import.meta.url), "utf8")));

const codesOf = ({ results }: BundleVerdict): Record<string, unknown> =>
    Object.fromEntries(
        QUESTIONS.map((name) => [name, { state: results[name].state, reasons: [...new Set(results[name].reasons.map(({ code }) => code))].sort() }]),
    );

describe("bundle.json", () => {
    test.each(cases)("$rule: $name", async (v) => {
        const verdict = await verify({ ...base, ...v.change }, optsOf(v));
        // The first cases have no result for the document and for the receipts.
        expect<Record<string, unknown>>(codesOf(verdict)).toMatchObject(v.results);
    });
});

const caseOf = (name: string): { files: Files; opts: VerifyBundleOpts } => {
    const found = cases.find((v) => v.name === name);
    if (found === undefined) throw new Error(`no case ${name}`);
    return { files: { ...base, ...found.change }, opts: optsOf(found) };
};
const filesOf = (name: string): Files => caseOf(name).files;
const isPass = ({ results }: BundleVerdict): boolean => QUESTIONS.every((name) => results[name].state === "pass");
const linesOf = (text: string): string[] => text.split("\n").slice(0, -1);
/** A copy with other items in the place of the one at `at`. */
const replaceAt = (items: string[], at: number, ...others: string[]): string[] => [...items.slice(0, at), ...others, ...items.slice(at + 1)];
const pageOf = (lines: string[]): string => lines.map((line) => `${line}\n`).join("");

test("a good bundle names its log and its analysis", async () => {
    const verdict = await verify(base);
    expect(verdict.log).toEqual({ origin: "inflexa.ai/prov/org/5b0c1a52-6d0c-4a53-9d3e-0a4b7f6f2c11", size: 9 });
    expect(verdict.analysisId).toBe("018f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e55");
});

test("a folder with the records of two keys gives each reason one time", async () => {
    const files = filesOf("a bind of another key in a key folder");
    const { results } = await verify(files);
    expect(results.authorship.reasons.filter(({ code }) => code === "LEAF_SUBJECT")).toEqual([{ code: "LEAF_SUBJECT", folder: "keys/0/", count: 1, first: 1 }]);
});

test("a reason has its folder, its count, and its first place", async () => {
    const { results } = await verify(filesOf("a revoke that the bundle does not show"));
    expect(results.authorship.reasons).toContainEqual({ code: "NO_PROOF", folder: "keys/0/", count: 1, first: 0 });
    const page = "history/000000000000.jsonl";
    const other = await verify({ ...base, [page]: base[page].replaceAll('"nonce":"', '"nonce":"0').replaceAll(/"nonce":"(.{64})./g, '"nonce":"$1') });
    expect(other.results.inclusion.reasons).toEqual([{ code: "COMMITMENT_WRONG", folder: "", count: 4, first: 0 }]);
});

/** Each bundle with one part less, by the name of the part. */
function* removals(files: Files): Generator<[string, Files]> {
    for (const [path, text] of Object.entries(files)) {
        if (text === null) continue;
        yield [path, { ...files, [path]: null }];
        if (path.includes("history/")) {
            const lines = linesOf(text);
            for (const [i, line] of lines.entries()) {
                yield [`${path}, line ${String(i)}`, { ...files, [path]: pageOf(replaceAt(lines, i)) }];
                if (!line.endsWith("}")) continue;
                for (const names of [["envelope"], ["nonce"], ["envelope", "nonce"]]) {
                    const fields = Object.entries(z.looseObject({ leaf: z.string() }).parse(JSON.parse(line))).filter(([name]) => !names.includes(name));
                    yield [
                        `${path}, line ${String(i)}, ${names.join(" and ")}`,
                        { ...files, [path]: pageOf(replaceAt(lines, i, JSON.stringify(Object.fromEntries(fields)))) },
                    ];
                }
            }
        }
        if (path.endsWith("head.tlog-proof")) {
            const [head, note] = text.split("\n\n", 1).concat(text.slice(text.indexOf("\n\n")));
            const proof = head.split("\n");
            for (const i of proof.keys()) if (i > 1) yield [`${path}, hash ${String(i - 2)}`, { ...files, [path]: replaceAt(proof, i).join("\n") + note }];
        }
    }
    const folders = new Set(Object.keys(files).flatMap((path) => /^(?:keys\/\d+|log)\//.exec(path) ?? []));
    for (const folder of folders) yield [folder, Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith(folder)))];
}

/** Each answer that a verifier must not give when it does not have `part`, against the verdict of the full bundle. */
function worseThan(full: BundleVerdict, verdict: BundleVerdict, part: string): string[] {
    const declared = full.results.receipts.reasons.map(({ code }) => code).filter((code) => code === "DECLARED_LOSS" || code === "DECLARED_SUCCESSOR");
    return QUESTIONS.flatMap((question) => {
        const [before, after] = [full.results[question].state, verdict.results[question].state];
        // The README names two exceptions. Without its first history file, the folder of the log is absent. Without a part of a
        // declaration, two roots of one size are a fork, and a proof that does not connect a lost tree is wrong.
        // Without its proof, a receipt in a lost range is a lost one.
        const isPermitted =
            after === before ||
            after === "not checked" ||
            (after === "declared reset" && (declared.length > 0 || part.startsWith("consistency/"))) ||
            (after === "pass" && ["log/", "log/history/000000000000.jsonl"].includes(part)) ||
            (declared.includes("DECLARED_LOSS") && (after === "fork" || after === "conflict") && part.startsWith("log/"));
        return isPermitted ? [] : [`${question}: ${before} to ${after}`];
    });
}

/** Each part of a bundle that hides more than itself when it is absent. */
async function betterWithout(files: Files, opts: Partial<VerifyBundleOpts> = {}): Promise<string[]> {
    const full = await verify(files, opts);
    const found: string[] = [];
    for (const [part, rest] of removals(files)) for (const change of worseThan(full, await verify(rest, opts), part)) found.push(`without ${part}, ${change}`);
    return found;
}

describe("an absent part gives no conflict and no new pass", () => {
    // These bundles have a wrong extra part. The bundle without it is another good one, or an old history with its proof.
    const extra = [
        "two folders of one key",
        "a proof of another leaf",
        "a line that comes again at the end of a page",
        "a wrong signature, and one more line of another version",
    ];
    // The removal of a line that is not in its format can also repair a bundle.
    const checked = cases.filter(({ name, rule }) => !extra.includes(name) && !rule.endsWith("The format of a file"));
    test.each(checked)("$rule: $name", async ({ name }) => {
        const { files, opts } = caseOf(name);
        expect(await betterWithout(files, opts)).toEqual([]);
    });

    test.each([1, 2])(
        "random logs, seed %d",
        async (seed) => {
            const seen = new Set<string>();
            for (const [i, { files, receipts }] of randomBundles(seed, 60).entries()) {
                const opts = optsOf({ receipts });
                expect([i, await betterWithout(files, opts)]).toEqual([i, []]);
                const { bytes, receipts: compared } = (await verify(files, opts)).results;
                for (const { code } of [...bytes.reasons, ...compared.reasons]) seen.add(code);
                if (bytes.state === "pass") seen.add("pass");
            }
            // The random logs reach the document and the receipts.
            for (const code of ["pass", "DOCUMENT_BEHIND_HEAD", "DOCUMENT_DIFFERS", "CONSISTENCY_WRONG", "TWO_ROOTS"]) expect([...seen]).toContain(code);
        },
        60_000,
    );
});

describe("a bundle with one other bit does not pass", () => {
    // The smallest bundle with the three kinds of folder, a document, and the proof of a receipt.
    const { files, opts } = caseOf("a close as the last leaf, with a document and a receipt");
    const counted = Object.keys(files).filter((path) => files[path] !== null && path !== "policy.txt");
    test("the bundle passes with no change", async () => {
        expect(isPass(await verify(files, opts))).toBe(true);
        expect(new Set(counted.map((path) => /^(?:keys\/0|log|consistency)\//.exec(path)?.[0]))).toEqual(
            new Set([undefined, "keys/0/", "log/", "consistency/"]),
        );
        expect(counted).toContain("document.prov.json");
    });

    test.each(counted)(
        "%s",
        async (path) => {
            const bytes = utf8.encode(files[path] ?? "");
            const host = hostOf(files);
            for (let at = 0; at < bytes.length; at++) {
                const changed = bytes.slice();
                changed[at] ^= 1 << (at % 8);
                const read: BundleFiles<never>["read"] = (name, limit) => (name === path ? okAsync(changed) : host.read(name, limit));
                const verdict = (await verifyBundle({ read }, opts))._unsafeUnwrap();
                expect([path, at, isPass(verdict)]).toEqual([path, at, false]);
            }
        },
        60_000,
    );

    test("a head claim of two log keys", async () => {
        const two = caseOf("a close as the last leaf, with a head claim of two log keys");
        const path = "head.intoto.json";
        const text = two.files[path] ?? "";
        const signatures = text.indexOf('"signatures"');
        const passes = async (at: number): Promise<boolean> => {
            const changed = utf8.encode(text);
            changed[at] ^= 1;
            const host = hostOf(two.files);
            const read: BundleFiles<never>["read"] = (name, limit) => (name === path ? okAsync(changed) : host.read(name, limit));
            return isPass((await verifyBundle({ read }, two.opts))._unsafeUnwrap());
        };
        for (let at = 0; at < signatures; at++) expect([at, await passes(at)]).toEqual([at, false]);
        // The other signature is good, thus the claim stays true.
        expect(await passes(text.indexOf('"sig":"') + '"sig":"'.length)).toBe(true);
    }, 60_000);
});

describe("each input has a bound", () => {
    const page = "history/000000000000.jsonl";

    const KIB = 1024;
    test.each([
        ["manifest.json", "inclusion", "FORMAT_UNSUPPORTED", 64 * KIB],
        ["checkpoint.txt", "inclusion", "LIMIT", 64 * KIB],
        ["subject.json", "inclusion", "LIMIT", 64 * KIB],
        [page, "inclusion", "LIMIT", 4 * KIB * KIB],
        ["head.tlog-proof", "inclusion", "LIMIT", 64 * KIB],
        ["head.intoto.json", "freshness", "LIMIT", 1.5 * KIB * KIB],
        ["document.prov.json", "bytes", "LIMIT", 256 * KIB * KIB],
        ["consistency/5-9.txt", "receipts", "LIMIT", 64 * KIB],
    ] as const)("%s: one byte more than the maximum", async (path, question, code, maximum) => {
        const { files, opts } = caseOf("the document of the history, and a receipt with its proof");
        const host = hostOf(files);
        const asked: number[] = [];
        const read: BundleFiles<never>["read"] = (name, limit) => {
            if (name !== path) return host.read(name, limit);
            asked.push(limit);
            return okAsync(new Uint8Array(limit + 1));
        };
        // The default memory is less than a document at its maximum.
        const { results } = (await verifyBundle({ read }, { ...opts, limits: { ...BUNDLE_LIMITS, memory: 2 ** 30 } }))._unsafeUnwrap();
        expect(results[question].reasons.map((reason) => reason.code)).toEqual([code]);
        expect(asked).toEqual([maximum]);
    });

    test("a limit hides behind no declaration", async () => {
        const { files, opts } = caseOf("a lost range, and a lost receipt with the proof of this log");
        const { results } = await verify({ ...files, "consistency/3-4.txt": "A".repeat(64 * KIB + 1) }, opts);
        expect(results.receipts.reasons.map(({ code }) => code)).toEqual(["LIMIT"]);
    });

    test("a receipt counts one time for a reason", async () => {
        // The second receipt has another root, and no proof connects it.
        const { files } = caseOf("a lost range, and a lost receipt with the proof of this log");
        const { opts } = caseOf("a lost range, and three roots of one size");
        const { receipts } = (await verify(files, opts)).results;
        expect(receipts.reasons).toEqual([{ code: "DECLARED_LOSS", folder: "", count: 2, first: 0 }]);
    });

    test("a receipt: one byte more than the maximum", async () => {
        const { results } = await verify(base, { receipts: [new Uint8Array(64 * KIB + 1)] });
        expect(results.receipts).toEqual({ state: "not checked", reasons: [{ code: "LIMIT", folder: "", count: 1, first: 0 }] });
    });

    test("a page above its maximum makes no conflict of the pages before it", async () => {
        const host = hostOf(filesOf("an entry with a wrong signature"));
        const read: BundleFiles<never>["read"] = (name, limit) =>
            name === "history/000000000001.jsonl" ? okAsync(new Uint8Array(limit + 1).fill(0x20)) : host.read(name, limit);
        const verdict = (await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrap();
        expect(codesOf(verdict)).toMatchObject({
            inclusion: { state: "not checked", reasons: ["LIMIT"] },
            authorship: { state: "not checked", reasons: ["NEEDS_INCLUSION"] },
        });
    });

    const sizeOf = (files: Files, isCounted: (path: string) => boolean): number =>
        Object.entries(files).reduce((sum, [path, text]) => sum + (path !== "policy.txt" && isCounted(path) ? utf8.encode(text ?? "").length : 0), 0);

    test("the bytes of all files", async () => {
        const { files, opts } = caseOf("the document of the history, and a receipt with its proof");
        const bytes = sizeOf(files, () => true);
        expect(isPass(await verify(files, { ...opts, limits: { ...BUNDLE_LIMITS, bytes } }))).toBe(true);
        // The verifier reads the head claim of the analysis, then the document, and then the proof of the receipt.
        for (const [question, isBefore] of [
            ["receipts", () => true],
            ["bytes", (path: string) => !path.startsWith("consistency/")],
            ["freshness", (path: string) => !path.startsWith("consistency/") && path !== "document.prov.json"],
        ] as const) {
            const { results } = await verify(files, { ...opts, limits: { ...BUNDLE_LIMITS, bytes: sizeOf(files, isBefore) - 1 } });
            expect([question, results[question].reasons.map(({ code }) => code)]).toEqual([question, ["LIMIT"]]);
        }
    });

    test.each([
        ["not in its format", 0, 0x20],
        ["above its maximum", 1, 0x20],
        ["not UTF-8", 0, 0xff],
    ])("a page in each key folder that is %s", async (_, more, byte) => {
        const host = hostOf(base);
        let served = 0;
        let reads = 0;
        const read: BundleFiles<never>["read"] = (name, limit) => {
            if (!name.startsWith("keys/")) return host.read(name, limit);
            reads++;
            served += limit + more;
            return okAsync(new Uint8Array(limit + more).fill(byte));
        };
        const bytes = 10 * 1024 * 1024;
        const { results } = (await verifyBundle({ read }, { trustFile: trustFile(trust), limits: { ...BUNDLE_LIMITS, bytes } }))._unsafeUnwrap();
        expect(results.inclusion.reasons.map(({ code }) => code)).toContain("LIMIT");
        expect(reads).toBe(2 * (BUNDLE_LIMITS.keyFolders + 1));
        // The host gives one byte more than the limit to show that a file is too large.
        expect(served).toBeLessThanOrEqual(bytes + reads * more);
    });

    test.each([
        [1, "pass"],
        [0, "not checked"],
    ])("the key folders: %d", async (keyFolders, state) => {
        const { results } = await verify(base, { limits: { ...BUNDLE_LIMITS, keyFolders } });
        expect<string>(results.authorship.state).toBe(state);
        expect(results.authorship.reasons.some(({ code }) => code === "LIMIT")).toBe(state !== "pass");
    });

    test("a key folder above the limit takes no byte from the other folders", async () => {
        const bytes = sizeOf(base, (path) => !path.startsWith("keys/"));
        const { results } = await verify(base, { limits: { ...BUNDLE_LIMITS, keyFolders: 0, bytes } });
        expect([results.inclusion.state, results.freshness.state]).toEqual(["pass", "pass"]);
    });

    test.each(heavyBundles())("the memory: $name", async ({ question, kept, files }) => {
        const codes = async (memory: number): Promise<string[]> =>
            (await verify(files, { limits: { ...BUNDLE_LIMITS, memory } })).results[question].reasons.map(({ code }) => code);
        expect(await codes(kept)).toContain("LIMIT");
        expect(await codes(BUNDLE_LIMITS.memory)).not.toContain("LIMIT");
    });

    test("the memory: the scope of many events counts one time", async () => {
        const { files, kept } = heavyBundles().find(({ name }) => name === "events") ?? { files: {}, kept: 0 };
        const { results } = await verify(files, { limits: { ...BUNDLE_LIMITS, memory: 2 * kept } });
        expect([results.inclusion.state, results.completeness.state]).toEqual(["pass", "pass"]);
    });

    test("the memory: the file of the document", async () => {
        const files = { ...base, "document.prov.json": " ".repeat(100_000) };
        const bytes = async (memory: number): Promise<BundleVerdict["results"]["bytes"]> =>
            (await verify(files, { limits: { ...BUNDLE_LIMITS, memory } })).results.bytes;
        expect((await bytes(100_000)).reasons.map(({ code }) => code)).toEqual(["LIMIT"]);
        expect((await bytes(120_000)).reasons.map(({ code }) => code)).toEqual(["DOCUMENT_DIFFERS"]);
    });

    test("the memory: the subjects of the folders", async () => {
        const files = { ...base, "subject.json": `{"salt":"${"0".repeat(64)}","subjectId":"analysis:${"\u0100".repeat(30_000)}"}` };
        const codes = async (memory: number): Promise<string[]> =>
            (await verify(files, { limits: { ...BUNDLE_LIMITS, memory } })).results.inclusion.reasons.map(({ code }) => code);
        expect(await codes(60_000)).toContain("LIMIT");
        expect(await codes(80_000)).not.toContain("LIMIT");
    });

    test("the verifier does not keep the time of a replay", async () => {
        const [count, digits] = [20, 1_000_000];
        const files = Object.fromEntries(Object.entries(longReplays(count, digits)).map(([path, text]) => [path, utf8.encode(text ?? "")]));
        // The folder of the log has one record here, and all of its records when the verifier reads the page of the analysis.
        const places = ["log/history/000000000001.jsonl", page];
        const live: number[] = [];
        const read: BundleFiles<never>["read"] = (name) =>
            ResultAsync.fromSafePromise(
                Bun.sleep(0).then(() => {
                    if (places.includes(name)) {
                        Bun.gc(true);
                        // `heapSize` includes `extraMemorySize`.
                        live.push(heapStats().heapSize);
                    }
                    return files[name] ?? null;
                }),
            );
        const verdict = (await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrap();
        expect(verdict.operators).toHaveLength(count);
        const [first, last] = live;
        expect(last - first).toBeLessThan((count * digits) / 2);
    });

    test("a page of log/ above its maximum", async () => {
        const { files, opts } = caseOf("a close as the last leaf, with a document and a receipt");
        expect(formatBundleVerdict(await verify(files, opts))).toStartWith("Confirmed.");
        const host = hostOf(files);
        const read: BundleFiles<never>["read"] = (name, limit) =>
            name === "log/history/000000000000.jsonl" ? okAsync(new Uint8Array(limit + 1)) : host.read(name, limit);
        const verdict = (await verifyBundle({ read }, opts))._unsafeUnwrap();
        expect(verdict.results.inclusion).toEqual({ state: "not checked", reasons: [{ code: "LIMIT", folder: "log/", count: 1, first: 0 }] });
        expect(formatBundleVerdict(verdict)).toStartWith("Cannot confirm.");
    });

    test("the default of the memory is the one of the measured peaks", () => {
        expect(BUNDLE_LIMITS.memory).toBe(2 ** 28);
    });

    test("a limit of the memory gives no conflict and no new pass", async () => {
        const seen = new Set<string>();
        const bundles = [
            ...cases.map(({ name }) => caseOf(name)),
            ...randomBundles(3, 60).map(({ files, receipts }) => ({ files, opts: optsOf({ receipts }) })),
        ];
        for (const { files, opts } of bundles) {
            const full = await verify(files, opts);
            for (let memory = 500; memory < 10_000; memory += 1700) {
                const verdict = await verify(files, { ...opts, limits: { ...BUNDLE_LIMITS, memory } });
                expect(worseThan(full, verdict, "log/, above the limit")).toEqual([]);
                for (const question of QUESTIONS) for (const { code } of verdict.results[question].reasons) if (code === "LIMIT") seen.add(question);
            }
        }
        expect([...seen].sort()).toEqual(["authorship", "bytes", "completeness", "inclusion"]);
    }, 60_000);

    test.each<[name: string, state: State, code: ReasonCode]>([
        ["a lost range, and two roots of one size", "fork", "TWO_ROOTS"],
        ["a lost range, and a lost receipt with the proof of this log", "conflict", "CONSISTENCY_WRONG"],
    ])("a limit of the memory hides the records of the operator: %s", async (name, state, code) => {
        const { files, opts } = caseOf(name);
        expect((await verify(files, opts)).results.receipts.state).toBe("declared reset");
        const verdict = await verify(files, { ...opts, limits: { ...BUNDLE_LIMITS, memory: 2000 } });
        expect(verdict.results.inclusion.reasons.map(({ code: found, folder }) => [found, folder])).toContainEqual(["LIMIT", "log/"]);
        expect(verdict.results.receipts).toEqual({ state, reasons: [{ code, folder: "", count: 1, first: 0 }] });
        expect(formatBundleVerdict(verdict)).toContain(`Such a record can declare a loss that explains this. [${code}, receipt 1]`);
    });

    test("one file is open at one time, and 16 signatures", async () => {
        const most = { files: 0, signatures: 0 };
        const open = { files: 0, signatures: 0 };
        const counted = async <T>(what: keyof typeof open, run: () => Promise<T>): Promise<T> => {
            most[what] = Math.max(most[what], ++open[what]);
            try {
                await Bun.sleep(1);
                return await run();
            } finally {
                open[what]--;
            }
        };
        // A record with two signatures of known keys.
        const [line] = linesOf(filesOf("an entry with a good signature and a wrong one")[page] ?? "");
        const files: Files = { ...base, [page]: pageOf(Array<string>(100).fill(line)) };
        const host = hostOf(files);
        const read: BundleFiles<never>["read"] = (name, limit) =>
            ResultAsync.fromSafePromise(counted("files", async () => (await host.read(name, limit))._unsafeUnwrap()));
        const { subtle } = crypto;
        const verifySignature = subtle.verify.bind(subtle);
        const spy = spyOn(subtle, "verify").mockImplementation(async (...args) => counted("signatures", async () => verifySignature(...args)));
        try {
            (await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrap();
        } finally {
            spy.mockRestore();
        }
        expect(most).toEqual({ files: 1, signatures: 16 });
    });

    test("a host that gives one page for each name", async () => {
        const host = hostOf(base);
        let reads = 0;
        const read: BundleFiles<never>["read"] = (name, limit) => {
            if (!name.startsWith("history/")) return host.read(name, limit);
            reads++;
            return host.read(page, limit);
        };
        const { results } = (await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrap();
        expect(results.inclusion.reasons.map(({ code }) => code)).toContain("CHAIN_BROKEN");
        // The second page goes back, and the verifier reads no third one. Without this stop, only the limits end the reads.
        expect(reads).toBe(2);
    });

    test("a line with very many levels", async () => {
        const { results } = await verify({ ...base, [page]: `${"[".repeat(200_000)}${"]".repeat(200_000)}\n` });
        expect(results.inclusion.reasons.map(({ code }) => code)).toEqual(["FILE_UNREADABLE"]);
    });
});

test("an error of the host is not a verdict", async () => {
    const { files, opts } = caseOf("the document of the history, and a receipt with its proof");
    for (const path of Object.keys(files).filter((name) => name !== "policy.txt")) {
        const host = hostOf(files);
        const read: BundleFiles<string>["read"] = (name, limit) => (name === path ? errAsync("the disk failed") : host.read(name, limit));
        expect((await verifyBundle({ read }, opts))._unsafeUnwrapErr()).toBe("the disk failed");
    }
});

const ordersOf = <T>(items: readonly T[]): T[][] =>
    items.length < 2 ? [[...items]] : items.flatMap((item, at) => ordersOf([...items.slice(0, at), ...items.slice(at + 1)]).map((rest) => [item, ...rest]));

test("the order of the receipts changes no answer", async () => {
    const good = "a lost range, two lost receipts, and a receipt of this log with the same size";
    const more = cases.filter(({ receipts = [] }) => receipts.length > 1);
    expect(more.map(({ name }) => name)).toContain(good);
    for (const { name } of more) {
        const { files, opts } = caseOf(name);
        // The reason of each receipt, by its text.
        const answers = new Set<string>();
        for (const receipts of ordersOf(opts.receipts ?? [])) {
            const { reasons } = (await verify(files, { ...opts, receipts })).results.receipts;
            const lines = reasons.map(({ code, count, origin }) => `${code} ${String(count)} ${origin ?? ""}`).sort();
            for (const { first } of reasons) if (name === good) expect(receipts[first ?? 0]).not.toEqual((opts.receipts ?? [])[1]);
            answers.add(lines.join());
        }
        expect([name, answers.size]).toEqual([name, 1]);
    }
});

test("a receipt that is the checkpoint gets no reason", async () => {
    const { files, opts } = caseOf("two roots of one size");
    const [other] = opts.receipts ?? [];
    const same = utf8.encode(files["checkpoint.txt"] ?? "");
    for (const receipts of ordersOf([same, other])) {
        const { reasons } = (await verify(files, { ...opts, receipts })).results.receipts;
        expect(reasons).toEqual([{ code: "TWO_ROOTS", folder: "", count: 1, first: receipts.indexOf(other) }]);
    }
});

test("the receipts of each log have their own reasons", async () => {
    const own = caseOf("two roots of one size");
    const otherLog = caseOf("a lost range, and two roots of one size in another log");
    const verdict = await verify(own.files, { ...own.opts, receipts: [...(own.opts.receipts ?? []), ...(otherLog.opts.receipts ?? [])] });
    const origin = "inflexa.ai/prov/org/other";
    expect(verdict.results.receipts.reasons).toEqual([
        { code: "TWO_ROOTS", folder: "", count: 1, first: 0 },
        { code: "TWO_ROOTS", folder: "", count: 2, first: 1, origin },
        { code: "RECEIPT_OTHER_LOG", folder: "", count: 2, first: 1, origin },
    ]);
    const lines = formatBundleVerdict(verdict).split("\n");
    for (const place of ["[TWO_ROOTS, receipt 1]", `[TWO_ROOTS, receipt 2, 2 in all, log ${origin}]`])
        expect([place, lines.filter((line) => line.endsWith(place)).length]).toEqual([place, 1]);
});

test("the time of the reasons grows with their count", () => {
    const verdict = emptyVerdict();
    const reasons = createReasons("");
    const count = 200_000;
    for (let at = 0; at < count; at++) reasons.note(["receipts"], "RECEIPT_OTHER_LOG", at, 1, `log-${String(at)}`);
    for (let round = 0; round < 2; round++) reasons.addTo(verdict, true);
    const { state, reasons: rows } = verdict.results.receipts;
    expect([state, rows.length, rows.every((row) => row.count === 2)]).toEqual(["not checked", count, true]);
});

test("the document and the receipts change no answer about the history", async () => {
    for (const { name, results } of cases.filter((v) => v.results.bytes !== undefined)) {
        const { files, opts } = caseOf(name);
        const history = Object.fromEntries(Object.entries(files).filter(([path]) => path !== "document.prov.json" && !path.startsWith("consistency/")));
        const { bytes: _, receipts: __, ...expected } = results;
        expect([name, codesOf(await verify(history, { ...opts, receipts: [] }))]).toMatchObject([name, expected]);
    }
});

describe("the second read of the history", () => {
    const page = "history/000000000000.jsonl";
    const { files, opts } = caseOf("the document of the history, and a receipt with its proof");
    const lines = linesOf(files[page] ?? "");
    const [first] = lines;
    const pages: [string, Uint8Array | null, ReasonCode][] = [
        ["no page", null, "FILE_UNREADABLE"],
        ["an empty page", new Uint8Array(), "FILE_UNREADABLE"],
        ["a page above its maximum", new Uint8Array(4 * 1024 * 1024 + 1), "LIMIT"],
        ["another order of the lines", utf8.encode(pageOf([...lines].reverse())), "FILE_UNREADABLE"],
        [
            "a line with no payload",
            utf8.encode(pageOf([first.replace(/"envelope":.*"leaf":/, '"leaf":').replace(/,"nonce":"\w+"/, ""), ...lines.slice(1)])),
            "FILE_UNREADABLE",
        ],
        ["another nonce", utf8.encode(pageOf([first.replace(/"nonce":"\w{4}/, '"nonce":"0000'), ...lines.slice(1)])), "FILE_UNREADABLE"],
    ];
    test.each(pages)("%s", async (_, second, code) => {
        const host = hostOf(files);
        let reads = 0;
        const read: BundleFiles<never>["read"] = (name, limit) => (name === page && ++reads === 2 ? okAsync(second) : host.read(name, limit));
        const { results } = (await verifyBundle({ read }, opts))._unsafeUnwrap();
        expect(reads).toBe(2);
        expect(results.bytes).toEqual({ state: "not checked", reasons: [{ code, folder: "", count: 1, first: null }] });
        expect(QUESTIONS.filter((name) => results[name].state !== "pass")).toEqual(["bytes"]);
    });
});

// The code of the log service wrote each file and the receipt, from a log in a test container. A test there wrote the document by hand.
test("the bundle of the log service", async () => {
    const { files } = logService;
    const opts = optsOf(logService);
    const verdict = await verify(files, opts);
    expect(codesOf(verdict)).toEqual(Object.fromEntries(QUESTIONS.map((name) => [name, { state: "pass", reasons: [] }])));
    const { log, lastRecord, documentThrough, amended, signers, gaps, operators } = verdict;
    expect({ size: log?.size, lastRecord, documentThrough, amended, gaps, operators }).toEqual({
        size: 8,
        lastRecord: 4,
        documentThrough: 2,
        amended: 1,
        gaps: [{ reason: "lost", records: 1 }],
        operators: [{ type: "replay", leafIndex: 2, replayed: 0 }],
    });
    expect(signers.map(({ role, records }) => [role, records])).toEqual([
        ["cortex", 4],
        ["cortex", 1],
    ]);
    expect(await betterWithout(files, opts)).toEqual([]);
});

const textOf = async (name: string): Promise<string[]> => {
    const { files, opts } = caseOf(name);
    return formatBundleVerdict(await verify(files, opts)).split("\n");
};

describe("the text of a verdict", () => {
    test("a good bundle", async () => {
        expect(await textOf("the document of the history, and a receipt with its proof")).toEqual([
            "Confirmed.",
            "Inclusion: pass. Each record is in the log.",
            "Authorship: pass. Each record has a valid signature of a key that can sign it. The operator of the log holds the log key and binds each other key.",
            "Completeness: pass. The bundle has each record from the first one to record 5. This does not prove that the recorder saw each event.",
            "Freshness: pass. Record 5 is the newest one at the size 9 of the log. The operator of the log signed this statement.",
            "Bytes: pass. The document is the document of this history, through record 5.",
            "Receipts: pass. Each of your receipts is of the history of this log.",
            "Log: inflexa.ai/prov/org/5b0c1a52-6d0c-4a53-9d3e-0a4b7f6f2c11, at the size 9.",
            "Analysis: 018f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e55.",
            "Signer: urn:ietf:params:oauth:jwk-thumbprint:sha-256:FtIu-VbGrfe_KB6CH7GNwODB72MNxj_ml11dEvO-7kk, role cortex, records: 6.",
            "Gap: the recorder declared absent events, reason lost, records: 1.",
            "Operator: replay, at the index 1 of the log.",
            "Limit: the log proves an order, not a time.",
            "Limit: this verifier examines no signature of a witness.",
        ]);
    });

    const form =
        /^(?:(?:Confirmed|Cannot confirm|Failed)\.|(?:Inclusion|Authorship|Completeness|Freshness|Bytes|Receipts): |- |(?:Log|Analysis|Signer|Gap|Document|Operator|Limit): )[ -~]*$/;
    test.each(cases)("each reason has one line with its code, and no line has a text of the bundle: $rule, $name", async ({ name }) => {
        const { files, opts } = caseOf(name);
        const verdict = await verify(files, opts);
        const lines = formatBundleVerdict(verdict).split("\n");
        const codes = QUESTIONS.flatMap((question) => verdict.results[question].reasons.map(({ code }) => code));
        expect(lines.flatMap((line) => /^- .*\[([A-Z_]+)/.exec(line)?.[1] ?? [])).toEqual(codes);
        expect(lines.filter((line) => !form.test(line))).toEqual([]);
    });

    test.each([
        ["the document of the history, and a receipt with its proof", "Confirmed."],
        ["a snapshot of the document as the last leaf", "Confirmed. No receipt was compared."],
        ["no document", "Cannot confirm. The answer to one or more questions is not a pass."],
        ["a receipt with a wrong signature", "Cannot confirm. The answer to one or more questions is not a pass."],
        ["a lost range, and two roots of one size", "Cannot confirm. The answer to one or more questions is not a pass."],
        ["no consistency proof", "Cannot confirm. The answer to one or more questions is not a pass."],
        ["two roots of one size", "Failed. Two parts that must agree do not agree."],
        ["one other character", "Failed. Two parts that must agree do not agree."],
    ])("the summary: %s", async (name, summary) => {
        expect((await textOf(name))[0]).toBe(summary);
    });

    test("no receipt, or a receipt that nobody can compare", async () => {
        const { files } = caseOf("a snapshot of the document as the last leaf");
        const good = caseOf("the document of the history, and a receipt with its proof");
        const noProof = await verify({ ...good.files, "consistency/5-9.txt": null }, good.opts);
        expect(QUESTIONS.filter((question) => noProof.results[question].state !== "pass")).toEqual(["receipts"]);
        expect(formatBundleVerdict(noProof)).toStartWith("Cannot confirm.");
        const why = "Limit: without a receipt that you kept, the operator of the log can show another history.";
        expect(formatBundleVerdict(await verify(files)).split("\n")).toContain(why);
        const damaged = formatBundleVerdict(await verify(files, { receipts: [utf8.encode("not a note")] })).split("\n");
        expect(damaged[0]).toStartWith("Cannot confirm.");
        expect(damaged).not.toContain(why);
    });

    test("a document that is older than the history", async () => {
        expect(await textOf("an entry after the snapshot of the document")).toContain(
            "Bytes: not checked. The document is the document through record 0. The history continues to record 2.",
        );
    });

    test("a reason that an absent record of the operator can explain says so on its own line", async () => {
        const hint = " This bundle does not show each record of the operator of that log. Such a record can declare a loss that explains this. [";
        const hinted = (lines: string[]): string[] => lines.flatMap((line) => (line.includes(hint) ? line.slice(line.lastIndexOf("[")) : []));
        const hintedIn = async (files: Files, opts: VerifyBundleOpts): Promise<string[]> => hinted(formatBundleVerdict(await verify(files, opts)).split("\n"));
        expect(hinted(await textOf("two roots of one size"))).toEqual([]);
        expect(hinted(await textOf("a consistency proof with another hash"))).toEqual([]);
        expect(hinted(await textOf("a lost range of a wrong signer, and two roots of one size"))).toEqual(["[TWO_ROOTS, receipt 1]"]);
        const { files, opts } = caseOf("a lost range, and two roots of one size");
        for (const [part, rest] of removals(files)) {
            if (!part.startsWith("log/")) continue;
            const lines = formatBundleVerdict(await verify(rest, opts)).split("\n");
            expect([part, hinted(lines)]).toEqual([part, lines.flatMap((line) => /\[TWO_ROOTS.*/.exec(line) ?? [])]);
        }
        // The correct proof does not connect a lost tree, and the declaration is absent.
        const lost = caseOf("a lost range, and a lost receipt with the proof of this log");
        const noLog = Object.fromEntries(Object.entries(lost.files).filter(([path]) => !path.startsWith("log/")));
        expect(await hintedIn(noLog, lost.opts)).toEqual(["[CONSISTENCY_WRONG, receipt 1]"]);
        // A declaration explains only a receipt.
        const other = caseOf("one other character");
        const noOperator = Object.fromEntries(Object.entries(other.files).filter(([path]) => !path.startsWith("log/")));
        expect((await verify(noOperator, other.opts)).results.bytes.state).toBe("conflict");
        expect(await hintedIn(noOperator, other.opts)).toEqual([]);
        // The records of the operator of another log are never in the bundle. Each answer is also about the receipts of this log.
        const own = caseOf("two roots of one size");
        for (const [name, place] of [
            ["a receipt of another log", null],
            ["a lost range, and two roots of one size in another log", "[TWO_ROOTS, receipt 2, 2 in all, log inflexa.ai/prov/org/other]"],
        ] as const) {
            const receipts = [...(own.opts.receipts ?? []), ...(caseOf(name).opts.receipts ?? [])];
            expect([name, await hintedIn(own.files, { ...own.opts, receipts })]).toEqual([name, place === null ? [] : [place]]);
        }
        const successor = caseOf("a successor with another root for the receipt");
        const receipts = [...(successor.opts.receipts ?? []), ...(own.opts.receipts ?? [])];
        expect(await hintedIn(successor.files, { ...successor.opts, receipts })).toEqual(["[SUCCESSOR_ROOT, receipt 1, log inflexa.ai/prov/org/other]"]);
    });

    const withoutLog = (files: Files): Files => Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith("log/")));
    const forksOf = async (files: Files, opts: Partial<VerifyBundleOpts>): Promise<string[]> =>
        formatBundleVerdict(await verify(withoutLog(files), opts))
            .split("\n")
            .filter((line) => line.includes("[TWO_ROOTS"));
    const FORK = "- The receipt and another signed checkpoint of the same size have two different histories.";
    const HINT = " This bundle does not show each record of the operator of that log. Such a record can declare a loss that explains this.";

    test.each(["a lost range, and three roots of one size", "a lost range, and two roots of a size that this log never had"])(
        "a fork that no loss can explain has no hint, also with no records of the operator: %s",
        async (name) => {
            const { files, opts } = caseOf(name);
            expect(await forksOf(files, opts)).toEqual([`${FORK} [TWO_ROOTS, receipt 1, 2 in all]`]);
        },
    );

    // The checkpoint has the size 9.
    test.each<[name: string, hint: string, count: number, size: number, isOfOtherLog?: boolean]>([
        ["two roots of a size below the checkpoint", HINT, 2, 5],
        ["two roots of a size above the checkpoint", "", 2, 10],
        ["three roots", "", 3, 5],
        ["two roots beside that of the checkpoint", "", 2, 9],
        ["two roots of the size 0", "", 2, 0],
        ["two roots of another log, above the checkpoint", HINT, 2, 10, true],
        ["three roots of another log", "", 3, 5, true],
        ["two roots of the size 0 of another log", "", 2, 0, true],
    ])("the hint of a fork: %s", async (_, hint, count, size, isOfOtherLog = false) => {
        const { receipts } = optsOf({ receipts: treesOf(count, size, isOfOtherLog) });
        const log = isOfOtherLog ? ", log inflexa.ai/prov/org/other" : "";
        expect(await forksOf(base, { receipts })).toEqual([`${FORK}${hint} [TWO_ROOTS, receipt 1, ${String(count)} in all${log}]`]);
    });

    test("one line about a fork that a loss can explain, and about one that it cannot, has the hint", async () => {
        const [below, above] = [treesOf(2, 5), treesOf(2, 10)];
        for (const receipts of [
            [...above, ...below],
            [...below, ...above],
        ])
            expect(await forksOf(base, { receipts: receipts.map((text) => utf8.encode(text)) })).toEqual([`${FORK}${HINT} [TWO_ROOTS, receipt 1, 4 in all]`]);
    });

    test("a declared reset says whose words it is", async () => {
        const answer =
            "Receipts: declared reset. The operator of the log declared a loss or a new log, and the log does not continue a receipt. Only the operator says this. Keep the receipt.";
        expect(await textOf("a lost range, and two roots of one size")).toContain(answer);
    });

    test("a limit of the verifier", async () => {
        const text = formatBundleVerdict(await verify(base, { limits: { ...BUNDLE_LIMITS, memory: 1 } }));
        expect(text).toContain("- A limit of this verifier stopped the check. [LIMIT]");
    });

    test("the records of the operator", async () => {
        const none = "Operator: this bundle shows no record of the operator of the log. The log can have one.";
        expect(await textOf("no document")).not.toContain(none);
        const files = Object.fromEntries(Object.entries(base).filter(([path]) => !path.startsWith("log/")));
        const verdict = await verify(files);
        expect(verdict.operators).toBeNull();
        expect(formatBundleVerdict(verdict).split("\n")).toContain(none);
        // The folder is there, and its only record has no good signature.
        expect(await textOf("a lost range of a wrong signer, and two roots of one size")).toContain(none);
    });

    test("the entries of a replay", async () => {
        const replay = (lines: string[]): string[] => lines.filter((line) => line.startsWith("Operator: "));
        const name = "a replay of the second one of three entries, and of a gap";
        const line = "Operator: replay, at the index 4 of the log, entries of this history that it names as an import of an older document: 1.";
        expect(replay(await textOf(name))).toEqual([line]);
        // The leaf says that the record is an entry, also with no payload.
        const { files, opts } = caseOf(name);
        for (const [, rest] of [...removals(files)].filter(([part]) => /^history\/.*, line 1, envelope and nonce$/.test(part)))
            expect(replay(formatBundleVerdict(await verify(rest, opts)).split("\n"))).toEqual([line]);
        expect((await verify({ ...files, "head.tlog-proof": null }, opts)).operators).toEqual([{ type: "replay", leafIndex: 4 }]);
        expect(replay(await textOf("a replay that ends with an entry"))).toEqual([
            "Operator: replay, at the index 3 of the log, entries of this history that it names as an import of an older document: 2.",
        ]);
    });

    test("a record of the operator with a type that the verifier does not know", async () => {
        const name = "an operator with an unknown type";
        expect((await verify(filesOf(name))).operators).toEqual([{ type: "import", leafIndex: 2 }]);
        expect(await textOf(name)).toContain("Operator: import, at the index 2 of the log.");
    });

    test("the signers are the recorders, and not the key of the log", async () => {
        const { files, opts } = caseOf("a redact with each payload");
        const { signers } = await verify(files, opts);
        expect(signers.map(({ role }) => role)).toEqual(["cortex"]);
    });

    test("a gap with no good signature declares nothing", async () => {
        const { files, opts } = caseOf("a gap that the log signed");
        expect((await verify(files, opts)).gaps).toEqual([]);
    });

    test("the place of a reason", async () => {
        expect(await textOf("two receipts, and one with no proof")).toContain(
            "- The bundle has no proof that connects the receipt and the checkpoint. [NO_CONSISTENCY_PROOF, receipt 2]",
        );
        expect(await textOf("a gap of another scope")).toContain(
            "- An event is absent, and no record declares its loss. The recorder can send it later. [ORDER_HOLE, record 0]",
        );
    });

    test("an analysis id that starts a new line", async () => {
        const files = { ...base, "subject.json": (base["subject.json"] ?? "").replace(/"analysis:[^"]*"/, '"analysis:x\\nConfirmed."') };
        const verdict = await verify(files);
        expect(verdict.results.inclusion.reasons.map(({ code }) => code)).toContain("LEAF_SUBJECT");
        expect(verdict.analysisId).toBeNull();
        expect(formatBundleVerdict(verdict).split("\n")).toContain("Analysis: not known.");
    });

    test("leaves that the log does not prove give no fact", async () => {
        const other = {
            ...base,
            "subject.json": (base["subject.json"] ?? "").replace(/"analysis:[^"]*"/, `"analysis:${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}"`),
        };
        for (const [files, isProven] of [
            [{ ...base, "head.tlog-proof": null }, false],
            [{ ...other, "head.tlog-proof": null }, false],
            [other, true],
        ] as const) {
            const { analysisId, lastRecord, signers, gaps, operators } = await verify(files);
            expect([analysisId, lastRecord !== null, signers.length > 0, gaps.length > 0]).toEqual([null, isProven, isProven, isProven]);
            expect(operators).toEqual([isProven ? { type: "replay", leafIndex: 1, replayed: 0 } : { type: "replay", leafIndex: 1 }]);
        }
    });

    test("the attributes with a new value", async () => {
        const text = formatBundleVerdict(await verify(logService.files, optsOf(logService)));
        expect(text.split("\n")).toContain("Document: attributes with a new value from a later entry: 1.");
    });

    test("a long list has a bound", async () => {
        const verdict = await verify(base);
        const operators = Array.from({ length: 5000 }, (_, leafIndex) => ({ type: "incident", leafIndex }));
        const lines = formatBundleVerdict({ ...verdict, operators }).split("\n");
        expect(lines.filter((line) => line.startsWith("Operator: "))).toHaveLength(21);
        expect(lines).toContain("Operator: 4980 more.");
    });

    test("a reason of many folders has a bound", async () => {
        const files: Files = { ...base };
        for (const [path, text] of Object.entries(base))
            if (path.startsWith("keys/0/")) for (let n = 1; n < 100; n++) files[path.replace("keys/0/", `keys/${String(n)}/`)] = text;
        const lines = formatBundleVerdict(await verify(files)).split("\n");
        expect(lines.filter((line) => line.includes("[FILE_UNREADABLE"))).toHaveLength(21);
        expect(lines).toContain("- 79 more places have this reason. [FILE_UNREADABLE]");
    });
});

describe("a document of the old format", () => {
    const document = '{"prefix":{}}';
    const attestationOf = async (): Promise<ProvAttestation> => {
        const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        return (await buildAttestation(createKeypairSigner(pair), document))._unsafeUnwrap();
    };

    test("the document agrees with its attestation", async () => {
        const verdict = (await verifyLegacyCopy(document, await attestationOf()))._unsafeUnwrap();
        for (const question of QUESTIONS)
            expect(verdict.results[question]).toEqual({ state: "not checked", reasons: [{ code: "LEGACY_FORMAT", folder: "", count: 1, first: null }] });
        const lines = formatBundleVerdict(verdict).split("\n");
        expect(lines[0]).toBe(
            "Cannot confirm. Integrity only, legacy format, key not bound. The document agrees with the attestation beside it. A person who changes the two files passes this check.",
        );
        expect(lines).toHaveLength(1 + 2 * QUESTIONS.length);
    });

    test("one other byte in the document", async () => {
        const verdict = (await verifyLegacyCopy(`${document} `, await attestationOf()))._unsafeUnwrap();
        expect(verdict.results.bytes).toEqual({ state: "conflict", reasons: [{ code: "LEGACY_DIFFERS", folder: "", count: 1, first: null }] });
        expect(QUESTIONS.filter((question) => verdict.results[question].state === "pass")).toEqual([]);
        expect(formatBundleVerdict(verdict)).toStartWith("Failed.");
    });

    test("a signature of another key, and another digest", async () => {
        const attestation = await attestationOf();
        const { signature } = await attestationOf();
        for (const change of [{ signature }, { payloadDigest: "0".repeat(64) }]) {
            const verdict = (await verifyLegacyCopy(document, { ...attestation, ...change }))._unsafeUnwrap();
            expect(verdict.results.bytes.reasons.map(({ code }) => code)).toEqual(["LEGACY_DIFFERS"]);
        }
    });

    test.each([
        ["a key that is not a key", { x: "AA" }, {}],
        ["a signature that is not hex", {}, { signature: "zz".repeat(64) }],
        ["a signature in uppercase", {}, { signature: "A".repeat(128) }],
        ["a signature with an odd count of digits", {}, { signature: "a".repeat(127) }],
        ["a digest that is not hex", {}, { payloadDigest: "sha256" }],
    ])("an attestation with %s", async (_, key, change) => {
        const attestation = await attestationOf();
        const changed = { ...attestation, ...change, publicKey: { ...attestation.publicKey, ...key } };
        const verdict = (await verifyLegacyCopy(document, changed))._unsafeUnwrap();
        expect(verdict.results.bytes).toEqual({ state: "not checked", reasons: [{ code: "FILE_UNREADABLE", folder: "", count: 1, first: null }] });
        expect(formatBundleVerdict(verdict)).not.toContain("Integrity only");
    });

    test("the limit of the document is in bytes", async () => {
        const attestation = await attestationOf();
        // The digest is not in its form, thus the verifier reads no byte of this document.
        const atLimit = (await verifyLegacyCopy(" ".repeat(2 ** 28), { ...attestation, payloadDigest: "" }))._unsafeUnwrap();
        expect(atLimit.results.bytes.reasons.map(({ code }) => code)).toEqual(["FILE_UNREADABLE"]);
        const codesFor = async (text: string): Promise<string[]> =>
            (await verifyLegacyCopy(text, attestation))._unsafeUnwrap().results.bytes.reasons.map(({ code }) => code);
        expect(await codesFor("\u00e9".repeat(2 ** 27))).toEqual(["LEGACY_DIFFERS"]);
        expect(await codesFor("\u00e9".repeat(2 ** 27 + 1))).toEqual(["LIMIT"]);
    }, 30_000);

    test("a document above the limit is not encoded", async () => {
        const encode = spyOn(TextEncoder.prototype, "encode");
        try {
            const verdict = (await verifyLegacyCopy(" ".repeat(2 ** 28 + 1), await attestationOf()))._unsafeUnwrap();
            expect(verdict.results.bytes).toEqual({ state: "not checked", reasons: [{ code: "LIMIT", folder: "", count: 1, first: null }] });
            expect(encode.mock.calls.filter(([text]) => (text ?? "").length > 2 ** 28)).toEqual([]);
        } finally {
            encode.mockRestore();
        }
    });
});

test("no consistency proof of an empty log counts", async () => {
    const { files, opts } = caseOf("a receipt of an empty log");
    for (let count = 0; count <= 8; count++) {
        const proof = `${"A".repeat(43)}=\n`.repeat(count);
        const { receipts } = (await verify({ ...files, "consistency/0-9.txt": proof }, opts)).results;
        expect([count, receipts.state, receipts.reasons.map(({ code }) => code)]).toEqual([count, "not checked", ["NO_CONSISTENCY_PROOF"]]);
    }
});

test("the count of the hashes of a proof", () => {
    const hashes: Hash[] = [];
    const readHashes = (indexes: number[]): Hash[] => indexes.map((index) => hashes[index]);
    for (let size = 1; size <= 70; size++) {
        hashes.push(...storedHashes(size - 1, leafHash(new Uint8Array([size])), readHashes));
        for (let index = 0; index < size; index++)
            expect([size, index, proofLength(index, size)]).toEqual([size, index, proveInclusion(size, index, readHashes).length]);
        for (let from = 1; from < size; from++)
            expect([from, size, consistencyLength(from, size)]).toEqual([from, size, proveConsistency(from, size, readHashes).length]);
    }
    expect(consistencyLength(2 ** 52 + 1, 2 ** 53 - 1)).toBeLessThanOrEqual(54);
    expect(proofLength(2 ** 52, 2 ** 53 - 1)).toBeLessThanOrEqual(53);
});
