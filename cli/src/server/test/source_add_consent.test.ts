import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAnalysis } from "../../client/analyses.ts";
import { probeSources } from "../../client/sources.ts";
import { writeSourceState } from "../../db/primary_mutation.ts";
import { getAnalysis, getProjectSource, listItemsOfSource } from "../../db/primary_query.ts";
import { runCliAsync } from "../../test_support/cli.ts";
import { freshDb } from "../../test_support/db.ts";
import { startTestServer, type TestServer } from "../../test_support/server.ts";
import { NO_PROOF } from "../../test_support/source_store.ts";

// `inflexa source add` through the routes of a test server in this process. The state of the item comes from the
// database of this process, because no route writes the state of a pass.

let server: TestServer;
let dir = "";

beforeEach(() => {
    freshDb();
    server = startTestServer();
    dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-consent-")));
});

afterEach(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
});

/** The source of the project of `analysisId`, and the consent of each of its items. */
function consents(analysisId: string): { sourceId: string; copyAllowed: boolean[] } {
    const source = getProjectSource(getAnalysis(analysisId)._unsafeUnwrap()?.projectId ?? "")._unsafeUnwrap();
    if (source === null) throw new Error("the project has no source");
    return {
        sourceId: source.source.id,
        copyAllowed: listItemsOfSource(source.source.id, "", 10)
            ._unsafeUnwrap()
            .map((item) => item.copyAllowed),
    };
}

describe("inflexa source add (e2e)", () => {
    test("the command sends the consent only after the person continued after the copy warning", async () => {
        mkdirSync(join(dir, "counts"));
        const analysis = (await createAnalysis({ name: "rna", folder: dir }, server.clientOpts))._unsafeUnwrap();
        // The input "y" answers a copy warning of the file system of the sources dir, which some runners give.
        const probe = (await probeSources(analysis.projectId, [join(dir, "counts")], server.clientOpts))._unsafeUnwrap();
        expect((await runCliAsync(["source", "add", "counts"], { cwd: dir, env: server.childEnv, stdin: "y\n" })).exitCode).toBe(0);
        const { sourceId, copyAllowed } = consents(analysis.id);
        // No consent without a warning that the person saw.
        expect(copyAllowed).toEqual([probe.copyWarning !== null]);
        const itemId = listItemsOfSource(sourceId, "", 10)._unsafeUnwrap()[0]?.id ?? "";
        writeSourceState(sourceId, {
            ...NO_PROOF,
            stagedBytes: 0,
            reportJson: "{}",
            items: [{ itemId, state: "staged", rule: null, reason: null, stagedFiles: 0, stagedBytes: 0, skippedFiles: 1, refusedFiles: 0, uncopiedFiles: 1 }],
        })._unsafeUnwrap();

        const before = consents(analysis.id).copyAllowed;
        const declined = await runCliAsync(["source", "add", "counts"], { cwd: dir, env: server.childEnv, stdin: "n\n" });
        expect(declined.exitCode).toBe(0);
        expect(declined.stdout).toContain("Cancelled.");
        expect(consents(analysis.id).copyAllowed).toEqual(before);

        const continued = await runCliAsync(["source", "add", "counts"], { cwd: dir, env: server.childEnv, stdin: "y\n" });
        expect(continued.exitCode).toBe(0);
        expect(consents(analysis.id).copyAllowed).toEqual([true]);
    });
});
