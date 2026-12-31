import { Database, SQLiteError } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { fstatSync, readdirSync, readFileSync, readSync } from "node:fs";
import { ok } from "neverthrow";

import { env } from "../../lib/env.ts";
import { errnoCode } from "../../lib/fs.ts";
import { sha256Of } from "../../lib/hash.ts";
import { present } from "../../lib/present.ts";
import { freshDb, resetDb } from "../../test_support/db.ts";
import { stringContaining } from "../../test_support/matchers.ts";
import { migrations, runMigrations } from "../primary_migrations.ts";
import {
    appendProvLog,
    DELETE_PROV_LOG_ENTRIES_SQL,
    deleteAnalysis,
    EMPTY_PROV_LOG_SUBJECT_SQL,
    LIST_PROV_LOG_SUBJECT_IDS_SQL,
    type NewProvLogLeaf,
    type ProvLogAppend,
    updateAnalysisProvenance,
    writeProvLogDocument,
} from "../primary_mutation.ts";
import {
    GET_OPEN_PROV_LOG_SQL,
    GET_PROV_LOG_CHECKPOINT_AT_SQL,
    GET_PROV_LOG_CHECKPOINT_SQL,
    GET_PROV_LOG_DOCUMENT_SQL,
    GET_PROV_LOG_SUBJECT_SQL,
    getProvenanceVersion,
    getProvLogCheckpoint,
    getProvLogDocument,
    getProvLogSubject,
    getProvLogCheckpointAt,
    LIST_PROV_LOG_HASHES_SQL,
    LIST_PROV_LOG_LEAVES_SQL,
    LIST_PROV_LOG_PARTS_SQL,
    listProvLogLeaves,
    listProvLogParts,
    type ProvLogCheckpoint,
    type ProvLogPart,
} from "../primary_query.ts";
import { wipeDeletedText, withTransaction } from "../util.ts";

const LOG_TABLES = ["prov_logs", "prov_log_leaves", "prov_log_hashes", "prov_log_checkpoints", "prov_log_subjects", "prov_log_payloads"] as const;
type LogTable = (typeof LOG_TABLES)[number];

type Row = Record<string, string | number | Uint8Array | null>;

const VERSION = migrations.find((m) => m.up.includes("CREATE TABLE prov_logs"))?.version ?? Number.NaN;

const bytes = (fill: number, length = 32): Uint8Array<ArrayBuffer> => new Uint8Array(length).fill(fill);

function migrate(db: Database, version: number): void {
    runMigrations(
        db,
        migrations.filter((m) => m.version <= version),
    )._unsafeUnwrap();
}

let db: Database;

function insert(table: string, row: Row, verb = "INSERT", tail = ""): void {
    const columns = Object.keys(row);
    db.query(`${verb} INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ${tail}`).run(...Object.values(row));
}

/** The indexes of the hashes that the last leaf of a tree of `size` leaves adds: its own, and one for each trailing zero bit of `size`. */
function newHashes(size: number): number[] {
    const from = db.query<{ n: number }, []>("SELECT max(hash_index) + 1 AS n FROM prov_log_hashes").get()?.n ?? 0;
    return Array.from({ length: Math.log2(size & -size) + 1 }, (_, i) => from + i);
}

const noteOf = (origin: string, size: number): string => `${origin}\n${size}\nroot\n\n— ${origin} signature\n`;

/** For each table, the row that comes next in the log of `beforeEach`. The entry is the one of the leaf. */
const NEXT = {
    prov_logs: { id: 2, created_at: 1, origin: "log.example/2" },
    prov_log_leaves: {
        leaf_index: 2,
        kind: "entry",
        subject_key: bytes(1),
        subject_seq: 1,
        prev_leaf_index: 0,
        prev_leaf_hash: bytes(8),
        commitment: bytes(9),
        log_id: 1,
    },
    prov_log_hashes: { hash_index: 3, hash: bytes(3), log_id: 1 },
    prov_log_checkpoints: { tree_size: 3, note: noteOf("log.example/1", 3), log_id: 1 },
    prov_log_subjects: { id: 3, subject: "analysis:c", subject_key: bytes(7), salt: bytes(4), log_id: 1 },
    prov_log_payloads: { id: 3, leaf_index: 2, event: "entry e1", part: 2, parts: 2, nonce: bytes(5), envelope: "{}", log_id: 1, subject_id: 1 },
} satisfies Record<LogTable, Row>;

function insertNext(table: LogTable, change: Row = {}): void {
    insert(table, { ...NEXT[table], ...change });
}

function nextId(table: "prov_log_subjects" | "prov_log_payloads"): number {
    return present(db.query<{ next: number }, []>(`SELECT coalesce(max(id), 0) + 1 AS next FROM ${table}`).get()).next;
}

/**
 * One log with a leaf of `analysis:a` and a leaf of `analysis:b`, each with its entry, and the checkpoint of the size 2. The analysis
 * `c` has no leaf.
 */
function insertTwoLeaves(log_id = 1): void {
    for (const id of ["a", "b", "c"]) insertAnalysis(id);
    const origin = `log.example/${log_id}`;
    insertNext("prov_logs", { id: log_id, origin });
    for (const [at, subject] of ["analysis:a", "analysis:b"].entries()) {
        const subject_id = nextId("prov_log_subjects");
        const subject_key = bytes(at + 1);
        insertNext("prov_log_subjects", { id: subject_id, subject, subject_key, log_id });
        insertNext("prov_log_leaves", { leaf_index: at, subject_key, subject_seq: 0, prev_leaf_index: -1, prev_leaf_hash: bytes(0), log_id });
        insertNext("prov_log_payloads", { id: nextId("prov_log_payloads"), leaf_index: at, part: 1, log_id, subject_id });
    }
    for (const hash_index of [0, 1, 2]) insertNext("prov_log_hashes", { hash_index, log_id });
    insertNext("prov_log_checkpoints", { tree_size: 2, note: noteOf(origin, 2), log_id });
}

/** A database with the rows of {@link insertTwoLeaves}. */
let twoLeaves: Uint8Array;

beforeAll(() => {
    db = new Database(":memory:");
    // As in production, before the migrations: with it off, SQLite of macOS does not change the references to a renamed table.
    db.run("PRAGMA foreign_keys = ON");
    migrate(db, VERSION);
    insertTwoLeaves();
    twoLeaves = db.serialize();
});

beforeEach(() => {
    db = Database.deserialize(twoLeaves);
    db.run("PRAGMA foreign_keys = ON");
});

const rowsOf = (tables: readonly string[]): unknown[] => tables.map((table) => db.query(`SELECT * FROM ${table}`).all());

const tableNames = (): string[] =>
    db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> '_migrations'")
        .all()
        .map(({ name }) => name);

/** The statement fails with exactly `message`, and no row of the log changes. */
function expectRefused(run: () => void, message: string): void {
    const before = rowsOf(LOG_TABLES);
    let refusal: unknown;
    try {
        run();
    } catch (cause) {
        refusal = cause;
    }
    expect(refusal instanceof SQLiteError ? refusal.message : refusal).toBe(message);
    expect(rowsOf(LOG_TABLES)).toEqual(before);
}

test("a full append is accepted, and a new subject and a new log too", () => {
    insertNext("prov_log_leaves");
    insertNext("prov_log_payloads");
    insertNext("prov_log_hashes");
    insertNext("prov_log_checkpoints");
    insertNext("prov_log_subjects");
    insertNext("prov_logs");

    expect(LOG_TABLES.map((table) => db.query(`SELECT count(*) AS n FROM ${table}`).get())).toEqual([2, 3, 4, 2, 3, 3].map((n) => ({ n })));
});

/** The refusal of an update of no value, and the one of a delete of each row. */
const REFUSED_CHANGES: Record<LogTable, { update: string; delete: string }> = {
    prov_logs: { update: "prov_logs never changes a row", delete: "prov_logs never deletes a row" },
    prov_log_leaves: { update: "prov_log_leaves never changes a row", delete: "prov_log_leaves never deletes a row" },
    prov_log_hashes: { update: "prov_log_hashes never changes a row", delete: "prov_log_hashes never deletes a row" },
    prov_log_checkpoints: { update: "prov_log_checkpoints never changes a row", delete: "prov_log_checkpoints never deletes a row" },
    prov_log_subjects: { update: "prov_log_subjects changes a row only when it empties the subject", delete: "prov_log_subjects never deletes a row" },
    prov_log_payloads: {
        update: "prov_log_payloads never changes a row",
        delete: "prov_log_payloads deletes a row only after a redact of its analysis in the open log, and never the redact",
    },
};

describe("scenario: A change of a row", () => {
    test.each(
        LOG_TABLES.flatMap((table) => [
            [table, "UPDATE"],
            [table, "UPDATE OR REPLACE"],
            [table, "UPDATE OR IGNORE"],
        ]),
    )("%s refuses %s", (table, verb) => {
        const column = table === "prov_logs" ? "origin" : "log_id";

        expectRefused(() => db.run(`${verb} ${table} SET ${column} = ${column}`), REFUSED_CHANGES[table].update);
    });

    test.each(LOG_TABLES.map((table): [LogTable] => [table]))("%s refuses DELETE", (table) => {
        db.run("PRAGMA foreign_keys = OFF");

        expectRefused(() => db.run(`DELETE FROM ${table}`), REFUSED_CHANGES[table].delete);
    });

    test("prov_log_payloads refuses a new rowid, which replaces the row that has it", () => {
        expectRefused(() => db.run("UPDATE OR REPLACE prov_log_payloads SET rowid = 1 WHERE rowid = 2"), "prov_log_payloads never changes a row");
    });
});

/** For each unique key of a table: the change that gives the next row the key of an old row, and the refusal. */
const REPLACEMENTS: [table: LogTable, key: string, change: Row, message: string][] = [
    ["prov_logs", "id", { id: 1 }, "prov_logs.id is not the next one"],
    ["prov_logs", "origin", { origin: "log.example/1" }, "prov_logs.origin is in the table already"],
    ["prov_log_leaves", "leaf_index", { leaf_index: 1 }, "prov_log_leaves.leaf_index is not the next one of its log"],
    [
        "prov_log_leaves",
        "subject_seq",
        { subject_seq: 0, prev_leaf_index: -1, prev_leaf_hash: bytes(0) },
        "prov_log_leaves.subject_seq is not the next one of its subject",
    ],
    ["prov_log_hashes", "hash_index", { hash_index: 2 }, "prov_log_hashes.hash_index is not the next one of its log"],
    ["prov_log_checkpoints", "tree_size", { tree_size: 2, note: noteOf("log.example/1", 2) }, "prov_log_checkpoints.tree_size is in the log already"],
    ["prov_log_subjects", "id", { id: 2 }, "prov_log_subjects.id is not the next one"],
    ["prov_log_subjects", "subject", { subject: "analysis:a" }, "prov_log_subjects.subject is in the log already"],
    ["prov_log_subjects", "subject_key", { subject_key: bytes(1) }, "prov_log_subjects.subject_key is in the log already"],
    ["prov_log_payloads", "id", { id: 2 }, "prov_log_payloads.id is not the next one"],
    ["prov_log_payloads", "leaf_index", { leaf_index: 0 }, "prov_log_payloads.leaf_index has an entry already"],
    ["prov_log_payloads", "event and part", { part: 1 }, "prov_log_payloads.part of its event is in the table already"],
];

