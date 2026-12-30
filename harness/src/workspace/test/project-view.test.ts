import { describe, expect, it } from "bun:test";

import type { ReadScope, Scope } from "../../auth/types.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { checkProjectView, EMPTY_PROJECT_VIEW, MAX_LISTED_SIBLINGS, resolveProjectViewOf, type ProjectSibling, type ProjectView } from "../project-view.js";

const SCOPE_A: Scope = { kind: "analysis", analysisId: "A", projectId: "P" };
const indexRoot = (indexRootId: string) => ({ indexRootId, name: `Index root ${indexRootId}`, root: { hostPath: `/roots/${indexRootId}` }, protected: false });
const sibling = (analysisId: string) => ({ analysisId, name: `Analysis ${analysisId}`, output: null, outputsProtected: false });

describe("checkProjectView", () => {
    it("keeps a view that names the index roots and the other analyses", () => {
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1"), indexRoot("ir2")] },
            output: null,
            outputsProtected: false,
            siblings: [sibling("B")],
        };
        expect(checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrap()).toEqual(view);
    });

    it("A host forgets the value", () => {
        const { protected: _, ...forgotten } = indexRoot("ir1");
        const view = { project: { indexRoots: [forgotten] }, output: null, outputsProtected: false, siblings: [] };

        const refused = checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr();

        expect(refused.kind === "invalid" ? refused.reason : refused.kind).toContain("protected");
    });

    it("A host forgets the outputs of an analysis", () => {
        const { outputsProtected: _own, ...noOwn } = EMPTY_PROJECT_VIEW;
        const { outputsProtected: _sibling, ...noSibling } = sibling("B");

        for (const view of [noOwn, { ...EMPTY_PROJECT_VIEW, siblings: [noSibling] }]) {
            const refused = checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr();
            expect(refused.kind === "invalid" ? refused.reason : refused.kind).toContain("outputsProtected");
        }
    });

    it("A session with no own analysis", () => {
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1")] },
            output: null,
            outputsProtected: true,
            siblings: [{ ...sibling("B"), outputsProtected: true }],
        };
        const flagsIn = (scope: ReadScope) => {
            const checked = checkProjectView(view, scope, undefined, createCapturingLogger())._unsafeUnwrap();
            return [checked.outputsProtected, checked.siblings.map((entry) => entry.outputsProtected)];
        };

        expect(flagsIn({ kind: "project", projectId: "P" })).toEqual([false, [true]]);
        expect(flagsIn({ kind: "index_root", indexRootId: "ir1" })).toEqual([false, []]);
        expect(flagsIn(SCOPE_A)).toEqual([true, [true]]);
    });

    it("Two entries for one analysis with different output places", () => {
        const at = (analysisId: string, indexRootId: string, folder = "out"): ProjectSibling => ({ ...sibling(analysisId), output: { indexRootId, folder } });
        const views: ProjectView[] = [
            { ...EMPTY_PROJECT_VIEW, siblings: [at("B", "ir1"), at("B", "ir2")] },
            { ...EMPTY_PROJECT_VIEW, siblings: [at("B", "ir1"), at("B", "ir1", "else")] },
            { ...EMPTY_PROJECT_VIEW, siblings: [sibling("B"), at("B", "ir1")] },
            { ...EMPTY_PROJECT_VIEW, siblings: [at("A", "ir1")] },
        ];

        for (const view of views) {
            const refused = checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr();
            expect(refused.kind === "invalid" ? refused.reason : refused.kind).toContain("with two output places");
        }
    });

    it("Two entries for one index root, or for one analysis, that disagree", () => {
        const closedRoot = { ...indexRoot("ir1"), protected: true };
        const closed = (analysisId: string) => ({ ...sibling(analysisId), outputsProtected: true });
        const views: ProjectView[] = [
            { ...EMPTY_PROJECT_VIEW, project: { indexRoots: [indexRoot("ir1"), closedRoot] } },
            { ...EMPTY_PROJECT_VIEW, siblings: [sibling("B"), closed("B")] },
            { ...EMPTY_PROJECT_VIEW, siblings: [closed("A")] },
        ];

        for (const view of views) {
            const refused = checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr();
            expect(refused.kind === "invalid" ? refused.reason : refused.kind).toContain("as protected and as not protected");
        }
    });

    it("drops the own analysis, the reserved id, a duplicate sibling, and a duplicate index root, with a warning each", () => {
        const logger = createCapturingLogger();
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1"), indexRoot("ir1"), indexRoot("project")] },
            output: null,
            outputsProtected: false,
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
            { project: { indexRoots: [] }, output: null, outputsProtected: false, siblings: [sibling("../B")] },
            { project: { indexRoots: [indexRoot("ir 1")] }, output: null, outputsProtected: false, siblings: [] },
        ] satisfies ProjectView[];
        for (const view of failures) {
            expect(checkProjectView(view, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr().kind).toBe("invalid");
        }
    });

    it("keeps the output place of each analysis, also the root of an index root", () => {
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1")] },
            output: { indexRootId: "ir1", folder: "" },
            outputsProtected: false,
            siblings: [{ ...sibling("B"), output: { indexRootId: "ir2", folder: "results/one" }, outputsProtected: false }],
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
        const atBound: ProjectView = { project: { indexRoots: [] }, output: null, outputsProtected: false, siblings: ids(MAX_LISTED_SIBLINGS).map(sibling) };
        expect(checkProjectView(atBound, SCOPE_A, undefined, createCapturingLogger()).isOk()).toBe(true);

        const listPast: ProjectView = {
            project: { indexRoots: [] },
            output: null,
            outputsProtected: false,
            siblings: ids(MAX_LISTED_SIBLINGS + 1).map(sibling),
        };
        expect(checkProjectView(listPast, SCOPE_A, undefined, createCapturingLogger())._unsafeUnwrapErr()).toEqual({
            kind: "invalid",
            reason: `the view lists ${MAX_LISTED_SIBLINGS + 1} siblings, past ${MAX_LISTED_SIBLINGS} and the ask`,
        });
        expect(checkProjectView(listPast, SCOPE_A, { analysisIds: ["x50"] }, createCapturingLogger()).isOk()).toBe(true);

        const folders = (count: number) => ids(count).map((folder) => ({ indexRootId: "ir1", folder }));
        expect(checkProjectView(listPast, SCOPE_A, { analysisIds: [], outputFolders: folders(1) }, createCapturingLogger()).isOk()).toBe(true);
        const past = checkProjectView(EMPTY_PROJECT_VIEW, SCOPE_A, { analysisIds: ids(26), outputFolders: folders(25) }, createCapturingLogger());
        expect(past._unsafeUnwrapErr().kind).toBe("invalid");

        expect(checkProjectView(EMPTY_PROJECT_VIEW, SCOPE_A, { analysisIds: ids(51) }, createCapturingLogger())._unsafeUnwrapErr().kind).toBe("invalid");
    });

    it("The view of a project: names its index roots and each analysis, and no analysis is the own one", () => {
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1")] },
            output: null,
            outputsProtected: false,
            siblings: [sibling("A"), sibling("B")],
        };
        const scope = { kind: "project", projectId: "P" } as const;

        expect(checkProjectView(view, scope, undefined, createCapturingLogger())._unsafeUnwrap()).toEqual(view);
        const withOutput = { ...view, output: { indexRootId: "ir1", folder: "" }, outputsProtected: false };
        expect(checkProjectView(withOutput, scope, undefined, createCapturingLogger())._unsafeUnwrap().output).toBeNull();
    });

    it("narrows the view of an index root scope to the index root of its scope", () => {
        const view: ProjectView = {
            project: { indexRoots: [indexRoot("ir1"), indexRoot("ir2")] },
            output: null,
            outputsProtected: false,
            siblings: [sibling("B")],
        };
        expect(checkProjectView(view, { kind: "index_root", indexRootId: "ir1" }, undefined, createCapturingLogger())._unsafeUnwrap()).toEqual({
            project: { indexRoots: [indexRoot("ir1")] },
            output: null,
            outputsProtected: false,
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
        const failure = checkProjectView({ output: null, outputsProtected: false, siblings: [] }, SCOPE_A, undefined, createCapturingLogger());
        expect(failure._unsafeUnwrapErr().kind).toBe("invalid");
    });
});
