import { describe, expect, it } from "bun:test";

import type { Scope } from "../../auth/types.js";
import type { LogFields, Logger } from "../../lib/logger.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import {
    checkProjectView,
    EMPTY_PROJECT_VIEW,
    MAX_LISTED_SIBLINGS,
    MAX_READABLE_IDS,
    readableContains,
    readableHolds,
    resolveProjectViewOf,
    viewContains,
    type ProjectView,
    type ReadableSet,
} from "../project-view.js";

function recordingLogger(): { logger: Logger; warnings: Array<{ msg: string; fields?: LogFields }> } {
    const warnings: Array<{ msg: string; fields?: LogFields }> = [];
    const logger: Logger = {
        debug: () => {},
        info: () => {},
        warn: (msg, fields) => {
            warnings.push({ msg, fields });
        },
        error: () => {},
        with: () => logger,
        named: () => logger,
        errorFields: () => ({}),
    };
    return { logger, warnings };
}

const SCOPE_A: Scope = { kind: "analysis", analysisId: "A", projectId: "P" };
const source = (sourceId: string) => ({ sourceId, name: `Source ${sourceId}`, root: { hostPath: `/roots/${sourceId}` } });
const sibling = (analysisId: string) => ({ analysisId, name: `Analysis ${analysisId}` });
const ALL: ReadableSet = { kind: "all" };

describe("checkProjectView", () => {
    it("keeps a view that names the sources and the other analyses", () => {
        const view: ProjectView = { project: { sources: [source("src1"), source("src2")] }, siblings: [sibling("B")], readable: ALL };
        expect(checkProjectView(view, SCOPE_A, undefined, recordingLogger().logger)._unsafeUnwrap()).toEqual(view);
    });

    it("drops the own analysis, the reserved id, a duplicate sibling, and a duplicate source, with a warning each", () => {
        const { logger, warnings } = recordingLogger();
        const view: ProjectView = {
            project: { sources: [source("src1"), source("src1"), source("project")] },
            siblings: [sibling("A"), sibling("B"), sibling("project"), sibling("B")],
            readable: ALL,
        };
        const checked = checkProjectView(view, SCOPE_A, undefined, logger)._unsafeUnwrap();
        expect(checked.siblings.map((entry) => entry.analysisId)).toEqual(["B"]);
        expect(checked.project?.sources.map((entry) => entry.sourceId)).toEqual(["src1"]);
        expect(warnings.map((warning) => warning.fields?.siblingId ?? warning.fields?.sourceId)).toEqual(["src1", "project", "A", "project", "B"]);
    });

    it("drops a listed sibling that the readable set does not hold", () => {
        const view: ProjectView = { siblings: [sibling("B"), sibling("C")], readable: { kind: "allExcept", analysisIds: ["C"] } };
        expect(checkProjectView(view, SCOPE_A, undefined, recordingLogger().logger)._unsafeUnwrap().siblings).toEqual([sibling("B")]);
    });

    it("refuses an unsafe id whole, because a dropped id could widen an exclusion", () => {
        const failures = [
            { siblings: [sibling("../B")], readable: ALL },
            { siblings: [], readable: { kind: "allExcept", analysisIds: ["C/../D"] } },
            { project: { sources: [source("src 1")] }, siblings: [], readable: ALL },
        ] satisfies ProjectView[];
        for (const view of failures) {
            expect(checkProjectView(view, SCOPE_A, undefined, recordingLogger().logger)._unsafeUnwrapErr().kind).toBe("invalid");
        }
    });

    it("takes the bounds and refuses one past each", () => {
        const ids = (count: number) => Array.from({ length: count }, (_, index) => `x${index}`);
        const atBound: ProjectView = { siblings: ids(MAX_LISTED_SIBLINGS).map(sibling), readable: { kind: "allExcept", analysisIds: ids(MAX_READABLE_IDS) } };
        expect(checkProjectView(atBound, SCOPE_A, undefined, recordingLogger().logger).isOk()).toBe(true);

        const listPast: ProjectView = { siblings: ids(MAX_LISTED_SIBLINGS + 1).map(sibling), readable: ALL };
        expect(checkProjectView(listPast, SCOPE_A, undefined, recordingLogger().logger)._unsafeUnwrapErr()).toEqual({
            kind: "invalid",
            reason: `the view lists ${MAX_LISTED_SIBLINGS + 1} siblings, past ${MAX_LISTED_SIBLINGS} and the ask`,
        });
        expect(checkProjectView(listPast, SCOPE_A, { analysisIds: ["x50"] }, recordingLogger().logger).isOk()).toBe(true);

        const readablePast: ProjectView = { siblings: [], readable: { kind: "allExcept", analysisIds: ids(MAX_READABLE_IDS + 1) } };
        expect(checkProjectView(readablePast, SCOPE_A, undefined, recordingLogger().logger)._unsafeUnwrapErr()).toEqual({
            kind: "invalid",
            reason: `the readable set names more than ${MAX_READABLE_IDS} ids`,
        });
        expect(checkProjectView(EMPTY_PROJECT_VIEW, SCOPE_A, { analysisIds: ids(51) }, recordingLogger().logger)._unsafeUnwrapErr().kind).toBe("invalid");
    });

    it("narrows the view of a source scope to the source of its scope", () => {
        const view: ProjectView = { project: { sources: [source("src1"), source("src2")] }, siblings: [sibling("B")], readable: ALL };
        expect(checkProjectView(view, { kind: "source", sourceId: "src1" }, undefined, recordingLogger().logger)._unsafeUnwrap()).toEqual({
            project: { sources: [source("src1")] },
            siblings: [],
            readable: { kind: "only", analysisIds: [] },
        });
    });
});

