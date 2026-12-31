import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    truncateSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import type { ProvLogStore } from "@inflexa-ai/harness";
import { foldLog } from "@inflexa-ai/harness/provenance/snapshot";
import { createKeypairSigner, divideDelta, leafRecordHash, trustedKey, type ProvSigningError } from "@inflexa-ai/prov-kernel";
import { parseEnvelope } from "@inflexa-ai/prov-kernel/dsse";
import { createMemoryLog, type AppendError } from "@inflexa-ai/prov-kernel/memory_log";
import { ed25519Signer, signNote } from "@inflexa-ai/tlog";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { deleteAnalysis, insertAnchor, updateAnalysisProvenance } from "../../../db/primary_mutation.ts";
import { db } from "../../../db/primary.ts";
import { getAnalysis, listProvLogLeaves } from "../../../db/primary_query.ts";
import * as queries from "../../../db/primary_query.ts";
import { env } from "../../../lib/env.ts";
import * as fs from "../../../lib/fs.ts";
import { sha256Of } from "../../../lib/hash.ts";
import { flushLogs } from "../../../lib/log.ts";
import { present } from "../../../lib/present.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../../test_support/db.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { objectContaining, stringContaining } from "../../../test_support/matchers.ts";
import { signedEntry, signedRecord, verifiedLog } from "../../../test_support/prov_log.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { checkProvAnchor, createProvLogStore, isNewerThanExport, type AnalysisEraser, type ExportedHistory, type HistoryProver } from "../log_store.ts";
import * as prov from "../prov.ts";
import { damagedKeyMessage, loadOrGenerateKeypair, loadPublicKey, resetSigningForTests, type ImportedKeypair } from "../signing.ts";

const CHILD = join(import.meta.dir, "../../../test_support/log_child.ts");
const A = "0190a000-0000-7000-8000-00000000000a";
const B = "0190a000-0000-7000-8000-00000000000b";
const MIB = 1024 * 1024;

const newPair = (): Promise<CryptoKeyPair> => crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);

let dir: string;
let conn: Database;
let store: ProvLogStore & AnalysisEraser & HistoryProver;
let keypair: ImportedKeypair;
let origin: string;

/** A new database with the rows of the analyses `A` and `B`, because the log takes no entry of an analysis that has no row. */
function freshAnalyses(): Database {
    const fresh = freshDb();
    insertAnchor({ id: "anchor-1", createdAt: 1, updatedAt: 1, cachedPath: dir, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis(buildAnalysis({ id: A, slug: "a" }));
    insertTestAnalysis(buildAnalysis({ id: B, slug: "b" }));
    return fresh;
}

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "inflexa-prov-log-"));
    resetSigningForTests(join(dir, "prov_key.json"));
    removeAnchors();
    conn = freshAnalyses();
    store = createProvLogStore(loadOrGenerateKeypair);
    keypair = await awaitOk(loadOrGenerateKeypair());
    origin = await awaitOk(store.originOf(A));
});

afterEach(() => {
    resetDb();
    removeAnchors();
    resetSigningForTests(null);
    rmSync(dir, { recursive: true, force: true });
});

function removeAnchors(): void {
    assertTestSandbox(env.provAnchorDir);
    rmSync(env.provAnchorDir, { recursive: true, force: true });
}

/** The message of each line that the log of the CLI has, in order. */
const textsOf = (lines: string[]): string[] => lines.flatMap((line) => JSON.parseWith(line, z.object({ msg: z.string() }))?.msg ?? []);

type Fields = Partial<Parameters<typeof signedEntry>[1]> & { eventId: string };
/** A signed entry of the analysis `A` in the log of the test. */
const entry = (fields: Fields): Promise<string> => signedEntry(keypair, { origin, analysisId: A, order: 0, ...fields });
const entries = (...fields: Fields[]): Promise<string[]> => Promise.all(fields.map(entry));
const size = (): number => conn.query<{ n: number }, []>("SELECT count(*) AS n FROM prov_log_leaves").get()?.n ?? -1;
const count = (table: string): number => conn.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? -1;

/** The table takes each statement from here on, as from a tool that does not run its triggers. */
function unlock(table: string): void {
    const triggers = conn.query<{ name: string }, [string]>("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?").all(table);
    for (const { name } of triggers) conn.run(`DROP TRIGGER ${name}`);
}

async function eventsOf(analysisId: string): Promise<{ subjectSeq: number; envelope: string }[]> {
    const { leaves } = await awaitOk(store.read(analysisId, -1));
    return leaves.map(({ leaf, envelope }) => ({ subjectSeq: Number(leaf.split("\n")[3]), envelope }));
}

describe("the origin", () => {
    test("scenario: The first request makes the log", async () => {
        const digits = origin.slice(-64);
        expect(origin).toBe(`inflexa.ai/prov/install/${digits}`);
        expect(Buffer.from(digits, "hex").toString("hex")).toBe(digits);
        expect(await awaitOk(store.originOf(B))).toBe(origin);
        expect(await awaitOk(createProvLogStore(loadOrGenerateKeypair).originOf(A))).toBe(origin);
        expect(count("prov_logs")).toBe(1);

        conn = freshAnalyses();
        expect(await awaitOk(store.originOf(A))).not.toBe(origin);
    });
});

describe("the append", () => {
    test("scenario: Entries of two analyses", async () => {
        await awaitOk(store.append(A, await entries({ eventId: "a0" }, { eventId: "a1", order: 1 })));
        await awaitOk(store.append(B, [await entry({ analysisId: B, eventId: "b0" })]));
        await awaitOk(store.append(A, [await entry({ eventId: "a2", order: 2 })]));

        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 4, sizes: [2, 3, 4] });
        expect(conn.query("SELECT leaf_index, subject_seq, prev_leaf_index FROM prov_log_leaves ORDER BY leaf_index").all()).toEqual([
            { leaf_index: 0, subject_seq: 0, prev_leaf_index: -1 },
            { leaf_index: 1, subject_seq: 1, prev_leaf_index: 0 },
            { leaf_index: 2, subject_seq: 0, prev_leaf_index: -1 },
            { leaf_index: 3, subject_seq: 2, prev_leaf_index: 1 },
        ]);
    });

    test("scenario: Each checkpoint is the start of the next one", async () => {
        const sizes: number[] = [];
        for (let at = 0; at < 70; at += sizes.length) {
            const batch = Array.from({ length: sizes.length + 1 }, (_, i): Fields => ({ eventId: `e${String(at + i)}`, order: at + i }));
            await awaitOk(store.append(A, await entries(...batch)));
            sizes.push(at + batch.length);
        }

        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: sizes.at(-1) ?? 0, sizes });
    });

    test("scenario: A write fails in the middle", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "e0" })]));
        conn.run("CREATE TRIGGER full BEFORE INSERT ON prov_log_checkpoints BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");

        const failed = await store.append(B, [await entry({ analysisId: B, eventId: "e1" })]);

        expect(failed._unsafeUnwrapErr()).toMatchObject({
            type: "retry",
            cause: { cause: { op: "appendProvLog", cause: { message: "database or disk is full" } } },
        });
        expect(["leaves", "payloads", "hashes", "checkpoints", "subjects"].map((table) => count(`prov_log_${table}`))).toEqual([1, 1, 1, 1, 1]);
        conn.run("DROP TRIGGER full");
        await awaitOk(store.append(B, [await entry({ analysisId: B, eventId: "e1" })]));
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 2, sizes: [1, 2] });
    });

    test("scenario: The disk refuses the flush", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "e0" })]));
        const next = [await entry({ eventId: "e1", order: 1 })];
        const refused = { type: "retry", cause: { message: stringContaining("the database of the provenance log failed: mutation_failed: ") } };

        chmodSync(`${env.dbPath}-wal`, 0o400);
        expect((await store.append(A, next))._unsafeUnwrapErr()).toMatchObject(refused);
        expect(size()).toBe(2);
        expect((await store.append(A, next))._unsafeUnwrapErr()).toMatchObject(refused);
        chmodSync(`${env.dbPath}-wal`, 0o600);

        await awaitOk(store.append(A, next));
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 2, sizes: [1, 2] });
    });

    test("scenario: A refusal whose stored entry is not on the disk", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "e0" })]));
        const stored = [await entry({ eventId: "e1", order: 1 })];
        const other = [await entry({ eventId: "e1", order: 2 })];

        chmodSync(`${env.dbPath}-wal`, 0o400);
        for (const request of [stored, other]) expect((await store.append(A, request))._unsafeUnwrapErr().type).toBe("retry");
        expect(size()).toBe(2);
        chmodSync(`${env.dbPath}-wal`, 0o600);

        expect((await store.append(A, other))._unsafeUnwrapErr()).toEqual({ type: "refused", entry: 0, reason: "replay-differs" });
        // No later request brings this entry, thus the anchor moves with the refusal.
        expect(await awaitOk(checkProvAnchor(keypair.publicKey))).toEqual({ state: "pass", anchorSize: 2, logSize: 2 });
    });

    test("scenario: A database with no WAL", async () => {
        const next = [await entry({ eventId: "e0" })];
        const log = captureLog();
        const failTwice = async (leaves: number): Promise<void> => {
            conn.run("PRAGMA journal_mode = DELETE");
            for (let tries = 0; tries < 2; tries++) expect((await store.append(A, next))._unsafeUnwrapErr().type).toBe("retry");
            // No later flush proves a leaf that a rollback journal wrote.
            expect(size()).toBe(leaves);
            conn.run("PRAGMA journal_mode = WAL");
        };

        await failTwice(0);
        await awaitOk(store.append(A, next));
        await failTwice(1);

        await log.stop();
        const reason = `the database ${realpathSync(env.dbPath)} has the journal mode delete and no WAL`;
        const text = `The provenance log in ${dirname(env.dbPath)} does not go on, because a write to its database failed: ${reason}. New provenance waits and is not lost.`;
        expect(textsOf(log.lines).filter((said) => said.startsWith("The provenance log in"))).toEqual([text, text]);
        expect(size()).toBe(1);
    });

    test("scenarios: Two processes append at one time (also to one analysis), Two processes make the first request at one time", async () => {
        conn = freshAnalyses();
        const each = 100;
        const children = [A, A, B].map((analysisId, child) =>
            Bun.spawn([process.execPath, CHILD, join(dir, "prov_key.json"), analysisId, String(child), String(each)], {
                env: Bun.env,
                stdin: "pipe",
                stdout: "pipe",
                stderr: "inherit",
            }),
        );
        const outputs = await Promise.all(
            children.map(async ({ stdin, stdout }) => {
                const reader = stdout.pipeThrough(new TextDecoderStream()).getReader();
                expect((await reader.read()).value).toBe("ready\n");
                return { stdin, reader };
            }),
        );
        for (const { stdin } of outputs) void stdin.end();
        const origins = await Promise.all(outputs.map(async ({ reader }) => (await reader.read()).value));
        expect(await Promise.all(children.map(({ exited }) => exited))).toEqual([0, 0, 0]);

        expect(new Set(origins).size).toBe(1);
        expect(count("prov_logs")).toBe(1);
        const verified = await verifiedLog(conn, keypair);
        expect(verified.leaves).toBe(3 * each);
        expect(verified.sizes).toEqual(Array.from({ length: 3 * each }, (_, i) => i + 1));
        expect((await eventsOf(A)).map(({ subjectSeq }) => subjectSeq)).toEqual(Array.from({ length: 2 * each }, (_, i) => i));
        expect(await awaitOk(checkProvAnchor(keypair.publicKey))).toMatchObject({ state: "pass", logSize: 3 * each });
    }, 60_000);

    test("appends that start together in one process each get their leaves", async () => {
        const batches = await Promise.all(Array.from({ length: 12 }, (_, i) => entries({ eventId: `e${String(i)}`, order: i })));

        for (const appended of await Promise.all(batches.map((batch) => store.append(A, batch)))) appended._unsafeUnwrap();

        expect((await verifiedLog(conn, keypair)).leaves).toBe(12);
    });
});

