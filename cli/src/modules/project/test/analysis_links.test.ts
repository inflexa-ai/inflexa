import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { insertAnchor } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { openWithNoLink } from "../../../server/routes/files.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { invalidateWorkspaceRoot, workspaceRootForAnalysisId } from "../../analysis/output.ts";
import { writeMarker } from "../../anchor/marker.ts";
import { analysisPathOf, DEFAULT_LINK_READS, type LinkReads } from "../analysis_links.ts";

// A script of an agent swaps a file or a folder for a link while the server walks a path.

let base = "";
let outside = "";
let workspace = "";

beforeEach(async () => {
    freshDb();
    // The workspace-root memo is process state that outlives freshDb().
    invalidateWorkspaceRoot();
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-analysis-links-")));
    outside = join(base, "outside");
    const home = join(base, "home");
    for (const folder of [outside, home]) mkdirSync(folder);
    writeFileSync(join(outside, "a.csv"), "outside");
    (await writeMarker(home, "A1"))._unsafeUnwrap();
    insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
    workspace = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
    mkdirSync(join(workspace, "runs"), { recursive: true });
    writeFileSync(join(workspace, "runs", "a.csv"), "inside");
});

afterEach(() => {
    invalidateWorkspaceRoot();
    rmSync(base, { recursive: true, force: true });
});

/** The reads of the disk, with `swap` one time right after the `lstat` of `path`. */
function swapAfterLstat(path: string, swap: () => void): LinkReads {
    let done = false;
    return {
        ...DEFAULT_LINK_READS,
        lstat: async (asked) => {
            const stats = await DEFAULT_LINK_READS.lstat(asked);
            if (asked === path && !done) {
                done = true;
                swap();
            }
            return stats;
        },
    };
}

test("a file that becomes a link to outside after its test: the open refuses the path", async () => {
    const path = join(workspace, "runs", "a.csv");
    const reads = swapAfterLstat(path, () => {
        rmSync(path);
        symlinkSync(join(outside, "a.csv"), path);
    });
    expect((await analysisPathOf("a1", path, reads))._unsafeUnwrap()).toEqual({ type: "at", path });
    await expect(openWithNoLink(path)).rejects.toMatchObject({ code: "ELOOP" });
});

test("a folder that becomes a link to outside after its test: the open refuses the path", async () => {
    const path = join(workspace, "runs", "a.csv");
    const reads = swapAfterLstat(join(workspace, "runs"), () => {
        renameSync(join(workspace, "runs"), join(workspace, "moved"));
        symlinkSync(outside, join(workspace, "runs"));
    });
    expect((await analysisPathOf("a1", path, reads))._unsafeUnwrap()).toEqual({ type: "at", path });
    await expect(openWithNoLink(path)).rejects.toMatchObject({ code: "ELOOP" });
});

test("a link whose folder becomes a link after the test of the link still counts as a link of the workspace", async () => {
    const path = join(workspace, "runs", "link.csv");
    symlinkSync(join(outside, "a.csv"), path);
    symlinkSync(join(outside, "a.csv"), join(outside, "link.csv"));
    const reads = swapAfterLstat(path, () => {
        renameSync(join(workspace, "runs"), join(workspace, "moved"));
        symlinkSync(outside, join(workspace, "runs"));
    });
    expect((await analysisPathOf("a1", path, reads))._unsafeUnwrap()).toEqual({ type: "outside_project" });
});

test("the target of a link of the workspace that becomes a link to outside after the walk is refused", async () => {
    const path = join(workspace, "runs", "link.csv");
    const target = join(workspace, "runs", "a.csv");
    symlinkSync(target, path);
    const reads = swapAfterLstat(target, () => {
        rmSync(target);
        symlinkSync(join(outside, "a.csv"), target);
    });
    expect((await analysisPathOf("a1", path, reads))._unsafeUnwrap()).toEqual({ type: "outside_project" });
});

test("an unknown analysis gives null", async () => {
    expect((await analysisPathOf("none", join(outside, "a.csv")))._unsafeUnwrap()).toBeNull();
});

test("a link of the workspace leads to a file of a folder source, and not to a hidden folder of it", async () => {
    attachTestSource("a1", outside, true);
    mkdirSync(join(outside, ".inflexa"));
    writeFileSync(join(outside, ".inflexa", "a.csv"), "hidden");
    symlinkSync(join(outside, "a.csv"), join(workspace, "runs", "data.csv"));
    symlinkSync(join(outside, ".inflexa", "a.csv"), join(workspace, "runs", "hidden.csv"));
    expect((await analysisPathOf("a1", join(workspace, "runs", "data.csv")))._unsafeUnwrap()).toEqual({ type: "at", path: join(outside, "a.csv") });
    expect((await analysisPathOf("a1", join(workspace, "runs", "hidden.csv")))._unsafeUnwrap()).toEqual({ type: "outside_project" });

    mkdirSync(join(outside, "cells.zarr", ".zattrs"), { recursive: true });
    writeFileSync(join(outside, "cells.zarr", ".zgroup"), "{}");
    symlinkSync(join(outside, "cells.zarr"), join(workspace, "runs", "cells.zarr"));
    expect((await analysisPathOf("a1", join(workspace, "runs", "cells.zarr", ".zgroup")))._unsafeUnwrap()).toEqual({
        type: "at",
        path: join(outside, "cells.zarr", ".zgroup"),
    });
    expect((await analysisPathOf("a1", join(workspace, "runs", "cells.zarr", ".zattrs")))._unsafeUnwrap()).toEqual({ type: "outside_project" });
});