describe("scenario: A replacement through the second key", () => {
    const statements = [
        ["INSERT OR REPLACE", ""],
        ["INSERT OR IGNORE", ""],
        ["INSERT", "ON CONFLICT DO NOTHING"],
        ["INSERT", "ON CONFLICT DO UPDATE SET log_id = log_id"],
    ] as const;

    test.each(REPLACEMENTS.flatMap((row) => statements.map(([verb, tail]) => [...row, verb, tail] as const)))(
        "%s, the key %s %j: %s, %s %s",
        (table, _key, change, message, verb, tail) => {
            if (table === "prov_log_payloads") insertNext("prov_log_leaves");

            const row = { ...NEXT[table], ...change };

            expectRefused(() => insert(table, row, verb, table === "prov_logs" ? tail.replaceAll("log_id", "origin") : tail), message);
        },
    );

    test("the rows of REPLACEMENTS have each unique key of each table", () => {
        const keys = LOG_TABLES.flatMap((table) => [
            // The key of a rowid table is in no index.
            ...(table === "prov_log_payloads" ? [`${table}: id`] : []),
            ...db
                .query<{ name: string }, []>(`SELECT name FROM pragma_index_list('${table}') WHERE "unique" = 1`)
                .all()
                .map(({ name }) => {
                    const columns = db.query<{ name: string }, []>(`SELECT name FROM pragma_index_info('${name}') ORDER BY seqno`).all();
                    const own = columns.map((column) => column.name).filter((column) => !["log_id", "subject_id"].includes(column));
                    // A key of the leaves of a subject starts with the subject.
                    return `${table}: ${own.filter((column) => own.length === 1 || column !== "subject_key").join(" and ")}`;
                }),
        ]);

        expect(REPLACEMENTS.map(([table, key]) => `${table}: ${key}`).sort()).toEqual(keys.sort());
    });
});

describe("scenario: A hole", () => {
    test.each<[LogTable, Row, string]>([
        ["prov_logs", { id: 3 }, "prov_logs.id is not the next one"],
        ["prov_log_leaves", { leaf_index: 3 }, "prov_log_leaves.leaf_index is not the next one of its log"],
        ["prov_log_leaves", { subject_seq: 2 }, "prov_log_leaves.subject_seq is not the next one of its subject"],
        ["prov_log_hashes", { hash_index: 4 }, "prov_log_hashes.hash_index is not the next one of its log"],
        ["prov_log_subjects", { id: 4 }, "prov_log_subjects.id is not the next one"],
        ["prov_log_payloads", { id: 4 }, "prov_log_payloads.id is not the next one"],
    ])("%s refuses %j", (table, change, message) => {
        expectRefused(() => insertNext(table, change), message);
    });

    test("prov_log_payloads refuses a row with no id, because the trigger does not see the id that SQLite gives", () => {
        insertNext("prov_log_leaves");
        const row = Object.fromEntries(Object.entries(NEXT.prov_log_payloads).filter(([name]) => name !== "id"));

        expectRefused(() => insert("prov_log_payloads", row), "prov_log_payloads.id is not the next one");
    });
});

describe("the chain of a subject", () => {
    test("a leaf names the leaf before it of its own subject", () => {
        expectRefused(
            () => insertNext("prov_log_leaves", { prev_leaf_index: 1 }),
            "prov_log_leaves.prev_leaf_index is not the leaf before it, or that leaf is a redact",
        );
    });

    test("no leaf comes after a redact", () => {
        insertNext("prov_log_leaves", { kind: "redact" });

        expectRefused(
            () => insertNext("prov_log_leaves", { leaf_index: 3, subject_seq: 2, prev_leaf_index: 2 }),
            "prov_log_leaves.prev_leaf_index is not the leaf before it, or that leaf is a redact",
        );
    });

    test.each<[LogTable]>([["prov_log_leaves"], ["prov_log_hashes"], ["prov_log_checkpoints"], ["prov_log_subjects"]])(
        "no row of %s goes into a closed log (scenario: A leaf of an older log)",
        (table) => {
            insertNext("prov_logs");

            for (const verb of ["INSERT", "INSERT OR IGNORE", "INSERT OR REPLACE"])
                expectRefused(() => insert(table, NEXT[table], verb), `${table}.log_id is a closed log`);
        },
    );

    test("a leaf, a subject, and an entry of a kind that this CLI does not know are accepted, also a subject that is not ASCII", () => {
        insertNext("prov_log_subjects", { subject: "witness:é" });
        expect(db.query("SELECT analysis_id FROM prov_log_subjects WHERE id = 3").get()).toEqual({ analysis_id: null });
        insertNext("prov_log_leaves", { kind: "witness", subject_key: bytes(7), subject_seq: 0, prev_leaf_index: -1, prev_leaf_hash: bytes(0) });
        insertNext("prov_log_payloads", { event: "witness e1", part: 1, subject_id: 3 });
        insertNext("prov_log_hashes");
        insertNext("prov_log_checkpoints");

        expect(db.query("SELECT kind FROM prov_log_leaves WHERE leaf_index = 2").get()).toEqual({ kind: "witness" });
        expect(db.query("SELECT subject FROM prov_log_subjects WHERE id = 3").get()).toEqual({ subject: "witness:é" });
        expect(db.query("SELECT event FROM prov_log_payloads WHERE id = 3").get()).toEqual({ event: "witness e1" });
    });
});

describe("a checkpoint closes a complete append (scenario: A checkpoint of an incomplete append)", () => {
    test("it has the size of its log", () => {
        expectRefused(() => insertNext("prov_log_checkpoints"), "prov_log_checkpoints.tree_size is not the size of its log");
    });

    test.each<[string, number[], string]>([
        ["one hash too few", [], "prov_log_checkpoints.tree_size does not have each of its tree hashes, and no more"],
        ["one hash too many", [3, 4], "prov_log_checkpoints.tree_size does not have each of its tree hashes, and no more"],
    ])("it is refused with %s", (_name, indexes, message) => {
        insertNext("prov_log_leaves");
        insertNext("prov_log_payloads");
        for (const hash_index of indexes) insertNext("prov_log_hashes", { hash_index });

        expectRefused(() => insertNext("prov_log_checkpoints"), message);
    });

    test("it is refused with a leaf that has no entry", () => {
        insertNext("prov_log_leaves");
        insertNext("prov_log_hashes");

        expectRefused(() => insertNext("prov_log_checkpoints"), "prov_log_checkpoints.tree_size has a leaf with no entry");
    });

    test.each([
        ["another origin", noteOf("log.example/2", 3)],
        ["another size", noteOf("log.example/1", 33)],
        ["a text before its origin", ` ${noteOf("log.example/1", 3)}`],
    ])("its note is refused with %s", (_name, note) => {
        insertNext("prov_log_leaves");
        insertNext("prov_log_payloads");
        insertNext("prov_log_hashes");

        expectRefused(
            () => insertNext("prov_log_checkpoints", { note }),
            "prov_log_checkpoints.note does not start with the origin of its log and its tree_size",
        );
    });

    test("the count of the hashes is the one of the tree at each size up to 70", () => {
        for (let size = 3; size <= 70; size++) {
            const leaf_index = size - 1;
            insertNext("prov_log_leaves", { leaf_index, subject_seq: leaf_index - 1, prev_leaf_index: size === 3 ? 0 : leaf_index - 1 });
            insertNext("prov_log_payloads", { id: size, leaf_index, event: `entry e${size}`, part: 1 });
            for (const hash_index of newHashes(size)) insertNext("prov_log_hashes", { hash_index });
            insertNext("prov_log_checkpoints", { tree_size: size, note: noteOf("log.example/1", size) });
        }

        expect(db.query("SELECT max(tree_size) AS n FROM prov_log_checkpoints").get()).toEqual({ n: 70 });
    });
});

describe("the entry of a leaf", () => {
    beforeEach(() => {
        insertNext("prov_log_leaves");
    });

    test.each<[string, Row]>([
        ["no leaf at its index", { leaf_index: 3 }],
        ["the subject of another leaf", { subject_id: 2 }],
        ["an unknown subject", { subject_id: 9 }],
        ["another log", { log_id: 2 }],
    ])("is refused with %s", (_name, change) => {
        expectRefused(() => insertNext("prov_log_payloads", change), "prov_log_payloads.subject_id is not the subject of its leaf, or that subject is empty");
    });

    test("is refused with a count of parts that the event does not have", () => {
        expectRefused(() => insertNext("prov_log_payloads", { parts: 3 }), "prov_log_payloads.parts is not the one of its event");
    });

    test("has no event for a kind with no eventId, also two times for one subject", () => {
        insertNext("prov_log_leaves", { leaf_index: 3, kind: "operator", subject_seq: 2, prev_leaf_index: 2 });
        const noEvent = { event: null, part: null, parts: null };
        insertNext("prov_log_payloads", noEvent);
        insertNext("prov_log_payloads", { ...noEvent, id: 4, leaf_index: 3 });

        expect(db.query("SELECT leaf_index, event FROM prov_log_payloads WHERE id > 2").all()).toEqual([
            { leaf_index: 2, event: null },
            { leaf_index: 3, event: null },
        ]);
    });
});

const DELETE_REFUSED = REFUSED_CHANGES.prov_log_payloads.delete;
const EMPTY_REFUSED = "prov_log_subjects empties a subject only after a redact in the open log and the delete of each other entry";

