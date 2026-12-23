import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { proveInclusion, storedHashes, leafHash, type Hash } from "@inflexa-ai/tlog";

import { BUNDLE_LIMITS, verifyBundle, type VerifyBundleOpts } from "../bundle.js";
import { type BundleFiles, proofLength } from "../chain_folder.js";
import { parseTrustFile, type TrustFile } from "../trust_file.js";
import { type BundleVerdict, QUESTIONS } from "../verdict.js";

const result = z.strictObject({ state: z.enum(["pass", "not checked", "conflict"]), reasons: z.array(z.string()) });
const bundleFile = z.strictObject({
    trust: z.looseObject({}),
    base: z.record(z.string(), z.string()),
    cases: z
        .array(
            z.strictObject({
                name: z.string(),
                rule: z.string(),
                trust: z.looseObject({}).optional(),
                change: z.record(z.string(), z.string().nullable()),
                results: z.strictObject({ inclusion: result, authorship: result, completeness: result, freshness: result }),
            }),
        )
        .min(1),
});

const { trust, base, cases } = bundleFile.parse(JSON.parse(readFileSync(new URL("../../vectors/bundle.json", import.meta.url), "utf8")));
type Files = Record<string, string | null>;
const program = z.object({ randomBundles: z.custom<(seed: number, count: number) => Files[]>((value) => typeof value === "function") });
const { randomBundles } = program.parse(await import(new URL("../../scripts/vectors/bundle.mjs", import.meta.url).href));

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

const codesOf = ({ results }: BundleVerdict): Record<string, unknown> =>
    Object.fromEntries(
        QUESTIONS.map((name) => [name, { state: results[name].state, reasons: [...new Set(results[name].reasons.map(({ code }) => code))].sort() }]),
    );

describe("bundle.json", () => {
    test.each(cases)("$rule: $name", async (v) => {
        const verdict = await verify({ ...base, ...v.change }, v.trust === undefined ? {} : { trustFile: trustFile(v.trust) });
        expect<Record<string, unknown>>(codesOf(verdict)).toEqual(v.results);
    });
});

const filesOf = (name: string): Files => {
    const found = cases.find((v) => v.name === name);
    if (found === undefined) throw new Error(`no case ${name}`);
    return { ...base, ...found.change };
};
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

/** Each part of a bundle that hides more than itself when it is absent. */
async function betterWithout(files: Files, opts: Partial<VerifyBundleOpts> = {}): Promise<string[]> {
    const full = await verify(files, opts);
    const found: string[] = [];
    for (const [part, rest] of removals(files)) {
        const verdict = await verify(rest, opts);
        for (const question of QUESTIONS) {
            const [before, after] = [full.results[question].state, verdict.results[question].state];
            // The README names the folder of the log as the exception. Without its first history file, the folder is absent.
            const isPermitted = after === before || after === "not checked" || (after === "pass" && ["log/", "log/history/000000000000.jsonl"].includes(part));
            if (!isPermitted) found.push(`without ${part}, ${question}: ${before} to ${after}`);
        }
    }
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
    test.each(checked)("$rule: $name", async ({ name, trust: own }) => {
        expect(await betterWithout(filesOf(name), own === undefined ? {} : { trustFile: trustFile(own) })).toEqual([]);
    });

    test.each([1, 2])(
        "random logs, seed %d",
        async (seed) => {
            for (const [i, files] of randomBundles(seed, 60).entries()) expect([i, await betterWithout(files)]).toEqual([i, []]);
        },
        60_000,
    );
});

