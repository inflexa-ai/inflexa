import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { BUNDLE_LIMITS, type BundleVerdict } from "@inflexa-ai/prov-kernel";
import { randomUUIDv7 } from "bun";
import { err, errAsync, ResultAsync } from "neverthrow";

import { deleteAnalysis, insertAnchor, updateAnalysisProvenance } from "../../../db/primary_mutation.ts";
import { env } from "../../../lib/env.ts";
import * as fs from "../../../lib/fs.ts";
import { sha256Of } from "../../../lib/hash.ts";
import { present } from "../../../lib/present.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../../test_support/db.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { legacyReasonsOf } from "../../../test_support/legacy_export.ts";
import { signedEntry, signedRecord } from "../../../test_support/prov_log.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import type { Analysis } from "../../../types/analysis.ts";
import { deletedAnalysesDir, keepHistory, removeExports, verifiablePath, type HistoryPlace, type KeptHistory } from "../bundle.ts";
import { provLog } from "../log_store.ts";
import * as prov from "../prov.ts";
import { loadOrGenerateKeypair, resetSigningForTests, type ImportedKeypair } from "../signing.ts";
import { verifyExportFile } from "../verify_file.ts";

const A = "0190a000-0000-7000-8000-00000000000a";
const B = "0190a000-0000-7000-8000-00000000000b";
const OLD_DOCUMENT = JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" }, activity: { "inflexa:run-r1": { "prov:type": "inflexa:Run" } } });

let dir: string;
let workspace: string;
let conn: Database;
let keypair: ImportedKeypair;
let analysis: Analysis;

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "inflexa-bundle-"));
    workspace = join(dir, "analyses", "alpha");
    mkdirSync(workspace, { recursive: true });
    resetSigningForTests(join(dir, "prov_key.json"));
    clear();
    conn = freshDb();
    insertAnchor({ id: "anchor-1", createdAt: 1, updatedAt: 1, cachedPath: dir, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    analysis = buildAnalysis({ id: A, slug: "alpha" });
    insertTestAnalysis(analysis);
    insertTestAnalysis(buildAnalysis({ id: B, slug: "beta" }));
    keypair = await awaitOk(loadOrGenerateKeypair());
});

afterEach(() => {
    resetDb();
    clear();
    resetSigningForTests(null);
    rmSync(dir, { recursive: true, force: true });
});

function clear(): void {
    for (const folder of [env.provAnchorDir, deletedAnalysesDir()]) {
        assertTestSandbox(folder);
        rmSync(folder, { recursive: true, force: true });
    }
}

async function append(analysisId: string, ...entries: { order: number; delta?: Record<string, unknown> }[]): Promise<void> {
    const origin = await awaitOk(provLog.originOf(analysisId));
    for (const { order, ...rest } of entries)
        await awaitOk(
            provLog.append(analysisId, [await signedEntry(keypair, { origin, analysisId, eventId: `${analysisId}-e${String(order)}`, order, ...rest })]),
        );
}

/** The tables of the log take each statement from here on, as from a tool that does not run their triggers. */
function unlock(): void {
    const triggers = conn.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name LIKE 'prov_log%'").all();
    for (const { name } of triggers) conn.run(`DROP TRIGGER ${name}`);
}

/** The hash of a leaf in RFC 6962. */
const leafHashOf = (leaf: string): string => new Bun.CryptoHasher("sha256").update(Uint8Array.of(0)).update(leaf).digest("hex");

const placeOf = (folder: string | null): HistoryPlace => (folder === null ? null : { workspace: folder, format: "prov-json" });
async function keep(folder: string | null = workspace): Promise<KeptHistory> {
    const kept = await awaitOk(keepHistory(analysis, placeOf(folder)));
    if (kept === "absent") throw new Error("no such analysis");
    return kept;
}
const refusal = async (folder: string | null = workspace): Promise<string> => (await keepHistory(analysis, placeOf(folder)))._unsafeUnwrapErr().reason;

