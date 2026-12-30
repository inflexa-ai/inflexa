import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { okAsync } from "neverthrow";

import { DEFAULT_CLIENT_OPTS } from "../../client/api.ts";
import { present } from "../../lib/present.ts";
import { __setReleaseTrustJsonForTest } from "../../modules/prov/verify_file.ts";
import { buildAnalysis, buildWorkspace } from "../../test_support/builders.ts";
import { logServiceFixture, writeBundleDir } from "../../test_support/bundle_dir.ts";
import { dialogHostNode } from "../../test_support/dialog_harness.tsx";
import { flatFrame, settleFrame } from "../../test_support/tui.ts";
import { commands } from "../commands.tsx";
import { dialogClear, dialogPush } from "../components/dialog/dialog_host.tsx";

afterEach(() => {
    dialogClear();
    __setReleaseTrustJsonForTest(null);
});

test("Verify provenance (export) opens the verdict of a bundle with its trust source visible in 24 rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-export-dialog-"));
    writeBundleDir(dir, logServiceFixture.files);
    __setReleaseTrustJsonForTest(JSON.stringify(logServiceFixture.trust));
    const discover = spyOn(DEFAULT_CLIENT_OPTS, "discover").mockImplementation(() => okAsync({ baseUrl: "http://server.test", token: "t" }));
    const fetch = spyOn(DEFAULT_CLIENT_OPTS, "fetch").mockImplementation(() => Promise.resolve(Response.json({ entries: [{ path: dir, degraded: false }] })));
    const workspace = buildWorkspace({ analysis: buildAnalysis(), openDialog: dialogPush });
    const setup = await testRender(dialogHostNode(workspace), { width: 80, height: 24 });
    try {
        await present(commands.find((c) => c.id === "prov.verify-export")).run(workspace);
        await settleFrame(setup, 20);

        const text = flatFrame(setup.captureCharFrame());
        expect(text).toContain("Trust:ofthisrelease.");
        expect(text).toContain("Confirmed.Noreceiptwascompared.");
    } finally {
        setup.renderer.destroy();
        discover.mockRestore();
        fetch.mockRestore();
        rmSync(dir, { recursive: true, force: true });
    }
});
