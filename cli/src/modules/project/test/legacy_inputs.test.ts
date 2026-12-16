import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { db } from "../../../db/primary.ts";
import { insertAnchor } from "../../../db/primary_mutation.ts";
import { listLegacyInputMoves, type LegacyInputMove } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { hungMarker, releaseHungMarker } from "../../../test_support/hung_marker.ts";
import { writeMarker } from "../../anchor/marker.ts";
import { moveLegacyInputs, moveLegacySiblings, sweepLegacyInputs, type LegacyMoveOpts } from "../legacy_inputs.ts";

// The legacy move over a real database and real folders: each analysis has a marked row, and its folder holds or lacks
// the marker of its anchor and the old `data/inputs` tree.

const OPTS: LegacyMoveOpts = { deadlineMs: 2_000 };

const created: string[] = [];

function tmp(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-legacy-")));
    created.push(dir);
    return dir;
}

/** A marked analysis `slug` of project `p1` in the folder `dir` of the anchor `anchorId`, with the marker when `marker` is set. */
async function markedAnalysis(dir: string, anchorId: string, slug: string, marker = true): Promise<LegacyInputMove> {
    if (marker) (await writeMarker(dir, anchorId))._unsafeUnwrap();
    insertAnchor({ id: anchorId, createdAt: 1, updatedAt: 1, cachedPath: dir, markerWritten: marker, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: `id-${slug}`, createdAt: 1, updatedAt: 1, name: asStr256(slug), slug, anchorId, projectId: "p1" });
    db()._unsafeUnwrap().query("INSERT INTO legacy_input_moves (analysis_id) VALUES (?)").run(`id-${slug}`);
    return { analysisId: `id-${slug}`, slug, anchorId, anchorPath: dir };
}

/** Write the old input tree of `slug` in `dir`, with one file. */
function oldTree(dir: string, slug: string): string {
    const tree = join(dir, ".inflexa", "analyses", slug, "data", "inputs");
    mkdirSync(join(tree, ".hidden"), { recursive: true });
    writeFileSync(join(tree, "counts.csv"), "x,y\n");
    return tree;
}

function marks(): string[] {
    return listLegacyInputMoves("", 100)
        ._unsafeUnwrap()
        .map((mark) => mark.analysisId);
}

beforeEach(() => {
    freshDb();
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

describe("the legacy move", () => {
    test("a present tree moves out of the workspace root, and its mark goes", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        const tree = oldTree(dir, "qc");

        await moveLegacyInputs([mark], OPTS);

        expect(existsSync(tree)).toBe(false);
        expect(readFileSync(join(dir, ".inflexa", "legacy-inputs", "qc", "counts.csv"), "utf8")).toBe("x,y\n");
        expect(existsSync(join(dir, ".inflexa", "legacy-inputs", "qc", ".hidden"))).toBe(true);
        expect(marks()).toEqual([]);
    });

    test("a root with no tree loses its mark and gets no legacy folder", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");

        await moveLegacyInputs([mark], OPTS);

        expect(marks()).toEqual([]);
        expect(existsSync(join(dir, ".inflexa", "legacy-inputs"))).toBe(false);
    });

    test("a taken legacy name gives the next free name", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        oldTree(dir, "qc");
        mkdirSync(join(dir, ".inflexa", "legacy-inputs", "qc"), { recursive: true });

        await moveLegacyInputs([mark], OPTS);

        expect(existsSync(join(dir, ".inflexa", "legacy-inputs", "qc-2", "counts.csv"))).toBe(true);
        expect(marks()).toEqual([]);
    });

    test("scenario: another folder at the old path keeps the mark, and renames nothing", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc", false);
        (await writeMarker(dir, "another-anchor"))._unsafeUnwrap();
        const tree = oldTree(dir, "qc");

        await moveLegacyInputs([mark], OPTS);

        expect(existsSync(tree)).toBe(true);
        expect(marks()).toEqual([mark.analysisId]);
    });

    test("scenario: the disk of the sibling returns, and the next chat open of the project moves its tree", async () => {
        const dir = join(tmp(), "on-a-disk");
        await markedAnalysis(dir, "anc", "qc", false);

        await moveLegacySiblings("p1", OPTS);
        expect(marks()).toEqual(["id-qc"]);

        mkdirSync(dir);
        (await writeMarker(dir, "anc"))._unsafeUnwrap();
        oldTree(dir, "qc");
        await moveLegacySiblings("p1", OPTS);

        expect(marks()).toEqual([]);
        expect(existsSync(join(dir, ".inflexa", "legacy-inputs", "qc", "counts.csv"))).toBe(true);
    });

    test("the sweep moves each mark of each project", async () => {
        const first = tmp();
        const second = tmp();
        await markedAnalysis(first, "anc-1", "qc");
        await markedAnalysis(second, "anc-2", "de");
        oldTree(second, "de");

        await sweepLegacyInputs(OPTS);

        expect(marks()).toEqual([]);
        expect(existsSync(join(second, ".inflexa", "legacy-inputs", "de", "counts.csv"))).toBe(true);
    });

    test("a marker read that does not answer frees its slot at the deadline, and a second call starts no second attempt", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc", false);
        const pipe = hungMarker(dir);
        try {
            const started = Date.now();
            await moveLegacyInputs([mark], { deadlineMs: 50 });
            // The attempt still waits on the pipe, thus the second call adds nothing and settles at once.
            await moveLegacyInputs([mark], { deadlineMs: 60_000 });
            expect(Date.now() - started).toBeLessThan(5_000);
            expect(marks()).toEqual([mark.analysisId]);
        } finally {
            releaseHungMarker(pipe);
        }
    });
});
