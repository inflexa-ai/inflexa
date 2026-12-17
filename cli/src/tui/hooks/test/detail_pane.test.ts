import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
    __resetDetailPaneForTest,
    appendDraftReference,
    closeDetail,
    detailDepth,
    detailOpen,
    detailTop,
    encodeReferenceSegment,
    formatScopedReference,
    openDetail,
    popDetail,
    primaryClickHandlers,
    pushDetail,
    registerDefaultFocusCapture,
    replaceDetail,
    resolveDraftReferences,
    type PrimaryClickEvent,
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

    test("encodes references reversibly without collisions on spaces, percent signs, or separators", () => {
        expect(encodeReferenceSegment("case A.csv")).toBe("case%20A.csv");
        expect(encodeReferenceSegment("case%20A.csv")).toBe("case%2520A.csv");
        expect(formatScopedReference("file", "case A.csv")).not.toBe(formatScopedReference("file", "case%20A.csv"));
        expect(formatScopedReference("file", "runs/r1/my report\nfoo.csv")).toBe("@file:runs/r1/my%20report%0Afoo.csv");
        expect(formatScopedReference("file", "/other-analysis/counts.csv")).toBe("@file:/other-analysis/counts.csv");
        expect(formatScopedReference("file", "../escape.csv")).toBe("");
        expect(formatScopedReference("file", "bad\uD800surrogate.csv")).toBe("");
        expect(formatScopedReference("run", "r1", "step\u20282")).toBe("@run:r1/step%E2%80%A82");
    });

    test("resolveDraftReferences decodes percent-encoded file paths cleanly on submit without throwing", () => {
        expect(resolveDraftReferences("Inspect @file:counts%20final.csv and @file:/a2/sub%20dir/out.tsv")).toBe(
            'Inspect @file:"counts final.csv" and @file:"/a2/sub dir/out.tsv"',
        );
        expect(resolveDraftReferences("Check @file:plain.csv @plan:p1/s1 @run:r1/s2")).toBe("Check @file:plain.csv @plan:p1/s1 @run:r1/s2");
        expect(resolveDraftReferences("Keep malformed @file:%ZZ intact")).toBe("Keep malformed @file:%ZZ intact");
    });
});

describe("default focus capture and primaryClickHandlers", () => {
    test("openDetail without explicit opener uses registerDefaultFocusCapture and restores on close", async () => {
        let focused = 0;
        registerDefaultFocusCapture(() => ({
            focus() {
                focused += 1;
            },
        }));
        openDetail({ kind: "plan", planId: "p1" });
        expect(detailOpen()).toBe(true);
        closeDetail();
        await Promise.resolve();
        expect(focused).toBe(1);
    });

    test("primaryClickHandlers fires only on completed primary button click without drag", () => {
        let clicks = 0;
        const handlers = primaryClickHandlers(() => {
            clicks += 1;
        });
        const ev = (button: number, x: number, y: number, isDragging = false): PrimaryClickEvent => ({
            button,
            x,
            y,
            isDragging,
            stopPropagation() {},
        });

        // Secondary click must never trigger consent.
        handlers.onMouseDown(ev(2, 10, 5));
        handlers.onMouseUp(ev(2, 10, 5));
        expect(clicks).toBe(0);

        // Drag start + release elsewhere must never trigger consent.
        handlers.onMouseDown(ev(0, 10, 5));
        handlers.onMouseUp(ev(0, 14, 5, true));
        expect(clicks).toBe(0);

        // Moved release without drag flag must never trigger consent.
        handlers.onMouseDown(ev(0, 10, 5));
        handlers.onMouseUp(ev(0, 11, 5));
        expect(clicks).toBe(0);

        // Drag that returns to start coordinates must still invalidate consent.
        handlers.onMouseDown(ev(0, 10, 5));
        handlers.onMouseDrag();
        handlers.onMouseDragEnd();
        handlers.onMouseUp(ev(0, 10, 5));
        expect(clicks).toBe(0);

        // Clean left click at matching coordinates fires once.
        handlers.onMouseDown(ev(0, 10, 5));
        handlers.onMouseUp(ev(0, 10, 5));
        expect(clicks).toBe(1);
    });
});
