import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "../../lib/env.ts";
import { asStr256 } from "../../lib/types.ts";
import { buildAnalysis } from "../../test_support/builders.ts";
import { freshDb, insertTestAnalysis } from "../../test_support/db.ts";
import { runStackChild } from "../../test_support/stack_child.ts";
import { until } from "../../test_support/until.ts";
import type { EvidencePin, EvidencePinKind } from "../../types/evidence_pin.ts";
import { migrations, runMigrations } from "../primary_migrations.ts";
import {
    addEvidencePin,
    type AddEvidencePinOutcome,
    createProject,
    DELETE_EVIDENCE_PIN_SQL,
    deleteAnalysis,
    deleteEvidencePin,
    EVIDENCE_PIN_LIMIT,
    insertAnchor,
    PROBE_EVIDENCE_PIN_SQL,
    updateAnalysisProject,
} from "../primary_mutation.ts";
import { LIST_EVIDENCE_PINS_SQL, listEvidencePins } from "../primary_query.ts";

let conn: Database;
let p1: string;
let p2: string;

beforeEach(() => {
    conn = freshDb();
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: "/a", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    p1 = createProject({ name: asStr256("P1"), description: null, tags: [] })._unsafeUnwrap().id;
    p2 = createProject({ name: asStr256("P2"), description: null, tags: [] })._unsafeUnwrap().id;
    analysis("a1", p1);
    analysis("a2", p1);
    analysis("b1", p2);
});

afterEach(() => {
    setSystemTime();
});

function analysis(id: string, projectId: string): void {
    insertTestAnalysis(buildAnalysis({ id, name: asStr256(id), slug: id, anchorId: "n1", projectId }));
}

function add(projectId: string, analysisId: string, evidenceId: string, kind: EvidencePinKind = "finding"): AddEvidencePinOutcome {
    return addEvidencePin({ projectId, analysisId, kind, evidenceId })._unsafeUnwrap();
}

function added(projectId: string, analysisId: string, evidenceId: string, kind: EvidencePinKind = "finding"): EvidencePin {
    const outcome = add(projectId, analysisId, evidenceId, kind);
    if (outcome.type !== "added") throw new Error(`the pin was not added: ${outcome.type}`);
    return outcome.pin;
}

function fill(projectId: string, analysisId: string, count: number): void {
    for (let i = 0; i < count; i++) added(projectId, analysisId, `${analysisId}-${i}`);
}

function pinsOf(projectId: string): EvidencePin[] {
    return listEvidencePins(projectId)._unsafeUnwrap();
}

function idsOf(projectId: string): string[] {
    return pinsOf(projectId).map((pin) => pin.id);
}