/** What the recorder sees of an answer of the in-memory log of the kernel, which has a code for each defect. */
function seenByRecorder(error: AppendError): unknown {
    if (!("entry" in error) || error.type === "key_unknown" || error.type === "bad_signature" || error.type === "wrong_target") return "retry";
    const reason = error.type === "event_conflict" ? "replay-differs" : error.type === "entry_too_large" ? "too-large" : "bad-entry";
    return { type: "refused", entry: error.entry, reason };
}

describe("one leaf for each part of an event", () => {
    const D1 = { entity: { "inflexa:x": { "inflexa:v": 1 } } };
    const D2 = { entity: { "inflexa:x": { "inflexa:v": 2 } } };
    const refused = (at: number): unknown => ({ type: "refused", entry: at, reason: "replay-differs" });
    /** The requests go to one log in this order. Each one has the answer and the size of the log after it. */
    const requests: [name: string, request: Fields[], answer: unknown, size: number][] = [
        ["a new event", [{ eventId: "e1", delta: D1 }], "ok", 1],
        ["scenario: The same request again", [{ eventId: "e1", delta: D1 }], "ok", 1],
        ["another writer is the same content", [{ eventId: "e1", delta: D1, writer: "w2" }], "ok", 1],
        [
            "scenario: A request with old and new entries",
            [
                { eventId: "e1", delta: D1 },
                { eventId: "e2", order: 1 },
            ],
            "ok",
            2,
        ],
        [
            "scenario: Another content for one event",
            [
                { eventId: "e3", order: 2 },
                { eventId: "e4", order: 3 },
                { eventId: "e1", delta: D2 },
            ],
            refused(2),
            2,
        ],
        ["another order is another content", [{ eventId: "e1", delta: D1, order: 9 }], refused(0), 2],
        ["a part of an event with one part", [{ eventId: "e1", delta: D1, part: "1/2" }], refused(0), 2],
        ["the second of three parts comes first", [{ eventId: "e5", order: 4, part: "2/3" }], "ok", 3],
        [
            "the other parts, and the known one",
            [
                { eventId: "e5", order: 4, part: "1/3" },
                { eventId: "e5", order: 4, part: "2/3" },
                { eventId: "e5", order: 4, part: "3/3" },
            ],
            "ok",
            5,
        ],
        ["another count of parts", [{ eventId: "e5", order: 4, part: "1/2" }], refused(0), 5],
        [
            "scenario: One event two times in a request",
            [
                { eventId: "e6", order: 5 },
                { eventId: "e6", order: 5 },
            ],
            "ok",
            6,
        ],
        [
            "two contents in one request",
            [
                { eventId: "e7", order: 6, delta: D1 },
                { eventId: "e7", order: 6, delta: D2 },
            ],
            refused(1),
            6,
        ],
        [
            "two counts of parts in one request",
            [
                { eventId: "e8", order: 7, part: "1/2" },
                { eventId: "e8", order: 7, part: "2/3" },
            ],
            refused(1),
            6,
        ],
        ["the event of a refused request is new", [{ eventId: "e7", order: 6, delta: D2 }], "ok", 7],
        ["the event of another analysis is new", [{ eventId: "e1", analysisId: B, delta: D2 }], "ok", 8],
    ];

    test("each request gets the answer of the rule, and the same one as from the in-memory log of the kernel", async () => {
        const jwk = await awaitOk(createKeypairSigner(keypair).exportPublicKeyJwk());
        const memory = createMemoryLog({ origin, authorKeys: [await awaitOk(trustedKey(jwk ?? {}))] });
        for (const [name, request, answer, after] of requests) {
            const analysisId = request[0]?.analysisId ?? A;
            const envelopes = await entries(...request);
            const given = (await store.append(analysisId, envelopes)).match<unknown>(
                () => "ok",
                (error) => error,
            );
            const reference = (await memory.append(analysisId, envelopes)).match<unknown>(() => "ok", seenByRecorder);
            expect({ name, given, reference, size: size(), memory: memory.size() }).toEqual({
                name,
                given: answer,
                reference: answer,
                size: after,
                memory: after,
            });
        }
        expect((await verifiedLog(conn, keypair)).leaves).toBe(8);
    });

    test("an entry and a gap can have one eventId", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "e1" })]));
        const gap = { origin, analysisId: A, eventId: "e1", reason: "replay-differs", eventIds: ["e1"], scope: "run:r1", orders: [0] };

        await awaitOk(store.append(A, [await signedRecord(keypair, { kind: "gap", predicate: gap })]));

        expect(size()).toBe(2);
    });
});

