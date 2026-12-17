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
    | { readonly kind: "plan"; readonly planId: string; readonly fallback?: PlanCardFallback; readonly selectedStepId?: string }
    | { readonly kind: "template"; readonly templateRef: string; readonly templateSource?: "custom" | "knowledge"; readonly stepName: string };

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
 * Strip ASCII control characters, newlines, and surrounding whitespace from an identifier or file
 * reference before placing it into a composer draft, so untrusted names cannot break out of a token.
 */
export function sanitizeReferenceToken(raw: string): string {
    let out = "";
    for (const ch of raw.trim()) {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code === 0x7f) continue;
        if (ch === " " || ch === "\t") {
            out += "%20";
            continue;
        }
        out += ch;
    }
    return out;
}

/** Format a safe, single-token `@` reference for plans, runs, steps, or workspace files. */
export function formatScopedReference(kind: "plan" | "run" | "file", id: string, subId?: string): string {
    const safeId = sanitizeReferenceToken(id);
    if (safeId === "") return "";
    if (kind === "file") return `@file:${safeId}`;
    const safeSub = subId !== undefined ? sanitizeReferenceToken(subId) : "";
    return safeSub !== "" ? `@${kind}:${safeId}/${safeSub}` : `@${kind}:${safeId}`;
}

/** Append a sanitized `@` reference token to an existing composer draft without overwriting unsent text. */
export function appendDraftReference(currentText: string, ref: string): string {
    const token = sanitizeReferenceToken(ref);
    if (token === "") return currentText;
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

/**
 * Mouse handlers for state-changing controls (plan approval, run recovery, cancel).
 * Requires a completed primary-button (`button === 0`) click at the same coordinates without a drag,
 * so secondary clicks, scroll wheels, and text-selection drags never count as consent.
 */
export function primaryClickHandlers(
    onClick: () => void,
    stopPropagation = false,
): {
    readonly onMouseDown: (e: PrimaryClickEvent) => void;
    readonly onMouseUp: (e: PrimaryClickEvent) => void;
} {
    let downAt: { readonly x: number; readonly y: number } | null = null;
    return {
        onMouseDown(e: PrimaryClickEvent): void {
            if (e.button !== 0 || e.isDragging === true) {
                downAt = null;
                return;
            }
            if (stopPropagation) e.stopPropagation();
            downAt = { x: e.x, y: e.y };
        },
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
