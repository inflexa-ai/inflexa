import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { provLog } from "../../prov/log_store.ts";
import { freshDb } from "../../../test_support/db.ts";
import { hungMarker, releaseHungMarker } from "../../../test_support/hung_marker.ts";
import { shortenLimit } from "../../../test_support/until.ts";
import { MARKER_READ_LIMIT_MS, anchorNewFolder, classifyMarkerSighting, getOrCreateAnchorForCwd, giveCopyNewIdentity, resolveAnchor } from "../anchor.ts";
import * as fs from "../../../lib/fs.ts";
import { canonicalPathAsync, markerPath } from "../../../lib/paths.ts";
import * as markers from "../marker.ts";
import { readMarker, writeMarker } from "../marker.ts";
import { insertAnchor } from "../../../db/primary_mutation.ts";
import { getAnchor, listAnchors } from "../../../db/primary_query.ts";
import { reclaimDeadAnchors, relocateAnchorPrefix, repairAnchorAt } from "../backstop.ts";
import type { Anchor, AnchorMarker } from "../../../types/anchor.ts";

const created: string[] = [];

function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), "inflexa-anchor-"));
    created.push(dir);
    return dir;
}

function insertAnchorRow(id: string, cachedPath: string): void {
    const row: Anchor = { id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 };
    insertAnchor(row)._unsafeUnwrap();
}

function marker(anchorId: string): AnchorMarker {
    return { schemaVersion: 1, anchorId };
}