describe("the erase of a subject", () => {
    const NOT_EMPTY = "prov_log_checkpoints.tree_size has a redact whose subject is not empty";
    const noEvent = { event: null, part: null, parts: null };
    const empty = (id: number): void => void db.run(EMPTY_PROV_LOG_SUBJECT_SQL, [id]);
    const deleteEntry = (leafIndex: number): void => void db.run("DELETE FROM prov_log_payloads WHERE leaf_index = ?", [leafIndex]);

    /** The leaf 2 is the `redact` of `analysis:a`, with its entry and the tree hash. */
    function insertRedact(): void {
        insertNext("prov_log_leaves", { kind: "redact" });
        insertNext("prov_log_payloads", noEvent);
        insertNext("prov_log_hashes");
    }

    /** A complete erase of `analysis:a`. */
    function erase(): void {
        insertRedact();
        deleteEntry(0);
        empty(1);
        insertNext("prov_log_checkpoints");
    }

    test("it takes the other entries, the text, and the salt, and no other row changes", () => {
        const others = [
            "prov_logs",
            "prov_log_leaves WHERE leaf_index < 2",
            "prov_log_hashes WHERE hash_index < 3",
            "prov_log_checkpoints WHERE tree_size = 2",
            "prov_log_subjects WHERE id <> 1",
            "prov_log_payloads WHERE subject_id <> 1",
        ];
        const before = rowsOf(others);

        erase();

        expect(rowsOf(others)).toEqual(before);
        expect(db.query("SELECT * FROM prov_log_subjects WHERE id = 1").get()).toEqual({
            id: 1,
            subject: null,
            subject_key: bytes(1),
            salt: null,
            log_id: 1,
            analysis_id: null,
        });
        expect(db.query("SELECT id, leaf_index FROM prov_log_payloads WHERE subject_id = 1").all()).toEqual([{ id: 3, leaf_index: 2 }]);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        db.run("DELETE FROM analyses WHERE id = 'a'");
    });

    test("an entry stays while the newest leaf of its subject is no redact (scenario: A removal with no redact)", () => {
        insertNext("prov_log_leaves");
        insertNext("prov_log_payloads");

        for (const leafIndex of [0, 2]) expectRefused(() => deleteEntry(leafIndex), DELETE_REFUSED);
    });

    test("an entry stays after the redact of another subject", () => {
        insertRedact();

        expectRefused(() => deleteEntry(1), DELETE_REFUSED);
    });

    test("the entry of the redact stays, before and after the end of the erase", () => {
        insertRedact();
        expectRefused(() => deleteEntry(2), DELETE_REFUSED);
        deleteEntry(0);
        empty(1);
        insertNext("prov_log_checkpoints");

        expectRefused(() => deleteEntry(2), DELETE_REFUSED);
    });

    test("a statement that also deletes a forbidden row deletes nothing", () => {
        insertRedact();

        expectRefused(() => db.run("DELETE FROM prov_log_payloads WHERE leaf_index IN (0, 1)"), DELETE_REFUSED);
    });

    test("a subject stays full with no redact, with another entry left, and with no leaf (scenario: A removal with no redact)", () => {
        expectRefused(() => empty(1), EMPTY_REFUSED);
        insertRedact();
        expectRefused(() => empty(1), EMPTY_REFUSED);

        insertNext("prov_log_subjects");
        expectRefused(() => empty(3), EMPTY_REFUSED);
    });

    test.each([
        ["another text", "subject = 'analysis:c'"],
        ["another salt", "salt = zeroblob(32)"],
        ["another id", "subject = NULL, salt = NULL, id = 9"],
        ["another key", "subject = NULL, salt = NULL, subject_key = zeroblob(32)"],
    ])("the update of a subject after a redact is refused with %s", (_name, change) => {
        insertRedact();
        deleteEntry(0);

        for (const verb of ["UPDATE", "UPDATE OR REPLACE", "UPDATE OR IGNORE"])
            expectRefused(() => db.run(`${verb} prov_log_subjects SET ${change} WHERE id = 1`), REFUSED_CHANGES.prov_log_subjects.update);
    });

    test("a subject loses its text and its salt together, and only one time", () => {
        insertRedact();
        deleteEntry(0);
        expectRefused(() => db.run("UPDATE prov_log_subjects SET subject = NULL WHERE id = 1"), "CHECK constraint failed: (subject IS NULL) = (salt IS NULL)");
        empty(1);

        expectRefused(() => empty(1), EMPTY_REFUSED);
        expectRefused(
            () => db.run("UPDATE prov_log_subjects SET subject = 'analysis:a', salt = zeroblob(32) WHERE id = 1"),
            REFUSED_CHANGES.prov_log_subjects.update,
        );
    });

    test("no checkpoint closes a redact before the end of its erase (scenario: An erase that is not complete)", () => {
        insertRedact();
        expectRefused(() => insertNext("prov_log_checkpoints"), NOT_EMPTY);
        deleteEntry(0);
        expectRefused(() => insertNext("prov_log_checkpoints"), NOT_EMPTY);
        empty(1);

        insertNext("prov_log_checkpoints");
    });

    test("no entry comes back to a leaf of an erased subject", () => {
        erase();

        expectRefused(
            () => insertNext("prov_log_payloads", { id: 4, leaf_index: 0, part: 1 }),
            "prov_log_payloads.subject_id is not the subject of its leaf, or that subject is empty",
        );
    });

    test("a new subject has a text", () => {
        expectRefused(() => insertNext("prov_log_subjects", { subject: null, salt: null }), "prov_log_subjects.subject is empty in a new row");
    });

    test("no id of an erased row comes again", () => {
        insertNext("prov_log_leaves", { kind: "redact", subject_key: bytes(2), prev_leaf_index: 1 });
        insertNext("prov_log_payloads", { ...noEvent, subject_id: 2 });
        insertNext("prov_log_hashes");
        deleteEntry(1);
        empty(2);
        insertNext("prov_log_checkpoints");

        expectRefused(() => insert("prov_log_subjects", { ...NEXT.prov_log_subjects, id: 2 }, "INSERT OR REPLACE"), "prov_log_subjects.id is not the next one");
        insertNext("prov_log_subjects");
        insertNext("prov_log_leaves", { leaf_index: 3 });
        expectRefused(() => insertNext("prov_log_payloads", { id: 2, leaf_index: 3 }), "prov_log_payloads.id is not the next one");
        insertNext("prov_log_payloads", { id: 4, leaf_index: 3 });
    });

    describe("in a closed log", () => {
        /**
         * The log 2 is open. It has the subject 3, the analysis `id` with the key `bytes(12)`, and its two leaves: a `gap`, and one of
         * the kind `kind`. The index of the second one is also the index of the leaf of `analysis:b` in the log 1.
         */
        function openNextLog(id: string, kind: string): void {
            insertNext("prov_logs");
            insertNext("prov_log_subjects", { subject: `analysis:${id}`, subject_key: bytes(12), log_id: 2 });
            const leaf = { subject_key: bytes(12), log_id: 2 };
            insertNext("prov_log_leaves", { ...leaf, leaf_index: 0, kind: "gap", subject_seq: 0, prev_leaf_index: -1, prev_leaf_hash: bytes(0) });
            insertNext("prov_log_leaves", { ...leaf, leaf_index: 1, kind });
            for (const leaf_index of [0, 1])
                insertNext("prov_log_payloads", { ...noEvent, id: nextId("prov_log_payloads"), leaf_index, log_id: 2, subject_id: 3 });
        }
        const deleteOf = (logId: number, leafIndex: number): void =>
            void db.run("DELETE FROM prov_log_payloads WHERE log_id = ? AND leaf_index = ?", [logId, leafIndex]);

        test("an entry and a subject go away after the redact of the same analysis in the open log", () => {
            openNextLog("b", "redact");

            deleteOf(1, 1);
            empty(2);

            expect(db.query("SELECT id, subject, salt FROM prov_log_subjects WHERE log_id = 1").all()).toEqual([
                { id: 1, subject: "analysis:a", salt: bytes(4) },
                { id: 2, subject: null, salt: null },
            ]);
            expect(db.query("SELECT leaf_index FROM prov_log_payloads WHERE log_id = 1").all()).toEqual([{ leaf_index: 0 }]);
        });

        test.each([
            ["the newest leaf of the analysis there is no redact", "b", "entry"],
            ["the redact there is one of another analysis", "c", "redact"],
        ])("an entry and a subject stay while %s", (_name, id, kind) => {
            openNextLog(id, kind);

            expectRefused(() => deleteOf(1, 1), DELETE_REFUSED);
            expectRefused(() => empty(2), EMPTY_REFUSED);
        });

        test("an entry and a subject stay when only the closed log has the redact", () => {
            insertRedact();
            insertNext("prov_logs");

            expectRefused(() => deleteEntry(0), DELETE_REFUSED);
            expectRefused(() => empty(1), EMPTY_REFUSED);
        });

        test("a subject stays full with an entry left, also when the entry has the index of the redact", () => {
            openNextLog("b", "redact");

            expectRefused(() => empty(2), EMPTY_REFUSED);
        });

        test("the entry of the redact in the open log stays", () => {
            openNextLog("b", "redact");

            expectRefused(() => deleteOf(2, 1), DELETE_REFUSED);
        });

        test("the subject of the open log goes last, because the closed log needs its text", () => {
            openNextLog("b", "redact");
            deleteOf(2, 0);

            expectRefused(() => empty(3), "prov_log_subjects empties a subject in the open log last");
            deleteOf(1, 1);
            expectRefused(() => empty(3), "prov_log_subjects empties a subject in the open log last");
            empty(2);

            empty(3);
        });

        test("a subject goes to no other log", () => {
            openNextLog("a", "redact");
            deleteOf(1, 0);

            expectRefused(
                () => db.run("UPDATE prov_log_subjects SET subject = NULL, salt = NULL, log_id = 2 WHERE id = 1"),
                REFUSED_CHANGES.prov_log_subjects.update,
            );
        });

        test("the entry of an old redact stays, before and after an erase of the same analysis in the open log", () => {
            erase();
            openNextLog("a", "redact");
            expectRefused(() => deleteOf(1, 2), DELETE_REFUSED);
            deleteOf(2, 0);
            empty(3);

            expectRefused(() => deleteOf(1, 2), DELETE_REFUSED);
        });
    });
});

