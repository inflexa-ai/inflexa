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

/** Open a root detail target, replacing any previous stack and saving `returnFocus` when opening from closed. */
export function openDetail(target: DetailTarget, returnFocus?: FocusHandle | null): void {
    if (stack().length === 0 && returnFocus !== undefined) savedFocus = returnFocus;
    setStack([target]);
}

/** Push a nested detail target (for example Runs list -> Run detail, or Plan -> Template). */
export function pushDetail(target: DetailTarget, returnFocus?: FocusHandle | null): void {
    if (stack().length === 0) {
        if (returnFocus !== undefined) savedFocus = returnFocus;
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

/** Append an `@` reference token to an existing composer draft without overwriting unsent text. */
export function appendDraftReference(currentText: string, ref: string): string {
    const token = ref.trim();
    if (token === "") return currentText;
    if (currentText === "") return `${token} `;
    const last = currentText.slice(-1);
    if (last === " " || last === "\t" || last === "\n" || last === "\r") return `${currentText}${token} `;
    return `${currentText} ${token} `;
}

/** Reset module state between unit tests. */
export function __resetDetailPaneForTest(): void {
    setStack([]);
    savedFocus = null;
}
