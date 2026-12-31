import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResultAsync } from "neverthrow";

import { db } from "../../../db/primary.ts";
import { insertAnchor, updateAnchorCachedPath } from "../../../db/primary_mutation.ts";
import { listLegacyInputMoves, type LegacyInputMove } from "../../../db/primary_query.ts";
import { messageOf } from "../../../lib/cause.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { hungMarker, releaseHungMarker } from "../../../test_support/hung_marker.ts";
import { workspaceRootForAnalysisId } from "../../analysis/output.ts";
import * as marker from "../../anchor/marker.ts";
import { writeMarker } from "../../anchor/marker.ts";
import { moveLegacyInputs, moveLegacySiblings, resolveWorkspaceRootPort, sweepLegacyInputs, type LegacyMoveOpts } from "../legacy_inputs.ts";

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

/**
 * Hold each read of the marker of `dirs` until the call of the result, as a disk that does not answer. The held reads take
 * no thread of the file pool: Bun gives the pool one thread for each core, thus four reads that wait on a named pipe
 * leave no thread on a machine with four cores.
 */
function holdMarkerReads(dirs: readonly string[]): () => void {
    const gate = Promise.withResolvers<null>();
    const read = marker.readMarker;
    const spy = spyOn(marker, "readMarker").mockImplementation((dir) =>
        dirs.includes(dir) ? ResultAsync.fromSafePromise(gate.promise).andThen(() => read(dir)) : read(dir),
    );
    return () => {
        spy.mockRestore();
        gate.resolve(null);
    };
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

describe("the workspace root of the harness", () => {
    test("scenario: the own analysis reads no old input tree: the tree moves before the harness gets the root", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        const tree = oldTree(dir, "qc");

        const roots = await Promise.all([resolveWorkspaceRootPort(mark.analysisId), resolveWorkspaceRootPort(mark.analysisId)]);

        expect(roots).toEqual([join(dir, ".inflexa", "analyses", "qc"), join(dir, ".inflexa", "analyses", "qc")]);
        expect(existsSync(tree)).toBe(false);
        expect(readFileSync(join(dir, ".inflexa", "legacy-inputs", "qc", "counts.csv"), "utf8")).toBe("x,y\n");
        expect(marks()).toEqual([]);
    });

    test("scenario: an old input tree that cannot move gives no root, and the next read after the repair gives it", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        const tree = oldTree(dir, "qc");
        const blocker = join(dir, ".inflexa", "legacy-inputs");
        writeFileSync(blocker, "a file at the name of the folder");

        const refusal = await Promise.resolve(resolveWorkspaceRootPort(mark.analysisId)).then(
            () => "a root",
            (cause: unknown) => messageOf(cause),
        );

        expect(refusal).toContain(`Move or delete the folder ${tree}`);
        expect(existsSync(join(tree, "counts.csv"))).toBe(true);
        rmSync(blocker);
        expect(await resolveWorkspaceRootPort(mark.analysisId)).toBe(join(dir, ".inflexa", "analyses", "qc"));
        expect(existsSync(tree)).toBe(false);
    });

    test("scenario: attempts that wait on a disk do not hold back the own analysis", async () => {
        const hung = ["h1", "h2", "h3", "h4"].map((slug) => ({ dir: tmp(), slug }));
        const waiting = await Promise.all(hung.map(({ dir, slug }) => markedAnalysis(dir, `anc-${slug}`, slug, false)));
        const release = holdMarkerReads(hung.map(({ dir }) => dir));
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        const tree = oldTree(dir, "qc");
        const sweep = moveLegacyInputs([...waiting, mark], { deadlineMs: 60_000 });
        try {
            const root = await Promise.race([resolveWorkspaceRootPort(mark.analysisId), Promise.sleep(2_000).then(() => "no root in time")]);

            expect(root).toBe(join(dir, ".inflexa", "analyses", "qc"));
            expect(existsSync(tree)).toBe(false);
        } finally {
            release();
            await sweep;
        }
    });

    test("scenario: a folder that the agent makes after it got the root stays, also when the sweep comes to the analysis later", async () => {
        const hung = ["h1", "h2", "h3", "h4"].map((slug) => ({ dir: tmp(), slug }));
        const waiting = await Promise.all(hung.map(({ dir, slug }) => markedAnalysis(dir, `anc-${slug}`, slug, false)));
        const release = holdMarkerReads(hung.map(({ dir }) => dir));
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        const sweep = moveLegacyInputs([...waiting, mark], { deadlineMs: 60_000 });
        let made = "";
        try {
            await resolveWorkspaceRootPort(mark.analysisId);
            made = oldTree(dir, "qc");
        } finally {
            release();
            await sweep;
        }

        expect(existsSync(join(made, "counts.csv"))).toBe(true);
        expect(existsSync(join(dir, ".inflexa", "legacy-inputs"))).toBe(false);
    });

    test("scenario: a move of the own analysis that has not ended gives no root, also with no old input tree", async () => {
        const dir = tmp();
        // An id of its own: the move can end after this test, and a read of the same id in the next test waits for it.
        const mark = await markedAnalysis(dir, "anc", "hung", false);
        const pipe = hungMarker(dir);
        const refusal = (): Promise<string> =>
            Promise.resolve(resolveWorkspaceRootPort(mark.analysisId)).then(
                () => "a root",
                (cause: unknown) => messageOf(cause),
            );
        const text = `waits for the folder ${join(dir, ".inflexa", "analyses", "hung")}, which does not answer`;
        try {
            for (const first of await Promise.all([refusal(), refusal()])) expect(first).toContain(text);

            // A later read does not touch the disk that does not answer.
            const again = Date.now();
            expect(await refusal()).toContain(text);
            expect(Date.now() - again).toBeLessThan(1_000);
        } finally {
            releaseHungMarker(pipe);
        }
    }, 15_000);

    test("scenario: another folder at the path of the analysis: the refusal gives no advice to delete a file there", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc", false);
        (await writeMarker(dir, "another-anchor"))._unsafeUnwrap();
        const tree = oldTree(dir, "qc");

        const refusal = await Promise.resolve(resolveWorkspaceRootPort(mark.analysisId)).then(
            () => "a root",
            (cause: unknown) => messageOf(cause),
        );

        expect(refusal).toContain("its home folder cannot be located");
        expect(refusal).not.toContain("elete the folder");
        expect(existsSync(tree)).toBe(true);
    });

    test("scenario: the person moved the folder: the read finds it by its marker, and the old input tree moves there", async () => {
        const [before, after] = [tmp(), tmp()];
        const mark = await markedAnalysis(before, "anc", "qc", false);
        (await writeMarker(after, "anc"))._unsafeUnwrap();
        // The search looks at the folder of each known anchor.
        insertAnchor({ id: "other", createdAt: 1, updatedAt: 1, cachedPath: after, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const tree = oldTree(after, "qc");

        expect(await resolveWorkspaceRootPort(mark.analysisId)).toBe(join(after, ".inflexa", "analyses", "qc"));
        expect(existsSync(tree)).toBe(false);
        expect(marks()).toEqual([]);
    });

    test("a refusal names the folder of the analysis now, and not an earlier one", async () => {
        const [before, after] = [tmp(), tmp()];
        const mark = await markedAnalysis(before, "anc", "qc");
        (await workspaceRootForAnalysisId(mark.analysisId))._unsafeUnwrap();
        (await writeMarker(after, "anc"))._unsafeUnwrap();
        const tree = oldTree(after, "qc");
        writeFileSync(join(after, ".inflexa", "legacy-inputs"), "a file at the name of the folder");
        updateAnchorCachedPath("anc", before, after)._unsafeUnwrap();

        await expect(resolveWorkspaceRootPort(mark.analysisId)).rejects.toThrow(`Move or delete the folder ${tree}`);
    });

    test("scenario: the folder of the analysis changes to a copy: the harness gets the new folder, with no old input tree", async () => {
        const [before, after] = [tmp(), tmp()];
        const mark = await markedAnalysis(before, "anc", "qc");
        oldTree(before, "qc");
        expect((await workspaceRootForAnalysisId(mark.analysisId))._unsafeUnwrap()).toBe(join(before, ".inflexa", "analyses", "qc"));
        (await writeMarker(after, "anc"))._unsafeUnwrap();
        const tree = oldTree(after, "qc");
        updateAnchorCachedPath("anc", before, after)._unsafeUnwrap();

        expect(await resolveWorkspaceRootPort(mark.analysisId)).toBe(join(after, ".inflexa", "analyses", "qc"));
        expect(existsSync(tree)).toBe(false);
    });

    test("scenario: a move in the earlier folder of the analysis does not end the mark of its new folder", async () => {
        const [before, after] = [tmp(), tmp()];
        const mark = await markedAnalysis(before, "anc", "qc");
        const earlier = oldTree(before, "qc");
        (await writeMarker(after, "anc"))._unsafeUnwrap();
        const tree = oldTree(after, "qc");
        // The attempt starts in this call, thus the folder changes while the attempt reads the earlier one.
        const move = moveLegacyInputs([mark], OPTS);
        updateAnchorCachedPath("anc", before, after)._unsafeUnwrap();
        await move;

        expect(existsSync(earlier)).toBe(false);
        expect(marks()).toEqual([mark.analysisId]);
        expect(await resolveWorkspaceRootPort(mark.analysisId)).toBe(join(after, ".inflexa", "analyses", "qc"));
        expect(existsSync(tree)).toBe(false);
    });

    test("an analysis whose anchor row is gone gives no root, also a root that was read before", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        (await workspaceRootForAnalysisId(mark.analysisId))._unsafeUnwrap();
        const conn = db()._unsafeUnwrap();
        conn.run("PRAGMA foreign_keys = OFF");
        conn.run("DELETE FROM anchors");
        conn.run("PRAGMA foreign_keys = ON");

        await expect(resolveWorkspaceRootPort(mark.analysisId)).rejects.toThrow("its home folder cannot be located");
    });

    test("a mark that the database keeps gives no root", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        db()._unsafeUnwrap().query("CREATE TRIGGER keep_marks BEFORE DELETE ON legacy_input_moves BEGIN SELECT RAISE(ABORT, 'kept'); END").run();

        const refusal = await Promise.resolve(resolveWorkspaceRootPort(mark.analysisId)).then(
            () => "a root",
            (cause: unknown) => messageOf(cause),
        );

        expect(refusal).toContain(join(dir, ".inflexa", "analyses", "qc", "data", "inputs"));
        expect(marks()).toEqual([mark.analysisId]);
    });

    test("scenario: a legacy folder that is a link gets no tree", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        const tree = oldTree(dir, "qc");
        const inside = join(dir, ".inflexa", "analyses", "qc", "notes");
        mkdirSync(inside, { recursive: true });
        symlinkSync(inside, join(dir, ".inflexa", "legacy-inputs"));

        const refusal = await Promise.resolve(resolveWorkspaceRootPort(mark.analysisId)).then(
            () => "a root",
            (cause: unknown) => messageOf(cause),
        );

        expect(refusal).toContain(`Move or delete the folder ${tree}`);
        expect(readdirSync(inside)).toEqual([]);
        expect(marks()).toEqual([mark.analysisId]);
    });

    test("a data/inputs folder of an analysis with no mark stays", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        db()._unsafeUnwrap().query("DELETE FROM legacy_input_moves").run();
        const tree = oldTree(dir, "qc");

        await resolveWorkspaceRootPort(mark.analysisId);

        expect(existsSync(join(tree, "counts.csv"))).toBe(true);
    });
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

    test("scenario: each open of a chat adds no work for a move that waits on a disk", async () => {
        const away = tmp();
        const waiting = await markedAnalysis(away, "anc-away", "away", false);
        const pipe = hungMarker(away);
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc");
        const opens = Array.from({ length: 4 }, () => moveLegacyInputs([waiting], { deadlineMs: 60_000 }));
        try {
            const outcome = await Promise.race([
                moveLegacyInputs([mark], { deadlineMs: 60_000 }).then(() => "ended"),
                Promise.sleep(2_000).then(() => "no place in the queue"),
            ]);

            expect(outcome).toBe("ended");
            expect(marks()).toEqual([waiting.analysisId]);
        } finally {
            releaseHungMarker(pipe);
            await Promise.all(opens);
        }
    });

    test("a marker read that does not answer frees its slot at the deadline, and a second call starts no second attempt", async () => {
        const dir = tmp();
        const mark = await markedAnalysis(dir, "anc", "qc", false);
        const pipe = hungMarker(dir);
        try {
            const started = Date.now();
            await moveLegacyInputs([mark], { deadlineMs: 50 });
            // The attempt still waits on the pipe.
            await moveLegacyInputs([mark], { deadlineMs: 50 });
            expect(Date.now() - started).toBeLessThan(5_000);
            expect(marks()).toEqual([mark.analysisId]);
        } finally {
            releaseHungMarker(pipe);
        }
    });
});