describe("a wrong value", () => {
    type Column = { name: string; type: string; notnull: number };
    const NULLABLE = ["prov_log_subjects.subject", "prov_log_subjects.salt", "prov_log_payloads.event", "prov_log_payloads.part", "prov_log_payloads.parts"];

    /** Each column of the tables of the migration, from the schema itself, thus a new column gets the same tests. */
    const columns = ((): { table: string; name: string; type: string }[] => {
        const schema = new Database(":memory:");
        migrate(schema, VERSION);
        return [...LOG_TABLES, "prov_log_documents"].flatMap((table) =>
            schema
                .query<Column, []>(`SELECT name, type, "notnull" FROM pragma_table_info('${table}')`)
                .all()
                .map(({ name, type }) => ({ table, name, type })),
        );
    })();
    const nextRows: Record<string, Row> = { ...NEXT, prov_log_documents: { sha256: "a".repeat(64), document: "{}", analysis_id: "a1" } };
    const cases = columns.flatMap(({ table, name, type }) => {
        const wrong: [string, string | number | Uint8Array][] =
            type === "INTEGER"
                ? [
                      ["TEXT", "x"],
                      ["REAL", 1.5],
                      ["BLOB", bytes(1)],
                  ]
                : type === "BLOB"
                  ? [
                        ["TEXT", "a".repeat(32)],
                        ["INT", 7],
                    ]
                  : [["BLOB", bytes(1)]];
        return wrong.map(([kind, value]) => [table, name, kind, value, type] as const);
    });

    test.each(cases)("%s.%s refuses a %s", (table, name, kind, value, type) => {
        // The `INTEGER PRIMARY KEY` of a rowid table is the rowid, and it has a message of its own.
        const isRowid = table === "prov_log_payloads" && name === "id";
        const refusal = isRowid ? "datatype mismatch" : `cannot store ${kind} value in ${type} column ${table}.${name}`;

        for (const verb of ["INSERT", "INSERT OR IGNORE", "INSERT OR REPLACE"])
            expectRefused(() => insert(table, { ...nextRows[table], [name]: value }, verb), refusal);
    });

    // The `CHECK`s and `NOT NULL` hold alone, because a later migration can replace a trigger.
    test.each(columns.filter(({ table, name }) => !NULLABLE.includes(`${table}.${name}`)).map(({ table, name }) => [table, name]))(
        "%s.%s refuses a NULL, also with no trigger",
        (table, name) => {
            const run = (): void => insert(table, { ...nextRows[table], [name]: null }, "INSERT OR REPLACE");
            expect(run).toThrow(table);
            db.run(`DROP TRIGGER IF EXISTS trg_${table}_insert`);

            // SQLite gives a NULL `INTEGER PRIMARY KEY` of a rowid table the next id.
            if (table === "prov_log_payloads" && name === "id") return;
            expectRefused(run, `NOT NULL constraint failed: ${table}.${name}`);
        },
    );

    test.each<[string, Row, string]>([
        ["prov_logs", { id: 0 }, "id > 0"],
        ["prov_logs", { created_at: -1 }, "created_at >= 0"],
        ["prov_logs", { origin: "" }, "length(origin) BETWEEN 1 AND 255 AND origin NOT GLOB '*[^!-*,-~]*'"],
        ["prov_logs", { origin: "a".repeat(256) }, "length(origin) BETWEEN 1 AND 255 AND origin NOT GLOB '*[^!-*,-~]*'"],
        ["prov_logs", { origin: "a b" }, "length(origin) BETWEEN 1 AND 255 AND origin NOT GLOB '*[^!-*,-~]*'"],
        ["prov_logs", { origin: "a+b" }, "length(origin) BETWEEN 1 AND 255 AND origin NOT GLOB '*[^!-*,-~]*'"],
        ["prov_logs", { origin: "a\nb" }, "length(origin) BETWEEN 1 AND 255 AND origin NOT GLOB '*[^!-*,-~]*'"],
        ["prov_logs", { origin: "a\0b c" }, "length(origin) = length(CAST(origin AS BLOB))"],
        ["prov_log_leaves", { leaf_index: -1, prev_leaf_index: -2 }, "leaf_index >= 0"],
        ["prov_log_leaves", { kind: "" }, "kind <> ''"],
        ["prov_log_leaves", { subject_key: bytes(1, 31) }, "length(subject_key) = 32"],
        ["prov_log_leaves", { subject_seq: -1 }, "subject_seq >= 0"],
        ["prov_log_leaves", { prev_leaf_index: -2 }, "prev_leaf_index >= -1"],
        ["prov_log_leaves", { prev_leaf_hash: bytes(1, 33) }, "length(prev_leaf_hash) = 32"],
        ["prov_log_leaves", { commitment: bytes(1, 31) }, "length(commitment) = 32"],
        ["prov_log_leaves", { prev_leaf_index: 2 }, "prev_leaf_index < leaf_index"],
        ["prov_log_leaves", { prev_leaf_index: -1 }, "(subject_seq = 0) = (prev_leaf_index = -1)"],
        ["prov_log_leaves", { subject_seq: 2 }, "subject_seq <= prev_leaf_index + 1"],
        ["prov_log_leaves", { prev_leaf_hash: bytes(0) }, "(subject_seq = 0) = (prev_leaf_hash = zeroblob(32))"],
        ["prov_log_hashes", { hash_index: -1 }, "hash_index >= 0"],
        ["prov_log_hashes", { hash: bytes(1, 33) }, "length(hash) = 32"],
        ["prov_log_checkpoints", { tree_size: 0 }, "tree_size > 0"],
        ["prov_log_checkpoints", { note: "" }, "note <> ''"],
        ["prov_log_subjects", { id: 0 }, "id > 0"],
        ["prov_log_subjects", { subject: "" }, "subject <> ''"],
        ["prov_log_subjects", { subject: "analysis:a\0z" }, "instr(subject, char(0)) = 0"],
        ["prov_log_subjects", { subject_key: bytes(7, 33) }, "length(subject_key) = 32"],
        ["prov_log_subjects", { salt: bytes(1, 31) }, "length(salt) = 32"],
        ["prov_log_subjects", { subject: null }, "(subject IS NULL) = (salt IS NULL)"],
        ["prov_log_subjects", { salt: null }, "(subject IS NULL) = (salt IS NULL)"],
        ["prov_log_payloads", { id: 0 }, "id > 0"],
        ["prov_log_payloads", { leaf_index: -1 }, "leaf_index >= 0"],
        ["prov_log_payloads", { event: "" }, "event <> ''"],
        ["prov_log_payloads", { part: 0 }, "part > 0"],
        ["prov_log_payloads", { nonce: bytes(1, 31) }, "length(nonce) = 32"],
        ["prov_log_payloads", { envelope: "" }, "envelope <> ''"],
        ["prov_log_payloads", { event: null }, "(event IS NULL) = (part IS NULL) AND (event IS NULL) = (parts IS NULL)"],
        ["prov_log_payloads", { parts: null }, "(event IS NULL) = (part IS NULL) AND (event IS NULL) = (parts IS NULL)"],
        ["prov_log_payloads", { part: 3 }, "part <= parts"],
        ["prov_log_documents", { sha256: "A".repeat(64) }, "length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'"],
        ["prov_log_documents", { sha256: `${"a".repeat(64)}\0a` }, "length(sha256) = length(CAST(sha256 AS BLOB))"],
        ["prov_log_documents", { document: "" }, "document <> ''"],
    ])("%s refuses %j with no trigger", (table, change, check) => {
        db.run(`DROP TRIGGER IF EXISTS trg_${table}_insert`);

        expectRefused(() => insert(table, { ...nextRows[table], ...change }), `CHECK constraint failed: ${check}`);
    });
});

describe("the relations of the log", () => {
    test.each<[LogTable, Row]>([
        ["prov_log_leaves", { leaf_index: 0, subject_seq: 0, prev_leaf_index: -1, prev_leaf_hash: bytes(0) }],
        ["prov_log_hashes", { hash_index: 0 }],
        ["prov_log_subjects", {}],
    ])("%s refuses a log that does not exist", (table, change) => {
        expectRefused(() => insertNext(table, { ...change, log_id: 9 }), "FOREIGN KEY constraint failed");
    });

    test("the delete of an analysis takes its document, and leaves the log as it was (scenario: A deleted analysis)", () => {
        insertAnalysis("a1");
        insertDocument("a1");
        const before = rowsOf(LOG_TABLES);
        db.run("DELETE FROM analyses WHERE id = 'a1'");

        expect(rowsOf(["prov_log_documents"])).toEqual([[]]);
        expect(rowsOf(LOG_TABLES)).toEqual(before);
        expectRefused(() => insertDocument("a1"), "FOREIGN KEY constraint failed");
    });

    test("an analysis with a subject in the log keeps its row, and an analysis with no row gets no subject (scenario: A delete before the erase)", () => {
        expectRefused(() => db.run("DELETE FROM analyses WHERE id = 'a'"), "FOREIGN KEY constraint failed");
        expect(db.query("SELECT id FROM analyses WHERE id = 'a'").all()).toHaveLength(1);

        db.run("DELETE FROM analyses WHERE id = 'c'");
        for (const subject of ["analysis:c", "analysis:"]) expectRefused(() => insertNext("prov_log_subjects", { subject }), "FOREIGN KEY constraint failed");
    });

    test("a later migration can rebuild prov_logs in its transaction, if the new table never has another name", () => {
        const before = rowsOf(LOG_TABLES);
        const schema = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE tbl_name = 'prov_logs' AND sql <> '' ORDER BY type").all();
        db.transaction(() => {
            db.run("PRAGMA defer_foreign_keys = ON");
            db.run("CREATE TABLE aside AS SELECT * FROM prov_logs");
            db.run("DROP TABLE prov_logs");
            for (const { sql } of schema) db.run(sql);
            db.run("INSERT INTO prov_logs SELECT * FROM aside");
        })();

        expect(rowsOf(LOG_TABLES)).toEqual(before);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    });

    test("a document changes", () => {
        insertAnalysis("a1");
        insertDocument("a1");
        insert("prov_log_documents", { sha256: "b".repeat(64), document: "[]", analysis_id: "a1" }, "INSERT OR REPLACE");

        expect(rowsOf(["prov_log_documents"])).toEqual([[{ sha256: "b".repeat(64), document: "[]", analysis_id: "a1" }]]);
    });
});

function insertAnalysis(id: string): void {
    db.run("INSERT OR IGNORE INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('n1', 1, 1, '/a', 1, 1)");
    db.run("INSERT OR IGNORE INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
    db.query("INSERT OR IGNORE INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES (?1, 1, 2, ?1, ?1, 'n1', 'p1')").run(id);
}

function insertDocument(analysis_id: string): void {
    insert("prov_log_documents", { sha256: "a".repeat(64), document: "{}", analysis_id });
}

test("the migration changes no other table of a database at the version before it", () => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    migrate(db, VERSION - 1);
    insertAnalysis("a1");
    db.run("UPDATE analyses SET provenance = '{}', provenance_chain_hash = 'c'");
    db.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local', 'p1')");
    db.run("INSERT INTO source_states (staged_bytes, source_id) VALUES (1, 's1')");
    db.run("INSERT INTO evidence_pins (id, created_at, kind, evidence_id, analysis_id) VALUES ('e1', 1, 'file', 'f', 'a1')");
    const schema = (): { name: string }[] => db.query<{ name: string }, []>("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all();
    const before = schema();
    const tables = tableNames();
    const rows = rowsOf(tables);

    migrate(db, VERSION);

    expect(schema().filter(({ name }) => !name.includes("prov_log"))).toEqual(before);
    expect(rowsOf(tables)).toEqual(rows);
    expect(rowsOf([...LOG_TABLES, "prov_log_documents"])).toEqual(Array.from({ length: LOG_TABLES.length + 1 }, () => []));
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("SELECT MAX(version) AS v FROM _migrations").all()).toEqual([{ v: 21 }]);
});

