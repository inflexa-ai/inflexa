import { describe, expect, it } from "bun:test";

import type { Scope } from "../../auth/types.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { checkProjectView, EMPTY_PROJECT_VIEW, MAX_LISTED_SIBLINGS, resolveProjectViewOf, type ProjectView } from "../project-view.js";

const SCOPE_A: Scope = { kind: "analysis", analysisId: "A", projectId: "P" };
const indexRoot = (indexRootId: string) => ({ indexRootId, name: `Index root ${indexRootId}`, root: { hostPath: `/roots/${indexRootId}` } });
const sibling = (analysisId: string) => ({ analysisId, name: `Analysis ${analysisId}`, output: null });

describe("checkProjectView", () => {
    it("keeps a view that names the index roots and the other analyses", () => {
        const view: ProjectView = { project: { indexRoots: [indexRoot("ir1"), indexRoot("ir2")] }, output: null, siblings: [sibling("B")] };
        expect(checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrap()).toEqual(view);
    });

    it("drops the own analysis, the reserved id, a duplicate sibling, and a duplicate index root, with a warning each", () => {
        const logger = createCapturingLogger();
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1"), indexRoot("ir1"), indexRoot("project")] },
            output: null,
            siblings: [sibling("A"), sibling("B"), sibling("project"), sibling("B")],
        };
        const checked = checkProjectView(view, SCOPE_A, undefined, logger)._unsafeUnwrap();
        expect(checked.siblings.map((entry) => entry.analysisId)).toEqual(["B"]);
        expect(checked.project.indexRoots.map((entry) => entry.indexRootId)).toEqual(["ir1"]);
        expect(logger.records.filter((record) => record.level === "warn").map((record) => record.fields.siblingId ?? record.fields.indexRootId)).toEqual([
            "ir1",
            "project",
            "A",
            "project",
            "B",
        ]);
    });

    it("refuses an unsafe id whole", () => {
        const failures = [
            { project: { indexRoots: [] }, output: null, siblings: [sibling("../B")] },
            { project: { indexRoots: [indexRoot("ir 1")] }, output: null, siblings: [] },
        ] satisfies ProjectView[];
        for (const view of failures) {
            expect(checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr().kind).toBe("invalid");
        }
    });

    it("keeps the output place of each analysis, also the root of an index root", () => {
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1")] },
            output: { indexRootId: "ir1", folder: "" },
            siblings: [{ ...sibling("B"), output: { indexRootId: "ir2", folder: "results/one" } }],
        };
        expect(checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrap()).toEqual(view);
    });

    it("refuses whole a view with an output place that is absent or that is not safe", () => {
        const place = (output: unknown) => ({ project: { indexRoots: [] }, output, siblings: [] });
        const ofSibling = (output: unknown) => ({ ...EMPTY_PROJECT_VIEW, siblings: [{ analysisId: "B", name: "B", output }] });
        for (const output of [undefined, { indexRootId: "ir1", folder: "../x" }, { indexRootId: "ir1", folder: "/x" }, { indexRootId: "../ir1", folder: "" }]) {
            for (const view of [place(output), ofSibling(output)]) {
                expect(checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr().kind).toBe("invalid");
            }
        }
    });

    it("takes the bounds and refuses one past each", () => {
        const ids = (count: number) => Array.from({ length: count }, (_, index) => `x${index}`);
        const atBound: ProjectView = { project: { indexRoots: [] }, output: null, siblings: ids(MAX_LISTED_SIBLINGS).map(sibling) };
        expect(checkProjectView(atBound, SCOPE_A, undefined, createCapturingLogger()).isOk()).toBe(true);

        const listPast: ProjectView = { project: { indexRoots: [] }, output: null, siblings: ids(MAX_LISTED_SIBLINGS + 1).map(sibling) };
        expect(checkProjectView(listPast, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr()).toEqual({
            kind: "invalid",
            reason: `the view lists ${MAX_LISTED_SIBLINGS + 1} siblings, past ${MAX_LISTED_SIBLINGS} and the ask`,
        });
        expect(checkProjectView(listPast, SCOPE_A, { analysisIds: ["x50"] }, createCapturingLogger()).isOk()).toBe(true);

        expect(checkProjectView(EMPTY_PROJECT_VIEW, SCOPE_A, { analysisIds: ids(51) }, createCapturingLogger())._unsafeUnwrapErr().kind).toBe("invalid");
    });

    it("The view of a project: names its index roots and each analysis, and no analysis is the own one", () => {
        const view: ProjectView = { project: { indexRoots: [indexRoot("ir1")] }, output: null, siblings: [sibling("A"), sibling("B")] };
        const scope = { kind: "project", projectId: "P" } as const;

        expect(checkProjectView(view, scope, undefined, createCapturingLogger())._unsafeUnwrap()).toEqual(view);
        const withOutput = { ...view, output: { indexRootId: "ir1", folder: "" } };
        expect(checkProjectView(withOutput, scope, undefined, createCapturingLogger())._unsafeUnwrap().output).toBeNull();
    });

    it("narrows the view of an index root scope to the index root of its scope", () => {
        const view: ProjectView = { project: { indexRoots: [indexRoot("ir1"), indexRoot("ir2")] }, output: null, siblings: [sibling("B")] };
        expect(checkProjectView(view, { kind: "index_root", indexRootId: "ir1" }, undefined, createCapturingLogger())._unsafeUnwrap()).toEqual({
            project: { indexRoots: [indexRoot("ir1")] },
            output: null,
            siblings: [],
        });
    });
});

describe("resolveProjectViewOf", () => {
    it("gives a rejection of the port as a failure value, with no fallback view", async () => {
        const cause = new Error("the view service is down");
        const failure = await resolveProjectViewOf(() => Promise.reject(cause), makeSession(), undefined, createCapturingLogger());
        expect(failure._unsafeUnwrapErr()).toEqual({ kind: "port_failed", cause });
    });

    it("refuses a malformed response without a project object as invalid instead of throwing", () => {
        const failure = checkProjectView({ output: null, siblings: [] }, SCOPE_A, undefined, createCapturingLogger());
        expect(failure._unsafeUnwrapErr().kind).toBe("invalid");
    });
});