describe("a refusal", () => {
    test("scenario: A defect of the entry", async () => {
        const good = await entry({ eventId: "good" });
        const operator = await signedRecord(keypair, { kind: "operator", predicate: { origin, type: "incident", incident: "i1" } });
        for (const [envelope, reason] of [
            ["{}", "bad-entry"],
            [` ${good}`, "bad-entry"],
            [operator, "bad-entry"],
            [good.padEnd(1.5 * MIB + 1), "too-large"],
        ] as const) {
            expect((await store.append(A, [good, envelope]))._unsafeUnwrapErr()).toEqual({ type: "refused", entry: 1, reason });
        }
        expect(size()).toBe(0);
    });

    test("scenario: A defect of the host", async () => {
        const good = await entry({ eventId: "good" });
        const other = await newPair();
        const retries: [string, () => Promise<string>][] = [
            ["did not sign the entry 1", () => signedEntry(other, { origin, analysisId: A, eventId: "e", order: 0 })],
            ["names another log", () => entry({ eventId: "e", origin: "inflexa.ai/prov/install/other" })],
            ["another analysis", () => entry({ eventId: "e", analysisId: B })],
        ];
        for (const [message, make] of retries) {
            const failed = (await store.append(A, [good, await make()]))._unsafeUnwrapErr();
            expect(failed).toMatchObject({ type: "retry", cause: { message: stringContaining(message) } });
        }

        writeFileSync(join(dir, "damaged.json"), "{}");
        resetSigningForTests(join(dir, "damaged.json"));
        expect((await store.append(A, [good]))._unsafeUnwrapErr()).toMatchObject({ type: "retry", cause: { cause: { type: "keypair_corrupt" } } });

        const cannotSign: ImportedKeypair = { ...keypair, privateKey: keypair.publicKey };
        const loaders: Parameters<typeof createProvLogStore>[0][] = [() => Promise.resolve(ok(cannotSign)), () => Promise.reject(new Error("no key"))];
        for (const load of loaders) {
            const failed = (await createProvLogStore(load).append(A, [good]))._unsafeUnwrapErr();
            expect(failed).toMatchObject({ type: "retry", cause: { message: "the append to the provenance log failed" } });
        }
        expect(size()).toBe(0);
    });

    test("an append to a database with no log makes none", async () => {
        const good = await entry({ eventId: "good" });
        conn = freshAnalyses();

        expect((await store.append(A, [good]))._unsafeUnwrapErr()).toMatchObject({
            type: "retry",
            cause: { message: stringContaining("has no provenance log") },
        });
        expect(count("prov_logs")).toBe(0);
    });

    test("a database that fails gives `retry` for each function, and never an empty log", async () => {
        const good = await entry({ eventId: "good" });
        await awaitOk(store.append(A, [good]));
        conn.run("ALTER TABLE prov_logs RENAME TO gone");

        const failed = { type: "retry", cause: { message: "the database of the provenance log failed: query_failed: no such table: prov_logs" } };
        expect((await store.originOf(A))._unsafeUnwrapErr()).toMatchObject(failed);
        expect((await store.append(A, [good]))._unsafeUnwrapErr()).toMatchObject(failed);
        expect((await store.read(A, -1))._unsafeUnwrapErr()).toMatchObject(failed);
    });

    test("a tree with a lost hash takes no leaf", async () => {
        await awaitOk(store.append(A, await entries({ eventId: "e0" }, { eventId: "e1", order: 1 }, { eventId: "e2", order: 2 })));
        unlock("prov_log_hashes");
        conn.run("DELETE FROM prov_log_hashes WHERE hash_index = 2");

        const failed = await store.append(A, [await entry({ eventId: "e3", order: 3 })]);

        expect(failed._unsafeUnwrapErr()).toMatchObject({
            type: "retry",
            cause: { message: stringContaining("the database of the provenance log failed: query_failed: ") },
        });
        expect(size()).toBe(3);
    });

    test("scenario: A damaged log", async () => {
        const stored = (order: number, fields: Partial<Fields> = {}): Promise<string> => entry({ eventId: `e${String(order)}`, order, ...fields });
        const other = await stored(2, { delta: { entity: { "inflexa:other": {} } } });
        /** The leaves are `e0`, `e1`, `e2`, and the part 1 of 2 of `e3`, and then `e9` of the other analysis. */
        const damages: [name: string, table: string, change: string, request: () => Promise<string>, message: string][] = [
            ["a tree hash of the root", "hashes", "SET hash = randomblob(32) WHERE hash_index = 6", () => stored(2), "another root"],
            ["the newest leaf", "leaves", "SET kind = 'gap' WHERE leaf_index = 3", () => stored(2), "another hash"],
            ["the salt", "subjects", "SET salt = randomblob(32) WHERE id = 1", () => stored(2), "its salt"],
            ["the key of the subject", "subjects", "SET subject_key = randomblob(32) WHERE id = 1", () => stored(2), "its salt"],
            ["the text of an entry", "payloads", "SET envelope = '{}' WHERE leaf_index = 2", () => stored(2), "commitment"],
            ["another signed entry", "payloads", `SET envelope = '${other}' WHERE leaf_index = 2`, () => stored(2), "commitment"],
            ["the nonce of an entry", "payloads", "SET nonce = randomblob(32) WHERE leaf_index = 2", () => stored(2), "commitment"],
            ["the count of the same part", "payloads", "SET parts = 2 WHERE leaf_index = 2", () => stored(2), "columns"],
            ["the count of another part", "payloads", "SET parts = 3 WHERE leaf_index = 3", () => stored(3, { part: "2/2" }), "columns"],
            ["the number of a part", "payloads", "SET part = 2 WHERE leaf_index = 3", () => stored(3, { part: "2/2" }), "columns"],
            ["the event of another entry", "payloads", "SET event = 'entry e8' WHERE leaf_index = 2", () => stored(8), "columns"],
            ["the subject of an entry", "payloads", "SET subject_id = 1 WHERE leaf_index = 4", () => stored(9), "target"],
        ];
        for (const [name, table, change, request, message] of damages) {
            conn = freshAnalyses();
            origin = await awaitOk(store.originOf(A));
            await awaitOk(store.append(A, [await stored(0), await stored(1), await stored(2), await stored(3, { part: "1/2" })]));
            await awaitOk(store.append(B, [await stored(9, { analysisId: B })]));
            unlock(`prov_log_${table}`);
            conn.run(`UPDATE prov_log_${table} ${change}`);
            // The anchor also finds some of these. This is the rule for a log that has none.
            removeAnchors();

            // Also a request that can bring no new leaf: no insert trigger runs for it.
            for (const envelopes of [[await request()], [await request(), await stored(4)]]) {
                expect({ name, failed: (await store.append(A, envelopes))._unsafeUnwrapErr() }).toMatchObject({
                    name,
                    failed: { type: "retry", cause: { message: stringContaining(message) } },
                });
                expect(size()).toBe(5);
            }
        }
    });

    test("a log that lost its newest checkpoint takes no leaf", async () => {
        for (const eventId of ["e0", "e1"]) await awaitOk(store.append(A, [await entry({ eventId })]));
        unlock("prov_log_checkpoints");
        conn.run("DELETE FROM prov_log_checkpoints WHERE tree_size = 2");
        removeAnchors();

        expect((await store.append(A, [await entry({ eventId: "e2" })]))._unsafeUnwrapErr()).toMatchObject({
            type: "retry",
            cause: { message: stringContaining("the newest checkpoint of the log is gone") },
        });
        expect(size()).toBe(2);
    });

    test("scenario: A stored entry that a damage hides", async () => {
        const known = await entry({ eventId: "e0" });
        await awaitOk(store.append(A, [known]));
        unlock("prov_log_payloads");
        conn.run("UPDATE prov_log_payloads SET event = 'entry gone'");

        await awaitOk(store.append(A, [known]));

        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 2, sizes: [1, 2] });
    });
});

