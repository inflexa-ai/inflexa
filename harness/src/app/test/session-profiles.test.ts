/**
 * The reader of the profiles of a session: the rows of the sources of the view in one statement, in the order of the
 * view, the own source only for a source scope, and the full result only of the first sources within the bound of the read.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import type { Scope } from "../../auth/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { EMPTY_PROJECT_VIEW, resolveProjectViewOf, type ProjectView } from "../../workspace/project-view.js";
import { completeProfileOfSource, sourceProfileResult, startSourceProfile, viewOfSources } from "../__fixtures__/session-profiles.js";
import { completeEmpty } from "../../state/__fixtures__/index-root-profiles.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { readSessionProfiles, type ProfiledIndexRoot, type SessionProfilesDeps } from "../session-profiles.js";

const ANALYSIS_A: Scope = { kind: "analysis", analysisId: "A", projectId: "P" };
const ANALYSIS_B: Scope = { kind: "analysis", analysisId: "B", projectId: "Q" };

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    const rig = await setupDbosForTests("session-profiles");
    pool = rig.pool;
    drop = () => rig.drop();
});

afterEach(async () => {
    await drop();
});

/** The deps of the reader over a port that gives `view`, checked the same way as each view of the harness. */
function depsOver(view: ProjectView): SessionProfilesDeps {
    return { pool, viewOf: (session) => resolveProjectViewOf(() => Promise.resolve(view), session, undefined, createNoopLogger()) };
}

async function read(view: ProjectView, scope: Scope = ANALYSIS_A, options: { fullResults?: number; indexRootId?: string } = {}): Promise<ProfiledIndexRoot[]> {
    return (
        await readSessionProfiles(depsOver(view), makeSession({ scope }), { fullResults: options.fullResults ?? 4, indexRootId: options.indexRootId })
    )._unsafeUnwrap();
}

describe("the profiles of the sources of the view", () => {
    it("reads the rows in the order of the view, with the cleaned name of each source, and skips a source with no row", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));

        const profiles = await read(
            viewOfSources([
                { indexRootId: "src2", name: "Second\u202e source\n" },
                { indexRootId: "missing", name: "No row" },
                { indexRootId: "src1", name: "First" },
            ]),
        );

        expect(profiles.map((source) => [source.indexRootId, source.name, source.fileCount])).toEqual([
            ["src2", "Second source", 5],
            ["src1", "First", 3],
        ]);
        expect(profiles.map((source) => source.result?.overview?.summary)).toEqual(["The study of src2.", "The study of src1."]);
    });

    it("gives two analyses of two projects whose views hold one source the one profile of that source", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        const view = viewOfSources([{ indexRootId: "src1", name: "Shared" }]);

        const ofA = await read(view, ANALYSIS_A);
        const ofB = await read(view, ANALYSIS_B);

        expect(ofA).toEqual(ofB);
        expect(ofA.map((source) => source.result?.overview?.summary)).toEqual(["The study of src1."]);
    });

    it("gives only the first sources that hold a result their result, and each other source its file count", async () => {
        await startSourceProfile(pool, "s0");
        for (const [index, id] of ["s1", "s2", "s3", "s4"].entries()) await completeProfileOfSource(pool, id, sourceProfileResult(id, 10 + index));
        const view = viewOfSources(["s0", "s1", "s2", "s3", "s4"].map((indexRootId) => ({ indexRootId, name: indexRootId })));

        const profiles = await read(view, ANALYSIS_A, { fullResults: 2 });

        expect(profiles.map((source) => [source.indexRootId, source.hasResult, source.result !== null, source.fileCount])).toEqual([
            ["s0", false, false, null],
            ["s1", true, true, 10],
            ["s2", true, true, 11],
            ["s3", true, false, 12],
            ["s4", true, false, 13],
        ]);
    });
});

describe("a view with no profile", () => {
    it("gives no row when the view holds no index root, or none with a row", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));

        expect(await read({ project: { indexRoots: [] }, output: null, outputsProtected: false, siblings: [] })).toEqual([]);
        expect(await read(viewOfSources([{ indexRootId: "src2", name: "Two" }]))).toEqual([]);
    });

    it("gives the row of a source that completed with no file, with no result", async () => {
        (await ensureIndexRootRow(pool, "src1"))._unsafeUnwrap();
        expect((await completeEmpty(pool, "src1"))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });

        const profiles = await read(viewOfSources([{ indexRootId: "src1", name: "One" }]));

        expect(profiles.map((source) => [source.indexRootId, source.status, source.hasResult])).toEqual([["src1", "completed", false]]);
    });
});

describe("a source that the session names", () => {
    it("gives no row of a source outside the view", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));

        const profiles = await read(viewOfSources([{ indexRootId: "src1", name: "One" }]), ANALYSIS_A, { indexRootId: "src2" });

        expect(profiles).toEqual([]);
    });

    it("gives the row of a source of the view only", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));

        const profiles = await read(
            viewOfSources([
                { indexRootId: "src1", name: "One" },
                { indexRootId: "src2", name: "Two" },
            ]),
            ANALYSIS_A,
            { indexRootId: "src2", fullResults: 1 },
        );

        expect(profiles.map((source) => [source.indexRootId, source.result?.overview?.summary])).toEqual([["src2", "The study of src2."]]);
    });
});

describe("a session of a source scope", () => {
    it("reads the row of its own source only, also when the port names another source", async () => {
        await startSourceProfile(pool, "src1");
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        const view = viewOfSources([
            { indexRootId: "src1", name: "src1" },
            { indexRootId: "src2", name: "src2" },
        ]);

        const profiles = await read(view, { kind: "index_root", indexRootId: "src1" });

        expect(profiles.map((source) => [source.indexRootId, source.status, source.hasResult])).toEqual([["src1", "running", false]]);
    });
});

describe("a failure", () => {
    it("gives the failure of the view, and reads no profile in its place", async () => {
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

        expect(profiles).toEqual([]);
    });
});
