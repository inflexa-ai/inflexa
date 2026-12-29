import { describe, expect, it } from "bun:test";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { readProjectMap, renderProjectMap } from "../project-map.js";
import { EMPTY_PROJECT_VIEW } from "../project-view.js";

const indexRoot = (indexRootId: string, name = indexRootId) => ({ indexRootId, name, root: { hostPath: `/index-roots/${indexRootId}` }, protected: false });
const sibling = (analysisId: string, name = analysisId) => ({ analysisId, name, output: null, outputsProtected: false });
const MORE = "More analyses of the project are readable";

describe("renderProjectMap", () => {
    it("names each index root under /project and each other analysis at its root, by its quoted name", () => {
        const map = renderProjectMap({
            project: { indexRoots: [indexRoot("ir1", "Raw reads")] },
            output: null,
            outputsProtected: false,
            siblings: [sibling("B", "Cohort B")],
        });
        expect(map).toContain('- /project/ir1 "Raw reads"');
        expect(map).toContain('- /B "Cohort B"');
        expect(map).toContain("the work of another analysis");
        expect(map).not.toContain(MORE);
    });

    it("cleans a name of bidi and control characters, and cuts it to 128 characters", () => {
        const name = `Cohort‮ B\n${"x".repeat(300)}`;
        const map = renderProjectMap({ project: { indexRoots: [] }, output: null, outputsProtected: false, siblings: [sibling("B", name)] });
        expect(map).toContain(`- /B ${JSON.stringify(`Cohort B${"x".repeat(113)}… (cut)`)}`);
        expect(map).not.toContain("‮");
    });

    it("names the first 64 index roots and the count of the others", () => {
        const indexRoots = Array.from({ length: 70 }, (_, index) => indexRoot(`ir${index}`));
        const map = renderProjectMap({ project: { indexRoots }, output: null, outputsProtected: false, siblings: [] });
        expect(map).toContain("- /project/ir63 ");
        expect(map).not.toContain("- /project/ir64 ");
        expect(map).toContain("6 more index roots of the project are not mounted in a sandbox");
    });

    it("states that more analyses are readable when the list is full", () => {
        const siblings = Array.from({ length: 50 }, (_, index) => sibling(`b${index}`));
        expect(renderProjectMap({ project: { indexRoots: [] }, output: null, outputsProtected: false, siblings })).toContain(MORE);
    });

    it("states that the analysis reads nothing beyond its tree when the view gives nothing", () => {
        expect(renderProjectMap(EMPTY_PROJECT_VIEW)).toBe("[Project Map]\nThis analysis reads no project file and no other analysis.");
    });
});

describe("readProjectMap", () => {
    const auth = makeLocalAuth();
    const logger = createNoopLogger();

    it("gives no map to a session of an index root", async () => {
        const session = { identity: { user: "u", org: "org-1" }, scope: { kind: "index_root", indexRootId: "ir1" }, auth } as const;
        expect(await readProjectMap(() => Promise.resolve(EMPTY_PROJECT_VIEW), session, logger)).toBeUndefined();
    });

    it("gives no map when the port fails, thus the turn keeps the map that it stored", async () => {
        const session = { identity: { user: "u", org: "org-1" }, scope: { kind: "analysis", analysisId: "A", projectId: "P" }, auth } as const;
        expect(await readProjectMap(() => Promise.reject(new Error("the service is down")), session, logger)).toBeUndefined();
    });
});