describe("the read", () => {
    /** The five parts of one event, with more than 1 MiB of envelope for each of the first four. */
    const largeParts = (): ReturnType<typeof divideDelta> =>
        divideDelta({ entity: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`inflexa:${String(i)}`, { "inflexa:v": "x".repeat(150_000) }])) });

    test("scenario: The history of an analysis", async () => {
        for (let order = 0; order < 5; order++) {
            await awaitOk(store.append(A, [await entry({ eventId: `a${String(order)}`, order, delta: { entity: { "inflexa:x": { "inflexa:v": order } } } })]));
            await awaitOk(store.append(B, [await entry({ analysisId: B, eventId: `b${String(order)}`, order })]));
        }

        const folded = await awaitOk(foldLog({ analysisId: A, origin }, (afterSeq) => Promise.resolve(store.read(A, afterSeq))));

        expect(folded).toMatchObject({
            throughSeq: 4,
            document: '{"entity":{"inflexa:x":{"inflexa:v":[0,1,2,3,4]}},"prefix":{"inflexa":"https://inflexa.ai/prov#"}}',
        });
        const rest = await awaitOk(store.read(A, 2));
        expect(rest.headSeq).toBe(4);
        expect(rest.leaves.map(({ leafIndex }) => leafIndex)).toEqual([6, 8]);
        expect(await awaitOk(store.read(A, 4))).toEqual({ leaves: [], headSeq: 4 });
    });

    test("an analysis with no leaf has the number -1, with a log and without one", async () => {
        expect(await awaitOk(store.read(A, -1))).toEqual({ leaves: [], headSeq: -1 });
        conn = freshAnalyses();
        expect(await awaitOk(store.read(A, -1))).toEqual({ leaves: [], headSeq: -1 });
        expect(count("prov_logs")).toBe(0);
    });

    test("scenario: Large entries", async () => {
        const parts = largeParts()._unsafeUnwrap();
        expect(parts).toHaveLength(5);
        for (const part of parts) await awaitOk(store.append(A, [await entry({ eventId: "large", ...part })]));

        const pages: number[] = [];
        for (let after = -1; after < 4;) {
            const { leaves } = await awaitOk(store.read(A, after));
            expect(leaves.reduce((sum, { envelope }) => sum + envelope.length, 0)).toBeLessThanOrEqual(4 * MIB);
            pages.push(leaves.length);
            after += leaves.length;
        }
        expect(pages).toEqual([3, 2]);
    });

    test("a page has one leaf at least, and stops before the first entry that does not fit", async () => {
        const batch = await entries({ eventId: "e0" }, { eventId: "e1", order: 1 }, { eventId: "e2", order: 2 });
        await awaitOk(store.append(A, batch));
        const two = Buffer.byteLength(batch.slice(0, 2).join(""));

        const leavesIn = (maxBytes: number): number => listProvLogLeaves(1, `analysis:${A}`, -1, maxBytes)._unsafeUnwrap().leaves.length;

        expect([1, two - 1, two].map(leavesIn)).toEqual([1, 1, 2]);
    });

    test("a page that stops before the last leaf leaves no read open", async () => {
        for (const part of largeParts()._unsafeUnwrap()) await awaitOk(store.append(A, [await entry({ eventId: "large", ...part })]));
        expect((await awaitOk(store.read(A, -1))).leaves).toHaveLength(3);

        using other = new Database(env.dbPath);
        other.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'p1')");

        await awaitOk(store.append(A, [await entry({ eventId: "next", order: 1 })]));
    });

    test("scenario: A leaf with no entry", async () => {
        await awaitOk(store.append(A, await entries({ eventId: "e0" }, { eventId: "e1", order: 1 })));
        unlock("prov_log_payloads");
        conn.run("DELETE FROM prov_log_payloads WHERE leaf_index = 1");

        expect((await store.read(A, -1))._unsafeUnwrapErr().type).toBe("retry");
        await expect(verifiedLog(conn, keypair)).rejects.toThrow("the leaf 1 has no entry");
    });
});

describe("the analysis and the log", () => {
    test("scenarios: A delete before the erase, The erase of one of two analyses", async () => {
        await awaitOk(store.append(A, await entries({ eventId: "a0" }, { eventId: "a1", order: 1 })));
        await awaitOk(store.append(B, [await entry({ analysisId: B, eventId: "b0" })]));
        await awaitOk(store.writeDocument(A, sha256Of("one"), "one"));
        const before = [await eventsOf(A), await eventsOf(B)];

        expect(deleteAnalysis(A, "any")._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        expect([await eventsOf(A), await eventsOf(B)]).toEqual(before);

        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("deleted");
        expect(getAnalysis(A)._unsafeUnwrap()).toBeNull();
        expect(document()).toEqual([]);

        expect(await eventsOf(B)).toEqual(present(before[1]));
        await awaitOk(store.append(B, [await entry({ analysisId: B, eventId: "b1", order: 1 })]));
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 5, sizes: [2, 3, 4, 5] });
    });

    /** The text of each ERROR in the log of the CLI. */
    const errors = (lines: string[]): (string | undefined)[] =>
        lines
            .map((line) => JSON.parseWith(line, z.object({ level: z.number(), msg: z.string() })))
            .filter((line) => line?.level === 50)
            .map((line) => line?.msg);
    const noAnalysis = { type: "retry", cause: { message: "the database has no such analysis, thus the provenance log takes nothing of it" } };

    test("scenario: A late entry", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("deleted");
        const late = [await entry({ eventId: "a1", order: 1 })];
        const log = captureLog();

        for (let tries = 0; tries < 2; tries++) {
            expect((await store.append(A, late))._unsafeUnwrapErr()).toMatchObject(noAnalysis);
        }
        expect(size()).toBe(2);
        expect(await awaitOk(checkProvAnchor(keypair.publicKey))).toEqual({ state: "pass", anchorSize: 2, logSize: 2 });
        await flushLogs();
        expect(errors(log.lines)).toEqual([]);

        chmodSync(`${env.dbPath}-wal`, 0o400);
        expect((await store.append(B, [await entry({ analysisId: B, eventId: "b0" })]))._unsafeUnwrapErr().type).toBe("retry");
        chmodSync(`${env.dbPath}-wal`, 0o600);
        await log.stop();
        expect(errors(log.lines)).toHaveLength(1);
        expect(errors(log.lines)[0]).toContain("does not go on, because a write to its database failed");
    });

    test("scenario: A row that another tool deleted", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        await awaitOk(store.writeDocument(A, sha256Of("one"), "one"));
        conn.run("PRAGMA foreign_keys = OFF");
        conn.run("DELETE FROM analyses WHERE id = ?", [A]);
        conn.run("PRAGMA foreign_keys = ON");

        expect((await store.append(A, [await entry({ eventId: "a1", order: 1 })]))._unsafeUnwrapErr()).toMatchObject(noAnalysis);
        expect((await store.writeDocument(A, sha256Of("two"), "two"))._unsafeUnwrapErr()).toMatchObject(noAnalysis);
        expect(size()).toBe(1);
        expect(document()).toEqual([{ analysis_id: A, sha256: sha256Of("one"), document: "one" }]);

        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("deleted");
        expect(document()).toEqual([]);
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 2, sizes: [1, 2] });
    });

    test("a refused reference of an analysis that has its row gives the ERROR", async () => {
        conn.run(
            "CREATE TRIGGER lost BEFORE INSERT ON prov_log_checkpoints BEGIN INSERT INTO prov_log_documents (sha256, document, analysis_id) VALUES (printf('%064d', 0), 'x', 'gone'); END",
        );
        const log = captureLog();

        const failed = await store.append(A, [await entry({ eventId: "a0" })]);

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "retry", cause: { cause: { type: "constraint_violation", constraint: "foreign_key" } } });
        await log.stop();
        expect(errors(log.lines)).toHaveLength(1);
        expect(errors(log.lines)[0]).toContain("does not go on, because a write to its database failed");
    });

    test("a document that the database does not take gives the ERROR one time", async () => {
        conn.run("CREATE TRIGGER lost BEFORE INSERT ON prov_log_documents BEGIN SELECT RAISE(ABORT, 'no document'); END");
        const log = captureLog();

        for (let tries = 0; tries < 2; tries++) {
            expect((await store.writeDocument(A, sha256Of("one"), "one"))._unsafeUnwrapErr()).toMatchObject({ type: "retry" });
        }
        await log.stop();
        expect(errors(log.lines)).toHaveLength(1);
        expect(errors(log.lines)[0]).toContain("no document");
    });

    const document = (): unknown => conn.query("SELECT analysis_id, sha256, document FROM prov_log_documents").all();

    test("scenario: A second document", async () => {
        for (const text of ["one", "two", "two"]) await awaitOk(store.writeDocument(A, sha256Of(text), text));

        expect(document()).toEqual([{ analysis_id: A, sha256: sha256Of("two"), document: "two" }]);
    });

    test("scenario: A wrong digest", async () => {
        await awaitOk(store.writeDocument(A, sha256Of("one"), "one"));

        expect((await store.writeDocument(A, sha256Of("two"), "three"))._unsafeUnwrapErr().type).toBe("retry");
        expect(document()).toEqual([{ analysis_id: A, sha256: sha256Of("one"), document: "one" }]);
    });

    test("scenario: A deleted analysis", async () => {
        await awaitOk(store.writeDocument(A, sha256Of("one"), "one"));
        deleteAnalysis(A, "any")._unsafeUnwrap();
        expect(document()).toEqual([]);

        expect((await store.writeDocument(A, sha256Of("one"), "one"))._unsafeUnwrapErr()).toMatchObject(noAnalysis);
        expect(document()).toEqual([]);
    });

    test("scenario: The columns of a leaf", async () => {
        const person = "user-7f3a";
        await awaitOk(store.append(A, [await entry({ eventId: "e0", delta: { agent: { "inflexa:u": { "inflexa:id": person } } } })]));

        const { envelope } = conn.query<{ envelope: string }, []>("SELECT envelope FROM prov_log_payloads").get() ?? { envelope: "" };
        expect(Buffer.from(parseEnvelope(Buffer.from(envelope))._unsafeUnwrap().payload).toString()).toContain(person);
        for (const { name } of conn.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'prov_log%'").all()) {
            const rows = conn.query<Record<string, unknown>, []>(`SELECT * FROM ${name}`).all();
            const outside = rows.map(({ envelope: _, ...row }) => row);
            expect(Bun.inspect(outside)).not.toContain(person);
        }
    });
});