/** The verdict of `inflexa prov verify-file` for a person who has the bundle and the public key of `pair` only. */
async function verdictOf(path: string, pair = keypair): Promise<BundleVerdict> {
    const trustPath = join(dir, "trust.json");
    const logKeys = [{ publicKey: pair.publicJwk, status: "active", since: "2026-01-01", custody: "software" }];
    writeFileSync(trustPath, JSON.stringify({ format: "inflexa.ai/prov/trust/v1", logKeys }));
    const outcome = await awaitOk(verifyExportFile(path, { trustPath }));
    if (outcome.kind !== "bundle") throw new Error(`no bundle: ${outcome.kind}`);
    return outcome.verdict;
}
const statesOf = ({ results }: BundleVerdict): string[] => [results.inclusion.state, results.completeness.state, results.freshness.state];

/** `real`, but the call number `at` gives `failed`. */
function failAt<Args extends unknown[], R>(at: number, real: (...args: Args) => R, failed: R): (...args: Args) => R {
    let calls = 0;
    return (...args) => (calls++ === at ? failed : real(...args));
}

describe("the bundle", () => {
    test("scenario: The bundle of an analysis", async () => {
        await append(A, { order: 0 }, { order: 1 });
        await append(B, { order: 0 });
        await append(A, { order: 2 });

        const proof = await awaitOk(provLog.proveHistory(A));
        const newest = (await awaitOk(provLog.read(A, 1))).leaves.at(-1);

        const kept = await keep();

        const path = join(workspace, "provenance-bundle");
        const verdict = await verdictOf(path);
        expect(statesOf(verdict)).toEqual(["pass", "pass", "pass"]);
        expect(verdict).toMatchObject({ analysisId: A, lastRecord: 2, log: { size: 4 } });
        expect(kept).toEqual({ outcome: "written", exportedHead: leafHashOf(newest?.leaf ?? ""), chainHash: null });
        expect(readdirSync(workspace)).toEqual(["provenance-bundle"]);
        expect(readdirSync(path, { recursive: true }).sort()).toEqual([
            "checkpoint.txt",
            "head.intoto.json",
            "head.tlog-proof",
            "history",
            "history/000000000000.jsonl",
            "manifest.json",
            "policy.txt",
            "subject.json",
        ]);
        expect(readFileSync(join(path, "history/000000000000.jsonl"), "utf8")).not.toContain(B);
        expect(readFileSync(join(path, "policy.txt"), "utf8")).toBe(`log ${proof?.verifierKey ?? ""}\nquorum none\n`);
    });

    test("scenario: Files kept, and no folder (the place is private)", async () => {
        await append(A, { order: 0 });
        const kept = await keep(null);
        expect([kept.outcome, kept.path]).toEqual(["written", join(deletedAnalysesDir(), readdirSync(deletedAnalysesDir())[0] ?? "")]);
        expect(kept.path).toStartWith(join(deletedAnalysesDir(), `alpha-${A}.`));
        expect(statesOf(await verdictOf(kept.path ?? ""))).toEqual(["pass", "pass", "pass"]);
        expect(statSync(deletedAnalysesDir()).mode & 0o777).toBe(0o700);
    });

    test("scenario: A long history", async () => {
        const delta = { entity: { "inflexa:e": { "inflexa:note": "n".repeat(700_000) } } };
        await append(A, ...Array.from({ length: 10 }, (_, order) => ({ order, delta })));
        await keep();

        const history = join(workspace, "provenance-bundle", "history");
        const files = readdirSync(history).sort();
        expect(files.length).toBeGreaterThan(1);
        expect(Math.max(...files.map((file) => statSync(join(history, file)).size))).toBeLessThanOrEqual(4 * 2 ** 20);
        expect(statesOf(await verdictOf(join(workspace, "provenance-bundle")))).toEqual(["pass", "pass", "pass"]);
    });

    test("a history above the limits of the kernel, which are for the file of another person, gets its bundle", async () => {
        await append(A, { order: 0 }, { order: 1 });
        const { bytes, memory } = BUNDLE_LIMITS;
        // The limits are 512 MiB and 256 MiB, and no test writes so much.
        const limits: { bytes: number; memory: number } = BUNDLE_LIMITS;
        Object.assign(limits, { bytes: 100, memory: 100 });
        try {
            await keep();
        } finally {
            Object.assign(limits, { bytes, memory });
        }
        expect(statesOf(await verdictOf(join(workspace, "provenance-bundle")))).toEqual(["pass", "pass", "pass"]);
    });

    test("scenario: A stop during the write", async () => {
        await append(A, { order: 0 });
        const stopped = `provenance-bundle.${randomUUIDv7()}.tmp`;
        mkdirSync(join(workspace, stopped, "history"), { recursive: true });
        writeFileSync(join(workspace, stopped, "history", "000000000000.jsonl"), "{");
        await keep();
        expect(readdirSync(workspace).sort()).toEqual(["provenance-bundle", stopped]);
        expect(statesOf(await verdictOf(join(workspace, "provenance-bundle")))).toEqual(["pass", "pass", "pass"]);
    });

    test("a workspace folder that went away does not come back", async () => {
        await append(A, { order: 0 });
        rmSync(workspace, { recursive: true });
        expect(await refusal()).toContain("ENOENT");
        expect(existsSync(workspace)).toBe(false);
    });

    test("a workspace folder that goes away before a folder in the bundle does not come back", async () => {
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        await append(A, { order: 0 });
        const { mkdirNewAsync: mkdirNew, syncFolderResult: sync } = fs;
        const leaves = (): void => rmSync(workspace, { recursive: true });
        const beforeHistory = spyOn(fs, "mkdirNewAsync").mockImplementationOnce((...given) => mkdirNew(...given).andTee(leaves));
        expect(await refusal()).toContain("ENOENT");
        expect(existsSync(workspace)).toBe(false);
        beforeHistory.mockRestore();

        mkdirSync(workspace);
        const beforeLegacy = spyOn(fs, "syncFolderResult").mockImplementationOnce((...given) => sync(...given).andTee(leaves));
        expect(await refusal()).toContain("ENOENT");
        expect(existsSync(workspace)).toBe(false);
        beforeLegacy.mockRestore();
    });

    test("scenario: An entry during the write", async () => {
        await append(A, { order: 0 });
        const log = {
            read: provLog.read,
            proveHistory: (id: string) => provLog.proveHistory(id).andThen((proof) => ResultAsync.fromSafePromise(append(A, { order: 1 })).map(() => proof)),
        };

        await awaitOk(keepHistory(analysis, { workspace, format: "none" }, log));

        const verdict = await verdictOf(join(workspace, "provenance-bundle"));
        expect([statesOf(verdict), verdict.lastRecord]).toEqual([["pass", "pass", "pass"], 0]);
    });

    test("scenario: A new signing key", async () => {
        await append(A, { order: 0 });
        resetSigningForTests(join(dir, "new_key.json"));
        const today = await awaitOk(loadOrGenerateKeypair());

        await keep();

        const { inclusion, freshness } = (await verdictOf(join(workspace, "provenance-bundle"), today)).results;
        expect([inclusion.state, freshness.state]).toEqual(["pass", "pass"]);
    });

    test("scenario: A document of another snapshot", async () => {
        const origin = await awaitOk(provLog.originOf(A));
        const document = '{"prefix":{}}';
        const snapshot = {
            origin,
            analysisId: A,
            eventId: "s0",
            sha256: sha256Of(document),
            fold: "inflexa.ai/prov/fold/v1",
            throughSeq: 0,
            dialect: "test",
            transform: "none" as const,
        };
        await append(A, { order: 0 });
        const [first] = (await awaitOk(provLog.read(A, -1))).leaves;
        const throughLeafHash = leafHashOf(first?.leaf ?? "");
        await awaitOk(provLog.append(A, [await signedRecord(keypair, { kind: "snapshot", predicate: { ...snapshot, throughLeafHash } })]));

        await awaitOk(provLog.writeDocument(A, sha256Of("{}"), "{}"));
        await keep();
        expect(existsSync(join(workspace, "provenance-bundle", "document.prov.json"))).toBe(false);
        const { results } = await verdictOf(join(workspace, "provenance-bundle"));
        expect(Object.values(results).map(({ state }) => state)).not.toContain("conflict");

        await awaitOk(provLog.writeDocument(A, sha256Of(document), document));
        await keep();
        expect(readFileSync(join(workspace, "provenance-bundle-2", "document.prov.json"), "utf8")).toBe(document);
    });

    test("scenario: An analysis from before the log", async () => {
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        await append(A, { order: 0 });
        await keep();
        const legacy = join(workspace, "provenance-bundle", "legacy", "provenance.json");
        expect(readFileSync(legacy, "utf8")).toBe(OLD_DOCUMENT);
        expect(await legacyReasonsOf(legacy)).toEqual(["LEGACY_FORMAT"]);
        expect(statesOf(await verdictOf(join(workspace, "provenance-bundle")))).toEqual(["pass", "pass", "pass"]);
    });

    test("scenario: A hole of the recorder", async () => {
        await append(A, { order: 0 }, { order: 2 });
        expect(await keep()).toMatchObject({ outcome: "written_with_gaps" });
        const text = readFileSync(join(workspace, "provenance-bundle", "gaps.txt"), "utf8");
        expect(text).toStartWith('This history is possibly not complete.\nThe check of its completeness gives "not checked": ORDER_HOLE, 1 times');
        expect(statesOf(await verdictOf(join(workspace, "provenance-bundle")))).toEqual(["pass", "not checked", "pass"]);
    });

    test("a loss that the recorder declared", async () => {
        await append(A, { order: 0 });
        const origin = await awaitOk(provLog.originOf(A));
        const predicate = { origin, analysisId: A, eventId: "lost", reason: "refused", eventIds: ["lost"], scope: "run:r1", orders: [1] };
        await awaitOk(provLog.append(A, [await signedRecord(keypair, { kind: "gap", predicate })]));
        expect(await keep()).toMatchObject({ outcome: "written_with_gaps" });
    });

    test("scenario: A rollback of the log", async () => {
        await append(A, { order: 0 }, { order: 1 });
        unlock();
        for (const [table, column] of [
            ["checkpoints", "tree_size - 1"],
            ["payloads", "leaf_index"],
            ["leaves", "leaf_index"],
        ] as const)
            conn.run(`DELETE FROM prov_log_${table} WHERE ${column} = 1`);

        expect(await refusal()).toContain("does not contain its own checkpoint of 2 entries");
        expect(readdirSync(workspace)).toEqual([]);
    });

    test("scenario: A damaged entry", async () => {
        await append(A, { order: 0 });
        unlock();
        conn.run("UPDATE prov_log_payloads SET nonce = zeroblob(32)");
        expect(await refusal()).toStartWith("The history does not pass its check: COMMITMENT_WRONG, 1 times, first at the record 0");
        expect(readdirSync(workspace)).toEqual([]);
    });

    test("a proof whose head claim is of another analysis gives no bundle", async () => {
        await append(A, { order: 0 });
        await append(B, { order: 0 });
        const other = (await awaitOk(provLog.proveHistory(B)))?.headClaim ?? "";
        const log = { read: provLog.read, proveHistory: (id: string) => provLog.proveHistory(id).map((proof) => proof && { ...proof, headClaim: other }) };
        const { reason } = (await keepHistory(analysis, { workspace, format: "none" }, log))._unsafeUnwrapErr();
        expect(reason).toContain("The history does not pass its check: ");
        expect(readdirSync(workspace)).toEqual([]);
    });

    test("scenario: A disk that takes no file (each write, each flush, and the rename)", async () => {
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        await append(A, { order: 0 }, { order: 2 });
        const failure = { type: "io_failed", op: "test", cause: new Error("the disk is full") } as const;
        const { writeFileDurableResultAsync: write, syncFolderResult: sync, renameResultAsync: rename, mkdirResultAsync: mkdir } = fs;
        const { freePathAsync: free, mkdirNewAsync: mkdirNew } = fs;
        const steps = {
            write: (at: number) => spyOn(fs, "writeFileDurableResultAsync").mockImplementation(failAt(at, write, errAsync(failure))),
            sync: (at: number) => spyOn(fs, "syncFolderResult").mockImplementation(failAt(at, sync, err(failure))),
            name: (at: number) => spyOn(fs, "freePathAsync").mockImplementation(failAt(at, free, errAsync(failure))),
            folder: (at: number) => spyOn(fs, "mkdirNewAsync").mockImplementation(failAt(at, mkdirNew, errAsync(failure))),
            rename: (at: number) => spyOn(fs, "renameResultAsync").mockImplementation(failAt(at, rename, errAsync(failure))),
            mkdir: (at: number) => spyOn(fs, "mkdirResultAsync").mockImplementation(failAt(at, mkdir, errAsync(failure))),
        };
        const faultsIn = async (folder: string | null): Promise<Record<string, number>> => {
            const root = folder ?? deletedAnalysesDir();
            const faults: Record<string, number> = {};
            for (const [name, fail] of Object.entries(steps)) {
                for (let at = 0; ; at++) {
                    const spy = fail(at);
                    const done = await keepHistory(analysis, placeOf(folder));
                    spy.mockRestore();
                    if (done.isOk()) break;
                    faults[name] = at + 1;
                    const left = existsSync(root) ? readdirSync(root) : [];
                    expect([name, at, done.error.reason, left]).toEqual([name, at, "The disk did not take it: the disk is full.", []]);
                }
                rmSync(root, { recursive: true });
                if (folder !== null) mkdirSync(folder);
            }
            return faults;
        };
        expect(await faultsIn(workspace)).toEqual({ write: 10, sync: 4, name: 1, folder: 3, rename: 1 });
        // The data folder gets a flush too, because `deleted-analyses` can be new in it. No search for a name: the id of the write is in it.
        expect(await faultsIn(null)).toEqual({ write: 10, sync: 5, folder: 3, rename: 1, mkdir: 1 });
    });

    test("scenario: A bundle of an earlier delete, and two writers at one time", async () => {
        await append(A, { order: 0 });
        const pathOf = async (): Promise<string> => (await keep(null)).path ?? "";
        const [first, inWorkspace] = [await pathOf(), join(workspace, "provenance-bundle")];
        await keep();
        const checkpoints = (): string[] => [first, inWorkspace].map((path) => readFileSync(join(path, "checkpoint.txt"), "utf8"));
        const before = checkpoints();
        await append(A, { order: 1 });

        const written = await Promise.all([pathOf(), pathOf()]);
        await keep();

        expect(checkpoints()).toEqual(before);
        expect(readdirSync(deletedAnalysesDir()).sort()).toEqual([first, ...written].map((path) => basename(path)).sort());
        expect(readdirSync(workspace).sort()).toEqual(["provenance-bundle", "provenance-bundle-2"]);
        for (const path of [...written, `${inWorkspace}-2`]) expect(statesOf(await verdictOf(path))).toEqual(["pass", "pass", "pass"]);
    });
});