describe("addEvidencePin", () => {
    test("gives the new pin, which the list of its project holds", () => {
        setSystemTime(new Date(1_000));

        const pin = added(p1, "a1", "out/table.csv", "file");

        expect(pin).toMatchObject({ createdAt: 1_000, kind: "file", evidenceId: "out/table.csv", analysisId: "a1" });
        expect(pinsOf(p1)).toEqual([pin]);
    });

    test("gives the pin that exists, with its first time, and writes nothing", () => {
        setSystemTime(new Date(1_000));
        const pin = added(p1, "a1", "f1");
        setSystemTime(new Date(2_000));

        expect(add(p1, "a1", "f1")).toEqual({ type: "existing", pin });
        expect(pinsOf(p1)).toEqual([pin]);
    });

    test("holds one pin for each analysis and kind of an evidence id", () => {
        added(p1, "a1", "x", "finding");
        added(p1, "a1", "x", "file");
        added(p1, "a2", "x", "finding");

        expect(pinsOf(p1)).toHaveLength(3);
    });

    test("refuses an analysis of another project, an unknown analysis, and an unknown project", () => {
        for (const [projectId, analysisId] of [
            [p1, "b1"],
            [p1, "gone"],
            ["gone", "a1"],
        ] as const) {
            expect(add(projectId, analysisId, "f1")).toEqual({ type: "analysis_not_in_project" });
        }
        expect(conn.query("SELECT COUNT(*) AS n FROM evidence_pins").all()).toEqual([{ n: 0 }]);
    });

    test("counts the limit over the project and not over one analysis", () => {
        fill(p1, "a1", 100);
        fill(p1, "a2", EVIDENCE_PIN_LIMIT - 101);
        const last = added(p1, "a2", "last");

        expect(add(p1, "a1", "over")).toEqual({ type: "limit_reached" });
        expect(add(p1, "a2", "over")).toEqual({ type: "limit_reached" });
        expect(pinsOf(p1)).toHaveLength(EVIDENCE_PIN_LIMIT);
        added(p2, "b1", "f1");

        deleteEvidencePin(p1, last.id)._unsafeUnwrap();
        added(p1, "a1", "over");
    });

    test("gives the pin that exists in a full project", () => {
        const first = added(p1, "a1", "first");
        fill(p1, "a2", EVIDENCE_PIN_LIMIT - 1);

        expect(add(p1, "a1", "first")).toEqual({ type: "existing", pin: first });
    });

    test("refuses a new pin in a project that a move took past the limit, and the list gives each pin", () => {
        fill(p1, "a1", EVIDENCE_PIN_LIMIT);
        added(p2, "b1", "f1");

        updateAnalysisProject("b1", p1)._unsafeUnwrap();

        expect(pinsOf(p1)).toHaveLength(EVIDENCE_PIN_LIMIT + 1);
        expect(add(p1, "a2", "over")).toEqual({ type: "limit_reached" });
    });

    test("waits for a second process that pins, then counts its pin", async () => {
        fill(p1, "a1", EVIDENCE_PIN_LIMIT - 1);
        const dir = mkdtempSync(join(tmpdir(), "inflexa-pins-"));
        const held = join(dir, "held");
        const holder = runStackChild(
            `
            const { Database } = await import("bun:sqlite");
            const { writeFileSync } = await import("node:fs");
            const conn = new Database(${JSON.stringify(env.dbPath)});
            conn.run("BEGIN IMMEDIATE");
            conn.run("INSERT INTO evidence_pins (id, created_at, kind, evidence_id, analysis_id) VALUES ('other', 1, 'finding', 'other', 'a1')");
            writeFileSync(${JSON.stringify(held)}, "");
            Bun.sleepSync(300);
            conn.run("COMMIT");
            `,
            { vars: {}, killAfterMs: 10_000 },
        );
        await until(() => existsSync(held), 10_000);
        expect(existsSync(held)).toBe(true);

        const outcome = add(p1, "a2", "mine");

        expect(outcome).toEqual({ type: "limit_reached" });
        expect((await holder).exitCode).toBe(0);
        expect(pinsOf(p1)).toHaveLength(EVIDENCE_PIN_LIMIT);
        rmSync(dir, { recursive: true, force: true });
    });

    test("fails on an empty evidence id, and the table refuses an unknown kind", () => {
        expect(addEvidencePin({ projectId: p1, analysisId: "a1", kind: "finding", evidenceId: "" })._unsafeUnwrapErr()).toMatchObject({
            type: "constraint_violation",
            constraint: "check",
        });
        expect(() => conn.run("INSERT INTO evidence_pins (id, created_at, kind, evidence_id, analysis_id) VALUES ('x', 1, 'run', 'r', 'a1')")).toThrow(
            "CHECK constraint failed",
        );
    });
});

describe("listEvidencePins", () => {
    test("gives the newest first across the analyses, and equal times in the order of the id", () => {
        setSystemTime(new Date(1_000));
        const old = added(p1, "a1", "old");
        setSystemTime(new Date(2_000));
        const tied = [added(p1, "a2", "t1"), added(p1, "a1", "t2"), added(p1, "a2", "t3")].map((pin) => pin.id);
        setSystemTime(new Date(3_000));
        const fresh = added(p1, "a2", "new");

        expect(idsOf(p1)).toEqual([fresh.id, ...tied.sort().reverse(), old.id]);
    });

    test("leaves out the pins of another project", () => {
        const mine = added(p1, "a1", "f1");
        added(p2, "b1", "f1");

        expect(pinsOf(p1)).toEqual([mine]);
    });
});

describe("deleteEvidencePin", () => {
    test("deletes a pin of the project one time", () => {
        const pin = added(p1, "a1", "f1");

        expect(deleteEvidencePin(p1, pin.id)._unsafeUnwrap()).toBe(1);
        expect(deleteEvidencePin(p1, pin.id)._unsafeUnwrap()).toBe(0);
        expect(pinsOf(p1)).toEqual([]);
    });

    test("does not delete a pin of another project", () => {
        const theirs = added(p2, "b1", "f1");

        expect(deleteEvidencePin(p1, theirs.id)._unsafeUnwrap()).toBe(0);
        expect(pinsOf(p2)).toEqual([theirs]);
    });
});

