import { createSignal } from "solid-js";

import type { PlanCardStepView } from "../../types/session.ts";

/** Inline fallback captured from a chat plan card in case `GET {A}/plans/:planId` is unavailable. */
export type PlanCardFallback = {
    readonly title: string;
    readonly steps: readonly PlanCardStepView[];
};

/** One screen on the common detail pane navigation stack. */
export type DetailTarget =
    | { readonly kind: "runs" }
    | { readonly kind: "run"; readonly runId: string; readonly title?: string; readonly selectedStepId?: string }
    | { readonly kind: "plan"; readonly planId: string; readonly fallback?: PlanCardFallback; readonly selectedStepId?: string };

/** Minimal focus handle so the hook stays decoupled from OpenTUI renderables and stays unit-testable. */
export type FocusHandle = { focus(): void };

const [stack, setStack] = createSignal<readonly DetailTarget[]>([]);
let savedFocus: FocusHandle | null = null;
let defaultFocusCapture: (() => FocusHandle | null) | null = null;

/**
 * Register the app's active-focus reader so any command or widget calling `openDetail` without an
 * explicit `returnFocus` handle still captures and restores the opener's focus on close.
 */
export function registerDefaultFocusCapture(capture: (() => FocusHandle | null) | null): void {
    defaultFocusCapture = capture;
}

function captureOpener(returnFocus?: FocusHandle | null): void {
    if (returnFocus !== undefined) {
        savedFocus = returnFocus;
        return;
    }
    savedFocus = defaultFocusCapture?.() ?? null;
}

function restoreFocus(): void {
    const target = savedFocus;
    savedFocus = null;
    if (target !== null) queueMicrotask(() => target.focus());
}

/** The active target at the top of the detail pane stack, or `null` when closed. */
export function detailTop(): DetailTarget | null {
    const current = stack();
    return current.at(-1) ?? null;
}

/** True while any detail view is open. */
export function detailOpen(): boolean {
    return stack().length > 0;
}

/** Number of stacked detail targets (`> 1` means Back pops instead of closing). */
export function detailDepth(): number {
    return stack().length;
}

/** Open a root detail target, replacing any previous stack and saving opener focus when opening from closed. */
export function openDetail(target: DetailTarget, returnFocus?: FocusHandle | null): void {
    if (stack().length === 0) captureOpener(returnFocus);
    setStack([target]);
}

/** Push a nested detail target (for example Runs list -> Run detail, or Plan -> Template). */
export function pushDetail(target: DetailTarget, returnFocus?: FocusHandle | null): void {
    if (stack().length === 0) {
        captureOpener(returnFocus);
        setStack([target]);
        return;
    }
    setStack((prev) => [...prev, target]);
}

/** Replace the current top target (for example approving a plan transitions straight to its Run detail). */
export function replaceDetail(target: DetailTarget): void {
    setStack((prev) => (prev.length === 0 ? [target] : [...prev.slice(0, -1), target]));
}

/** Pop one level from the detail stack, restoring opener focus when the pane closes. */
export function popDetail(): void {
    const current = stack();
    if (current.length <= 1) {
        setStack([]);
        restoreFocus();
        return;
    }
    setStack(current.slice(0, -1));
}

/** Close the entire detail pane and restore opener focus. */
export function closeDetail(): void {
    if (stack().length === 0) return;
    setStack([]);
    restoreFocus();
}

/**
 * Encode one identifier or path segment reversibly with percent-encoding so spaces, `%`, newlines,
 * control characters, and Unicode separators cannot collide or inject extra tokens into a draft.
 */
export function encodeReferenceSegment(raw: string): string {
    return encodeURIComponent(raw);
}

/** Format a safe, reversible, single-token `@` reference for plans, runs, steps, or workspace files. */
export function formatScopedReference(kind: "plan" | "run" | "file", id: string, subId?: string): string {
    if (id.length === 0) return "";
    if (kind === "file") {
        // Cross-analysis paths begin with `/<analysisId>/...`; preserve the leading `/` so
        // cross-analysis references stay distinct from local workspace paths.
        const leadingSlash = id.startsWith("/") ? "/" : "";
        const segments = id.split("/").filter((seg) => seg.length > 0 && seg !== ".");
        if (segments.length === 0 || segments.some((seg) => seg === "..")) return "";
        return `@file:${leadingSlash}${segments.map(encodeReferenceSegment).join("/")}`;
    }
    const safeId = encodeReferenceSegment(id);
    if (subId !== undefined && subId.length > 0) {
        return `@${kind}:${safeId}/${encodeReferenceSegment(subId)}`;
    }
    return `@${kind}:${safeId}`;
}

function containsUnsafeDraftSeparator(token: string): boolean {
    for (const ch of token) {
        const code = ch.charCodeAt(0);
        if (code <= 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) return true;
    }
    return false;
}

/** Append an encoded `@` reference token to an existing composer draft without overwriting unsent text. */
export function appendDraftReference(currentText: string, ref: string): string {
    const trimmed = ref.trim();
    if (trimmed === "") return currentText;
    const token = containsUnsafeDraftSeparator(trimmed) ? encodeReferenceSegment(trimmed) : trimmed;
    if (currentText === "") return `${token} `;
    const last = currentText.slice(-1);
    if (last === " " || last === "\t" || last === "\n" || last === "\r") return `${currentText}${token} `;
    return `${currentText} ${token} `;
}

/** Minimal mouse event surface inspected by {@link primaryClickHandlers}. */
export type PrimaryClickEvent = {
    readonly button: number;
    readonly x: number;
    readonly y: number;
    readonly isDragging?: boolean;
    stopPropagation(): void;
};

/** Full mouse handler set returned by {@link primaryClickHandlers}. */
export type PrimaryClickHandlers = {
    readonly onMouseDown: (e: PrimaryClickEvent) => void;
    readonly onMouseDrag: () => void;
    readonly onMouseDragEnd: () => void;
    readonly onMouseOut: () => void;
    readonly onMouseUp: (e: PrimaryClickEvent) => void;
};

/**
 * Mouse handlers for state-changing controls (plan approval, run recovery, cancel, transfer retry).
 * Requires a completed primary-button (`button === 0`) click at the same coordinates with zero drag
 * or pointer exit, so secondary clicks, drags that return to start, and selections never count as consent.
 */
export function primaryClickHandlers(onClick: () => void, stopPropagation = false): PrimaryClickHandlers {
    let downAt: { readonly x: number; readonly y: number } | null = null;
    const cancel = (): void => {
        downAt = null;
    };
    return {
        onMouseDown(e: PrimaryClickEvent): void {
            if (e.button !== 0 || e.isDragging === true) {
                downAt = null;
                return;
            }
            if (stopPropagation) e.stopPropagation();
            downAt = { x: e.x, y: e.y };
        },
        onMouseDrag: cancel,
        onMouseDragEnd: cancel,
        onMouseOut: cancel,
        onMouseUp(e: PrimaryClickEvent): void {
            const origin = downAt;
            downAt = null;
            if (origin === null || e.button !== 0 || e.isDragging === true) return;
            if (e.x !== origin.x || e.y !== origin.y) return;
            if (stopPropagation) e.stopPropagation();
            onClick();
        },
    };
}

/** Reset module state between unit tests. */
export function __resetDetailPaneForTest(): void {
    setStack([]);
    savedFocus = null;
    defaultFocusCapture = null;
}