describe("an analysis with no entry in the log", () => {
    test("the old document goes to the data folder, and it replaces no older export", async () => {
        expect(await keep(null)).toEqual({ outcome: "none", exportedHead: null, chainHash: null });
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        const kept = [await keep(null), await keep(null)];
        const paths = kept.map(({ path }) => path ?? "");
        expect(kept).toEqual(paths.map((path) => ({ outcome: "written", exportedHead: null, chainHash: "chain", path })));
        expect(readdirSync(deletedAnalysesDir()).sort()).toEqual(paths.map((path) => basename(path)).sort());
        for (const [at, path] of paths.entries()) {
            expect(path).toStartWith(join(deletedAnalysesDir(), `alpha-${A}.`));
            expect(readdirSync(path).sort()).toEqual(["provenance.json", "provenance.json.sig.json"]);
            expect(await legacyReasonsOf(verifiablePath(present(kept[at])) ?? "")).toEqual(["LEGACY_FORMAT"]);
        }
    });

    test("a disk that does not take the document or its attestation leaves nothing", async () => {
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        const { writeFileDurableResultAsync: write } = fs;
        const failure = { type: "io_failed", op: "test", cause: new Error("the disk is full") } as const;
        const failWrite = (at: number) => spyOn(fs, "writeFileDurableResultAsync").mockImplementation(failAt(at, write, errAsync(failure)));
        for (const at of [0, 1]) {
            const spy = failWrite(at);
            expect(await refusal(null)).toBe("The disk did not take it: the disk is full.");
            spy.mockRestore();
            expect(readdirSync(deletedAnalysesDir())).toEqual([]);
        }
    });

    test("a record that waits in memory refuses, also with no export", async () => {
        const stored = spyOn(prov, "isProvenanceStored").mockReturnValue(false);
        const { reason } = (await keepHistory(analysis, { workspace, format: "none" }))._unsafeUnwrapErr();
        stored.mockRestore();
        expect(reason).toBe("Its newest records are only in memory, and the database does not take them.");
    });

    test("scenario: An analysis that goes away (before the look, before the read of the old document, and during a bundle)", async () => {
        const absent = async (log?: typeof provLog): Promise<unknown> => [await awaitOk(keepHistory(analysis, null, log)), readdirSync(deletedAnalysesDir())];
        mkdirSync(deletedAnalysesDir(), { recursive: true });
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        const { mkdirNewAsync: mkdirNew } = fs;
        const folder = spyOn(fs, "mkdirNewAsync").mockImplementationOnce((...given) => {
            deleteAnalysis(A, "any")._unsafeUnwrap();
            return mkdirNew(...given);
        });
        expect(await absent()).toEqual(["absent", []]);
        folder.mockRestore();
        expect(await absent()).toEqual(["absent", []]);

        insertTestAnalysis(analysis);
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        await append(A, { order: 0 });
        const read: typeof provLog.read = (...given) =>
            provLog.read(...given).andThen((page) =>
                provLog
                    .deleteAnalysis(A, "given-up")
                    .map(() => page)
                    .mapErr((cause) => ({ type: "retry" as const, cause })),
            );
        expect(await absent({ ...provLog, read })).toEqual(["absent", []]);
    });

    test("a damaged key refuses only an analysis that has a history", async () => {
        writeFileSync(join(dir, "damaged.json"), "not json");
        resetSigningForTests(join(dir, "damaged.json"));
        expect(await keep(null)).toEqual({ outcome: "none", exportedHead: null, chainHash: null });
        updateAnalysisProvenance(A, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
        expect(await refusal(null)).toContain("damaged.json is damaged");
        expect(existsSync(deletedAnalysesDir())).toBe(false);
    });
});

describe("the removal of the exports", () => {
    test("scenario: The person changes the decision (and each file of a person and of another analysis stays)", async () => {
        const root = deletedAnalysesDir();
        const name = `alpha-${A}`;
        const [noted] = await keepAllForms();
        writeFileSync(join(root, noted, "notes.txt"), "mine");
        writeFileSync(join(root, noted, "history", "notes.txt"), "mine");
        const temporary = join(root, `${name}.0190a000-0000-7000-8000-0000000000ff.tmp`);
        mkdirSync(join(temporary, "history"), { recursive: true });
        writeFileSync(join(temporary, "history", "000000000000.jsonl"), "{}\n");
        const id = randomUUIDv7();
        const folders = [name, `${name}-2`, `${name}-${id}`, `${name}.${id}.tmp.tmp`, `${name}.${id}-2`, `${name}.f47ac10b-58cc-4372-a567-0e02b2c3d479.tmp`];
        for (const folder of folders) {
            mkdirSync(join(root, folder));
            writeFileSync(join(root, folder, "manifest.json"), "mine");
        }
        const mine = [
            `${name}-2.json`,
            `${name}.txt`,
            `${name}-copy.json`,
            `my-${name}.json`,
            `${name}.json.bak`,
            `${name}-2-beta-${B}.json`,
            `beta-${B}.json`,
        ];
        for (const file of mine) writeFileSync(join(root, file), "mine");
        const outside = join(dir, "outside.json");
        writeFileSync(outside, "mine");
        symlinkSync(outside, join(root, `${name}-9`));

        const before = readdirSync(root, { recursive: true });
        await awaitOk(removeExports(analysis, { isTrial: true }));
        expect(readdirSync(root, { recursive: true })).toEqual(before);
        const failure = { type: "io_failed", op: "test", cause: new Error("the disk is full") } as const;
        const sync = spyOn(fs, "syncFolderResult").mockImplementation(() => err(failure));
        const unflushed = (await removeExports(analysis))._unsafeUnwrapErr().reason;
        sync.mockRestore();
        expect(unflushed).toBe(`An earlier export of its history in ${root} could not be removed: the disk is full.`);

        expect(readdirSync(root).sort()).toEqual([...mine, ...folders, noted, `${name}-9`].sort());
        for (const folder of folders) expect(readdirSync(join(root, folder))).toEqual(["manifest.json"]);
        expect(readdirSync(join(root, noted), { recursive: true }).sort()).toEqual(["history", "history/notes.txt", "notes.txt"]);
        expect(readFileSync(outside, "utf8")).toBe("mine");
    });

    test("no link is followed: not in a bundle, and not for the folder of the exports", async () => {
        const [first, second] = await keepAllForms();
        const root = deletedAnalysesDir();
        const outside = join(dir, "outside");
        mkdirSync(outside);
        writeFileSync(join(outside, "000000000000.jsonl"), "mine");
        rmSync(join(root, first, "history"), { recursive: true });
        symlinkSync(outside, join(root, first, "history"));
        // The CLI writes no link, thus a link under the name of a file of the format is of the person too.
        const checkpoint = join(root, second, "checkpoint.txt");
        rmSync(checkpoint);
        symlinkSync(join(outside, "000000000000.jsonl"), checkpoint);
        await awaitOk(removeExports(analysis));
        expect(readdirSync(outside)).toEqual(["000000000000.jsonl"]);
        expect(readdirSync(join(root, second))).toEqual(["checkpoint.txt"]);

        rmSync(root, { recursive: true });
        writeFileSync(join(outside, `alpha-${A}.json`), "mine");
        symlinkSync(outside, root);
        for (const isTrial of [true, false])
            expect((await removeExports(analysis, { isTrial }))._unsafeUnwrapErr().reason).toBe(
                `${root} is a link, and inflexa removes nothing through a link. Remove alpha-${A}.json there.`,
            );
        expect(readdirSync(outside).length).toBe(2);
    });

    /** An export of the old document, two bundles, and the two files that an older CLI wrote for a lost folder. Gives the names of the bundles. */
    async function keepAllForms(): Promise<[string, string]> {
        const root = deletedAnalysesDir();
        const name = `alpha-${A}`;
        await append(A, { order: 0 }, { order: 2 });
        const bundles: [string, string] = [basename((await keep(null)).path ?? ""), basename((await keep(null)).path ?? "")];
        for (const suffix of [".json", ".json.sig.json"]) writeFileSync(join(root, `${name}${suffix}`), "{}");
        const document = `${name}.${randomUUIDv7()}`;
        mkdirSync(join(root, document));
        for (const file of ["provenance.json", "provenance.json.sig.json"]) writeFileSync(join(root, document, file), "{}");
        expect(readdirSync(root).sort()).toEqual([...bundles, document, `${name}.json`, `${name}.json.sig.json`].sort());
        return bundles;
    }
});
