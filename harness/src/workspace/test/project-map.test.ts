import { describe, expect, it } from "bun:test";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { readProjectMap, renderProjectMap } from "../project-map.js";
import type { ProjectView } from "../project-view.js";

const source = (sourceId: string, name = sourceId) => ({ sourceId, name, root: { hostPath: `/sources/${sourceId}` } });
const sibling = (analysisId: string, name = analysisId) => ({ analysisId, name });
const MORE = "More analyses of the project are readable";

describe("renderProjectMap", () => {
    it("names each source under /project and each other analysis at its root, by its quoted name", () => {
        const map = renderProjectMap(
            { project: { sources: [source("s1", "Raw reads")] }, siblings: [sibling("B", "Cohort B")], readable: { kind: "all" } },
            "A",
        );
        expect(map).toContain('- /project/s1 "Raw reads"');
        expect(map).toContain('- /B "Cohort B"');
        expect(map).toContain("the work of another analysis");
        expect(map).not.toContain(MORE);
    });

    it("cleans a name of bidi and control characters, and cuts it to 128 characters", () => {
        const name = `Cohort‮ B\n${"x".repeat(300)}`;
        const map = renderProjectMap({ siblings: [sibling("B", name)], readable: { kind: "all" } }, "A");
        expect(map).toContain(`- /B ${JSON.stringify(`Cohort B${"x".repeat(120)}`)}`);
        expect(map).not.toContain("‮");
    });

    it("names the first 64 sources and the count of the others", () => {
        const sources = Array.from({ length: 70 }, (_, index) => source(`s${index}`));
        const map = renderProjectMap({ project: { sources }, siblings: [], readable: { kind: "all" } }, "A");
        expect(map).toContain("- /project/s63 ");
        expect(map).not.toContain("- /project/s64 ");
        expect(map).toContain("6 more sources of the project are not mounted in a sandbox");
    });

    it("states that more analyses are readable when the list is full", () => {
        const siblings = Array.from({ length: 50 }, (_, index) => sibling(`b${index}`));
        expect(renderProjectMap({ siblings, readable: { kind: "all" } }, "A")).toContain(MORE);
    });

    it("states that more analyses are readable when the readable set names one that the list does not", () => {
        const view: ProjectView = { siblings: [sibling("B")], readable: { kind: "only", analysisIds: ["B", "C"] } };
        expect(renderProjectMap(view, "A")).toContain(MORE);
        expect(renderProjectMap({ ...view, readable: { kind: "only", analysisIds: ["A", "B"] } }, "A")).not.toContain(MORE);
    });

    it("states that the analysis reads nothing beyond its tree when the view gives nothing", () => {
        expect(renderProjectMap({ siblings: [], readable: { kind: "only", analysisIds: [] } }, "A")).toBe(
            "[Project Map]\nThis analysis reads no project file and no other analysis.",
        );
    });
});

describe("readProjectMap", () => {
    const auth = makeLocalAuth();
    const logger = createNoopLogger();

    it("gives no map to a session of a source", async () => {
        const session = { identity: { user: "u", org: "org-1" }, scope: { kind: "source", sourceId: "s1" }, auth } as const;
        expect(await readProjectMap(() => Promise.resolve({ siblings: [], readable: { kind: "all" } }), session, logger)).toBeUndefined();
    });

    it("gives no map when the port fails, thus the turn keeps the map that it stored", async () => {
        const session = { identity: { user: "u", org: "org-1" }, scope: { kind: "analysis", analysisId: "A", projectId: "P" }, auth } as const;
        expect(await readProjectMap(() => Promise.reject(new Error("the service is down")), session, logger)).toBeUndefined();
    });
});