describe("the delete of an analysis", () => {
    const DAMAGED = { type: "keypair_corrupt" } as const;
    const damagedKey = (): Promise<Result<ImportedKeypair, ProvSigningError>> => Promise.resolve(err(DAMAGED));

    /** Runs `run` one time, directly before the next signature. */
    function beforeSignature(run: () => Promise<void>): void {
        const sign = crypto.subtle.sign.bind(crypto.subtle);
        const spy = spyOn(crypto.subtle, "sign").mockImplementation(async (...given: Parameters<typeof sign>) => {
            spy.mockRestore();
            await run();
            return sign(...given);
        });
    }

    test("scenario: The delete of an analysis with entries", async () => {
        await awaitOk(store.append(A, await entries({ eventId: "a0" }, { eventId: "a1", order: 1 })));
        const { leaf } = present((await awaitOk(store.read(A, -1))).leaves.at(-1));

        const rows = (): unknown[] => ["prov_log_leaves", "prov_log_payloads", "prov_log_checkpoints", "deleted_analyses"].map(count);
        const before = [rows(), await eventsOf(A), getAnalysis(A)._unsafeUnwrap()];
        await awaitOk(store.checkErase(A));
        expect([rows(), await eventsOf(A), getAnalysis(A)._unsafeUnwrap()]).toEqual(before);
        expect(await awaitOk(checkProvAnchor(keypair.publicKey))).toEqual({ state: "pass", anchorSize: 2, logSize: 2 });
        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("deleted");

        const stored = conn.query<{ envelope: string }, []>("SELECT envelope FROM prov_log_payloads").all();
        const payloadOf = (envelope: string): string => Buffer.from(parseEnvelope(Buffer.from(envelope))._unsafeUnwrap().payload).toString();
        expect(stored.map(({ envelope }) => JSON.parseWith(payloadOf(envelope), z.looseObject({ predicate: z.looseObject({}) })))).toMatchObject([
            { predicate: { origin, throughSeq: 1, throughLeafHash: leafRecordHash(leaf), reason: "analysis-deleted" } },
        ]);
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 3, sizes: [2, 3] });
        expect(await awaitOk(checkProvAnchor(keypair.publicKey))).toMatchObject({ state: "pass", logSize: 3 });
        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("absent");
    });

    test("scenario: The delete of an analysis with no entry", async () => {
        await awaitOk(store.append(B, [await entry({ analysisId: B, eventId: "b0" })]));
        const locked = createProvLogStore(damagedKey);

        await awaitOk(locked.checkErase(A));
        expect(await awaitOk(locked.deleteAnalysis(A, "given-up"))).toBe("deleted");

        expect([size(), getAnalysis(A)._unsafeUnwrap()]).toEqual([1, null]);
    });

    test("a damaged key refuses the erase before a change (scenario: A damaged key and a delete with the files)", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const locked = createProvLogStore(damagedKey);

        for (const refused of [(await locked.checkErase(A))._unsafeUnwrapErr(), (await locked.deleteAnalysis(A, "given-up"))._unsafeUnwrapErr()])
            expect(refused).toMatchObject({ type: "retry", cause: { message: damagedKeyMessage(DAMAGED) } });

        expect([size(), getAnalysis(A)._unsafeUnwrap()?.id]).toEqual([1, A]);
    });

    test("the check finds each fault that stops the delete, and the two change nothing (scenario: A check of a delete that cannot end)", async () => {
        const lostCheckpoint = (): void => {
            unlock("prov_log_checkpoints");
            conn.run("DELETE FROM prov_log_checkpoints WHERE tree_size = 2");
        };
        const faults: [name: string, second: string, fault: () => void, message: string][] = [
            [
                "a damaged tree",
                A,
                () => {
                    unlock("prov_log_hashes");
                    conn.run("UPDATE prov_log_hashes SET hash = zeroblob(32)");
                },
                "the tree of the provenance log is damaged",
            ],
            ["a lost checkpoint of the analysis", A, lostCheckpoint, "the newest checkpoint of the log is gone"],
            ["a lost checkpoint of another analysis", B, lostCheckpoint, "prov_log_leaves.leaf_index is not the next one of its log"],
            [
                "a fault after the erase",
                A,
                () => conn.run("CREATE TEMP TRIGGER probe_refusal BEFORE INSERT ON deleted_analyses BEGIN SELECT RAISE(ABORT, 'row refusal'); END"),
                "row refusal",
            ],
        ];
        for (const [name, second, fault, message] of faults) {
            conn = freshAnalyses();
            origin = await awaitOk(store.originOf(A));
            await awaitOk(store.append(A, [await entry({ eventId: "e0" })]));
            await awaitOk(store.append(second, [await entry({ analysisId: second, eventId: "e1", order: 1 })]));
            fault();
            // The anchor also finds some of these. This is the rule for a log that has none.
            removeAnchors();

            for (const erase of [store.checkErase, (id: string) => store.deleteAnalysis(id, "given-up")])
                expect({ name, refused: (await erase(A))._unsafeUnwrapErr() }).toMatchObject({
                    name,
                    refused: { type: "retry", cause: { message: stringContaining(message) } },
                });
            expect([name, size(), count("prov_log_payloads"), getAnalysis(A)._unsafeUnwrap()?.id]).toEqual([name, 2, 2, A]);
        }
    });

    test("an anchor that the log does not contain refuses the erase before a change", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const newer = await signNote(`${origin}\n9\n${Buffer.alloc(32, 1).toString("base64")}\n`, [await ed25519Signer(origin, keypair)]);
        writeFileSync(join(env.provAnchorDir, `${sha256Of(origin)}.txt`), newer);

        for (const refused of [(await store.checkErase(A))._unsafeUnwrapErr(), (await store.deleteAnalysis(A, "given-up"))._unsafeUnwrapErr()])
            expect(refused).toMatchObject({ type: "retry", cause: { message: stringContaining("does not contain its own checkpoint of 9 entries") } });

        expect([size(), getAnalysis(A)._unsafeUnwrap()?.id]).toEqual([1, A]);
    });

    test("a database with no WAL refuses the erase before a change", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        conn.run("PRAGMA journal_mode = DELETE");

        for (const refused of [(await store.checkErase(A))._unsafeUnwrapErr(), (await store.deleteAnalysis(A, "given-up"))._unsafeUnwrapErr()])
            expect(refused).toMatchObject({ type: "retry", cause: { message: stringContaining("no WAL") } });

        expect([size(), getAnalysis(A)._unsafeUnwrap()?.id]).toEqual([1, A]);
    });

    test("a delete whose flush fails says that the analysis is deleted, and the anchor stays behind the log", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const sync = spyOn(fs, "syncFileResult").mockImplementation((_path, op) => err({ type: "io_failed", op, cause: new Error("no flush") }));

        expect((await store.checkErase(A))._unsafeUnwrapErr()).toMatchObject({ type: "retry", cause: { message: stringContaining("no flush") } });
        const outcome = await awaitOk(store.deleteAnalysis(A, "given-up"));
        sync.mockRestore();

        expect(outcome).toMatchObject({ unflushed: stringContaining("no flush") });
        expect(getAnalysis(A)._unsafeUnwrap()).toBeNull();
        expect(await verifiedLog(conn, keypair)).toMatchObject({ leaves: 2 });
        expect(await awaitOk(checkProvAnchor(keypair.publicKey))).toMatchObject({ state: "pass", anchorSize: 1, logSize: 2 });
    });

    test("scenario: An append at the same time", async () => {
        const other = createProvLogStore(loadOrGenerateKeypair);
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const late = await entry({ eventId: "a1", order: 1 });
        const ofB = await entry({ analysisId: B, eventId: "b0" });

        beforeSignature(async () => {
            await awaitOk(other.append(B, [ofB]));
            await awaitOk(other.append(A, [late]));
        });
        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("deleted");

        expect((await verifiedLog(conn, keypair)).leaves).toBe(4);
        expect(await eventsOf(B)).toMatchObject([{ subjectSeq: 0 }]);
        expect(conn.query("SELECT count(*) AS n FROM prov_log_payloads").get()).toEqual({ n: 2 });
    });

    test("scenario: An entry after the export", async () => {
        const a0 = await entry({ eventId: "a0" });
        const a1 = await entry({ eventId: "a1", order: 1 });
        const exported = async (): Promise<ExportedHistory> => ({
            exportedHead: (await awaitOk(store.proveHistory(A)))?.head.leafHash ?? null,
            chainHash: null,
        });

        const none = await exported();
        expect(none).toEqual({ exportedHead: null, chainHash: null });
        await awaitOk(store.append(A, [a0]));
        expect(isNewerThanExport((await store.deleteAnalysis(A, none))._unsafeUnwrapErr())).toBe(true);

        const first = await exported();
        await awaitOk(store.append(A, [a1]));
        expect(isNewerThanExport((await store.deleteAnalysis(A, first))._unsafeUnwrapErr())).toBe(true);

        const second = await exported();
        beforeSignature(() => {
            expect(Bun.spawnSync([process.execPath, CHILD, join(dir, "prov_key.json"), A, "late", "1"], { env: Bun.env }).exitCode).toBe(0);
            return Promise.resolve();
        });
        expect(isNewerThanExport((await store.deleteAnalysis(A, second))._unsafeUnwrapErr())).toBe(true);

        expect([(await eventsOf(A)).length, getAnalysis(A)._unsafeUnwrap()?.id, (await verifiedLog(conn, keypair)).leaves]).toEqual([3, A, 3]);
        expect(await awaitOk(store.deleteAnalysis(A, await exported()))).toBe("deleted");
    });

    test.each([0, 1])("scenario: A document after the export (with %d entries in the log)", async (entries) => {
        for (let order = 0; order < entries; order++) await awaitOk(store.append(A, [await entry({ eventId: `a${String(order)}`, order })]));
        const exportedHead = (await awaitOk(store.proveHistory(A)))?.head.leafHash ?? null;
        updateAnalysisProvenance(A, "{}", "first", "signature")._unsafeUnwrap();
        updateAnalysisProvenance(A, '{"prefix":{}}', "second", "signature")._unsafeUnwrap();

        expect(isNewerThanExport((await store.deleteAnalysis(A, { exportedHead, chainHash: "first" }))._unsafeUnwrapErr())).toBe(true);
        expect([getAnalysis(A)._unsafeUnwrap()?.id, (await eventsOf(A)).length]).toEqual([A, entries]);

        const inMemory = spyOn(prov, "isProvenanceStored").mockReturnValue(false);
        expect(isNewerThanExport((await store.deleteAnalysis(A, { exportedHead, chainHash: "second" }))._unsafeUnwrapErr())).toBe(true);
        inMemory.mockRestore();
        expect(await awaitOk(store.deleteAnalysis(A, { exportedHead, chainHash: "second" }))).toBe("deleted");
    });

    test.each([1, 2])("a record that the recorder takes during the signature %d of the erase stops it", async (at) => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const exported = { exportedHead: present(await awaitOk(store.proveHistory(A))).head.leafHash, chainHash: null };
        let isStored = true;
        const memory = spyOn(prov, "isProvenanceStored").mockImplementation(() => isStored);
        const sign = crypto.subtle.sign.bind(crypto.subtle);
        let signatures = 0;
        const signature = spyOn(crypto.subtle, "sign").mockImplementation((...given: Parameters<typeof sign>) => {
            if (++signatures === at) isStored = false;
            return sign(...given);
        });
        const stopped = await store.deleteAnalysis(A, exported);
        signature.mockRestore();
        memory.mockRestore();
        expect([signatures, isNewerThanExport(stopped._unsafeUnwrapErr())]).toEqual([2, true]);
        expect([getAnalysis(A)._unsafeUnwrap()?.id, (await eventsOf(A)).length]).toEqual([A, 1]);
        expect(await awaitOk(store.deleteAnalysis(A, exported))).toBe("deleted");
    });

    test("an exported entry that the log does not have now refuses the delete", async () => {
        const gone = { exportedHead: "ab".repeat(32), chainHash: null };
        expect((await store.deleteAnalysis(A, gone))._unsafeUnwrapErr()).toMatchObject({
            cause: { message: stringContaining("does not have the exported entry") },
        });
        expect(getAnalysis(A)._unsafeUnwrap()?.id).toBe(A);
    });

    test("a first entry between the look and the delete makes the delete an erase", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const look = spyOn(queries, "getProvLogSubject").mockImplementationOnce(() => ok(null));

        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("deleted");
        look.mockRestore();

        expect(await verifiedLog(conn, keypair)).toMatchObject({ leaves: 2 });
        expect(getAnalysis(A)._unsafeUnwrap()).toBeNull();
    });

    test("scenario: A read after the delete", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        expect(await awaitOk(store.deleteAnalysis(A, "given-up"))).toBe("deleted");

        expect((await store.read(A, -1))._unsafeUnwrapErr()).toMatchObject({ type: "retry", cause: { message: stringContaining("no such analysis") } });
    });

    test("a delete between the page and the look at the row gives no empty history (scenario: A read after the delete)", async () => {
        const page = spyOn(queries, "listProvLogLeaves").mockImplementationOnce(() => {
            deleteAnalysis(A, "any")._unsafeUnwrap();
            return ok({ leaves: [], headSeq: -1 });
        });

        const read = await store.read(A, -1);
        page.mockRestore();

        expect(read._unsafeUnwrapErr()).toMatchObject({ type: "retry", cause: { message: stringContaining("no such analysis") } });
    });
});

