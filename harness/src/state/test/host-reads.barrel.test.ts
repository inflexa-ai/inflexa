import { describe, expect, it } from "bun:test";

import { FILE_HIT_TYPES, queryDatasetTotalsByAnalyses, queryFileNotes, searchReadableFiles } from "@inflexa-ai/harness";
import type { DatasetTotals, FileNote, ProjectScope, ReadableFileQuery, ReaderSession } from "@inflexa-ai/harness";

import * as search from "../../workspace/file-search.js";
import * as metrics from "../analyses-metrics.js";
import * as notes from "../file-notes.js";
import * as hits from "../file-search.js";

describe("the exports of the reads for a host", () => {
    it("reaches each read from the package root, as the same function of its module", () => {
        expect(searchReadableFiles).toBe(search.searchReadableFiles);
        expect(FILE_HIT_TYPES).toBe(hits.FILE_HIT_TYPES);
        expect(queryDatasetTotalsByAnalyses).toBe(metrics.queryDatasetTotalsByAnalyses);
        expect(queryFileNotes).toBe(notes.queryFileNotes);
    });

    it("types the scope of a project, the query, the totals, and a note with a title from the package root", () => {
        const scope: ProjectScope = { kind: "project", projectId: "p1" };
        const session: ReaderSession = { identity: { user: "u", org: "o" }, auth: {}, scope };
        const query: ReadableFileQuery = { text: "padj", types: ["output"], limit: 20, cursor: "c" };
        const totals: DatasetTotals = { analysisId: "a1", datasets: 1, files: 501 };
        const note: FileNote = { title: "Volcano plot", description: "Treated against control", kind: "figure" };

        expect([session.scope.kind, query.limit, totals.files, note.title]).toEqual(["project", 20, 501, "Volcano plot"]);
    });
});
