import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";

import { asStr256 } from "../../lib/types.ts";
import { buildWorkspace } from "../../test_support/builders.ts";
import { dialogHostNode } from "../../test_support/dialog_harness.tsx";
import { flatFrame, settleFrame } from "../../test_support/tui.ts";
import type { Analysis } from "../../types/analysis.ts";
import { DeleteAnalysisFilesDialog } from "../commands.tsx";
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
