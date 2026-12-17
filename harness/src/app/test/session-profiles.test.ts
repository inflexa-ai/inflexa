/**
 * The reader of the profiles of a session: the rows of the sources of the view in one statement, in the order of the
 * view, the analysis profile while no source of the view holds a result, the own source only for a source scope, and
 * the full result only of the first sources within the bound of the read.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import type { Scope } from "../../auth/types.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { EMPTY_PROJECT_VIEW, resolveProjectViewOf, type ProjectView } from "../../workspace/project-view.js";
import {
    completeProfileOfAnalysis,
    completeProfileOfSource,
    sourceProfileResult,
    startSourceProfile,
    viewOfSources,
} from "../__fixtures__/session-profiles.js";
import { completeEmptyIndexRootProfile } from "../../state/index-root-profiles.js";
import { readSessionProfiles, type SessionProfiles, type SessionProfilesDeps } from "../session-profiles.js";

const ANALYSIS_A: Scope = { kind: "analysis", analysisId: "A", projectId: "P" };
const ANALYSIS_B: Scope = { kind: "analysis", analysisId: "B", projectId: "Q" };

const ANALYSIS_RESULT: DataProfileResult = { summary: "The inputs of the analysis.", profiledAt: "2026-12-16T09:00:00.000Z", groups: [] };

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("session-profiles"));
});

afterEach(async () => {
    await drop();
});

/** The deps of the reader over a port that gives `view`, checked the same way as each view of the harness. */
function depsOver(view: ProjectView): SessionProfilesDeps {
    return { pool, viewOf: (session) => resolveProjectViewOf(() => Promise.resolve(view), session, undefined, createNoopLogger()) };
}

async function read(view: ProjectView, scope: Scope = ANALYSIS_A, options: { fullResults?: number; indexRootId?: string } = {}): Promise<SessionProfiles> {
    return (
        await readSessionProfiles(depsOver(view), makeSession({ scope }), { fullResults: options.fullResults ?? 4, indexRootId: options.indexRootId })
    )._unsafeUnwrap();
}

function sourcesOf(profiles: SessionProfiles): SessionProfiles & { kind: "index_roots" } {
    if (profiles.kind !== "index_roots") throw new Error(`expected the source profiles, got the ${profiles.kind} profile`);
    return profiles;
}

describe("the profiles of the sources of the view", () => {
    it("reads the rows in the order of the view, with the cleaned name of each source, and skips a source with no row", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));

        const profiles = sourcesOf(
            await read(
                viewOfSources([
                    { indexRootId: "src2", name: "Second\u202e source\n" },
                    { indexRootId: "missing", name: "No row" },
                    { indexRootId: "src1", name: "First" },
                ]),
            ),
        );

        expect(profiles.indexRoots.map((source) => [source.indexRootId, source.name, source.fileCount])).toEqual([
            ["src2", "Second source", 5],
            ["src1", "First", 3],
        ]);
        expect(profiles.indexRoots.map((source) => source.result?.summary)).toEqual(["The reads of src2.", "The reads of src1."]);
    });

    it("gives two analyses of two projects whose views hold one source the one profile of that source", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        const view = viewOfSources([{ indexRootId: "src1", name: "Shared" }]);

        const ofA = sourcesOf(await read(view, ANALYSIS_A));
        const ofB = sourcesOf(await read(view, ANALYSIS_B));

        expect(ofA.indexRoots).toEqual(ofB.indexRoots);
        expect(ofA.indexRoots.map((source) => source.result?.summary)).toEqual(["The reads of src1."]);
    });

    it("gives the source rows and not the analysis row when a source of the view holds a result", async () => {
        await completeProfileOfAnalysis(pool, "A", ANALYSIS_RESULT);
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));

        const profiles = sourcesOf(await read(viewOfSources([{ indexRootId: "src1", name: "One" }])));

        expect(profiles.indexRoots.map((source) => source.indexRootId)).toEqual(["src1"]);
    });

    it("gives only the first sources that hold a result their result, and each other source its file count", async () => {
        await startSourceProfile(pool, "s0");
        for (const [index, id] of ["s1", "s2", "s3", "s4"].entries()) await completeProfileOfSource(pool, id, sourceProfileResult(id, 10 + index));
        await completeProfileOfSource(pool, "s5", { summary: "A legacy profile.", profiledAt: "2026-01-01T00:00:00.000Z", kinds: [kind(3), kind(4)] });
        await completeProfileOfSource(pool, "s6", {
            summary: "A coverage profile.",
            profiledAt: "2026-01-01T00:00:00.000Z",
            coverage: { matched: 8, unmatched: 1, total: 9 },
        });
        const view = viewOfSources(["s0", "s1", "s2", "s3", "s4", "s5", "s6"].map((indexRootId) => ({ indexRootId, name: indexRootId })));

        const profiles = sourcesOf(await read(view, ANALYSIS_A, { fullResults: 2 }));

        expect(profiles.indexRoots.map((source) => [source.indexRootId, source.hasResult, source.result !== null, source.fileCount])).toEqual([
            ["s0", false, false, null],
            ["s1", true, true, 10],
            ["s2", true, true, 11],
            ["s3", true, false, 12],
            ["s4", true, false, 13],
            ["s5", true, false, 7],
            ["s6", true, false, 9],
        ]);
    });
});