describe("resolveProjectViewOf", () => {
    it("gives a rejection of the port as a failure value, with no fallback view", async () => {
        const cause = new Error("the view service is down");
        const failure = await resolveProjectViewOf(() => Promise.reject(cause), makeSession(), undefined, recordingLogger().logger);
        expect(failure._unsafeUnwrapErr()).toEqual({ kind: "port_failed", cause });
    });
});

describe("the readable set", () => {
    it("holds an analysis by its form", () => {
        expect(readableHolds(ALL, "B")).toBe(true);
        expect(readableHolds({ kind: "allExcept", analysisIds: ["B"] }, "B")).toBe(false);
        expect(readableHolds({ kind: "allExcept", analysisIds: ["B"] }, "C")).toBe(true);
        expect(readableHolds({ kind: "only", analysisIds: ["B"] }, "B")).toBe(true);
        expect(readableHolds({ kind: "only", analysisIds: ["B"] }, "C")).toBe(false);
    });

    const allExcept = (...analysisIds: string[]): ReadableSet => ({ kind: "allExcept", analysisIds });
    const only = (...analysisIds: string[]): ReadableSet => ({ kind: "only", analysisIds });
    const cases: [string, ReadableSet, ReadableSet, boolean][] = [
        ["all holds all", ALL, ALL, true],
        ["all holds an exclusion", ALL, allExcept("B"), true],
        ["all holds a list", ALL, only("B"), true],
        ["an exclusion does not hold all", allExcept("B"), ALL, false],
        ["a smaller exclusion holds a larger one", allExcept("B"), allExcept("B", "C"), true],
        ["a larger exclusion does not hold a smaller one", allExcept("B", "C"), allExcept("B"), false],
        ["an exclusion holds a list with none of its ids", allExcept("B"), only("C", "D"), true],
        ["an exclusion does not hold a list with one of its ids", allExcept("B"), only("B", "C"), false],
        ["a list does not hold all", only("B"), ALL, false],
        ["a list does not hold an exclusion", only("B", "C"), allExcept("D"), false],
        ["a list holds a list of its ids", only("B", "C"), only("C"), true],
        ["a list does not hold a list with another id", only("B"), only("B", "C"), false],
        ["the empty list holds the empty list", only(), only(), true],
    ];
    for (const [name, outer, inner, expected] of cases) {
        it(name, () => expect(readableContains(outer, inner)).toBe(expected));
    }
});

describe("viewContains", () => {
    const run: ProjectView = { project: { sources: [source("src1")] }, siblings: [], readable: { kind: "only", analysisIds: ["B"] } };

    it("a wider readable set with each source admits the message", () => {
        const thread: ProjectView = {
            project: { sources: [source("src1"), source("src2")] },
            siblings: [],
            readable: { kind: "allExcept", analysisIds: ["C"] },
        };
        expect(viewContains(thread, run)).toBe(true);
    });

    it("a narrower readable set refuses the message", () => {
        const runAll: ProjectView = { ...run, readable: ALL };
        const thread: ProjectView = { project: { sources: [source("src1")] }, siblings: [], readable: { kind: "allExcept", analysisIds: ["B"] } };
        expect(viewContains(thread, runAll)).toBe(false);
    });

    it("a view with no project part does not hold a view with one", () => {
        expect(viewContains({ siblings: [], readable: ALL }, run)).toBe(false);
    });

    it("a view that misses a source of the run does not hold it", () => {
        expect(viewContains({ project: { sources: [source("src2")] }, siblings: [], readable: ALL }, run)).toBe(false);
    });
});