/** The text of each open file with no name. SQLite removes the name of a temporary file when it opens the file. */
function textOfUnnamedFiles(): string {
    return readdirSync("/dev/fd")
        .map((name) => {
            try {
                const file = fstatSync(Number(name));
                if (!file.isFile() || file.nlink > 0) return "";
                const text = Buffer.alloc(file.size);
                readSync(Number(name), text, 0, file.size, 0);
                return text.toString("latin1");
            } catch (cause) {
                // The list also has its own descriptor, which is closed.
                if (errnoCode(cause) !== "EBADF") throw cause;
                return "";
            }
        })
        .join("");
}

describe("the functions of the log", () => {
    beforeEach(() => {
        db = freshDb();
        insertTwoLeaves();
    });
    afterEach(resetDb);

    const hex = (fill: number): string => Buffer.from(bytes(fill)).toString("hex");
    type RedactLeaf = Extract<NewProvLogLeaf, { kind: "redact" }>;
    type LeafChange = Partial<Omit<NewProvLogLeaf, "kind">> &
        (Pick<RedactLeaf, "kind" | "expected"> | { readonly kind?: Exclude<NewProvLogLeaf["kind"], "redact"> });
    /** The second leaf of `analysis:a`. */
    const leafAt = (leafIndex: number, change: LeafChange = {}): NewProvLogLeaf => {
        const leaf = {
            leafIndex,
            subjectKey: hex(1),
            subjectSeq: 1,
            prevLeafIndex: 0,
            prevLeafHash: hex(8),
            commitment: hex(9),
            event: "entry e2",
            part: 1,
            parts: 1,
            envelope: "{}",
            nonce: bytes(5),
        };
        return change.kind === "redact" ? { ...leaf, ...change } : { ...leaf, kind: "entry", ...change };
    };
    const NO_EVENT = { event: null, part: null, parts: null } as const;
    const REDACT = { ...NO_EVENT, kind: "redact", expected: "any" } as const;
    const appendAt = (
        size: number,
        leaves = [leafAt(size)],
        hashes = [3],
        change: Partial<ProvLogAppend> = {},
        opts?: { isTrial: boolean },
    ): ReturnType<typeof appendProvLog> =>
        appendProvLog(
            {
                size,
                salt: bytes(4),
                leaves,
                hashes: new Map(hashes.map((index) => [index, bytes(3)])),
                note: noteOf("log.example/1", size + leaves.length),
                logId: 1,
                subject: "analysis:a",
                ...change,
            },
            opts,
        );

    test("the size of a log is the one of its newest checkpoint, and a log with no checkpoint gives null", () => {
        expect(getProvLogCheckpoint(1)._unsafeUnwrap()).toEqual({ treeSize: 2, note: noteOf("log.example/1", 2) });
        expect(appendAt(2)._unsafeUnwrap()).toBe("appended");
        expect(getProvLogCheckpoint(1)._unsafeUnwrap()).toEqual({ treeSize: 3, note: noteOf("log.example/1", 3) });
        expect(getProvLogCheckpoint(2)._unsafeUnwrap()).toBeNull();
    });

    test("a checkpoint is found only at its exact size in its own log", () => {
        for (const leaf_index of [2, 3]) {
            insertNext("prov_log_leaves", { leaf_index, subject_seq: leaf_index - 1, prev_leaf_index: leaf_index === 2 ? 0 : 2 });
            insertNext("prov_log_payloads", { id: leaf_index + 1, leaf_index, event: `entry e${leaf_index}`, part: 1 });
        }
        for (const hash_index of [3, 4, 5, 6]) insertNext("prov_log_hashes", { hash_index });
        insertNext("prov_log_checkpoints", { tree_size: 4, note: noteOf("log.example/1", 4) });
        insertTwoLeaves(2);

        const at = (logId: number, treeSize: number): ProvLogCheckpoint | null => getProvLogCheckpointAt(logId, treeSize)._unsafeUnwrap();
        expect([1, 2, 3, 4, 5].map((size) => at(1, size))).toEqual([
            null,
            { treeSize: 2, note: noteOf("log.example/1", 2) },
            null,
            { treeSize: 4, note: noteOf("log.example/1", 4) },
            null,
        ]);
        expect([2, 4].map((size) => at(2, size))).toEqual([{ treeSize: 2, note: noteOf("log.example/2", 2) }, null]);
    });

    test.each([0, 1, 3])("an append after the size %d writes nothing in a log of the size 2", (size) => {
        const before = rowsOf(LOG_TABLES);

        expect(appendAt(size)._unsafeUnwrap()).toBe("moved");
        expect(rowsOf(LOG_TABLES)).toEqual(before);
    });

    test("an append to a database with no WAL writes nothing, and the same append is accepted when the WAL is back", () => {
        db.run("PRAGMA journal_mode = DELETE");
        const before = rowsOf(LOG_TABLES);

        expect(appendAt(2)._unsafeUnwrapErr()).toMatchObject({
            type: "mutation_failed",
            op: "appendProvLog",
            cause: { message: stringContaining("has the journal mode delete and no WAL") },
        });
        expect(rowsOf(LOG_TABLES)).toEqual(before);

        db.run("PRAGMA journal_mode = WAL");
        expect(appendAt(2)._unsafeUnwrap()).toBe("appended");
    });

    test("no append comes after a leaf that no checkpoint has", () => {
        insertNext("prov_log_leaves");
        const before = rowsOf(LOG_TABLES);

        expect(appendAt(2)._unsafeUnwrapErr()).toMatchObject({ cause: { message: "prov_log_leaves.leaf_index is not the next one of its log" } });
        expect(rowsOf(LOG_TABLES)).toEqual(before);
    });

    const rowsOfAll = (): unknown[] => rowsOf(tableNames());
    const deletedIds = (): { id: string }[] => db.query<{ id: string }, []>("SELECT id FROM deleted_analyses ORDER BY created_at").all();
    const FOREIGN_KEY = { type: "constraint_violation", constraint: "foreign_key" };
    const FIRST_REDACT = "prov_log_leaves.kind is a redact in the first leaf of its subject";
    const NOT_ALONE = "a write to the provenance log cannot be in another transaction";

    test("no table keeps the row of an analysis after its erase: only the subjects of the log refuse its delete", () => {
        const keepers = db.query(
            `SELECT m.name, f.on_delete FROM sqlite_schema m, pragma_foreign_key_list(m.name) f
             WHERE m.type = 'table' AND f."table" = 'analyses' AND f.on_delete NOT IN ('CASCADE', 'SET NULL')`,
        );

        expect(keepers.all()).toEqual([{ name: "prov_log_subjects", on_delete: "NO ACTION" }]);
    });

    test("the append of a redact erases its analysis with its row and its document (scenario: The erase of one of two analyses)", () => {
        for (const id of ["a", "b"]) insertDocument(id);
        const other = getProvLogSubject(1, "analysis:b")._unsafeUnwrap();
        const others = ["analyses WHERE id <> 'a'", "prov_log_documents WHERE analysis_id <> 'a'"];
        const before = rowsOf(others);
        expect(deleteAnalysis("a", "any")._unsafeUnwrapErr()).toMatchObject(FOREIGN_KEY);

        expect(appendAt(2, [leafAt(2, REDACT)])._unsafeUnwrap()).toBe("appended");

        expect(db.query("SELECT leaf_index, subject_id FROM prov_log_payloads ORDER BY id").all()).toEqual([
            { leaf_index: 1, subject_id: 2 },
            { leaf_index: 2, subject_id: 1 },
        ]);
        expect(getProvLogSubject(1, "analysis:a")._unsafeUnwrap()).toBeNull();
        expect(listProvLogLeaves(1, "analysis:a", -1, 1)._unsafeUnwrap()).toEqual({ leaves: [], headSeq: -1 });
        expect(getProvLogSubject(1, "analysis:b")._unsafeUnwrap()).toEqual(other);
        expect(rowsOf(["analyses WHERE id = 'a'", "prov_log_documents WHERE analysis_id = 'a'"])).toEqual([[], []]);
        expect(rowsOf(others)).toEqual(before);
        expect(deletedIds()).toEqual([{ id: "before-this-table" }, { id: "a" }]);
    });

    test.each([
        ["no document", null],
        ["a document", "chain-1"],
    ])("a redact that knows %s writes nothing after a newer document, and its trial has the same answer", (_name, chainHash) => {
        insertDocument("a");
        if (chainHash !== null) updateAnalysisProvenance("a", "old", chainHash, "s")._unsafeUnwrap();
        const known = present(getProvenanceVersion("a")._unsafeUnwrap());
        updateAnalysisProvenance("a", "newer", "chain-2", "s")._unsafeUnwrap();
        const before = rowsOfAll();

        for (const isTrial of [true, false]) {
            // Also after another append: a new plan cannot change the answer.
            for (const size of [2, 1])
                expect(appendAt(size, [leafAt(size, { ...REDACT, expected: known })], [3], {}, { isTrial })._unsafeUnwrap()).toBe("changed");
            expect(rowsOfAll()).toEqual(before);
        }

        const newest = present(getProvenanceVersion("a")._unsafeUnwrap());
        expect(appendAt(2, [leafAt(2, { ...REDACT, expected: newest })])._unsafeUnwrap()).toBe("appended");
        expect(rowsOf(["analyses WHERE id = 'a'"])).toEqual([[]]);
    });

    test("a redact that takes any document erases an analysis that has one", () => {
        updateAnalysisProvenance("a", "old", "chain-1", "s")._unsafeUnwrap();

        expect(appendAt(2, [leafAt(2, REDACT)])._unsafeUnwrap()).toBe("appended");
        expect(rowsOf(["analyses WHERE id = 'a'"])).toEqual([[]]);
    });

    test("a redact erases an old analysis that has a document and no chain hash", () => {
        db.run("UPDATE analyses SET provenance = 'old' WHERE id = 'a'");
        const known = present(getProvenanceVersion("a")._unsafeUnwrap());

        expect(known).toEqual({ isStored: true, chainHash: null });
        expect(appendAt(2, [leafAt(2, { ...REDACT, expected: known })])._unsafeUnwrap()).toBe("appended");
        expect(rowsOf(["analyses WHERE id = 'a'"])).toEqual([[]]);
    });

    test("a fault after the erase takes the erase, the delete of the row, and the row of deleted_analyses back", () => {
        insertDocument("a");
        const before = rowsOfAll();
        db.run(`CREATE TRIGGER fault BEFORE INSERT ON prov_log_checkpoints WHEN NOT EXISTS (SELECT 1 FROM analyses WHERE id = 'a')
                BEGIN SELECT RAISE(ABORT, 'a fault after the delete'); END`);

        expect(appendAt(2, [leafAt(2, REDACT)])._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", cause: { message: "a fault after the delete" } });
        expect(rowsOfAll()).toEqual(before);

        db.run("DROP TRIGGER fault");
        expect(appendAt(2, [leafAt(2, REDACT)])._unsafeUnwrap()).toBe("appended");
    });

    test("an entry and a document after the erase write nothing (scenario: A late entry)", () => {
        expect(appendAt(2, [leafAt(2, REDACT)])._unsafeUnwrap()).toBe("appended");
        const before = rowsOfAll();

        const first = leafAt(3, { subjectKey: hex(6), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });
        expect(appendAt(3, [first], [4, 5, 6])._unsafeUnwrap()).toBe("no-analysis");
        expect(writeProvLogDocument("a", "a".repeat(64), "{}")._unsafeUnwrap()).toBe("no-analysis");
        expect(rowsOfAll()).toEqual(before);
    });

    test("the document of an analysis is the newest one that was written, and only its digest and a limit of its bytes give it", () => {
        const [first, newest] = ['{"name":"a"}', '{"name":"µ-𝛽-試験"}'];
        for (const document of [first, newest]) {
            expect(writeProvLogDocument("a", sha256Of(document), document)._unsafeUnwrap()).toBe("written");
            expect(getProvLogDocument("a", sha256Of(document), Buffer.byteLength(document))._unsafeUnwrap()).toBe(document);
        }

        expect(getProvLogDocument("a", sha256Of(newest), Buffer.byteLength(newest) - 1)._unsafeUnwrap()).toBeNull();
        expect(getProvLogDocument("a", sha256Of(first), 1024)._unsafeUnwrap()).toBeNull();
        expect(getProvLogDocument("b", sha256Of(newest), 1024)._unsafeUnwrap()).toBeNull();
    });

    describe("an analysis whose row is gone, and not its subject and its document", () => {
        beforeEach(() => {
            for (const id of ["a", "b"]) insertDocument(id);
            db.run("PRAGMA foreign_keys = OFF");
            db.run("DELETE FROM analyses WHERE id = 'a'");
            db.run("PRAGMA foreign_keys = ON");
        });

        test.each(["any", { chainHash: "chain-1" }] as const)("the append of a redact that knows %j erases it with its document", (expected) => {
            expect(appendAt(2, [leafAt(2, { ...REDACT, expected })])._unsafeUnwrap()).toBe("appended");

            expect(getProvLogSubject(1, "analysis:a")._unsafeUnwrap()).toBeNull();
            expect(db.query("SELECT analysis_id FROM prov_log_documents").all()).toEqual([{ analysis_id: "b" }]);
            expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        });

        test("the erase of an analysis whose row is gone makes a cleanup due, and the cleanup leaves no byte of it", () => {
            insertNext("prov_log_leaves");
            insertNext("prov_log_payloads", { event: "entry event-of-a", part: 1, envelope: "text-of-a|".repeat(1000) });
            insertNext("prov_log_hashes");
            insertNext("prov_log_checkpoints");
            db.query("UPDATE prov_log_documents SET document = ? WHERE analysis_id = 'a'").run("document-of-a|".repeat(1000));
            const found = (): string[] => {
                const files = ["", "-wal"].map((suffix) => readFileSync(env.dbPath + suffix, "latin1")).join();
                return ["event-of-a", "text-of-a", "document-of-a", "analysis:a", "analysis:b"].filter((text) => files.includes(text));
            };

            expect(appendAt(3, [leafAt(3, { ...REDACT, subjectSeq: 2, prevLeafIndex: 2 })], [4, 5, 6])._unsafeUnwrap()).toBe("appended");

            expect(deletedIds()).toEqual([{ id: "before-this-table" }, { id: "a" }]);
            expect(found()).toEqual(["event-of-a", "text-of-a", "document-of-a", "analysis:a", "analysis:b"]);
            wipeDeletedText("wipe")._unsafeUnwrap();
            expect(found()).toEqual(["analysis:b"]);
        });

        test("an entry and a document write nothing until the row is back (scenario: A late entry)", () => {
            const before = rowsOfAll();

            // Also after another append: a new plan cannot change the answer.
            for (const size of [2, 1]) expect(appendAt(size)._unsafeUnwrap()).toBe("no-analysis");
            expect(writeProvLogDocument("a", "b".repeat(64), "new")._unsafeUnwrap()).toBe("no-analysis");
            expect(rowsOfAll()).toEqual(before);

            insertAnalysis("a");
            expect(appendAt(2)._unsafeUnwrap()).toBe("appended");
            expect(writeProvLogDocument("a", "b".repeat(64), "new")._unsafeUnwrap()).toBe("written");
        });
    });

    test("an append to a log that does not exist is an error, and not a missing analysis", () => {
        const first = leafAt(0, { subjectKey: hex(7), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });

        expect(appendAt(0, [first], [0], { logId: 9, subject: "analysis:c" })._unsafeUnwrapErr()).toMatchObject(FOREIGN_KEY);
    });

    test.each([
        ["an erased analysis", "a"],
        ["an id that never had an entry", "d"],
    ])("a redact of %s writes nothing, also when the analysis has a row", (_name, id) => {
        expect(appendAt(2, [leafAt(2, REDACT)])._unsafeUnwrap()).toBe("appended");
        const redact = leafAt(3, { ...REDACT, subjectKey: hex(6), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });

        for (const hasRow of [false, true]) {
            if (hasRow) {
                insertAnalysis(id);
                insertDocument(id);
            }
            const before = rowsOfAll();
            expect(appendAt(3, [redact], [4, 5, 6], { subject: `analysis:${id}` })._unsafeUnwrapErr()).toMatchObject({
                type: "mutation_failed",
                op: "appendProvLog",
                cause: { message: FIRST_REDACT },
            });
            expect(rowsOfAll()).toEqual(before);
        }
    });

    test("a redact of a subject that has a row and no leaf writes nothing", () => {
        insertNext("prov_log_subjects");
        const before = rowsOfAll();
        const redact = leafAt(2, { ...REDACT, subjectKey: hex(7), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });

        expect(appendAt(2, [redact], [3], { subject: "analysis:c" })._unsafeUnwrapErr()).toMatchObject({
            type: "mutation_failed",
            op: "appendProvLog",
            cause: { message: FIRST_REDACT },
        });
        expect(rowsOfAll()).toEqual(before);
    });

    test("an append in another transaction writes nothing, and that transaction stays open and complete (scenario: A write in the transaction of a caller)", () => {
        const subject = "log:log.example/1";
        const first = leafAt(2, { ...NO_EVENT, kind: "operator", subjectKey: hex(12), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });
        expect(appendAt(2, [first], [3], { subject })._unsafeUnwrap()).toBe("appended");
        const before = rowsOf(LOG_TABLES);
        // The delete trigger refuses the entries of this `redact`, and its `RAISE(ROLLBACK)` ends each open transaction.
        const redact = leafAt(3, { ...REDACT, subjectKey: hex(12), prevLeafIndex: 2 });

        const answers = withTransaction("outer", () => {
            insertAnalysis("d");
            const entryAnswer = appendAt(3, [leafAt(3)], [4, 5, 6]).match<unknown>(String, (error) => error);
            const redactAnswer = appendAt(3, [redact], [4, 5, 6], { subject }).match<unknown>(String, (error) => error);
            insertAnalysis("e");
            return ok([entryAnswer, redactAnswer]);
        })._unsafeUnwrap();

        for (const answer of answers)
            expect(answer).toMatchObject({
                type: "mutation_failed",
                op: "appendProvLog",
                cause: { message: NOT_ALONE },
            });
        expect(db.query("SELECT id FROM analyses ORDER BY id").all()).toEqual(["a", "b", "c", "d", "e"].map((id) => ({ id })));
        expect(rowsOf(LOG_TABLES)).toEqual(before);
        expect(appendAt(3, [leafAt(3)], [4, 5, 6])._unsafeUnwrap()).toBe("appended");
    });

    test("a delete of an analysis before its erase takes back each write of the transaction around it (scenario: A delete before the erase)", () => {
        const before = rowsOfAll();

        const outer = withTransaction("outer", () => {
            insertAnalysis("d");
            expect(deleteAnalysis("a", "any")._unsafeUnwrap()).toBe("deleted");
            return ok(undefined);
        });

        expect(outer._unsafeUnwrapErr()).toMatchObject(FOREIGN_KEY);
        expect(db.inTransaction).toBeFalse();
        expect(rowsOfAll()).toEqual(before);
    });

    // Windows gives no list of the open files.
    test.skipIf(process.platform === "win32")(
        "a document in another transaction writes nothing, also to a temporary file, and that transaction stays open and complete (scenario: A write in the transaction of a caller)",
        () => {
            // SQLite keeps an old page only when the new document takes it, and up to 64 KiB of them (128 KiB on macOS) stay in memory.
            const old = "text-of-the-old-document|".repeat(20_000);
            const next = "text-of-the-new-document|".repeat(20_000);
            expect(writeProvLogDocument("a", "a".repeat(64), old)._unsafeUnwrap()).toBe("written");

            const [answer, files] = withTransaction("outer", () => {
                insertAnalysis("d");
                const written = writeProvLogDocument("a", "b".repeat(64), next).match<unknown>(String, (error) => error);
                // SQLite closes a temporary file only at the end of the transaction.
                const text = textOfUnnamedFiles();
                insertAnalysis("e");
                return ok([written, text] as const);
            })._unsafeUnwrap();

            expect(files.includes("text-of-the-old-document")).toBeFalse();
            expect(answer).toMatchObject({ type: "mutation_failed", op: "writeProvLogDocument", cause: { message: NOT_ALONE } });
            expect(db.query("SELECT id FROM analyses ORDER BY id").all()).toEqual(["a", "b", "c", "d", "e"].map((id) => ({ id })));
            expect(db.query("SELECT sha256 FROM prov_log_documents").all()).toEqual([{ sha256: "a".repeat(64) }]);
            expect(writeProvLogDocument("a", "b".repeat(64), next)._unsafeUnwrap()).toBe("written");
        },
    );

    /** The ones of `texts` that an open temporary file has after the erase. */
    function copiedByErase(texts: readonly string[], erase: () => ReturnType<typeof appendProvLog>): string[] | undefined {
        let copied: string[] | undefined;
        const query = db.query.bind(db);
        const spy = spyOn(db, "query").mockImplementation((sql: string) => {
            // The erase is complete, and SQLite closes its temporary file only at the end of the transaction.
            if (sql.startsWith("INSERT INTO prov_log_checkpoints")) {
                const files = textOfUnnamedFiles();
                copied = texts.filter((text) => files.includes(text));
            }
            return query(sql);
        });
        const erased = erase();
        spy.mockRestore();
        expect(erased._unsafeUnwrap()).toBe("appended");
        return copied;
    }

    // Windows gives no list of the open files.
    test.skipIf(process.platform === "win32")("an erase copies no old text to a temporary file (scenario: The temporary files of an erase)", () => {
        // SQLite keeps the pages of a statement in memory up to 64 KiB (128 KiB on macOS). The entries of the two analyses alternate, and the analysis has
        // many child rows, thus each of the two deletes changes more pages.
        const LAST = 81;
        for (let leaf_index = 2; leaf_index <= LAST; leaf_index++) {
            const subject_id = (leaf_index % 2) + 1;
            insertNext("prov_log_leaves", { leaf_index, subject_key: bytes(subject_id), subject_seq: leaf_index >> 1, prev_leaf_index: leaf_index - 2 });
            const envelope = `text-of-${subject_id}|`.repeat(200);
            insertNext("prov_log_payloads", { id: leaf_index + 1, leaf_index, event: `entry e${leaf_index}`, part: 1, envelope, subject_id });
            for (const hash_index of newHashes(leaf_index + 1)) insertNext("prov_log_hashes", { hash_index });
        }
        insertNext("prov_log_checkpoints", { tree_size: LAST + 1, note: noteOf("log.example/1", LAST + 1) });
        db.run(
            `INSERT INTO file_keys (created_at, updated_at, key, path, analysis_id)
             SELECT 1, 1, value, 'path-of-1/' || value, 'a' FROM json_each(?)`,
            [JSON.stringify(Array.from({ length: 2000 }, (_, i) => `k${i}`))],
        );
        const redact = leafAt(LAST + 1, { ...REDACT, subjectSeq: 41, prevLeafIndex: LAST - 1 });
        const hashes = newHashes(LAST + 2);

        expect(copiedByErase(["text-of-1", "path-of-1"], () => appendAt(LAST + 1, [redact], hashes))).toEqual([]);

        expect(
            db.query("SELECT (SELECT count(*) FROM prov_log_payloads WHERE subject_id = 1) AS entries, (SELECT count(*) FROM file_keys) AS keys").get(),
        ).toEqual({ entries: 1, keys: 0 });
    });

    test.skipIf(process.platform === "win32")("an erase with 12 closed logs copies no id and no salt to a temporary file", () => {
        const OPEN = 13;
        const SALT = "the-salt-of-a".padEnd(32, "|");
        const inOpen = (size: number): Partial<ProvLogAppend> => ({ note: noteOf(`log.example/${OPEN}`, size), logId: OPEN });
        let id = 3;
        for (let log_id = 2; log_id <= OPEN; log_id++) {
            insertNext("prov_logs", { id: log_id, origin: `log.example/${log_id}` });
            // The long subjects before and after it put the row and each key of the analysis in each log on pages of their own, as many
            // analyses in each log do.
            const others = ["a", "z"].flatMap((order) => Array.from({ length: 8 }, (_, at) => `${order}:${at}`.padEnd(900, "|")));
            for (const [at, subject] of ["analysis:a", ...others].entries())
                insertNext("prov_log_subjects", { id: id++, subject, subject_key: bytes(at + 1), salt: at === 0 ? Buffer.from(SALT) : bytes(4), log_id });
        }
        const first = leafAt(0, { kind: "gap", subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });
        expect(appendAt(0, [first], [0], inOpen(1))._unsafeUnwrap()).toBe("appended");

        expect(copiedByErase(["analysis:a", SALT], () => appendAt(1, [leafAt(1, REDACT)], [1, 2], inOpen(2)))).toEqual([]);

        expect(db.query("SELECT count(*) AS n FROM prov_log_subjects WHERE subject IS NULL AND salt IS NULL").get()).toEqual({ n: OPEN });
    });

    test.each(["log:log.example/1", "key:k1"])("a redact of %s writes nothing (scenario: A redact of another subject)", (subject) => {
        const first = { subjectKey: hex(12), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) };
        const append = (size: number, leaf: NewProvLogLeaf, hashes: number[]): ReturnType<typeof appendProvLog> => appendAt(size, [leaf], hashes, { subject });
        const refused = (message: string): object => ({ type: "mutation_failed", cause: { message } });
        const empty = rowsOfAll();
        expect(append(2, leafAt(2, { ...REDACT, ...first }), [3])._unsafeUnwrapErr()).toMatchObject(refused(FIRST_REDACT));
        expect(rowsOfAll()).toEqual(empty);

        expect(append(2, leafAt(2, { ...NO_EVENT, ...first, kind: "operator" }), [3])._unsafeUnwrap()).toBe("appended");
        const before = rowsOfAll();
        const redact = leafAt(3, { ...REDACT, subjectKey: hex(12), prevLeafIndex: 2 });
        expect(append(3, redact, [4, 5, 6])._unsafeUnwrapErr()).toMatchObject(refused(DELETE_REFUSED));
        expect(db.inTransaction).toBeFalse();
        expect(rowsOfAll()).toEqual(before);
    });

    test("the entry of a redact in a closed log stays after a redact of the same analysis in the open log", () => {
        expect(appendAt(2, [leafAt(2, REDACT)])._unsafeUnwrap()).toBe("appended");
        insertAnalysis("a");
        insertNext("prov_logs");
        const inLog2 = (size: number): Partial<ProvLogAppend> => ({ note: noteOf("log.example/2", size), logId: 2 });
        const first = leafAt(0, { kind: "gap", subjectKey: hex(12), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });
        expect(appendAt(0, [first], [0], inLog2(1))._unsafeUnwrap()).toBe("appended");

        expect(appendAt(1, [leafAt(1, { ...REDACT, subjectKey: hex(12) })], [1, 2], inLog2(2))._unsafeUnwrap()).toBe("appended");

        expect(db.query("SELECT log_id, leaf_index FROM prov_log_payloads WHERE event IS NULL ORDER BY id").all()).toEqual([
            { log_id: 1, leaf_index: 2 },
            { log_id: 2, leaf_index: 1 },
        ]);
        expect(deletedIds()).toEqual([{ id: "before-this-table" }, { id: "a" }]);
    });

    test("the append of a redact erases its analysis in each log, and the closed logs keep each other row (scenario: An analysis with entries in an older log)", () => {
        for (const id of ["a", "b"]) insertDocument(id);
        const first = leafAt(0, { kind: "gap", subjectKey: hex(12), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0), event: "gap e1" });
        const inLog = (logId: number, size: number): Partial<ProvLogAppend> => ({ note: noteOf(`log.example/${logId}`, size), logId, subject: "analysis:b" });
        for (const id of [2, 3]) {
            insertNext("prov_logs", { id, origin: `log.example/${id}` });
            expect(appendAt(0, [first], [0], inLog(id, 1))._unsafeUnwrap()).toBe("appended");
        }
        const others = [
            "prov_logs",
            "prov_log_leaves WHERE log_id < 3",
            "prov_log_hashes WHERE log_id < 3",
            "prov_log_checkpoints WHERE log_id < 3",
            "prov_log_subjects WHERE id = 1",
            "prov_log_payloads WHERE subject_id = 1",
            "analyses WHERE id <> 'b'",
            "prov_log_documents WHERE analysis_id <> 'b'",
        ];
        const before = rowsOf(others);

        // In the log 1, the entry of `analysis:b` has the index of this `redact`.
        const redact = leafAt(1, { ...REDACT, subjectKey: hex(12) });
        expect(appendAt(1, [redact], [1, 2], inLog(3, 2))._unsafeUnwrap()).toBe("appended");

        expect(rowsOf(others)).toEqual(before);
        expect(db.query("SELECT log_id, subject, salt FROM prov_log_subjects WHERE id > 1").all()).toEqual(
            [1, 2, 3].map((log_id) => ({ log_id, subject: null, salt: null })),
        );
        expect(db.query("SELECT log_id, leaf_index FROM prov_log_payloads WHERE subject_id > 1").all()).toEqual([{ log_id: 3, leaf_index: 1 }]);
        expect(rowsOf(["analyses WHERE id = 'b'", "prov_log_documents WHERE analysis_id = 'b'"])).toEqual([[], []]);
        expect(deleteAnalysis("a", "any")._unsafeUnwrapErr()).toMatchObject(FOREIGN_KEY);
    });

    test("an append to a closed log writes nothing (scenario: A leaf of an older log)", () => {
        insertNext("prov_logs");
        const before = rowsOf(LOG_TABLES);

        expect(appendAt(2)._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", cause: { message: "prov_log_leaves.log_id is a closed log" } });
        const first = leafAt(2, { subjectKey: hex(12), subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: hex(0) });
        expect(appendAt(2, [first], [3], { subject: "analysis:c" })._unsafeUnwrapErr()).toMatchObject({
            type: "mutation_failed",
            cause: { message: "prov_log_subjects.log_id is a closed log" },
        });
        expect(rowsOf(LOG_TABLES)).toEqual(before);
    });

    test("a redact beside another new leaf writes nothing", () => {
        const before = rowsOfAll();
        const leaves = [leafAt(2), leafAt(3, { ...REDACT, subjectSeq: 2, prevLeafIndex: 2 })];

        expect(appendAt(2, leaves, [3, 4, 5, 6])._unsafeUnwrapErr()).toMatchObject({
            cause: { message: "prov_log_checkpoints.tree_size has a leaf with no entry" },
        });
        expect(rowsOfAll()).toEqual(before);
    });

    test("no byte of an erased analysis stays in agent.db and agent.db-wal", () => {
        let state = 3;
        const random = (below: number): number => (state = (state * 1_103_515_245 + 12_345) % 2 ** 31) % below;
        const pad32 = (text: string): Buffer => Buffer.from(text.padEnd(32, "."));
        const heads = new Map<string, { subjectSeq: number; leafIndex: number }>();
        db = freshDb();
        for (const id of ["a", "b"]) insertAnalysis(id);
        insertNext("prov_logs", { id: 1, origin: "log.example/1" });
        let size = 0;
        let hashIndex = 0;
        const append = (id: string, count: number, change: LeafChange = {}): void => {
            const hashes = new Map<number, Uint8Array>();
            const leaves = Array.from({ length: count }, (_, i): NewProvLogLeaf => {
                const leafIndex = size + i;
                const head = heads.get(id) ?? { subjectSeq: -1, leafIndex: -1 };
                heads.set(id, { subjectSeq: head.subjectSeq + 1, leafIndex });
                // A leaf completes one subtree for each trailing zero bit of the size after it.
                for (let left = leafIndex + 1; ; left /= 2) {
                    hashes.set(hashIndex++, bytes(3));
                    if (left % 2 !== 0) break;
                }
                return leafAt(leafIndex, {
                    subjectKey: hex(id.charCodeAt(0)),
                    subjectSeq: head.subjectSeq + 1,
                    prevLeafIndex: head.leafIndex,
                    prevLeafHash: hex(head.leafIndex < 0 ? 0 : 8),
                    event: `entry event-of-${id}/${random(1e6)}/${leafIndex}${"n".repeat(random(150))}`,
                    envelope: `text-of-${id}|`.repeat(1 + random(60)),
                    nonce: pad32(`nonce-of-${id}/${leafIndex}`),
                    ...change,
                });
            });
            const note = noteOf("log.example/1", size + count);
            expect(appendProvLog({ size, salt: pad32(`salt-of-${id}`), leaves, hashes, note, logId: 1, subject: `analysis:${id}` })._unsafeUnwrap()).toBe(
                "appended",
            );
            size += count;
        };
        const found = (id: string): Record<string, boolean> => {
            const files = ["", "-wal"].map((suffix) => readFileSync(env.dbPath + suffix, "latin1")).join();
            return Object.fromEntries(
                ["text-of-", "event-of-", "nonce-of-", "salt-of-", "analysis:", "document-of-"].map((name) => [name, files.includes(name + id)]),
            );
        };
        for (let i = 0; i < 40; i++) append(random(10) === 0 ? "b" : "a", 1 + random(20));
        for (const id of ["a", "b"]) writeProvLogDocument(id, "a".repeat(64), `document-of-${id}|`.repeat(1000))._unsafeUnwrap();
        const all = { "text-of-": true, "event-of-": true, "nonce-of-": true, "salt-of-": true, "analysis:": true, "document-of-": true };
        expect([found("a"), found("b")]).toEqual([all, all]);

        append("a", 1, { ...REDACT, envelope: "{}", nonce: bytes(5) });
        wipeDeletedText("wipe")._unsafeUnwrap();

        expect([found("a"), found("b")]).toEqual([Object.fromEntries(Object.keys(all).map((name) => [name, false])), all]);
    });

    describe("the entries of the wanted parts", () => {
        // The leaves 2 to 5. The part 3 of `entry e2` comes before its part 2, thus the lowest part is not the oldest row.
        beforeEach(() => {
            for (const [at, { event, part, parts }] of [
                { event: "entry e2", part: 3, parts: 4 },
                { event: "entry e2", part: 2, parts: 4 },
                { event: "entry e3", part: 1, parts: 1 },
                { event: "entry e2", part: 4, parts: 4 },
            ].entries()) {
                const leaf_index = at + 2;
                insertNext("prov_log_leaves", {
                    leaf_index,
                    subject_seq: at + 1,
                    prev_leaf_index: at === 0 ? 0 : leaf_index - 1,
                    commitment: bytes(leaf_index),
                });
                insertNext("prov_log_payloads", { id: at + 3, leaf_index, event, part, parts, nonce: bytes(leaf_index), envelope: `{"leaf":${leaf_index}}` });
            }
        });

        const stored = (event: string, part: number, parts: number, leafIndex: number): ProvLogPart => ({
            event,
            part,
            parts,
            envelope: `{"leaf":${leafIndex}}`,
            nonce: bytes(leafIndex),
            commitment: hex(leafIndex),
        });
        const list = (...wanted: [event: string, part: number][]): ProvLogPart[] =>
            listProvLogParts(
                1,
                wanted.map(([event, part]) => ({ event, part })),
            )
                ._unsafeUnwrap()
                .sort((a, b) => a.event.localeCompare(b.event) || a.part - b.part);

        test("a part that the log has gives its own entry, with the nonce and the commitment of its leaf", () => {
            expect(list(["entry e2", 4])).toEqual([stored("entry e2", 4, 4, 5)]);
        });

        test("a part that the log does not have gives the entry of the lowest part of its event", () => {
            expect(list(["entry e2", 1])).toEqual([stored("entry e2", 2, 4, 3)]);
        });

        test("many wanted parts that select one entry give it one time", () => {
            expect(list(["entry e2", 1], ["entry e2", 5], ["entry e2", 2], ["entry e2", 1])).toEqual([stored("entry e2", 2, 4, 3)]);
        });

        test("each event of a request gives its own entries", () => {
            expect(list(["entry e3", 2], ["entry e2", 3], ["entry e2", 1])).toEqual([
                stored("entry e2", 2, 4, 3),
                stored("entry e2", 3, 4, 2),
                stored("entry e3", 1, 1, 4),
            ]);
        });

        test("an event that the subject does not have gives nothing", () => {
            insertNext("prov_log_leaves", { leaf_index: 6, subject_key: bytes(2), prev_leaf_index: 1 });
            insertNext("prov_log_payloads", { id: 7, leaf_index: 6, event: "entry e4", part: 1, subject_id: 2 });

            expect(list(["entry e9", 1], ["entry e4", 1])).toEqual([]);
        });
    });

    test("an entry whose leaf is gone is an error, and not an absent part", () => {
        db.run("DROP TRIGGER trg_prov_log_leaves_delete");
        db.run("DELETE FROM prov_log_leaves WHERE leaf_index = 0");

        for (const part of [1, 2])
            expect(listProvLogParts(1, [{ event: "entry e1", part }])._unsafeUnwrapErr()).toMatchObject({
                type: "query_failed",
                cause: { message: 'the part 1 of "entry e1" has no leaf' },
            });
    });
});

