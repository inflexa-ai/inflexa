import { describe, expect, it } from "bun:test";

import { queryLatestRunsByAnalyses, queryRunProgressByRuns, queryRunsEndedSince, queryRunsInFlightByAnalyses } from "@inflexa-ai/harness";
import type { EndedRunSummary, LatestRunSummary, RunProgressSummary, RunsInFlightInput, TerminalRunStatus } from "@inflexa-ai/harness";

import * as stateBarrel from "../index.js";
import type { Querier } from "../db.js";

// An empty list sends no query, thus the reads never touch the querier.
const unusedQuerier: Querier = {
    query() {
        throw new Error("not driven by this test");
    },
};

describe("the exports of the grouped analysis reads", () => {
    it("reaches the reads from the package root, as the same functions of the state barrel", () => {
        expect(queryLatestRunsByAnalyses).toBe(stateBarrel.queryLatestRunsByAnalyses);
        expect(queryRunProgressByRuns).toBe(stateBarrel.queryRunProgressByRuns);
        expect(queryRunsEndedSince).toBe(stateBarrel.queryRunsEndedSince);
        expect(queryRunsInFlightByAnalyses).toBe(stateBarrel.queryRunsInFlightByAnalyses);
    });

    it("types the entries from the package root", async () => {
        const run: LatestRunSummary | undefined = (await queryLatestRunsByAnalyses(unusedQuerier, []))._unsafeUnwrap()[0];
        const progress: RunProgressSummary | undefined = (await queryRunProgressByRuns(unusedQuerier, []))._unsafeUnwrap()[0];
        const inFlightInput: RunsInFlightInput = { analysisIds: [], limit: 1 };
        const inFlight: RunProgressSummary[] = (await queryRunsInFlightByAnalyses(unusedQuerier, inFlightInput))._unsafeUnwrap();
        const ended: EndedRunSummary | undefined = undefined;
        const terminal: TerminalRunStatus = "canceled";

        expect([run, progress, ended]).toEqual([undefined, undefined, undefined]);
        expect(inFlight).toEqual([]);
        expect(terminal).toBe("canceled");
    });
});