beforeEach(() => {
    freshDb();
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

describe("resolveAnchor", () => {
    test("step 1 — returns the cached path when it still holds the marker", async () => {
        const dir = tmp();
        (await writeMarker(dir, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", dir);
        expect((await resolveAnchor("A1", { searchRoots: [dir] }))._unsafeUnwrap()?.path).toBe(dir);
    });

    test("missing row — resolves to null (a marker/DB desync is not an error)", async () => {
        // No anchor row: the user deleted/edited their local DB while a marker still references it.
        // resolveAnchor must degrade to null, NOT a query_failed error, or bare `inflexa` crashes.
        // _unsafeUnwrap throws on an Err, so a null return proves both "is ok" and "value is null".
        expect((await resolveAnchor("ghost", { searchRoots: [tmp()] }))._unsafeUnwrap()).toBeNull();
    });

    test("step 2 — self-heals to a search root that holds the marker after a move", async () => {
        const moved = tmp();
        const stale = tmp(); // cached path, marker no longer here
        (await writeMarker(moved, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", stale);

        const result = (await resolveAnchor("A1", { searchRoots: [moved] }))._unsafeUnwrap();
        expect(result?.path).toBe(await canonicalPathAsync(moved));
        // The drifted cached path was healed to the new (canonical) location.
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(await canonicalPathAsync(moved));
    });

    test("step 3 — leaves path null when the marker can't be located (never guesses)", async () => {
        const gone = tmp();
        insertAnchorRow("A1", gone);
        rmSync(gone, { recursive: true, force: true }); // cached path gone, no marker anywhere
        const elsewhere = tmp(); // a search root with no matching marker

        expect((await resolveAnchor("A1", { searchRoots: [elsewhere] }))._unsafeUnwrap()?.path).toBeNull();
    });

    test("a marker read that does not answer counts as no match, and the resolve ends", async () => {
        shortenLimit(MARKER_READ_LIMIT_MS);
        const hung = tmp();
        const pipe = hungMarker(hung);
        insertAnchorRow("A1", hung);
        try {
            expect((await resolveAnchor("A1", { searchRoots: [tmp()] }))._unsafeUnwrap()?.path).toBeNull();
        } finally {
            releaseHungMarker(pipe);
        }
    }, 10_000);

    test("step 3 — a miss is remembered: the same resolve does not search the known folders again", async () => {
        const gone = tmp();
        insertAnchorRow("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        const known = tmp();
        insertAnchorRow("B1", known);
        const elsewhere = tmp();
        expect((await resolveAnchor("A1", { searchRoots: [elsewhere] }))._unsafeUnwrap()?.path).toBeNull();

        // The folder of A1 now sits at a known anchor folder, which only the search reads.
        (await writeMarker(known, "A1"))._unsafeUnwrap();
        const remembered = (await resolveAnchor("A1", { searchRoots: [elsewhere] }))._unsafeUnwrap();
        expect([remembered?.path, remembered?.notFound]).toStrictEqual([null, undefined]);
        // A resolve from different roots searches a different set of folders.
        expect((await resolveAnchor("A1", { searchRoots: [tmp()] }))._unsafeUnwrap()?.path).toBe(await canonicalPathAsync(known));
    });
});

describe("classifyMarkerSighting", () => {
    test("ok — no existing anchor row to conflict with", async () => {
        expect((await classifyMarkerSighting(tmp(), marker("ghost")))._unsafeUnwrap()).toEqual({ kind: "ok" });
    });

    test("ok — the marker is sighted at the anchor's known location", async () => {
        const dir = await canonicalPathAsync(tmp());
        insertAnchorRow("A1", dir);
        expect((await classifyMarkerSighting(dir, marker("A1")))._unsafeUnwrap()).toEqual({ kind: "ok" });
    });

    test("copy — the original cached path still holds the same marker", async () => {
        const original = tmp();
        const copy = tmp();
        (await writeMarker(original, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", original);
        expect((await classifyMarkerSighting(copy, marker("A1")))._unsafeUnwrap()).toEqual({ kind: "copy", original });
    });

    test("move — a new folder at the old path, with no marker, is not the original", async () => {
        const reused = tmp();
        const moved = tmp();
        insertAnchorRow("A1", reused);
        expect((await classifyMarkerSighting(moved, marker("A1")))._unsafeUnwrap()).toEqual({ kind: "move", from: reused });
    });

    test("move — the original cached path is gone", async () => {
        const gone = tmp();
        const moved = tmp();
        insertAnchorRow("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        expect((await classifyMarkerSighting(moved, marker("A1")))._unsafeUnwrap()).toEqual({ kind: "move", from: gone });
    });

    test("move, not copy — the recorded path is another path of the same folder", async () => {
        const dir = await canonicalPathAsync(tmp());
        (await writeMarker(dir, "A1"))._unsafeUnwrap();
        const alias = join(tmp(), "alias");
        symlinkSync(dir, alias);
        insertAnchorRow("A1", alias);
        expect((await classifyMarkerSighting(dir, marker("A1")))._unsafeUnwrap()).toEqual({ kind: "move", from: alias });
        expect((await giveCopyNewIdentity(dir))._unsafeUnwrapErr()).toEqual({ type: "not_a_copy", dir });
        expect((await getOrCreateAnchorForCwd(dir))._unsafeUnwrap()).toMatchObject({ id: "A1", cachedPath: dir });
    });

    test.each([
        ["gives no answer", () => new Promise<null>(() => undefined)],
        ["gives an error", () => Promise.resolve(null)],
    ])(
        "unverified — the real path of the recorded folder %s after its marker did, thus no marker is replaced",
        async (_state, answer) => {
            const dir = await canonicalPathAsync(tmp());
            (await writeMarker(dir, "A1"))._unsafeUnwrap();
            const alias = join(tmp(), "alias");
            symlinkSync(dir, alias);
            insertAnchorRow("A1", alias);
            const spy = spyOn(fs, "realPathOf").mockImplementation(answer);
            const outcome = await giveCopyNewIdentity(dir);
            spy.mockRestore();
            expect(outcome._unsafeUnwrapErr()).toEqual({ type: "original_unverified", dir, original: alias });
            expect((await readMarker(dir))._unsafeUnwrap()).toEqual(marker("A1"));
        },
        10_000,
    );

    test("copy — the drive of the original connects while the look at the original runs", async () => {
        const disk = tmp();
        const original = join(disk, "study");
        mkdirSync(original);
        (await writeMarker(original, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", original);
        renameSync(original, `${disk}-away`);
        created.push(`${disk}-away`);
        const spy = spyOn(fs, "isEmptyFolder").mockImplementation(() => {
            renameSync(`${disk}-away`, original);
            spy.mockRestore();
            return okAsync(false);
        });
        expect((await classifyMarkerSighting(tmp(), marker("A1")))._unsafeUnwrap()).toEqual({ kind: "copy", original });
    });
});

describe("a duplicated project folder", () => {
    /** `cp -r original copy`: the copy carries the marker of the original, and the row still points at the original. */
    async function duplicate(): Promise<{ original: string; copy: string }> {
        const original = await canonicalPathAsync(tmp());
        const copy = await canonicalPathAsync(tmp());
        (await writeMarker(original, "A1"))._unsafeUnwrap();
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", original);
        return { original, copy };
    }

    test("the ensure of the copy refuses it and leaves the anchor at the original", async () => {
        const { original, copy } = await duplicate();
        expect((await getOrCreateAnchorForCwd(copy))._unsafeUnwrapErr()).toEqual({ type: "folder_is_copy", dir: copy, original });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
    });

    test("the ensure of a moved folder still heals the cached path", async () => {
        const reused = tmp();
        const moved = await canonicalPathAsync(tmp());
        (await writeMarker(moved, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", reused);
        expect((await getOrCreateAnchorForCwd(moved))._unsafeUnwrap().cachedPath).toBe(moved);
    });

    test("a new identity gives the copy its own marker and anchor, and the original keeps its own", async () => {
        const { original, copy } = await duplicate();
        const outcome = (await giveCopyNewIdentity(copy))._unsafeUnwrap();
        expect(outcome).toMatchObject({ previousAnchorId: "A1", path: copy, original });
        expect(outcome.anchorId).not.toBe("A1");
        expect((await readMarker(copy))._unsafeUnwrap()?.anchorId).toBe(outcome.anchorId);
        expect((await readMarker(original))._unsafeUnwrap()).toEqual(marker("A1"));
        expect(getAnchor(outcome.anchorId)._unsafeUnwrap()?.cachedPath).toBe(copy);
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
        expect((await classifyMarkerSighting(copy, marker(outcome.anchorId)))._unsafeUnwrap()).toEqual({ kind: "ok" });
    });

    test("a new identity refuses a folder that is not a copy, and changes nothing", async () => {
        const dir = await canonicalPathAsync(tmp());
        (await writeMarker(dir, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", dir);
        expect((await giveCopyNewIdentity(dir))._unsafeUnwrapErr()).toEqual({ type: "not_a_copy", dir });
        expect((await readMarker(dir))._unsafeUnwrap()?.anchorId).toBe("A1");
    });
});

// A read that does not answer in the time limit is unknown, never a "no": the folder can be the original on a
// share that sleeps, and a "no" there would give its identity to a local copy.
describe("a marker read that does not answer", () => {
    const pipes: string[] = [];

    beforeEach(() => {
        shortenLimit(MARKER_READ_LIMIT_MS);
    });

    afterEach(() => {
        for (const pipe of pipes) releaseHungMarker(pipe);
        pipes.length = 0;
    });

    /** A tracked original on a share that does not answer, and a local copy of it. */
    async function hungOriginal(): Promise<{ original: string; copy: string }> {
        const original = await canonicalPathAsync(tmp());
        pipes.push(hungMarker(original));
        insertAnchorRow("A1", original);
        const copy = await canonicalPathAsync(tmp());
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        return { original, copy };
    }

    test("the sighting of the copy is unverified, not a move", async () => {
        const { original, copy } = await hungOriginal();
        expect((await classifyMarkerSighting(copy, marker("A1")))._unsafeUnwrap()).toEqual({ kind: "unverified", original });
    }, 10_000);

    test("the ensure of the copy refuses it and does not heal the row", async () => {
        const { original, copy } = await hungOriginal();
        expect((await getOrCreateAnchorForCwd(copy))._unsafeUnwrapErr()).toEqual({ type: "original_unverified", dir: copy, original });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
    }, 10_000);

    test("a resolve from inside the copy does not heal the row to the copy", async () => {
        const { original, copy } = await hungOriginal();
        expect((await resolveAnchor("A1", { searchRoots: [copy] }))._unsafeUnwrap()?.path).toBeNull();
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
    }, 10_000);

    // The original is on a drive, and a link to nothing stands for a drive that is not connected.
    describe.each<[string, (disk: string) => void, (disk: string) => void]>([
        ["gives an error", (disk) => chmodSync(join(disk, "study"), 0o000), (disk) => chmodSync(join(disk, "study"), 0o755)],
        ["has a damaged marker", (disk) => writeFileSync(markerPath(join(disk, "study")), "{"), () => undefined],
        ["is on a drive that is not connected", (disk) => renameSync(disk, `${disk}-away`), (disk) => renameSync(`${disk}-away`, disk)],
    ])("while the original %s", (_state, spoil, restore) => {
        let disk = "";
        let original = "";
        let copy = "";

        beforeEach(async () => {
            disk = tmp();
            const drive = join(tmp(), "drive");
            symlinkSync(disk, drive);
            original = join(drive, "study");
            mkdirSync(original);
            (await writeMarker(original, "A1"))._unsafeUnwrap();
            insertAnchorRow("A1", original);
            copy = await canonicalPathAsync(tmp());
            (await writeMarker(copy, "A1"))._unsafeUnwrap();
            spoil(disk);
        });

        afterEach(() => {
            restore(disk);
        });

        test("a resolve from inside the copy does not heal the row", async () => {
            expect((await resolveAnchor("A1", { searchRoots: [copy] }))._unsafeUnwrap()).toMatchObject({ path: null, unreachable: true });
            expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
        });

        test("a search that finds only the copy does not heal the row", async () => {
            insertAnchorRow("B1", copy);
            expect((await resolveAnchor("A1", { searchRoots: [tmp()] }))._unsafeUnwrap()).toMatchObject({ path: null, unreachable: true });
            expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
        });

        test("the sighting of the copy is unverified, not a move", async () => {
            expect((await classifyMarkerSighting(copy, marker("A1")))._unsafeUnwrap()).toEqual({ kind: "unverified", original });
        });

        test("the ensure, a repair, and a new identity of the copy are refused, and nothing changes", async () => {
            const before = listAnchors()._unsafeUnwrap();
            const refused = { type: "original_unverified", dir: copy, original } as const;
            expect((await getOrCreateAnchorForCwd(copy))._unsafeUnwrapErr()).toEqual(refused);
            expect((await repairAnchorAt(copy, { dryRun: false }))._unsafeUnwrapErr()).toEqual(refused);
            expect((await giveCopyNewIdentity(copy))._unsafeUnwrapErr()).toEqual(refused);
            expect(listAnchors()._unsafeUnwrap()).toEqual(before);
            expect((await readMarker(copy))._unsafeUnwrap()?.anchorId).toBe("A1");
        });

        test("a relocation by the recorded path points the anchor at the folder", () => {
            relocateAnchorPrefix(original, copy, { dryRun: false })._unsafeUnwrap();
            expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(copy);
        });
    });

    test("the search does not count a single hit as unique while a candidate is unknown", async () => {
        const gone = tmp();
        insertAnchorRow("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        const asleep = await canonicalPathAsync(tmp());
        pipes.push(hungMarker(asleep));
        insertAnchorRow("B1", asleep);
        const copy = await canonicalPathAsync(tmp());
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        insertAnchorRow("C1", copy);

        expect((await resolveAnchor("A1", { searchRoots: [tmp()] }))._unsafeUnwrap()?.path).toBeNull();
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(gone);
    }, 10_000);

    test("a search with an unknown candidate is not remembered as a miss", async () => {
        const gone = tmp();
        insertAnchorRow("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        const asleep = await canonicalPathAsync(tmp());
        const pipe = hungMarker(asleep);
        insertAnchorRow("B1", asleep);
        const roots = [tmp()];
        const unknown = (await resolveAnchor("A1", { searchRoots: roots }))._unsafeUnwrap();
        expect([unknown?.path, unknown?.notFound]).toEqual([null, { unclear: [{ path: asleep, reason: "no_answer" }] }]);

        // The share wakes up, and it holds the folder of A1.
        releaseHungMarker(pipe);
        rmSync(join(asleep, ".inflexa"), { recursive: true, force: true });
        (await writeMarker(asleep, "A1"))._unsafeUnwrap();
        expect((await resolveAnchor("A1", { searchRoots: roots }))._unsafeUnwrap()?.path).toBe(asleep);
    }, 10_000);

    test("a folder with a read that waits gets no second read", async () => {
        const asleep = await canonicalPathAsync(tmp());
        const pipe = hungMarker(asleep);
        insertAnchorRow("A1", asleep);
        expect((await resolveAnchor("A1", { searchRoots: [tmp()] }))._unsafeUnwrap()?.path).toBeNull();

        // The first read still waits on the pipe. A plain marker of A1 now takes its name: a second read would
        // see it, and the resolve that joins the read that waits does not.
        const moved = `${pipe}.waiting`;
        renameSync(pipe, moved);
        pipes.push(moved);
        writeFileSync(pipe, JSON.stringify(marker("A1")));
        expect((await resolveAnchor("A1", { searchRoots: [tmp()] }))._unsafeUnwrap()?.path).toBeNull();
    }, 10_000);
});

describe("a relocation while the original is read", () => {
    /** The folder of A1 left `from`. In the time of the first read of `from`, a person relocates it to `chosen`, which has no marker. `other` has one. */
    async function relocatedDuringRead(): Promise<{ chosen: string; other: string }> {
        const from = await canonicalPathAsync(tmp());
        insertAnchorRow("A1", from);
        const chosen = await canonicalPathAsync(tmp());
        const other = await canonicalPathAsync(tmp());
        (await writeMarker(other, "A1"))._unsafeUnwrap();
        relocateOnRead(from, chosen);
        return { chosen, other };
    }

    function relocateOnRead(from: string, to: string): void {
        const read = markers.readMarkerStrict;
        const spy = spyOn(markers, "readMarkerStrict").mockImplementation((dir) => {
            if (dir === from) {
                relocateAnchorPrefix(from, to, { dryRun: false })._unsafeUnwrap();
                spy.mockRestore();
            }
            return read(dir);
        });
    }

    test("the ensure of the other folder is refused, and the relocation stays (scenario: A relocation while the original is read)", async () => {
        const { chosen, other } = await relocatedDuringRead();
        expect((await getOrCreateAnchorForCwd(other))._unsafeUnwrapErr()).toEqual({ type: "original_unverified", dir: other, original: chosen });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(chosen);
    });

    test("a repair of the other folder is refused, and the relocation stays", async () => {
        const { chosen, other } = await relocatedDuringRead();
        expect((await repairAnchorAt(other, { dryRun: false }))._unsafeUnwrapErr()).toEqual({ type: "original_unverified", dir: other, original: chosen });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(chosen);
    });

    test("a resolve from inside the other folder does not heal, and the relocation stays", async () => {
        const { chosen, other } = await relocatedDuringRead();
        expect((await resolveAnchor("A1", { searchRoots: [other] }))._unsafeUnwrap()).toMatchObject({
            anchor: { cachedPath: chosen },
            path: null,
            unreachable: true,
        });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(chosen);
    });

    test("a relocation to the same folder is no conflict", async () => {
        const from = await canonicalPathAsync(tmp());
        insertAnchorRow("A1", from);
        const moved = await canonicalPathAsync(tmp());
        (await writeMarker(moved, "A1"))._unsafeUnwrap();
        relocateOnRead(from, moved);
        expect((await getOrCreateAnchorForCwd(moved))._unsafeUnwrap().cachedPath).toBe(moved);
    });
});

describe("a new identity for a copy", () => {
    test("two requests at the same time mint one identity", async () => {
        const original = await canonicalPathAsync(tmp());
        const copy = await canonicalPathAsync(tmp());
        (await writeMarker(original, "A1"))._unsafeUnwrap();
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", original);

        const outcome = (path: string): Promise<string> =>
            giveCopyNewIdentity(path).match(
                () => "ok",
                (e) => e.type,
            );
        const both = await Promise.all([outcome(copy), outcome(copy)]);
        expect(both.sort()).toEqual(["not_a_copy", "ok"]);
        expect(listAnchors()._unsafeUnwrap()).toHaveLength(2);
    });

    test("waits for the shared folder lock before replacing the marker", async () => {
        const { lockFolder } = await import("../../project/project.ts");
        const original = await canonicalPathAsync(tmp());
        const copy = await canonicalPathAsync(tmp());
        (await writeMarker(original, "A1"))._unsafeUnwrap();
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        insertAnchorRow("A1", original);

        const release = await lockFolder(copy);
        let settled = false;
        const pending = giveCopyNewIdentity(copy).map((outcome) => {
            settled = true;
            return outcome;
        });
        await Promise.sleep(50);
        expect(settled).toBe(false);
        release();
        expect((await pending).isOk()).toBe(true);
    });
});

describe("the search misses of a pruned anchor", () => {
    test("go with the anchor, thus an anchor of the same id searches again", async () => {
        const gone = tmp();
        insertAnchorRow("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        const known = await canonicalPathAsync(tmp());
        insertAnchorRow("B1", known);
        const roots = [tmp()];
        expect((await resolveAnchor("A1", { searchRoots: roots }))._unsafeUnwrap()?.path).toBeNull();

        (
            await reclaimDeadAnchors(
                [{ anchorId: "A1", path: gone, analyses: [] }],
                () => errAsync({ type: "connection_failed", op: "test", cause: "no purge" }),
                () => Promise.resolve([]),
                provLog,
                () => okAsync({ outcome: "none", exportedHead: null, chainHash: null }),
            )
        )._unsafeUnwrap();

        // The marker comes back on disk, and a deliberate action makes the row again from it.
        insertAnchorRow("A1", gone);
        (await writeMarker(known, "A1"))._unsafeUnwrap();
        expect((await resolveAnchor("A1", { searchRoots: roots }))._unsafeUnwrap()?.path).toBe(known);
    });
});

describe("anchorNewFolder", () => {
    /** Anchor a new folder, and run `meanwhile` after the `mkdir` of its `.inflexa` and before the next step. */
    async function anchorWith(dir: string, meanwhile: () => void): ReturnType<typeof anchorNewFolder> {
        const anchored = anchorNewFolder(dir, "new");
        // The `mkdir` runs on another thread, and its answer waits for this thread, thus nothing runs between the loop and `meanwhile`.
        const limit = Date.now() + 2_000;
        while (!existsSync(join(dir, ".inflexa")) && Date.now() < limit);
        meanwhile();
        return await anchored;
    }

    test("gives the folder the id of the caller", async () => {
        const dir = tmp();
        expect((await anchorNewFolder(dir, "new"))._unsafeUnwrap()).toMatchObject({ id: "new", markerWritten: true });
        expect((await readMarker(dir))._unsafeUnwrap()).toEqual(marker("new"));
        expect(getAnchor("new")._unsafeUnwrap()?.cachedPath).toBe(await canonicalPathAsync(dir));
    });

    test("a marker that appears after the mkdir is refused, and it stays as it is", async () => {
        const dir = tmp();
        const text = JSON.stringify(marker("foreign"));

        const anchored = await anchorWith(dir, () => {
            writeFileSync(markerPath(dir), text);
        });

        expect(anchored._unsafeUnwrapErr()).toMatchObject({ type: "folder_unusable", cause: { type: "marker_write_failed", cause: { code: "EEXIST" } } });
        expect(readFileSync(markerPath(dir), "utf8")).toBe(text);
        expect(listAnchors()._unsafeUnwrap()).toEqual([]);
    });

    test("a link that appears after the mkdir is refused, and nothing is written through it", async () => {
        const dir = tmp();
        const target = join(tmp(), "target");

        const anchored = await anchorWith(dir, () => {
            symlinkSync(target, markerPath(dir));
        });

        expect(anchored._unsafeUnwrapErr()).toMatchObject({ type: "folder_unusable", cause: { type: "marker_write_failed", cause: { code: "EEXIST" } } });
        expect(existsSync(target)).toBe(false);
        expect(listAnchors()._unsafeUnwrap()).toEqual([]);
    });
});