describe("the query plans of the log", () => {
    const LEAVES = "sqlite_autoindex_prov_log_leaves_2";
    const SUBJECT = "SEARCH s USING INDEX sqlite_autoindex_prov_log_subjects_1 (log_id=? AND subject=?)";
    const HEAD = `SEARCH prov_log_leaves USING COVERING INDEX ${LEAVES} (log_id=? AND subject_key=?)`;
    // `COVERING`: the lookup of an event reads no entry.
    const EVENT = "SEARCH prov_log_payloads USING COVERING INDEX sqlite_autoindex_prov_log_payloads_2 (subject_id=? AND event=?";

    test.each([
        ["the open log", GET_OPEN_PROV_LOG_SQL, [], ["SEARCH prov_logs USING PRIMARY KEY (id=?)", "SEARCH prov_logs USING PRIMARY KEY"]],
        ["the newest checkpoint", GET_PROV_LOG_CHECKPOINT_SQL, [1], ["SEARCH prov_log_checkpoints USING PRIMARY KEY (log_id=?)"]],
        ["the checkpoint of a size", GET_PROV_LOG_CHECKPOINT_AT_SQL, [1, 2], ["SEARCH prov_log_checkpoints USING PRIMARY KEY (log_id=? AND tree_size=?)"]],
        ["the hashes", LIST_PROV_LOG_HASHES_SQL, [1, "[]"], ["SEARCH h USING PRIMARY KEY (log_id=? AND hash_index=?) LEFT-JOIN"]],
        [
            "a subject and its head",
            GET_PROV_LOG_SUBJECT_SQL,
            [1, "a"],
            [SUBJECT, `SEARCH l USING INDEX ${LEAVES} (log_id=? AND subject_key=? AND subject_seq=?) LEFT-JOIN`, HEAD],
        ],
        [
            "the parts",
            LIST_PROV_LOG_PARTS_SQL,
            [1, "[]"],
            [
                "SEARCH p USING INTEGER PRIMARY KEY (rowid=?)",
                `${EVENT} AND part=?)`,
                `${EVENT})`,
                "SEARCH l USING PRIMARY KEY (log_id=? AND leaf_index=?) LEFT-JOIN",
            ],
        ],
        [
            "a page of leaves",
            LIST_PROV_LOG_LEAVES_SQL,
            [1, "a", -1],
            [
                SUBJECT,
                `SEARCH l USING INDEX ${LEAVES} (log_id=? AND subject_key=? AND subject_seq>?) LEFT-JOIN`,
                "SEARCH p USING INDEX sqlite_autoindex_prov_log_payloads_1 (log_id=? AND leaf_index=?) LEFT-JOIN",
                HEAD,
            ],
        ],
        [
            "the document of an analysis",
            GET_PROV_LOG_DOCUMENT_SQL,
            ["a", "b", 1],
            ["SEARCH prov_log_documents USING INDEX sqlite_autoindex_prov_log_documents_1 (analysis_id=?)"],
        ],
        [
            "the entries that an erase deletes",
            DELETE_PROV_LOG_ENTRIES_SQL,
            ["a", 1, 1],
            [
                // `COVERING`: the search reads no entry.
                "SEARCH prov_log_payloads USING COVERING INDEX sqlite_autoindex_prov_log_payloads_2 (subject_id=?)",
                "SEARCH prov_log_subjects USING INDEX sqlite_autoindex_prov_log_subjects_1 (log_id=? AND subject=?)",
                "SEARCH prov_log_payloads USING COVERING INDEX sqlite_autoindex_prov_log_payloads_1 (log_id=? AND leaf_index=?)",
            ],
        ],
        [
            "the ids of the subject that an erase empties",
            LIST_PROV_LOG_SUBJECT_IDS_SQL,
            ["a"],
            ["SEARCH prov_log_subjects USING INDEX sqlite_autoindex_prov_log_subjects_1 (log_id=? AND subject=?)"],
        ],
        ["the subject that an erase empties", EMPTY_PROV_LOG_SUBJECT_SQL, [1], ["SEARCH prov_log_subjects USING PRIMARY KEY (id=?)"]],
    ] as const)("%s: each table is a search of a key", (name, sql, params, searches) => {
        const plan = db
            .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...params)
            .map((row) => row.detail);

        expect(plan.filter((step) => step.startsWith("SEARCH"))).toEqual([...searches]);
        expect(plan.filter((step) => step.startsWith("SCAN") && !step.includes("VIRTUAL TABLE"))).toEqual([]);
        // A sort reads each checkpoint of the log, or the full history of the analysis, before it gives the first row.
        if (name === "a page of leaves" || name === "the newest checkpoint") expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    });

    test("the delete of an analysis finds its subject by an index", () => {
        const plan = db.query<{ detail: string }, []>("EXPLAIN QUERY PLAN DELETE FROM analyses WHERE id = 'a'").all();

        expect(plan.map(({ detail }) => detail).filter((step) => step.includes("prov_log"))).toEqual([
            "SEARCH prov_log_documents USING COVERING INDEX sqlite_autoindex_prov_log_documents_1 (analysis_id=?)",
            "SEARCH prov_log_subjects USING INDEX idx_prov_log_subjects_analysis (analysis_id=?)",
        ]);
    });
});