describe("the fallback to the analysis profile", () => {
    it("reads the analysis profile when no index root is in the view", async () => {
        await completeProfileOfAnalysis(pool, "A", ANALYSIS_RESULT);
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));

        const profiles = await read({ project: { indexRoots: [] }, siblings: [] });

        expect(profiles).toMatchObject({
            kind: "analysis",
            analysisId: "A",
            status: { status: "completed", result: { summary: "The inputs of the analysis." } },
        });
    });

    it("gives the source rows and not the analysis row when a source of the view completed with no staged file", async () => {
        await completeProfileOfAnalysis(pool, "A", ANALYSIS_RESULT);
        expect((await completeEmptyIndexRootProfile(pool, "src1"))._unsafeUnwrap()).toBe(true);

        const profiles = sourcesOf(await read(viewOfSources([{ indexRootId: "src1", name: "One" }])));

        expect(profiles.indexRoots.map((source) => [source.indexRootId, source.status, source.hasResult])).toEqual([["src1", "completed", false]]);
    });

    it("reads the analysis profile while the first profile of each source of the view runs", async () => {
        await completeProfileOfAnalysis(pool, "A", ANALYSIS_RESULT);
        await startSourceProfile(pool, "src1");

        const profiles = await read(viewOfSources([{ indexRootId: "src1", name: "One" }]));

        expect(profiles).toMatchObject({ kind: "analysis", status: { status: "completed", result: { summary: "The inputs of the analysis." } } });
    });

    it("gives no analysis profile for an analysis with none", async () => {
        const profiles = await read(viewOfSources([{ indexRootId: "src1", name: "One" }]));

        expect(profiles).toEqual({ kind: "analysis", analysisId: "A", status: null });
    });
});

describe("a source that the session names", () => {
    it("gives no row of a source outside the view, and no analysis profile", async () => {
        await completeProfileOfAnalysis(pool, "A", ANALYSIS_RESULT);
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));

        const profiles = await read(viewOfSources([{ indexRootId: "src1", name: "One" }]), ANALYSIS_A, { indexRootId: "src2" });

        expect(profiles).toEqual({ kind: "index_roots", indexRoots: [] });
    });

    it("gives the row of a source of the view only", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));

        const profiles = sourcesOf(
            await read(
                viewOfSources([
                    { indexRootId: "src1", name: "One" },
                    { indexRootId: "src2", name: "Two" },
                ]),
                ANALYSIS_A,
                { indexRootId: "src2", fullResults: 1 },
            ),
        );

        expect(profiles.indexRoots.map((source) => [source.indexRootId, source.result?.summary])).toEqual([["src2", "The reads of src2."]]);
    });
});

describe("a session of a source scope", () => {
    it("reads the row of its own source only, with no fallback, also when the port names another source", async () => {
        await startSourceProfile(pool, "src1");
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        const view = viewOfSources([
            { indexRootId: "src1", name: "src1" },
            { indexRootId: "src2", name: "src2" },
        ]);

        const profiles = sourcesOf(await read(view, { kind: "index_root", indexRootId: "src1" }));

        expect(profiles.indexRoots.map((source) => [source.indexRootId, source.status, source.hasResult])).toEqual([["src1", "running", false]]);
    });
});

describe("a failure", () => {
    it("gives the failure of the view, and reads no profile in its place", async () => {
        await completeProfileOfAnalysis(pool, "A", ANALYSIS_RESULT);
        const deps: SessionProfilesDeps = { pool, viewOf: () => errAsync({ kind: "port_failed", cause: new Error("the port is down") }) };

        const read = await readSessionProfiles(deps, makeSession({ scope: ANALYSIS_A }), { fullResults: 4 });

        expect(read._unsafeUnwrapErr()).toMatchObject({ kind: "view", failure: { kind: "port_failed" } });
    });

    it("gives the failure of the database", async () => {
        const failing = { query: () => Promise.reject(new Error("connection refused")) };
        const deps: SessionProfilesDeps = { pool: failing, viewOf: () => okAsync(viewOfSources([{ indexRootId: "src1", name: "One" }])) };

        const read = await readSessionProfiles(deps, makeSession({ scope: ANALYSIS_A }), { fullResults: 4 });

        expect(read._unsafeUnwrapErr()).toMatchObject({ kind: "db", error: { op: "indexRootProfiles.readBounded" } });
    });

    it("reads nothing for the empty view of a source scope", async () => {
        const profiles = await read(EMPTY_PROJECT_VIEW, { kind: "index_root", indexRootId: "src1" });

        expect(profiles).toEqual({ kind: "index_roots", indexRoots: [] });
    });
});

function kind(count: number): NonNullable<DataProfileResult["kinds"]>[number] {
    return { name: `kind of ${count}`, memberRepresents: "one file", description: "A kind.", count, pathPattern: "data/<id>.csv" };
}