describe("the proof of the newest leaf", () => {
    test("scenario: Another process appends during the reads", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const real = queries.getProvLogSubject;
        let looks = 0;
        const look = spyOn(queries, "getProvLogSubject").mockImplementation((...given) => {
            // The second look comes after the read of the checkpoint.
            if (++looks === 2) expect(Bun.spawnSync([process.execPath, CHILD, join(dir, "prov_key.json"), A, "late", "1"], { env: Bun.env }).exitCode).toBe(0);
            return real(...given);
        });
        const proof = present(await awaitOk(store.proveHistory(A)));
        look.mockRestore();
        expect(proof.head.subjectSeq).toBe(1);
        expect(proof.checkpoint.split("\n")[1]).toBe("2");
        expect(proof.inclusion).toContain(proof.checkpoint);
    });

    test("scenario: A disk that refuses the flush of the log", async () => {
        await awaitOk(store.append(A, [await entry({ eventId: "a0" })]));
        const sync = spyOn(fs, "syncFileResult").mockImplementation((_path, op) => err({ type: "io_failed", op, cause: new Error("no flush") }));
        const refused = await store.proveHistory(A);
        sync.mockRestore();
        expect(refused._unsafeUnwrapErr()).toMatchObject({ type: "retry", cause: { message: stringContaining("no flush") } });
    });

    test("scenario: A log that the store does not sign, and one with no anchor", async () => {
        await awaitOk(store.append(A, await entries({ eventId: "a0" }, { eventId: "a1", order: 1 })));
        const anchor = join(env.provAnchorDir, present(readdirSync(env.provAnchorDir)[0]));
        const newest = readFileSync(anchor, "utf8");
        removeAnchors();
        expect(present(await awaitOk(store.proveHistory(A))).checkpoint).toBe(newest);
        expect([existsSync(anchor), size()]).toEqual([false, 2]);

        const foreign = await signNote(newest.split("\n\n")[0]?.replace("\n2\n", "\n9\n").concat("\n") ?? "", [await ed25519Signer(origin, keypair)]);
        mkdirSync(env.provAnchorDir, { recursive: true });
        writeFileSync(anchor, foreign);
        expect((await store.proveHistory(A))._unsafeUnwrapErr()).toMatchObject({
            cause: { message: stringContaining("does not contain its own checkpoint of 9 entries") },
        });
        removeAnchors();

        unlock("prov_log_hashes");
        conn.run("UPDATE prov_log_hashes SET hash = zeroblob(32)");
        expect((await store.proveHistory(A))._unsafeUnwrapErr()).toMatchObject({
            cause: { message: stringContaining("the tree of the provenance log is damaged") },
        });
    });
});