describe("a bundle with one other bit does not pass", () => {
    // The smallest bundle with the three kinds of folder.
    const files = filesOf("a close as the last leaf");
    const counted = Object.keys(files).filter((path) => files[path] !== null && path !== "policy.txt");
    test("the bundle passes with no change", async () => {
        expect(isPass(await verify(files))).toBe(true);
        expect(new Set(counted.map((path) => /^(?:keys\/0|log)\//.exec(path)?.[0]))).toEqual(new Set([undefined, "keys/0/", "log/"]));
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
                const verdict = (await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrap();
                expect([path, at, isPass(verdict)]).toEqual([path, at, false]);
            }
        },
        60_000,
    );
});

describe("each input has a bound", () => {
    const page = "history/000000000000.jsonl";

    test.each(["manifest.json", "checkpoint.txt", "subject.json", page, "head.tlog-proof", "head.intoto.json"])(
        "%s: one byte more than the maximum",
        async (path) => {
            const host = hostOf(base);
            const asked: number[] = [];
            const read: BundleFiles<never>["read"] = (name, limit) => {
                if (name !== path) return host.read(name, limit);
                asked.push(limit);
                return okAsync(new Uint8Array(limit + 1).fill(0x20));
            };
            const { results } = (await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrap();
            const code = path === "manifest.json" ? "FORMAT_UNSUPPORTED" : "LIMIT";
            expect(results[path === "head.intoto.json" ? "freshness" : "inclusion"].reasons.map((reason) => reason.code)).toContain(code);
            expect(asked).toEqual([path === page ? 4 * 1024 * 1024 : path === "head.intoto.json" ? 1.5 * 1024 * 1024 : 64 * 1024]);
        },
    );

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

    const sizeOf = (isCounted: (path: string) => boolean): number =>
        Object.entries(base).reduce((sum, [path, text]) => sum + (path !== "policy.txt" && isCounted(path) ? utf8.encode(text).length : 0), 0);

    test("the bytes of all files", async () => {
        const bytes = sizeOf(() => true);
        expect(isPass(await verify(base, { limits: { ...BUNDLE_LIMITS, bytes } }))).toBe(true);
        // The verifier reads the head claim of the analysis last.
        const { results } = await verify(base, { limits: { ...BUNDLE_LIMITS, bytes: bytes - 1 } });
        expect(results.freshness.reasons.map(({ code }) => code)).toEqual(["LIMIT"]);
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
            served += limit;
            return okAsync(new Uint8Array(limit + more).fill(byte));
        };
        const bytes = 10 * 1024 * 1024;
        const { results } = (await verifyBundle({ read }, { trustFile: trustFile(trust), limits: { ...BUNDLE_LIMITS, bytes } }))._unsafeUnwrap();
        expect(results.inclusion.reasons.map(({ code }) => code)).toContain("LIMIT");
        expect(reads).toBe(2 * (BUNDLE_LIMITS.keyFolders + 1));
        expect(served).toBeLessThanOrEqual(bytes);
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
        const bytes = sizeOf((path) => !path.startsWith("keys/"));
        const { results } = await verify(base, { limits: { ...BUNDLE_LIMITS, keyFolders: 0, bytes } });
        expect([results.inclusion.state, results.freshness.state]).toEqual(["pass", "pass"]);
    });

    // Six records have two values each, and the gap has one `eventIds` and one `orders` more.
    test.each([
        [14, []],
        [13, ["LIMIT"]],
    ])("the values of the events: %d", async (eventValues, reasons) => {
        const { results } = await verify(base, { limits: { ...BUNDLE_LIMITS, eventValues } });
        expect<string[]>(results.completeness.reasons.map(({ code }) => code)).toEqual(reasons);
    });

    test("no event counts after the limit of the values", async () => {
        const files = filesOf("two events with one order");
        const codes = async (eventValues: number): Promise<string[]> =>
            (await verify(files, { limits: { ...BUNDLE_LIMITS, eventValues } })).results.completeness.reasons.map(({ code }) => code);
        expect(await codes(4)).toEqual(["ORDER_TWICE"]);
        expect(await codes(3)).toEqual(["LIMIT"]);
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
        const read: BundleFiles<never>["read"] = (name, limit) => host.read(name.startsWith("history/") ? page : name, limit);
        const { results } = (await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrap();
        expect(results.inclusion.reasons.map(({ code }) => code)).toContain("CHAIN_BROKEN");
    });

    test("a line with very many levels", async () => {
        const { results } = await verify({ ...base, [page]: `${"[".repeat(200_000)}${"]".repeat(200_000)}\n` });
        expect(results.inclusion.reasons.map(({ code }) => code)).toEqual(["FILE_UNREADABLE"]);
    });
});

test("an error of the host is not a verdict", async () => {
    for (const path of Object.keys(base).filter((name) => name !== "policy.txt")) {
        const host = hostOf(base);
        const read: BundleFiles<string>["read"] = (name, limit) => (name === path ? errAsync("the disk failed") : host.read(name, limit));
        expect((await verifyBundle({ read }, { trustFile: trustFile(trust) }))._unsafeUnwrapErr()).toBe("the disk failed");
    }
});

test("the count of the hashes of a proof", () => {
    const hashes: Hash[] = [];
    const readHashes = (indexes: number[]): Hash[] => indexes.map((index) => hashes[index]);
    for (let size = 1; size <= 70; size++) {
        hashes.push(...storedHashes(size - 1, leafHash(new Uint8Array([size])), readHashes));
        for (let index = 0; index < size; index++)
            expect([size, index, proofLength(index, size)]).toEqual([size, index, proveInclusion(size, index, readHashes).length]);
    }
    expect(proofLength(2 ** 52, 2 ** 53 - 1)).toBeLessThanOrEqual(53);
});
