import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
    __resetDetailPaneForTest,
    appendDraftReference,
    closeDetail,
    detailDepth,
    detailOpen,
    detailTop,
    openDetail,
    popDetail,
    pushDetail,
    replaceDetail,
} from "../detail_pane.ts";

beforeEach(() => __resetDetailPaneForTest());
afterEach(() => __resetDetailPaneForTest());

describe("detail_pane stack", () => {
    test("opens, pushes, replaces, pops, and restores opener focus on close", async () => {
        let focused = 0;
        const opener = {
            focus() {
                focused += 1;
            },
        };

        expect(detailOpen()).toBe(false);
        expect(detailTop()).toBeNull();

        openDetail({ kind: "runs" }, opener);
        expect(detailOpen()).toBe(true);
        expect(detailDepth()).toBe(1);
        expect(detailTop()).toEqual({ kind: "runs" });

        pushDetail({ kind: "run", runId: "run-1", title: "DE" });
        expect(detailDepth()).toBe(2);
        expect(detailTop()).toEqual({ kind: "run", runId: "run-1", title: "DE" });

        replaceDetail({ kind: "plan", planId: "plan-2" });
        expect(detailDepth()).toBe(2);
        expect(detailTop()).toEqual({ kind: "plan", planId: "plan-2" });

        popDetail();
        expect(detailDepth()).toBe(1);
        expect(detailTop()).toEqual({ kind: "runs" });
        await Promise.resolve();
        expect(focused).toBe(0);

        popDetail();
        expect(detailOpen()).toBe(false);
        await Promise.resolve();
        expect(focused).toBe(1);
    });

    test("closeDetail clears a multi-level stack and restores opener focus once", async () => {
        let focused = 0;
        const opener = {
            focus() {
                focused += 1;
            },
        };
        openDetail({ kind: "runs" }, opener);
        pushDetail({ kind: "run", runId: "run-1" });
        closeDetail();
        expect(detailOpen()).toBe(false);
        expect(detailDepth()).toBe(0);
        await Promise.resolve();
        expect(focused).toBe(1);
    });
});

describe("appendDraftReference", () => {
    test("retains existing unsent draft text and inserts spaces only where needed", () => {
        expect(appendDraftReference("", "@volcano.png")).toBe("@volcano.png ");
        expect(appendDraftReference("Explain", "@plan:pln-1")).toBe("Explain @plan:pln-1 ");
        expect(appendDraftReference("Explain ", "@run:r-1")).toBe("Explain @run:r-1 ");
        expect(appendDraftReference("Existing draft", "   ")).toBe("Existing draft");
    });
});