describe("the anchor", () => {
    const anchorPath = (of = origin): string => join(env.provAnchorDir, `${sha256Of(of)}.txt`);
    const anchorText = (): string => readFileSync(anchorPath(), "utf8");
    const anchorSize = (): number => Number(anchorText().split("\n")[1]);
    const newestNote = (): string | undefined => conn.query<{ note: string }, []>("SELECT note FROM prov_log_checkpoints ORDER BY tree_size DESC").get()?.note;
    /** Append the event `eventId` to the analysis `A`. */
    const add = async (eventId: string): Promise<string> =>
        (await store.append(A, [await entry({ eventId })])).match(
            () => "ok",
            ({ type }) => type,
        );
    const verdict = async (key?: null): Promise<unknown> => awaitOk(checkProvAnchor(key === null ? null : await awaitOk(loadPublicKey())));
    const pass = (anchor: number, log = anchor): object => ({ state: "pass", anchorSize: anchor, logSize: log });
    const unanchored = (file: string, logSize: number): unknown => objectContaining({ state: "not checked", reason: "UNANCHORED", file, logSize });
    const conflict = (anchor: number, log: number): unknown =>
        objectContaining({ state: "conflict", reason: "ANCHOR_NOT_IN_LOG", anchorSize: anchor, logSize: log });
    /** Put the bytes of another copy of the database in the place of the open one, as a person does with no CLI open. */
    function putBack(copy: Uint8Array): void {
        resetDb();
        writeFileSync(env.dbPath, copy);
        conn = db()._unsafeUnwrap();
    }
    /** The level and the text of what the log of the CLI says about the anchor during `work`. */
    async function said(work: () => Promise<void>): Promise<unknown[]> {
        const log = captureLog();
        await work();
        await log.stop();
        const lines = log.lines.flatMap((line) => JSON.parseWith(line, z.object({ level: z.number(), msg: z.string() })) ?? []);
        return lines.filter(({ msg }) => msg.includes(env.provAnchorDir)).map(({ level, msg }) => [level, msg]);
    }
    const warn = (text: string): unknown => [40, stringContaining(text)];
    const error = (text: string): unknown => [50, stringContaining(text)];
    /** Another process appends `count` entries. With `ownAnchor`, it has a config folder of its own. */
    function appendInAnotherProcess(count: number, { ownAnchor = false } = {}): void {
        const { exitCode } = Bun.spawnSync([process.execPath, CHILD, join(dir, "prov_key.json"), A, "other", String(count)], {
            env: ownAnchor ? { ...Bun.env, XDG_CONFIG_HOME: join(dir, "config") } : Bun.env,
            stderr: "inherit",
        });
        expect(exitCode).toBe(0);
    }
    /** Append `e1`, and give the answer of `flush` for each file whose name ends with `suffix`. */
    async function addWithFlush(suffix: string, flush: (path: string, op: string) => Result<void, fs.FsError>): Promise<string> {
        const real = fs.syncFileResult;
        const spy = spyOn(fs, "syncFileResult").mockImplementation((path, op) => (path.endsWith(suffix) ? flush(path, op) : real(path, op)));
        try {
            return await add("e1");
        } finally {
            spy.mockRestore();
        }
    }

    const ABSENT = "The provenance log has no anchor";
    const DAMAGED = "is damaged, or another key signed it. The next entry moves it to";
    const UNREAD = "cannot be read, thus nothing shows if an older copy of the provenance log came back. Correct its permissions, or move it away.";
    const NOT_MOVED = "did not take the newest checkpoint of the provenance log. The next entry tries again.";
    const CONFLICT = "does not contain its own checkpoint of";

    test("scenario: An append moves the anchor", async () => {
        expect(await verdict()).toEqual(unanchored("absent", 0));

        const texts = await said(async () => {
            for (const eventId of ["e0", "e1"]) {
                expect(await add(eventId)).toBe("ok");
                expect(anchorText()).toBe(newestNote() ?? "");
                expect(await verdict()).toEqual(pass(size()));
            }
        });

        expect(texts).toEqual([]);
        expect(readdirSync(env.provAnchorDir)).toEqual([`${sha256Of(origin)}.txt`]);
        expect(statSync(anchorPath()).mode & 0o777).toBe(0o600);
        // A restore of the data folder must not take the anchor back.
        expect(relative(dirname(env.dbPath), env.provAnchorDir)).toStartWith("..");
    });

    test("scenario: A flush fails, and the same request comes again", async () => {
        await add("e0");
        chmodSync(`${env.dbPath}-wal`, 0o400);
        expect([await add("e1"), size(), anchorSize(), await verdict()]).toEqual(["retry", 2, 1, pass(1, 2)]);
        chmodSync(`${env.dbPath}-wal`, 0o600);

        expect([await add("e1"), size(), anchorSize()]).toEqual(["ok", 2, 2]);
    });

    test("the anchor gets the checkpoint from before the flush, and not one of another process after it", async () => {
        await add("e0");
        const real = fs.syncFileResult;

        const added = await addWithFlush("-wal", (path, op) => {
            const flushed = real(path, op);
            appendInAnotherProcess(2, { ownAnchor: true });
            return flushed;
        });

        expect([added, await verdict()]).toEqual(["ok", pass(2, 4)]);
    });

    test("scenario: Another process moves the anchor to a larger tree", async () => {
        await add("e0");
        const real = fs.syncFileResult;

        const added = await addWithFlush(".tmp", (path, op) => {
            const flushed = real(path, op);
            appendInAnotherProcess(3);
            return flushed;
        });

        expect([added, await verdict()]).toEqual(["ok", pass(5)]);
        expect(readdirSync(env.provAnchorDir)).toEqual([`${sha256Of(origin)}.txt`]);
    });

    test("scenario: The disk refuses the flush of the anchor", async () => {
        await add("e0");

        const texts = await said(async () => {
            const added = await addWithFlush(".tmp", (_path, op) => err({ type: "io_failed", op, cause: new Error("refused") }));
            expect([added, await verdict()]).toEqual(["ok", pass(1, 2)]);
        });

        expect(texts).toEqual([warn(NOT_MOVED)]);
        expect(readdirSync(env.provAnchorDir)).toEqual([`${sha256Of(origin)}.txt`]);
    });

    test.each([
        ["a folder", (path: string): void => void mkdirSync(path, { recursive: true })],
        [
            "a device",
            (path: string): void => {
                mkdirSync(dirname(path), { recursive: true });
                symlinkSync("/dev/null", path);
            },
        ],
    ])("scenario: The anchor cannot be read: %s", async (_name, make) => {
        make(anchorPath());
        const { ino } = statSync(anchorPath());

        const texts = await said(async () => {
            expect([await add("e0"), await add("e1")]).toEqual(["ok", "ok"]);
        });

        expect(texts).toEqual([warn(UNREAD)]);
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 2, sizes: [1, 2] });
        expect([await verdict(), statSync(anchorPath()).ino]).toEqual([unanchored("unread", 2), ino]);
    });

    test("scenario: The anchor cannot be written", async () => {
        await add("e0");
        const texts = await said(async () => {
            chmodSync(env.provAnchorDir, 0o500);
            expect([await add("e1"), await add("e2"), await verdict()]).toEqual(["ok", "ok", pass(1, 3)]);
            chmodSync(env.provAnchorDir, 0o700);
            expect([await add("e3"), await verdict()]).toEqual(["ok", pass(4)]);
            chmodSync(env.provAnchorDir, 0o500);
            expect(await add("e4")).toBe("ok");
            chmodSync(env.provAnchorDir, 0o700);
        });

        expect(texts).toEqual([warn(NOT_MOVED), warn(NOT_MOVED)]);
    });

    test("scenario: Two data folders with one config folder", async () => {
        await add("e0");
        const first = { copy: conn.serialize(), origin, text: anchorText() };
        conn = freshAnalyses();
        origin = await awaitOk(store.originOf(A));

        expect([await verdict(), await add("e0"), await add("e1"), await verdict()]).toEqual([unanchored("absent", 0), "ok", "ok", pass(2)]);
        writeFileSync(anchorPath(), "noise");
        expect([await add("e2"), await verdict()]).toEqual(["ok", pass(3)]);
        expect(readFileSync(anchorPath(first.origin), "utf8")).toBe(first.text);

        putBack(first.copy);
        origin = first.origin;
        expect([await verdict(), await add("e1"), await verdict()]).toEqual([pass(1), "ok", pass(2)]);
    });

    test("scenarios: An old copy of the database comes back, A rollback, The newer database comes back", async () => {
        await add("e0");
        const old = conn.serialize();
        await add("e1");
        await add("e2");
        const newer = conn.serialize();
        const before = anchorText();

        putBack(old);
        const texts = await said(async () => {
            expect([await verdict(), await add("e3"), await add("e0")]).toEqual([conflict(3, 1), "retry", "retry"]);
            // The copy can be older than an analysis. The answer must not say that the analysis is deleted.
            const newer = "0190a000-0000-7000-8000-00000000000c";
            expect((await store.append(newer, [await entry({ analysisId: newer, eventId: "c0" })]))._unsafeUnwrapErr()).toMatchObject({
                type: "retry",
                cause: { message: stringContaining("does not contain its own checkpoint of 3 entries") },
            });
        });
        const text =
            `The provenance log in ${env.dbPath} (1 entries) does not contain its own checkpoint of 3 entries in ${anchorPath()}. ` +
            "An older copy of the database came back, two data folders have copies of one database, or the database is damaged. " +
            "New provenance waits and is not lost. Put the newer database back. To go on with this copy, move the anchor file away.";
        expect(texts).toEqual([[50, text]]);
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 1, sizes: [1] });
        expect(anchorText()).toBe(before);

        putBack(newer);
        expect([await verdict(), await add("e3"), await verdict()]).toEqual([pass(3), "ok", pass(4)]);
        expect(await verifiedLog(conn, keypair)).toEqual({ leaves: 4, sizes: [1, 2, 3, 4] });
    });

    test("scenario: The old copy has the log and no entry", async () => {
        const empty = conn.serialize();
        await add("e0");
        putBack(empty);

        expect([await verdict(), await add("e1"), size()]).toEqual([conflict(1, 0), "retry", 0]);
    });

    test("scenario: Another tree of the same size", async () => {
        await add("e0");
        const old = conn.serialize();
        await add("e1");
        const kept = anchorText();
        putBack(old);
        writeFileSync(anchorPath(), newestNote() ?? "");
        for (const at of [2, 3]) {
            expect(await add(`other ${String(at)}`)).toBe("ok");
            const own = anchorText();
            writeFileSync(anchorPath(), kept);

            expect({ at, verdict: await verdict(), added: await add("e9") }).toEqual({ at, verdict: conflict(2, at), added: "retry" });
            expect([size(), anchorText()]).toEqual([at, kept]);
            writeFileSync(anchorPath(), own);
        }
    });

    test("scenario: No anchor", async () => {
        await add("e0");
        rmSync(anchorPath());

        const texts = await said(async () => {
            expect(await verdict()).toEqual(unanchored("absent", 1));
            expect(existsSync(anchorPath())).toBe(false);
            expect([await add("e1"), await verdict()]).toEqual(["ok", pass(2)]);
        });

        expect(texts).toEqual([warn(ABSENT)]);
    });

    test("scenario: The file is damaged", async () => {
        await add("e0");
        const damages = ["noise ".repeat(100), "", "\n\n\n", "a\n1e999\nb", "a\n-0.5\nb"];
        const texts = await said(async () => {
            for (const [at, noise] of damages.entries()) {
                writeFileSync(anchorPath(), noise);

                expect(await verdict()).toEqual(unanchored("damaged", at + 1));
                expect(anchorText()).toBe(noise);
                expect([await add(`e${String(at + 1)}`), await verdict()]).toEqual(["ok", pass(at + 2)]);
                expect(readFileSync(`${anchorPath()}.damaged`, "utf8")).toBe(noise);
            }
        });

        expect(texts).toEqual(damages.map(() => warn(DAMAGED)));
    });

    test("a damaged file that cannot move away stays as it is", async () => {
        await add("e0");
        mkdirSync(join(`${anchorPath()}.damaged`, "kept"), { recursive: true });
        writeFileSync(anchorPath(), "noise");

        const texts = await said(async () => {
            expect([await add("e1"), await add("e2")]).toEqual(["ok", "ok"]);
        });

        expect(texts).toEqual([warn(DAMAGED), warn(NOT_MOVED)]);
        expect(anchorText()).toBe("noise");
    });

    test("a file that is larger than each checkpoint is damaged, and nobody reads it", async () => {
        await add("e0");
        truncateSync(anchorPath(), 8 * 1024 ** 3);

        expect(await verdict()).toEqual(unanchored("damaged", 1));
        expect([await add("e1"), await verdict()]).toEqual(["ok", pass(2)]);
        rmSync(`${anchorPath()}.damaged`);
    });

    test("a request with no new entry does not write the same anchor again", async () => {
        await add("e1");
        let writes = 0;

        const added = await addWithFlush(".tmp", () => {
            writes++;
            return ok(undefined);
        });

        expect([added, writes]).toEqual(["ok", 0]);
    });

    test("scenario: One changed byte", async () => {
        await add("e0");
        const good = readFileSync(anchorPath());
        for (const at of good.keys()) {
            const changed = Buffer.from(good);
            // The lowest bit changes a digit, a letter, and a line end each into another character.
            changed.writeUInt8(good.readUInt8(at) ^ 1, at);
            writeFileSync(anchorPath(), changed);
            expect({ at, verdict: await verdict() }).toEqual({ at, verdict: unanchored("damaged", 1) });
        }
        const text = good.toString();
        for (const changed of [`${text}x`, `${text}\n`, text + text, text.slice(0, -1)]) {
            writeFileSync(anchorPath(), changed);
            expect({ changed, verdict: await verdict() }).toEqual({ changed, verdict: unanchored("damaged", 1) });
        }

        expect([await add("e1"), await verdict()]).toEqual(["ok", pass(2)]);
    });

    test("scenario: Another signer adds a signature", async () => {
        await add("e0");
        const old = conn.serialize();
        await add("e1");
        const [body = ""] = anchorText().split("\n\n");
        const witness = await signNote(`${body}\n`, [await ed25519Signer("witness.example/1", await newPair())]);
        writeFileSync(anchorPath(), anchorText() + witness.slice(body.length + 2));

        expect([await verdict(), await add("e2"), await verdict()]).toEqual([pass(2), "ok", pass(3)]);

        writeFileSync(anchorPath(), (newestNote() ?? "") + witness.slice(body.length + 2));
        putBack(old);
        expect(await verdict()).toEqual(conflict(3, 1));
    });

    test("scenario: The person has a new signing key", async () => {
        await add("e0");
        resetSigningForTests(join(dir, "new_key.json"));
        const texts = await said(async () => {
            expect([await verdict(), existsSync(join(dir, "new_key.json"))]).toEqual([pass(1), false]);
            keypair = await awaitOk(loadOrGenerateKeypair());
            expect([await add("e1"), await verdict()]).toEqual(["ok", pass(2)]);
        });

        expect(texts).toEqual([]);
    });

    test("a verification with no key cannot say `conflict`", async () => {
        await add("e0");
        const old = conn.serialize();
        await add("e1");
        putBack(old);

        expect(await verdict(null)).toEqual(unanchored("unread", 1));
        conn = freshAnalyses();
        expect(await verdict(null)).toEqual(unanchored("absent", 0));
    });

    test("an error of WebCrypto is not a damage of the file", async () => {
        await add("e0");
        const old = conn.serialize();
        await add("e1");
        putBack(old);
        const kept = anchorText();
        const verify = spyOn(crypto.subtle, "verify").mockRejectedValue(new DOMException("no memory", "OperationError"));
        try {
            expect(await verdict()).toEqual(unanchored("unread", 1));
        } finally {
            verify.mockRestore();
        }
        expect(anchorText()).toBe(kept);
    });

    test("scenario: Another process moves the anchor during a signature", async () => {
        await add("e0");
        const old = conn.serialize();
        await add("e1");
        const kept = anchorText();
        putBack(old);
        const next = [await entry({ eventId: "e2" })];
        writeFileSync(anchorPath(), "noise");
        const sign = crypto.subtle.sign.bind(crypto.subtle);
        const signature = spyOn(crypto.subtle, "sign").mockImplementation((...args) => {
            writeFileSync(anchorPath(), kept);
            return sign(...args);
        });
        const texts = await said(async () => {
            try {
                await awaitOk(store.append(A, next));
            } finally {
                signature.mockRestore();
            }
        });

        expect(texts).toEqual([warn(DAMAGED), error(CONFLICT)]);
        expect([size(), anchorText(), existsSync(`${anchorPath()}.damaged`)]).toEqual([2, kept, false]);
        expect([await verdict(), await add("e4")]).toEqual([conflict(2, 2), "retry"]);
    });

    test("scenario: The anchor shows a rollback before a new try", async () => {
        await add("e0");
        const old = conn.serialize();
        await add("e1");
        const kept = anchorText();
        putBack(old);
        writeFileSync(anchorPath(), newestNote() ?? "");
        const next = [await entry({ eventId: "e2" })];
        const sign = crypto.subtle.sign.bind(crypto.subtle);
        const signature = spyOn(crypto.subtle, "sign").mockImplementation((...args) => {
            // The size of the plan is old after this append, thus the store tries again.
            appendInAnotherProcess(1, { ownAnchor: true });
            writeFileSync(anchorPath(), kept);
            return sign(...args);
        });
        try {
            expect((await store.append(A, next))._unsafeUnwrapErr().type).toBe("retry");
            expect(signature).toHaveBeenCalledTimes(1);
        } finally {
            signature.mockRestore();
        }

        expect([size(), anchorText()]).toEqual([2, kept]);
    });
});