describe("the pins and their analysis", () => {
    test("a move of the analysis takes its pins with it", () => {
        const moved = added(p1, "a1", "f1");
        const stays = added(p1, "a2", "f1");

        updateAnalysisProject("a1", p2)._unsafeUnwrap();

        expect(pinsOf(p1)).toEqual([stays]);
        expect(pinsOf(p2)).toEqual([moved]);
        expect(deleteEvidencePin(p1, moved.id)._unsafeUnwrap()).toBe(0);
        expect(deleteEvidencePin(p2, moved.id)._unsafeUnwrap()).toBe(1);
    });

    test("the delete of the analysis deletes its pins, and no other pin", () => {
        added(p1, "a1", "f1");
        added(p1, "a1", "out.csv", "file");
        const stays = added(p1, "a2", "f1");

        expect(deleteAnalysis("a1", "any")._unsafeUnwrap()).toBe("deleted");

        expect(conn.query("SELECT id FROM evidence_pins").all()).toEqual([{ id: stays.id }]);
    });
});

describe("the query plans of the pins", () => {
    function planOf(sql: string, ...params: (string | number)[]): string[] {
        return conn
            .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...params)
            .map((row) => row.detail);
    }

    test("the list reads the analyses of the project, then the pins of each one", () => {
        expect(planOf(LIST_EVIDENCE_PINS_SQL, p1)).toEqual([
            "SEARCH a USING COVERING INDEX idx_analyses_project_activity (project_id=?)",
            "SEARCH p USING INDEX uq_evidence_pins_evidence (analysis_id=?)",
            "USE TEMP B-TREE FOR ORDER BY",
        ]);
    });

    test("the probe of an add reads the analysis and the pin by their keys, and counts through the project", () => {
        const plan = planOf(PROBE_EVIDENCE_PIN_SQL, p1, "a1", "finding", "f1", EVIDENCE_PIN_LIMIT);

        for (const step of [
            "SEARCH a USING INDEX sqlite_autoindex_analyses_1 (id=?)",
            "SEARCH p USING INDEX uq_evidence_pins_evidence (analysis_id=? AND kind=? AND evidence_id=?) LEFT-JOIN",
            "SEARCH o USING COVERING INDEX idx_analyses_project_activity (project_id=?)",
            "SEARCH q USING COVERING INDEX uq_evidence_pins_evidence (analysis_id=?)",
        ]) {
            expect(plan).toContain(step);
        }
    });

    test("the delete reads one pin and its one analysis", () => {
        expect(planOf(DELETE_EVIDENCE_PIN_SQL, p1, "x")).toEqual([
            "SEARCH evidence_pins USING INDEX sqlite_autoindex_evidence_pins_1 (id=?)",
            "CORRELATED SCALAR SUBQUERY 1",
            "SEARCH a USING INDEX sqlite_autoindex_analyses_1 (id=?)",
        ]);
    });
});

describe("migration 19 — the pins", () => {
    test("a database at version 18 keeps its rows and gets an empty table", () => {
        const db = new Database(":memory:");
        db.run("PRAGMA foreign_keys = ON");
        runMigrations(
            db,
            migrations.filter((m) => m.version <= 18),
        )._unsafeUnwrap();
        db.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('n1', 1, 1, '/a', 1, 1)");
        db.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
        db.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES ('a1', 1, 2, 'QC', 'qc', 'n1', 'p1')");
        db.run("INSERT INTO run_seen_marks (run_id, seen_at, analysis_id) VALUES ('r1', 7, 'a1')");
        const rows = (): unknown[][] => ["anchors", "projects", "analyses", "run_seen_marks"].map((table) => db.query(`SELECT * FROM ${table}`).all());
        const before = rows();

        runMigrations(
            db,
            migrations.filter((m) => m.version <= 19),
        )._unsafeUnwrap();

        expect(rows()).toEqual(before);
        expect(db.query("SELECT * FROM evidence_pins").all()).toEqual([]);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(db.query("SELECT MAX(version) AS v FROM _migrations").all()).toEqual([{ v: 19 }]);
    });
});
