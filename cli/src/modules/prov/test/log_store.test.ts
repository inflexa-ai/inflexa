import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ProvLogStore } from "@inflexa-ai/harness";
import { foldLog } from "@inflexa-ai/harness/provenance/snapshot";
import { computeCommitment, createKeypairSigner, divideDelta, formatLeafRecord, leafRecordHash, nextLeafRecord, trustedKey } from "@inflexa-ai/prov-kernel";
import { parseEnvelope } from "@inflexa-ai/prov-kernel/dsse";
import { createMemoryLog, type AppendError } from "@inflexa-ai/prov-kernel/memory_log";
import { ed25519Signer, formatCheckpoint, leafHash, signNote, storedHashes, storedHashIndex, treeHash, type HashReader } from "@inflexa-ai/tlog";
import { ok } from "neverthrow";
import { z } from "zod";

import { appendProvLog, deleteAnalysis, insertAnchor } from "../../../db/primary_mutation.ts";
import { getAnalysis, getProvLogSubject, listProvLogHashes, listProvLogLeaves } from "../../../db/primary_query.ts";
import { env } from "../../../lib/env.ts";
import { sha256Of } from "../../../lib/hash.ts";
import { flushLogs } from "../../../lib/log.ts";
import { present } from "../../../lib/present.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../../test_support/db.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { stringContaining } from "../../../test_support/matchers.ts";
import { signedEntry, signedRecord, verifiedLog } from "../../../test_support/prov_log.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { createProvLogStore } from "../log_store.ts";
import { loadOrGenerateKeypair, resetSigningForTests, type ImportedKeypair } from "../signing.ts";

const CHILD = join(import.meta.dir, "../../../test_support/log_child.ts");
const A = "0190a000-0000-7000-8000-00000000000a";
const B = "0190a000-0000-7000-8000-00000000000b";
const MIB = 1024 * 1024;

const newPair = (): Promise<CryptoKeyPair> => crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);

let dir: string;
let conn: Database;
let store: ProvLogStore;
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
    conn = freshAnalyses();
    store = createProvLogStore(loadOrGenerateKeypair);
    keypair = await awaitOk(loadOrGenerateKeypair());
    origin = await awaitOk(store.originOf(A));
});

afterEach(() => {
    resetDb();
    resetSigningForTests(null);
    rmSync(dir, { recursive: true, force: true });
});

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
        const texts = log.lines.map((line) => JSON.parseWith(line, z.object({ msg: z.string() }))?.msg);
        expect(texts.filter((said) => said?.startsWith("The provenance log in"))).toEqual([text, text]);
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
    /** Appends a signed `redact` of the analysis `A`, with the tree after it. */
    async function redactA(): Promise<void> {
        const leafIndex = size();
        const subject = `analysis:${A}`;
        const { head, salt } = present(getProvLogSubject(1, subject)._unsafeUnwrap());
        const { leafIndex: headIndex, ...headRecord } = present(head);
        const headHash = leafRecordHash(formatLeafRecord(headRecord)._unsafeUnwrap());
        const { subjectKey, subjectSeq } = headRecord;
        const predicate = { origin, subjectKey, throughSeq: subjectSeq, throughLeafHash: headHash, reason: "analysis-deleted" };
        const envelope = await signedRecord(keypair, { kind: "redact", predicate });
        const nonce = new Uint8Array(32).fill(7);
        const commitment = computeCommitment(nonce, Buffer.from(envelope))._unsafeUnwrap();
        const record = nextLeafRecord({ subjectSeq, leafIndex: headIndex, leafHash: headHash }, { kind: "redact", subjectKey, commitment });

        const first = storedHashIndex(0, leafIndex);
        const stored: HashReader = (indexes) => listProvLogHashes(1, indexes)._unsafeUnwrap();
        const added = storedHashes(leafIndex, leafHash(Buffer.from(formatLeafRecord(record)._unsafeUnwrap())), stored);
        const root = treeHash(leafIndex + 1, (indexes) => indexes.flatMap((index) => added[index - first] ?? stored([index])));
        const note = await signNote(formatCheckpoint({ origin, size: leafIndex + 1, root, extensions: [] }), [await ed25519Signer(origin, keypair)]);
        const leaves = [{ ...record, leafIndex, event: null, part: null, parts: null, envelope, nonce }];
        const hashes = new Map(added.map((hash, i) => [first + i, hash]));
        expect(appendProvLog({ size: leafIndex, salt, leaves, hashes, note, logId: 1, subject })._unsafeUnwrap()).toBe("appended");
    }

    test("scenarios: A delete before the erase, The erase of one of two analyses", async () => {
        await awaitOk(store.append(A, await entries({ eventId: "a0" }, { eventId: "a1", order: 1 })));
        await awaitOk(store.append(B, [await entry({ analysisId: B, eventId: "b0" })]));
        await awaitOk(store.writeDocument(A, sha256Of("one"), "one"));
        const before = [await eventsOf(A), await eventsOf(B)];

        expect(deleteAnalysis(A)._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        expect([await eventsOf(A), await eventsOf(B)]).toEqual(before);

        await redactA();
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
        await redactA();
        const late = [await entry({ eventId: "a1", order: 1 })];
        const log = captureLog();

        for (let tries = 0; tries < 2; tries++) {
            expect((await store.append(A, late))._unsafeUnwrapErr()).toMatchObject(noAnalysis);
        }
        expect(size()).toBe(2);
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

        await redactA();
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
        deleteAnalysis(A)._unsafeUnwrap();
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
