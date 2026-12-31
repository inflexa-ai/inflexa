import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { errAsync, okAsync } from "neverthrow";

import { asStr256 } from "../../lib/types.ts";
import { buildWorkspace } from "../../test_support/builders.ts";
import { dialogHostNode } from "../../test_support/dialog_harness.tsx";
import { flatFrame, settleFrame } from "../../test_support/tui.ts";
import type { Analysis } from "../../types/analysis.ts";
import { deleteAnalysisWith, DeleteAnalysisFilesDialog, type AnalysisDeleteOpts } from "../commands.tsx";
import { dialogClear, dialogPush } from "../components/dialog/dialog_host.tsx";

const ANALYSIS: Analysis = { id: "a1", createdAt: 0, updatedAt: 0, name: asStr256("rna-seq"), slug: "rna-seq", anchorId: "anchor-1", projectId: "p1" };

afterEach(() => dialogClear());

test("the permanent delete tells where the copies of an earlier version stay, before the person decides", async () => {
    const setup = await testRender(dialogHostNode(buildWorkspace({ analysis: ANALYSIS })), { width: 80, height: 24 });
    try {
        dialogPush(() => <DeleteAnalysisFilesDialog analysis={ANALYSIS} onDecided={() => {}} />);
        await settleFrame(setup, 20);
        setup.mockInput.pressArrow("down");
        await settleFrame(setup, 20);

        const text = flatFrame(setup.captureCharFrame());
        expect(text).toContain("Thiscannotbeundone.");
        expect(text).toContain("thecopiesin.inflexa/legacy-inputs/stay");
    } finally {
        setup.renderer.destroy();
    }
});

const UNREACHABLE = "The folder of this analysis cannot be reached now. Connect the drive, then delete it again.";

/** A server that refuses each delete until the person says that the folder is lost. */
function lostFolder(): { opts: AnalysisDeleteOpts; folders: (string | undefined)[]; notices: string[] } {
    const folders: (string | undefined)[] = [];
    const notices: string[] = [];
    const opts: AnalysisDeleteOpts = {
        deleteAnalysis: (_id, _workspace, folder) => {
            folders.push(folder);
            return folder === "lost"
                ? okAsync({ deleted: true, workspace: { kind: "left" }, export: "written", exportPath: "/data/rna-seq.json" })
                : errAsync({ type: "http", status: 409, body: { error: "conflict", message: UNREACHABLE, details: { reason: "folder_unreachable" } } });
        },
        slowAfterMs: 60_000,
        nextAnalysis: () => Promise.resolve(null),
        openAnalysis: () => Promise.resolve(),
        notify: ({ text }) => {
            notices.push(text);
        },
    };
    return { opts, folders, notices };
}

test("a folder that cannot be reached asks a second question, and only its answer deletes without the folder", async () => {
    const ws = buildWorkspace({ analysis: ANALYSIS, openDialog: dialogPush, closeDialog: () => dialogClear(), quit: () => Promise.resolve() });
    const setup = await testRender(dialogHostNode(ws), { width: 80, height: 24 });
    try {
        const { opts, folders, notices } = lostFolder();
        await deleteAnalysisWith(ws, ANALYSIS, "archive", opts);
        await settleFrame(setup, 20);
        expect(flatFrame(setup.captureCharFrame())).toContain("cannotbereachednow.");
        expect(folders).toStrictEqual([undefined]);

        // "cancel" is the active choice, thus an accidental enter deletes nothing.
        setup.mockInput.pressEnter();
        await settleFrame(setup, 20);
        expect(folders).toStrictEqual([undefined]);

        await deleteAnalysisWith(ws, ANALYSIS, "archive", opts);
        await settleFrame(setup, 20);
        setup.mockInput.pressArrow("right");
        await settleFrame(setup, 20);
        setup.mockInput.pressEnter();
        await settleFrame(setup, 20);
        expect(folders).toEqual([undefined, undefined, "lost"]);
        expect(notices.at(-1)).toContain("its provenance is at /data/rna-seq.json");
    } finally {
        setup.renderer.destroy();
    }
});
