import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import type { BoxRenderable, CliRenderer, Renderable, TextareaRenderable, ScrollBoxRenderable } from "@opentui/core";
import { usePaste, useRenderer, useTerminalDimensions } from "@opentui/solid";
import type { AskReply } from "../api/conversation.ts";
import { describeClientError } from "../client/api.ts";
import { answerAsk as answerAskOnServer } from "../client/conversation.ts";
import { answerRunAsk, approvePlan, fetchPlan } from "../client/runs.ts";
import { createTransfer } from "../client/store.ts";
import { fetchSetupStatus } from "../client/setup.ts";
import type { EngineProbe, PostgresJob } from "../api/setup.ts";
import type { ContainerRuntimeId } from "../lib/container.ts";
import type { AnswerRunAskBody, RunAskView, RunSummary } from "../api/runs.ts";
import { holdPausedWork, resumePausedWork } from "../client/paused_work.ts";
import { GLYPHS, size, zIndex } from "../lib/design_system.ts";
import { describePauseCause, nextRetryOf } from "../lib/pause_words.ts";
import { contractHome } from "../lib/paths.ts";
import { shutdown } from "../lib/shutdown.ts";
import { splitWhitespace } from "../lib/text.ts";
import { writeClipboard } from "../lib/clipboard.ts";
import type { TransferKind } from "../types/store.ts";
import { DialogPanel } from "./components/dialog/dialog_panel.tsx";
import { theme, themeVariant, noticeColor, type Notice } from "./theme.ts";
import { chatStatus, modelRetry, modelRetryText, type ChatStatus, type ModelRetryStatus } from "./hooks/status.ts";
import {
    bootRecoveryOpts,
    bootState,
    recoverServerBoot,
    runSetupStep,
    watchAgentModels,
    watchServerBoot,
    type BootRecovery,
    type BootState,
} from "./hooks/boot.ts";
import * as conversation from "./hooks/conversation.ts";
import { activeAsk, queuedCount, settleAsk, type PendingAsk } from "./hooks/asks.ts";
import { clearTurnPause, dockedPause, refreshPausedWork, remedyOf, type TurnScope, type TurnWait } from "./hooks/pauses.ts";
import { currentNotice, notify } from "./hooks/notice.ts";
import { openArtifact } from "./hooks/artifacts.ts";
import { backgroundItems } from "./hooks/background.ts";
import { runsSnapshot, watchSidebarData } from "./hooks/sidebar_live.ts";
import { usePromptRecall } from "./hooks/prompt_recall.ts";
import { openThread, watchOpenThread, type ThreadSnapshot } from "./hooks/thread.ts";
import {
    abortFocusedRun,
    stopFocusedCall,
    activeSubjectCount,
    focusedSubject,
    focusedSubjectActivity,
    focusedSubjectPosition,
    focusNextSubject,
    activityPanelVisible,
    toggleActivityPanel,
    watchActivityPanel,
    type RunAbortTarget,
} from "./hooks/activity_panel.ts";
import { watchRunCompletions } from "./hooks/run_completion.ts";
import { refreshTransferState, retryTerminalTransfers, storeFlightLines, watchTransfers } from "./hooks/sandbox_gate.tsx";
import { commands, ModelPickerDialog, openParentSession, openReportSession, openRunsDetail, readModelList, saveAgentSelection } from "./commands.tsx";
import { readPlanCard } from "../modules/harness/chat_printer.ts";
import { fetchAgents } from "../client/machine.ts";
import { CommandPalette, runCommand } from "./components/command_palette.tsx";
import { ResultsDialog } from "./components/dialog/results_dialog.tsx";
import { ConfirmDialog } from "./components/dialog/confirm_dialog.tsx";
import { FailedFlightDialog } from "./components/dialog/failed_flight_dialog.tsx";
import { claimPendingDialogFocus, dialogPush, dialogClose, dialogIsOpen, dialogTop, DialogOverlay } from "./components/dialog/dialog_host.tsx";
import {
    useKeymapRoot,
    useBindings,
    MODE_BASE,
    resolveKeybind,
    keybindLabel,
    interruptHintLabel,
    leaderKeybind,
    leaderSeq,
    sequenceLabel,
    chordLabel,
    KEYS,
    type LayerConfig,
} from "./keymap.ts";
import { StatusBar, type StatusTone } from "./layout/status_bar.tsx";
import { Chat } from "./components/chat.tsx";
import { SelectDialog } from "./components/dialog/select_dialog.tsx";
import { AgentConversation } from "./layout/agent_conversation.tsx";
import { agentInstances, AGENT_STATE_WORD } from "./hooks/agents.ts";
import { agentViewEntries, closeAgentView, openAgentView, viewedAgent } from "./hooks/agent_view.ts";
import type { AgentInstance } from "../api/conversation.ts";
import { BootIndicator } from "./components/boot_indicator.tsx";
import { AskPrompt } from "./components/ask_prompt.tsx";
import { fallbackCountdown, RunAskPrompt } from "./components/run_ask_prompt.tsx";
import { PausePrompt } from "./components/pause_prompt.tsx";
import { seedTextareaText } from "./components/text_area.tsx";
import { ChatBar } from "./layout/chat_bar.tsx";
import { ActivityPanel } from "./layout/activity_panel.tsx";
import { DetailPane } from "./layout/detail_pane.tsx";
import { Sidebar } from "./layout/sidebar.tsx";
import { WhichKey } from "./layout/which_key.tsx";
import {
    appendDraftReference,
    closeDetail,
    detailDepth,
    detailOpen,
    detailTop,
    openDetail,
    popDetail,
    pushDetail,
    registerDefaultFocusCapture,
    replaceDetail,
    resolveDraftReferences,
    type DetailTarget,
    type PlanCardFallback,
} from "./hooks/detail_pane.ts";
import { describePlanApprovalConflict, parseApprovalConflict } from "./layout/plan_detail_pane.tsx";
import { WorkspaceContext, createWorkspace } from "./contexts/workspace.ts";
import { TerminalSizeContext } from "./contexts/terminal_size.ts";
import { watchProfileParity } from "./hooks/profile_parity.ts";
import { watchFarmHeal } from "./hooks/farm_heal.tsx";
import { watchCopyQuestion } from "./hooks/copy_question.tsx";
import type { Analysis } from "../types/analysis.ts";

type AppProps = {
    workingDir: string;
    analysis: Analysis;
};

/**
 * The real "esc clears a live text selection" key layer, built as a pure factory over the renderer so
 * the render test drives the SAME config `App` installs — not a hand-copied replica that could silently
 * drift out of sync. `App` registers it with `useBindings(() => selectionClearLayer(renderer))`, which
 * re-invokes it on every keystroke so `enabled` re-reads the live selection.
 *
 * It is mode-less and priority 50 on purpose: above the dialog host's structural esc (priority 0), so a
 * span selected inside a dialog deselects WITHOUT closing the dialog, and below the abort chord
 * (priority 100), which owns its own selection-aware copy path. Mode-less (not MODE_BASE) because a
 * selection can be live while a dialog is stacked and MODE_BASE layers suspend under a modal — this must
 * still fire there. `enabled` reads the SELECTED TEXT, not `hasSelection`: a plain click on selectable
 * text leaves a non-null but EMPTY Selection, so `hasSelection` would arm on every click and swallow
 * esc's real jobs (dialog cancel, INSERT→NORMAL). Clear only — copy-on-select already wrote the
 * clipboard on mouse-up, so esc must not re-copy. With no selected text the layer is disabled and esc
 * falls through unchanged to every existing binding.
 */
export function selectionClearLayer(renderer: CliRenderer): LayerConfig {
    return {
        priority: 50,
        enabled: !!renderer.getSelection()?.getSelectedText(),
        bindings: [{ chord: KEYS.escape, run: () => renderer.clearSelection(), desc: "Clear selection", group: "App" }],
    };
}

/** The seams the {@link retractLayer} factory closes over — the composer it gates on and the retract hook it drives. */
export type RetractLayerDeps = {
    /**
     * The chat composer this layer is focus-`target`-gated to. Doubles as the buffer whose emptiness gates
     * arming (`plainText === ""`) and as the seed target the retract writes the original text back into.
     */
    readonly target: TextareaRenderable | null;
    /** The conversation retract seam: whether a retract is possible right now, and the retract itself. */
    readonly conversation: Pick<typeof conversation, "canRetract" | "retract">;
};

/**
 * The completion half of every retract, shared by both retract layers so the pane- and composer-targeted
 * paths seed and focus identically. Returns the widget-seam callback the conversation hook invokes once
 * the durable removal lands: write the recovered text back into the composer and move the caret to its
 * end (via the shared {@link seedTextareaText}).
 *
 * Re-checks emptiness rather than trusting the gate that armed the retract: a retract spans an abort, a
 * turn settlement, and a durable removal, and the composer stays reachable across all of it, so the user
 * may have started typing a replacement in the meantime. Their keystrokes outrank a restoration they no
 * longer want, so a touched buffer declines the seed — and, with it, the focus hand-back — instead of
 * being overwritten. Deciding that here keeps the hook free of renderable refs: it asks, the widget answers.
 */
function seedComposerFromRetract(composer: TextareaRenderable | null): (text: string) => void {
    return (t) => {
        if (!composer || composer.plainText !== "") return;
        seedTextareaText(composer, t);
        // The resting state of a running turn is NORMAL (the pane holds focus); a completed retract is the
        // one deliberate hand-back to INSERT, so focus follows the recovered text into the composer to edit.
        composer.focus();
    };
}

/**
 * The real "up-arrow retracts the just-sent message back into the composer" key layer, built as a pure
 * factory over its deps so a dispatch test drives the SAME config `App` installs — not a hand-copied
 * replica that could drift. `App` registers it with `useBindings(() => retractLayer({ target: textareaRef,
 * conversation }))`, re-invoked each keystroke so `enabled` re-reads the live buffer and retract window.
 *
 * Live ONLY while the composer is empty AND the retract window holds (a busy turn that has produced
 * nothing; the hook owns that gate via `canRetract`). Gated to an EMPTY buffer so a non-empty composer
 * disables the binding and `up` falls through to the textarea's own cursor movement. Its own layer (not
 * folded into the clear-input/scroll-mode layer) so the empty+retractable gate does not also disable
 * those. The completion — seed the composer, caret to end, focus it — is the shared
 * {@link seedComposerFromRetract}. Outside the window the chord passes to the prompt-history recall layer
 * (`hooks/prompt_recall.ts`), whose gate is this one's exact negation — so the two never contend for the
 * composer's `up`.
 */
export function retractLayer(deps: RetractLayerDeps): LayerConfig {
    const target = deps.target;
    return {
        mode: MODE_BASE,
        target,
        enabled: target?.plainText === "" && deps.conversation.canRetract(),
        bindings: [
            {
                chord: KEYS.up,
                run: () => void deps.conversation.retract(seedComposerFromRetract(target)),
                desc: "Retract message",
                group: "Chat",
            },
        ],
    };
}

/** The seams the {@link paneRetractLayer} factory closes over — the pane it gates on, the composer it seeds, and the retract hook it drives. */
export type PaneRetractLayerDeps = {
    /**
     * The stream pane this layer is focus-`target`-gated to. After an accepted submit the user rests on the
     * pane (NORMAL), so `up` must retract from here — not only from the composer's own empty-buffer layer.
     */
    readonly pane: Renderable | null;
    /**
     * The chat composer a completed retract seeds and focuses (via {@link seedComposerFromRetract}). It is
     * NOT the focus gate (the pane is), so this layer carries no empty-buffer condition — the seed's own
     * emptiness re-check is what protects a draft typed after the window opened.
     */
    readonly composer: TextareaRenderable | null;
    /** The conversation retract seam: whether a retract is possible right now, and the retract itself. */
    readonly conversation: Pick<typeof conversation, "canRetract" | "retract">;
};

/**
 * The pane-targeted twin of {@link retractLayer}: `up` retracts the just-sent message while the stream
 * pane holds focus — the post-submit resting state — running the SAME retract with the SAME seed-and-focus
 * completion ({@link seedComposerFromRetract}). A pure factory for the same no-drift reason; `App`
 * registers it with `useBindings(() => paneRetractLayer({ ... }))`, re-invoked each keystroke so `enabled`
 * re-reads the live retract window.
 *
 * Enabled by `canRetract()` alone — the pane is not the composer, so there is no buffer to gate on.
 * Priority 10 places it ABOVE the pane's scroll layer (which binds at the default priority 0, see
 * ScrollPane), so during the no-output window `up` retracts; the moment the gate closes (first delta, turn
 * end) this layer disables and `up` reverts to scroll-up. Only `up` is claimed here — `k` and the page
 * keys live solely on the scroll layer, so they scroll throughout.
 */
export function paneRetractLayer(deps: PaneRetractLayerDeps): LayerConfig {
    return {
        mode: MODE_BASE,
        target: deps.pane,
        priority: 10,
        enabled: deps.conversation.canRetract(),
        bindings: [
            {
                chord: KEYS.up,
                run: () => void deps.conversation.retract(seedComposerFromRetract(deps.composer)),
                desc: "Retract message",
                group: "Chat",
            },
        ],
    };
}

/** The seams the {@link interruptLayer} factory closes over — its focus target, its enable inputs, and the interrupt hook it drives. */
export type InterruptLayerDeps = {
    /** The stream pane this layer is focus-`target`-gated to (live only in NORMAL mode, pane focused). */
    readonly target: Renderable | null;
    /** True while a turn is in flight — the layer only arms/fires during a busy turn. */
    readonly busy: () => boolean;
    /** The live selected text (empty when none) — a live selection excludes the interrupt (see below). */
    readonly selectedText: () => string;
    /** The conversation interrupt seam: the armed-state read, arm-the-window, and fire-the-abort. */
    readonly conversation: Pick<typeof conversation, "interruptArmed" | "armInterrupt" | "abort">;
};

/**
 * The real double-press interrupt key layer, built as a pure factory over its deps so a dispatch test
 * drives the SAME config `App` installs — not a hand-copied replica that could drift. `App` registers it
 * with `useBindings(() => interruptLayer({ ... }))`, re-invoked each keystroke so `enabled` re-reads the
 * live busy/selection state and `run` re-reads the armed flag.
 *
 * Live only while a turn is busy and the stream pane holds focus (NORMAL mode): the first press arms a
 * short window, a second within it fires the turn's abort (the hook disarms on finishTurn AND on the
 * abort itself). A separate layer from the i/enter/o keys so its busy gate does not disable those. Dialog
 * gating is structural — MODE_BASE suspends under a modal AND a stacked dialog steals the pane's focus, so
 * the layer is doubly inert while a dialog is open. A live text selection is excluded two ways: the
 * higher-priority `selectionClearLayer` (priority 50 vs this layer's 0) owns the esc press first and
 * returns handled, so the interrupt never observes it, and the explicit `enabled` selection check keeps it
 * disarmed regardless of that ordering. Idle → disabled, so esc in NORMAL stays the deliberate no-op it is today.
 */
export function interruptLayer(deps: InterruptLayerDeps): LayerConfig {
    return {
        mode: MODE_BASE,
        target: deps.target,
        enabled: deps.busy() && !deps.selectedText(),
        bindings: [
            {
                chord: resolveKeybind("app.interrupt"),
                run: () => {
                    if (deps.conversation.interruptArmed()) deps.conversation.abort();
                    else deps.conversation.armInterrupt();
                },
                desc: "Interrupt turn (again to confirm)",
                group: "Chat",
            },
        ],
    };
}

/**
 * Derive the ChatBar footer's interrupt affordance from the live turn state, or `undefined` when the
 * footer must stay quiet. Pure over its inputs so both `App`'s `interruptHint` thunk and its unit
 * coverage exercise ONE derivation, with the wording sourced from {@link interruptHintLabel}.
 *
 * The hint is a PROMISE about what the interrupt keys do IN THE CURRENT MODE — which is exactly why it
 * renders beside the mode word rather than in the top-right status bar the eyes never rest on mid-turn.
 * Both modes can interrupt a busy turn, but by a different key, so the hint names the one that fires here:
 *   - NORMAL (pane focused): the double-press esc interrupt {@link interruptLayer} owns — the resting
 *     "interrupt" wording, flipping to the "again to interrupt" confirm form once the first press has
 *     armed the window (rendered in a treatment distinct from the accent mode word beside it).
 *   - INSERT (composer focused): esc only switches modes here, so the footer advertises the one-press
 *     abort chord that DOES interrupt while typing (the three-way ctrl+c). A single press fires it, so
 *     this variant never arms.
 *
 * `undefined` in every honesty gate: idle (no turn to interrupt), a stacked dialog (esc cancels it), or
 * a docked ask (esc goes back to its choices) — advertising an interrupt in any of them names a key that
 * does something else entirely.
 *
 * A live text selection is the one exclusion NOT gated here, deliberately. In NORMAL `selectionClearLayer`
 * outranks the interrupt and consumes the esc press (and in INSERT the ctrl+c chord copies the selection
 * before it would abort), so the hint is momentarily wrong — but the selection is read off the renderer
 * rather than a signal, so folding it in would make the hint depend on a value this derivation is never
 * re-run for, trading a brief over-promise for an arbitrarily stale one. The case is self-correcting in
 * the direction that matters: the press clears the selection, and the next one behaves as the hint says.
 */
export function interruptHintFor(opts: {
    busy: boolean;
    insertMode: boolean;
    dialogOpen: boolean;
    askDocked: boolean;
    armed: boolean;
    interruptKey: string;
    abortKey: string;
}): { label: string; armed: boolean } | undefined {
    if (!opts.busy) return undefined;
    if (opts.dialogOpen || opts.askDocked) return undefined;
    // INSERT: esc only toggles modes, so name the one-press abort chord that interrupts while typing. A
    // single press fires it — it never arms — so the muted resting form is the only form.
    if (opts.insertMode) return { label: interruptHintLabel(opts.abortKey, false), armed: false };
    // NORMAL: the double-press esc interrupt is live; the first press arms and the label flips to confirm.
    return { label: interruptHintLabel(opts.interruptKey, opts.armed), armed: opts.armed };
}

/**
 * Which kind of session the chat has open — the one fact the shell's scope marks. A report session
 * renders exactly as the conversation that spawned it, so without this mark the two are one screen.
 */
export type SessionScope = "report" | "analysis";

/**
 * Read the open session's scope off the thread snapshot, or `undefined` while the shell does not know
 * it. The ONE derivation behind both surfaces the host marks from here — the footer word and the
 * header segment — so the two can never name different scopes on one screen. The SESSION rail marks
 * the same scope from the same snapshot rather than through this, because its line also names the
 * parent conversation, which no word here carries.
 *
 * A loaded row states its own kind. An absent row reads as the analysis conversation: the spawn writes
 * a report child's row before that child opens anywhere, so a bound id with no row is a conversation
 * whose first turn has not landed — never a report.
 *
 * `unresolved` and `unavailable` yield nothing at all. Neither knows the kind: the first is a read in
 * flight, the second a read that failed. A shell that guessed `analysis` there would mark the ordinary
 * case on a report session for the whole of a slow read, which is the exact confusion these marks
 * exist to end — and the guess would be invisible, because the mark it prints is the mark the common
 * case wears.
 */
export function sessionScopeOf(snapshot: ThreadSnapshot): SessionScope | undefined {
    switch (snapshot.kind) {
        case "loaded":
            return snapshot.thread.threadType === "report" ? "report" : "analysis";
        case "absent":
            return "analysis";
        case "unresolved":
        case "unavailable":
            return undefined;
        default: {
            const _exhaustive: never = snapshot;
            throw new Error(`unhandled thread snapshot: ${JSON.stringify(_exhaustive)}`);
        }
    }
}

/**
 * The ask-drain refocus target: the stream pane while the turn is still busy — NORMAL, the resting state
 * of a running turn, keeping the interrupt/retract/scroll affordances live and the hint honest — and the
 * composer once the turn has ended, ready to type again. Pure over the busy flag and the two refs so the
 * busy-aware branch is pinned without mounting the whole runtime; `App`'s dock effect reads it at drain.
 */
export function askDrainRefocusTarget<P, C>(busy: boolean, pane: P | null, composer: C | null): P | C | null {
    return busy ? pane : composer;
}

/**
 * Parse a submitted composer buffer into an ask reply, or `null` when it is not an answer token.
 *
 * The tokens mirror the docked prompt's rendered key hints one-for-one — `y` → approve-once,
 * `a` → approve-always, `n` → bare reject — with NO synonyms: `yes`, `no`, and `always` all fall through
 * to `null` and reach the model as ordinary text. The composer is a convenience alias for the same three
 * keys, not a second command vocabulary. Matching is case-insensitive after a trim because a shifted `Y`
 * costs the user nothing, and the hints stay lowercase per the keymap label rule.
 *
 * The reject reply is deliberately bare (no `feedback`): composer-carried reject feedback is out of scope
 * — a mistyped real message must not silently become a rejection-with-feedback — and is tracked as a
 * follow-up. The prompt's feedback mode stays the only feedback surface.
 */
export function parseAskAnswer(text: string): AskReply | null {
    switch (text.trim().toLowerCase()) {
        case "y":
            return { kind: "once" };
        case "a":
            return { kind: "always" };
        case "n":
            return { kind: "reject" };
        default:
            return null;
    }
}

/**
 * The four outcomes of a composer submit while the ask queue is consulted — the result of
 * {@link askSubmitAction}, executed by `handleSubmit` after the `/quit` alias and before the busy gate.
 */
export type AskSubmitAction =
    /** No ask is docked: hand the submit to the normal turn path unchanged. */
    | { readonly kind: "passthrough" }
    /** An answer is already in flight: drop this repeat with no notice (the prompt renders its busy state). */
    | { readonly kind: "swallow" }
    /** The buffer is an answer token: answer the head ask with `reply` through the gateway funnel. */
    | { readonly kind: "answer"; readonly reply: AskReply }
    /** The buffer is not a token: keep the draft and surface the y/a/n notice. */
    | { readonly kind: "refuse" };

/**
 * The composer-submit decision precedence, keyed on the ask queue — NOT on `chatStatus`: the queue is the
 * source of truth that an answer is expected (busy is merely correlated). Docked first, then in-flight,
 * then token shape:
 *   - no ask docked → `passthrough` (the normal turn path handles it),
 *   - docked + an answer already in flight → `swallow` (the first answer is resolving; no notice),
 *   - docked + the buffer is an answer token → `answer` (carry the parsed reply),
 *   - docked + any other text → `refuse` (keep the draft, name the answer path).
 *
 * Pure over its three inputs so the whole precedence is unit-testable without mounting the App. The
 * `answer` case carries only the reply; the caller supplies the head ask's id at the call site (`answer`
 * is reachable only when an ask is docked, so a non-null head is guaranteed there).
 */
export function askSubmitAction(text: string, askDocked: boolean, answerBusy: boolean): AskSubmitAction {
    if (!askDocked) return { kind: "passthrough" };
    if (answerBusy) return { kind: "swallow" };
    const reply = parseAskAnswer(text);
    return reply ? { kind: "answer", reply } : { kind: "refuse" };
}

/**
 * The four outcomes of a NORMAL (non-ask) composer submit — the result of {@link turnSubmitAction},
 * executed by `handleSubmit` once the ask-queue precedence has let the submit through.
 *
 * Only `send` clears the composer: every other outcome is a refusal, and `handleSubmit` returns on it
 * BEFORE the buffer clear, so the typed text survives to be re-submitted the moment the blocking
 * condition lifts. That retention is the whole point of the gates — a message typed during the boot
 * animation, or into the window before the thread bind resolves, must not vanish.
 */
export type TurnSubmitAction =
    /** The runtime has not finished booting: a silent no-op. */
    | { readonly kind: "wait" }
    /** No analysis is open — unreachable in practice, so it earns the error banner rather than a notice. */
    | { readonly kind: "no-analysis" }
    /** The thread bind has not resolved yet: an info notice, since nothing has failed. */
    | { readonly kind: "unbound" }
    /** Cleared to run: hand the turn to the conversation store with the ids it needs. */
    | { readonly kind: "send"; readonly sessionId: string; readonly analysisId: string };

/**
 * The normal-turn submit gates, in precedence order: booting → no analysis → no bound thread → send. A
 * running turn is no gate: the message goes to the inbox of that turn. Pure over the three inputs the gates
 * actually read, so the whole precedence — in particular the
 * unbound-thread refusal, which is otherwise reachable only inside a real race between the `ready` edge
 * and the Postgres round-trip that binds the thread — is unit-testable without mounting the App, a
 * runtime, or a database. `App`'s `handleSubmit` executes the verdict and owns the wording of each
 * refusal, exactly as it does for {@link askSubmitAction}.
 *
 * Takes `analysisId`/`sessionId` rather than the workspace object because the ids are all the decision
 * (and all the send) needs — keeping the input primitive is what keeps this callable from a test.
 */
export function turnSubmitAction(opts: { ready: boolean; analysisId: string | null; sessionId: string | null }): TurnSubmitAction {
    if (!opts.ready) return { kind: "wait" };
    if (opts.analysisId === null) return { kind: "no-analysis" };
    if (opts.sessionId === null) return { kind: "unbound" };
    return { kind: "send", sessionId: opts.sessionId, analysisId: opts.analysisId };
}

/**
 * The state segment of the header, in precedence order: the boot, then the turn of the open thread, then a
 * failed last turn, then the count of the background calls that run. Pure over its inputs, thus the
 * precedence is testable without the App, as {@link turnSubmitAction} is.
 *
 * A server that stopped is a `failed` boot whose recovery is the start of a server, and it says so: "boot
 * failed" would send the person to look for a fault in a server that no longer runs.
 */
export function headerStatusOf(
    boot: BootState,
    chat: ChatStatus,
    backgroundCalls: number,
    retry: ModelRetryStatus | null = null,
): { text: string; tone: StatusTone } {
    if (boot.phase === "failed") {
        const text = boot.recovery === "start_server" ? "server not running" : boot.recovery === "restart_server" ? "server stopped" : "boot failed";
        return { text: `${GLYPHS.cross} ${text}`, tone: "error" };
    }
    if (boot.phase === "setup") {
        const job = boot.job;
        if (job?.state !== "running") return { text: `${GLYPHS.circleHalf} setup needed`, tone: "warn" };
        const step = job.step === null ? "" : `: ${job.step.id.replaceAll("_", " ")}`;
        return { text: `${GLYPHS.circleHalf} setting up the database${step}${GLYPHS.ellipsis}`, tone: "warn" };
    }
    // Until the runtime is ready (idle before the boot fires, or booting), no turn can run — show
    // the boot state rather than a misleading "ready". Once ready, the turn-scoped status wins.
    if (boot.phase !== "ready") return { text: `${GLYPHS.circleHalf} booting${GLYPHS.ellipsis}`, tone: "warn" };
    if (chat === "busy" && retry !== null) return { text: `${GLYPHS.circleHalf} ${modelRetryText(retry)}${GLYPHS.ellipsis}`, tone: "warn" };
    if (chat === "busy") return { text: `${GLYPHS.circleHalf} thinking${GLYPHS.ellipsis}`, tone: "warn" };
    if (chat === "error") return { text: `${GLYPHS.cross} error`, tone: "error" };
    if (backgroundCalls > 0) return { text: `${GLYPHS.circleHalf} ${backgroundCalls} in the background`, tone: "warn" };
    return { text: `${GLYPHS.circle} ready`, tone: "success" };
}

/**
 * Offer the recovery of each boot that settles at `failed` in a dialog that `dialogOf` draws. Each settle offers
 * it again, thus a recovery that fails again offers it again. A boot that reaches `ready` by a different path (a
 * different client started the server, and the poll followed it) closes the dialog that is still open, when it is
 * on top: a dialog that the person opened over it stays. Call once from `App`, inside its reactive owner.
 */
export function watchBootRecovery(dialogOf: (recovery: BootRecovery, message: string) => () => JSX.Element): void {
    let offered: (() => JSX.Element) | null = null;
    createEffect(
        on(bootState, (boot) => {
            if (boot.phase === "failed" && boot.recovery !== undefined) {
                const render = dialogOf(boot.recovery, boot.message);
                offered = render;
                dialogPush(render, () => {
                    if (offered === render) offered = null;
                });
            } else if (boot.phase === "ready" && offered !== null && dialogTop() === offered) {
                dialogClose("dismiss");
            }
        }),
    );
}

/**
 * Offer the first missing setup step of each settle at `setup` (a server in `setup_required` with no Postgres job that
 * runs) in the dialog that `offerOf` draws. `offerOf` can read the server first, thus it settles later: an offer
 * whose boot state changed in the meantime is dropped. A boot that reaches `ready` closes the offer that is still on
 * top, as {@link watchBootRecovery} does. Call once from `App`, inside its reactive owner.
 */
export function watchSetupOffer(offerOf: (boot: Extract<BootState, { phase: "setup" }>) => Promise<(() => JSX.Element) | null>): void {
    let offered: (() => JSX.Element) | null = null;
    createEffect(
        on(bootState, (boot) => {
            if (boot.phase === "setup" && boot.job?.state !== "running") {
                void offerOf(boot).then((render) => {
                    if (render === null || bootState() !== boot) return;
                    offered = render;
                    dialogPush(render, () => {
                        if (offered === render) offered = null;
                    });
                });
            } else if (boot.phase === "ready" && offered !== null && dialogTop() === offered) {
                dialogClose("dismiss");
            }
        }),
    );
}

/** The engine rows of the setup dialog: each engine, with its state. */
function engineItems(engines: readonly EngineProbe[]): { value: ContainerRuntimeId; title: string; meta: string }[] {
    return engines.map((engine) => ({ value: engine.id, title: engine.label, meta: engine.ready ? "ready" : "not ready" }));
}

/** The question of the database step, with the message of a Postgres job that failed. */
function postgresOfferMessage(job: PostgresJob | null): string {
    const failed = job?.state === "failed" ? `The last database setup failed at the step ${job.failedStep ?? "settings"}: ${job.message}\n\n` : "";
    return `${failed}Set up the database with the current settings? The default settings suit one person on this machine. The settings screen changes them.`;
}

/**
 * Open the danger confirmation for the abort of `run`, and call `onAnswer` once: `true` for the
 * confirm, `false` for the keep-running choice, esc, click-outside, or any sweep of the dialog.
 *
 * The dialog funnel calls `onCancel` again from its close listener when the cancel came from a click
 * or from Enter on the active choice, because that path calls `dialogClose("cancel")` itself. The
 * `answered` flag keeps the answer single in both orders.
 */
function confirmRunAbort(run: RunAbortTarget, onAnswer: (confirmed: boolean) => void): void {
    let answered = false;
    const answer = (confirmed: boolean): void => {
        if (answered) return;
        answered = true;
        onAnswer(confirmed);
    };
    dialogPush(() => (
        <ConfirmDialog
            title="Abort run"
            tone="danger"
            message={`Abort ${run.name}? Its steps stop, and the run cannot resume.`}
            cancelLabel="keep running"
            onConfirm={() => {
                dialogClose();
                answer(true);
            }}
            onCancel={() => {
                dialogClose("cancel");
                answer(false);
            }}
        />
    ));
}

/** The title, the question, the label of the confirm button, and the button that Enter presses, of the dialog that offers the recovery of a failed boot. */
function bootRecoveryOffer(
    recovery: BootRecovery,
    message: string,
): { title: string; message: string; confirmLabel?: string; defaultActive: "confirm" | "cancel" } {
    switch (recovery) {
        case "sign_in":
            return {
                title: "Provider sign-in",
                message: `${message}\n\nSign in now? The chat pauses while \`inflexa up\` runs in this terminal, and the server boots again after the sign-in.`,
                defaultActive: "confirm",
            };
        case "boot_again":
            return { title: "Boot failed", message: `${message}\n\nBoot the server again? Fix the cause first.`, defaultActive: "confirm" };
        case "start_server":
            // A question, never an automatic start, and Enter answers "not now": the person can have stopped
            // the server on purpose, and each open chat asks.
            return {
                title: "Server not running",
                message: `${message}\n\nStart the server now? It runs in the background, and the chat continues when it is ready.`,
                confirmLabel: "start server",
                defaultActive: "cancel",
            };
        case "restart_server":
            // A crash is no deliberate stop, thus Enter starts the server.
            return {
                title: "Server stopped",
                message: `${message}\n\nStart it again? The chat and its running work continue when it is ready.`,
                confirmLabel: "start server",
                defaultActive: "confirm",
            };
        default: {
            const exhaustive: never = recovery;
            throw new Error(`unhandled boot recovery: ${String(exhaustive)}`);
        }
    }
}

export function App(props: AppProps): JSX.Element {
    const dims = useTerminalDimensions();
    const renderer = useRenderer();

    const [sidebarOpen, setSidebarOpen] = createSignal(true);
    // INSERT vs NORMAL is pure composer focus (see the focus-choreography note below). The ChatBar footer
    // already tracks this off the textarea's focus via its `onFocusChange`; mirror that SAME signal here so
    // the interrupt-hint derivation can select the INSERT vs NORMAL variant without a second, independent
    // focus tracker. Seeds `true` to match the composer's focus-on-mount (and ChatBar's own default) — the
    // app opens in INSERT.
    const [composerFocused, setComposerFocused] = createSignal(true);

    // INSERT vs NORMAL is pure focus: the textarea holds focus in INSERT (the default); esc moves
    // focus to the stream's ScrollPane (NORMAL — its focus-gated scroll keys go live). Focus is
    // ALWAYS on one of these widgets, so the dialog host's save/restore never sees a null focus. A
    // docked ask prompt is a third, transient focus holder while an ask pends (the effect below moves
    // focus to it on ask-active and restores the textarea on drain).
    let textareaRef: TextareaRenderable | null = null;
    let scrollPaneRef: ScrollBoxRenderable | null = null;
    let detailPaneRef: ScrollBoxRenderable | null = null;
    // The reasons to give the focus to the composer. Its focus clears them, thus a person who left it after the send stays where they are.
    let pasteWaits = false;
    // The draft as a paste from outside the composer left it. It never answers an approval: the person did not type it there.
    let pastedDraft: string | null = null;
    let answerCame = false;
    let askedThread: string | null = null;
    // The docked approval prompt's focusable box, handed back via its onFocusReady. Null while no ask
    // is pending (the prompt is unmounted).
    let promptRef: BoxRenderable | null = null;
    // The docked pause prompt's focusable box, the same handle for a paused turn.
    let pausePromptRef: BoxRenderable | null = null;

    // Quit cleanly: destroy() restores the terminal (mouse tracking, alternate screen, cooked mode)
    // before exit — process.exit() alone skips OpenTUI's cleanup and leaves the shell broken.
    async function quit(): Promise<void> {
        renderer.destroy();
        await shutdown(0);
    }

    // The workspace context store. Its reactivity and the `openSession` write path live in
    // contexts/workspace.ts; App supplies the capabilities (which close over its local state). The
    // chat hot-state reset on an in-place swap is driven reactively by the `Chat` component (an
    // effect on `workspace.sessionId`), so App no longer passes an imperative reset hook. Seeded
    // once from props — App mounts a single time with fixed props — so the body-level reads are a
    // deliberate one-time seed, hence the scoped disable. The thread seeds `null`: it lives in
    // Postgres, so nothing can resolve one before boot reaches `ready` (watchOpenThread binds it there).
    /* oxlint-disable solid/reactivity -- seed-once: App mounts once with fixed props; the store is seeded from them and thereafter written only via openSession */
    const workspace = createWorkspace({
        analysis: props.analysis,
        sessionId: null,
        workingDir: props.workingDir,
        openDialog: dialogPush,
        closeDialog: dialogClose,
        quit,
    });
    /* oxlint-enable solid/reactivity */

    // Ask for the chat context, which starts a pass of each source of the project: fires once boot is `ready`
    // and again on an in-place analysis swap, fire-and-forget, mapping the outcome to a notice. An app-level reactive
    // hook so the boot/analysis watch runs under App's reactive owner; never fires before `ready`.
    watchProfileParity(workspace);

    // Heal the farm of a pre-release analysis at the open and at the catalog
    // landing (the transfer poll observes it). With no catalog and no live
    // transfer, the open prompts for the download, with one consent.
    watchFarmHeal(workspace);

    watchCopyQuestion(workspace);

    // Bind the open chat's pg conversation thread once boot reaches `ready` (Postgres is its only
    // source), and keep that thread's row snapshot — the sidebar SESSION section's title/age — in step
    // with whatever is bound. An app-level reactive hook so the boot/scope watch runs under App's owner.
    watchOpenThread(workspace);

    // Wire the sidebar's live-data lifecycle: lifecycle-edge refreshes + the bounded,
    // active-work-gated poll. One call, under App's reactive owner (the store holds the snapshots the
    // Sidebar renders and the details views below snapshot on open).
    watchSidebarData(workspace);

    // Wire the run-activity panel: the run stream of its focused subject, under the open analysis, and
    // its dismissal expiry. Under App's reactive owner.
    watchActivityPanel(workspace);

    // Mirror the three detached transfers and the live acquisition flights into
    // the gate signals the sidebar renders. A poll, because the writers are
    // other processes. Under App's reactive owner.
    watchTransfers();

    // Announce every run that reaches a terminal status with a toast. Deliberately independent of the
    // sidebar and the activity panel — either may be hidden when a run lands.
    watchRunCompletions();

    // Mirror the live agent switch into the boot store's agentModels cell: the
    // status surface (sidebar MODELS section) renders each agent's active model + any pending switch. Seeds
    // at the ready edge and follows every later swap/schedule. Under App's reactive owner.
    watchAgentModels();

    // A banner that a state of the server raised (a drain, no runtime, no server) goes when the server is
    // ready again. Under App's reactive owner.
    conversation.watchServerStateErrors();

    watchBootRecovery((recovery, message) => {
        const offer = bootRecoveryOffer(recovery, message);
        return () => (
            <ConfirmDialog
                title={offer.title}
                message={offer.message}
                defaultActive={offer.defaultActive}
                confirmLabel={offer.confirmLabel}
                cancelLabel="not now"
                onConfirm={() => {
                    dialogClose();
                    void recoverServerBoot(recovery, bootRecoveryOpts(renderer));
                }}
                onCancel={() => dialogClose("cancel")}
            />
        );
    });

    watchSetupOffer(async (boot) => {
        const step = boot.missing[0];
        switch (step) {
            case undefined:
                return null;
            case "terminal_setup":
                return () => (
                    <ConfirmDialog
                        title="Setup in a terminal"
                        message="An `inflexa setup` run in a terminal changes the settings that the server boots with. The server boots when that run ends. Boot again now?"
                        defaultActive="cancel"
                        confirmLabel="boot again"
                        cancelLabel="not now"
                        onConfirm={() => {
                            dialogClose();
                            void recoverServerBoot("boot_again", bootRecoveryOpts(renderer));
                        }}
                        onCancel={() => dialogClose("cancel")}
                    />
                );
            case "engine": {
                const status = await fetchSetupStatus();
                if (status.isErr()) {
                    // A new boot attempt reads the gate again, and its settle at `setup` offers the step again.
                    const reason = describeClientError(status.error);
                    return () => (
                        <ConfirmDialog
                            title="Container engine"
                            message={`Could not read the container engines: ${reason}\n\nTry again?`}
                            defaultActive="confirm"
                            confirmLabel="try again"
                            cancelLabel="not now"
                            onConfirm={() => {
                                dialogClose();
                                void recoverServerBoot("boot_again", bootRecoveryOpts(renderer));
                            }}
                            onCancel={() => dialogClose("cancel")}
                        />
                    );
                }
                const engines = status.value.engine.engines;
                const detail = engines.flatMap((engine) => (engine.message === null ? [] : [`${engine.label}: ${engine.message}`]));
                if (detail.length > 0) notify({ kind: "info", text: detail.join("\n") });
                return () => (
                    <SelectDialog
                        title="Select a container engine"
                        items={engineItems(engines)}
                        initialValue={engines.find((engine) => engine.ready)?.id}
                        emptyText="No engine"
                        onCancel={() => dialogClose("cancel")}
                        onSelect={(runtime: ContainerRuntimeId) => {
                            dialogClose();
                            void runSetupStep({ kind: "engine", runtime });
                        }}
                    />
                );
            }
            case "postgres":
                return () => (
                    <ConfirmDialog
                        title="Database setup"
                        message={postgresOfferMessage(boot.job)}
                        defaultActive="confirm"
                        confirmLabel="set up"
                        cancelLabel="not now"
                        onConfirm={() => {
                            dialogClose();
                            void runSetupStep({ kind: "postgres" });
                        }}
                        onCancel={() => dialogClose("cancel")}
                    />
                );
            case "connection": {
                const offer = bootRecoveryOffer("sign_in", "Inflexa needs a sign-in to a model provider.");
                return () => (
                    <ConfirmDialog
                        title={offer.title}
                        message={offer.message}
                        defaultActive={offer.defaultActive}
                        cancelLabel="not now"
                        onConfirm={() => {
                            dialogClose();
                            void recoverServerBoot("sign_in", bootRecoveryOpts(renderer));
                        }}
                        onCancel={() => dialogClose("cancel")}
                    />
                );
            }
            case "models": {
                const agents = await fetchAgents();
                const next = agents.isOk() ? agents.value.agents.find((agent) => agent.saved === null) : undefined;
                if (agents.isErr() || next === undefined) {
                    const reason = agents.isErr() ? `Could not read the agents: ${describeClientError(agents.error)}` : "Each agent has a model.";
                    return () => (
                        <ConfirmDialog
                            title="Models"
                            message={`${reason}\n\nTry again?`}
                            defaultActive="confirm"
                            confirmLabel="try again"
                            cancelLabel="not now"
                            onConfirm={() => {
                                dialogClose();
                                void recoverServerBoot("boot_again", bootRecoveryOpts(renderer));
                            }}
                            onCancel={() => dialogClose("cancel")}
                        />
                    );
                }
                const listing = await readModelList();
                return () => (
                    <ModelPickerDialog
                        agent={next.role}
                        models={listing.models}
                        listingFailure={listing.models === null ? listing.reason : undefined}
                        current=""
                        currentEffort={next.effort}
                        auto={next.auto}
                        save={(choice) => saveAgentSelection(next.role, choice)}
                        onSaved={() => {
                            dialogClose();
                            // The server starts the boot after the last choice. Before that, the same phase offers the next agent.
                            void watchServerBoot();
                        }}
                        onCancel={() => dialogClose("cancel")}
                    />
                );
            }
            case "embedding":
                return () => (
                    <ConfirmDialog
                        title="Embeddings"
                        message="Inflexa indexes your data with an embedding model. Use the built-in local model? It runs on this machine, and the settings screen can change it."
                        defaultActive="confirm"
                        confirmLabel="use local model"
                        cancelLabel="not now"
                        onConfirm={() => {
                            dialogClose();
                            void runSetupStep({ kind: "embedding" });
                        }}
                        onCancel={() => dialogClose("cancel")}
                    />
                );
            default: {
                const exhaustive: never = step;
                throw new Error(`unhandled setup step: ${String(exhaustive)}`);
            }
        }
    });

    const isWide = (): boolean => dims().width >= size.breakpointWide;
    const currentFocusTarget = (): Renderable | null => {
        // Claim any pending pre-dialog app focus so opening a detail pane from the command palette
        // cancels DialogOverlay's deferred refocus to chat and restores the real opener on Esc.
        const fromDialog = claimPendingDialogFocus();
        if (fromDialog !== null && fromDialog !== detailPaneRef) return fromDialog;
        const active = renderer.currentFocusedRenderable;
        if (active !== null && active !== detailPaneRef) return active;
        return composerFocused() ? textareaRef : scrollPaneRef;
    };

    function openRuns(): void {
        openRunsDetail(workspace, currentFocusTarget());
    }

    function openRunInDetail(runId: string, title?: string): void {
        if (renderer.getSelection()?.getSelectedText()) return;
        openDetail({ kind: "run", runId, title }, currentFocusTarget());
    }

    function openPlanInDetail(planId: string, fallback?: PlanCardFallback): void {
        if (renderer.getSelection()?.getSelectedText()) return;
        openDetail({ kind: "plan", planId, fallback }, currentFocusTarget());
    }

    let previousAnalysisId: string | null | undefined = undefined;
    createEffect(() => {
        const nextId = workspace.analysis?.id ?? null;
        if (previousAnalysisId !== undefined && nextId !== previousAnalysisId) {
            closeDetail();
            setFocusedRunAsk(null);
        }
        previousAnalysisId = nextId;
    });

    createEffect(() => {
        registerDefaultFocusCapture(() => currentFocusTarget());
        onCleanup(() => registerDefaultFocusCapture(null));
    });

    async function approveCanonicalPlan(originAnalysisId: string, originThreadId: string, planId: string): Promise<void> {
        // Proposed plans have zero prior runs; send `newestRunId: null` so the server rejects stale
        // approvals and redirects to the active/newer run rather than launching a duplicate.
        const approved = await approvePlan(originAnalysisId, planId, { threadId: originThreadId, newestRunId: null });
        if (workspace.analysis?.id !== originAnalysisId || workspace.sessionId !== originThreadId) return;
        if (approved.isOk()) {
            const res = approved.value;
            if (res.message !== null) conversation.appendApprovalMessage(res.message);
            notify({
                kind: "info",
                text: res.started ? `Started run ${res.runId}.` : `Run ${res.runId} is already active or newer — opening it.`,
            });
            openDetail({ kind: "run", runId: res.runId }, currentFocusTarget());
        } else {
            const e = approved.error;
            const conflict = parseApprovalConflict(e);
            const message = conflict !== null ? describePlanApprovalConflict(conflict) : e.type === "http" ? e.body.message : describeClientError(e);
            notify({ kind: "error", text: message });
            openDetail({ kind: "plan", planId }, currentFocusTarget());
        }
    }

    async function runPlanFromCard(planId: string): Promise<void> {
        if (renderer.getSelection()?.getSelectedText()) return;
        const analysis = workspace.analysis;
        const threadId = workspace.sessionId;
        if (analysis === null || threadId === null) {
            notify({ kind: "info", text: "Wait for the conversation to connect before running a plan." });
            return;
        }
        const originAnalysisId = analysis.id;
        const originThreadId = threadId;
        // Fetch and display the canonical stored plan (its exact ID, title, and steps) before
        // accepting approval so an agent-supplied chat heading can never misrepresent what runs.
        const loaded = await fetchPlan(originAnalysisId, planId);
        if (workspace.analysis?.id !== originAnalysisId || workspace.sessionId !== originThreadId) return;
        if (loaded.isErr()) {
            notify({ kind: "error", text: `Could not load plan ${planId}: ${describeClientError(loaded.error)}` });
            openDetail({ kind: "plan", planId }, currentFocusTarget());
            return;
        }
        const view = loaded.value;
        if (view.supersededBy !== null) {
            notify({ kind: "info", text: `Plan ${planId} was superseded by ${view.supersededBy}.` });
            openDetail({ kind: "plan", planId }, currentFocusTarget());
            return;
        }
        const existingRun = view.runIds[0];
        if (existingRun !== undefined) {
            notify({ kind: "info", text: `Plan ${planId} already launched run ${existingRun} — opening it.` });
            openDetail({ kind: "run", runId: existingRun }, currentFocusTarget());
            return;
        }
        if (view.plan === null) {
            notify({ kind: "error", text: `Stored plan ${planId} has no canonical details — open the plan to inspect it.` });
            openDetail({ kind: "plan", planId }, currentFocusTarget());
            return;
        }
        const canonical = readPlanCard(view.plan);
        const canonicalTitle = canonical.title || planId;
        const stepSummary =
            canonical.steps.length > 0
                ? `${canonical.steps.length} ${canonical.steps.length === 1 ? "step" : "steps"}: ${canonical.steps
                      .slice(0, 4)
                      .map((s) => s.name)
                      .join(", ")}${canonical.steps.length > 4 ? `, +${canonical.steps.length - 4} more` : ""}`
                : "0 steps";
        dialogPush(() => (
            <ConfirmDialog
                title={`Run plan ${planId}`}
                message={`Approve stored plan "${canonicalTitle}" (${planId})?\n${stepSummary}`}
                confirmLabel="run plan"
                cancelLabel="cancel"
                defaultActive="cancel"
                onConfirm={() => {
                    dialogClose();
                    void approveCanonicalPlan(originAnalysisId, originThreadId, planId);
                }}
                onCancel={() => dialogClose("cancel")}
            />
        ));
    }

    function insertDraftReference(ref: string): void {
        if (!textareaRef) return;
        const next = appendDraftReference(textareaRef.editBuffer.getText(), ref);
        seedTextareaText(textareaRef, next);
        if (!isWide() && detailOpen()) closeDetail();
        queueMicrotask(() => textareaRef?.focus());
    }

    function insertDiagnosePrompt(promptText: string): void {
        if (!textareaRef) return;
        const current = textareaRef.editBuffer.getText();
        const next = current.trim() === "" ? promptText : `${current.trimEnd()}\n${promptText}`;
        seedTextareaText(textareaRef, next);
        if (!isWide() && detailOpen()) closeDetail();
        queueMicrotask(() => textareaRef?.focus());
    }

    function confirmDetailRunCancel(runName: string, onConfirm: () => void): void {
        confirmRunAbort({ runId: "", name: runName }, (confirmed) => {
            if (confirmed) onConfirm();
        });
    }

    function toggleDetailPaneFocus(): void {
        if (!detailOpen() || !isWide()) return;
        if (detailPaneRef?.focused) {
            (textareaRef ?? scrollPaneRef)?.focus();
        } else {
            detailPaneRef?.focus();
        }
    }

    function openTurnError(): void {
        dialogPush(() => (
            <ResultsDialog title="Turn error" lines={conversation.lastTurnFailure() ?? []} emptyText="no recent turn error" onClose={() => dialogClose()} />
        ));
    }

    // A text-selection drag released over a Sidebar Section fires its `onMouseUp` (→ open dialog) on the
    // SAME release the root `onMouseUp={copySelection}` handles — so a drag ending on RUNS/
    // USAGE would both copy AND pop the dialog. When a selection is live, treat the release as the tail of
    // that drag and suppress the open (mirrors the selection-aware ctrl+c guard above). Only the mouse path
    // is guarded: the leader key below invokes the unguarded `openRuns` — a deliberate ctrl+x
    // r keypress carries no drag context and should always open. USAGE has no chord, so the guarded
    // wrapper is its only door.
    /** Show the conversation of an agent instance of the open thread: the one instance at once, or a pick of several. */
    function openAgentConversation(agent?: AgentInstance): void {
        const analysisId = workspace.analysis?.id;
        if (analysisId === undefined) return;
        const agents = agentInstances();
        const only = agents.length === 1 ? agents[0] : undefined;
        const chosen = agent ?? only;
        if (chosen !== undefined) {
            void openAgentView(analysisId, chosen);
            return;
        }
        if (agents.length === 0) {
            notify({ kind: "info", text: "This conversation has no agent yet." });
            return;
        }
        dialogPush(() => (
            <SelectDialog
                title="Open an agent"
                items={agents.map((candidate) => ({
                    value: candidate,
                    title: candidate.handle,
                    meta: `${AGENT_STATE_WORD[candidate.state]} ${GLYPHS.middot} gen ${candidate.generation}`,
                }))}
                emptyText="No agents"
                onCancel={() => dialogClose("cancel")}
                onSelect={(picked: AgentInstance) => {
                    dialogClose();
                    void openAgentView(analysisId, picked);
                }}
            />
        ));
    }
    function openAgentFromSidebar(agent: AgentInstance): void {
        if (renderer.getSelection()?.getSelectedText()) return;
        openAgentConversation(agent);
    }
    /** Focus or open the exact requested run ask bound to its analysis, run, and ask id (never falling through to another run). */
    function answerSpecificRunAsk(runId: string, ask: RunAskView): void {
        if (renderer.getSelection()?.getSelectedText()) return;
        const analysisId = workspace.analysis?.id;
        if (analysisId === undefined) return;
        const live = openRunAsks().find((entry) => entry.runId === runId && entry.ask.askId === ask.askId);
        if (live === undefined) {
            setFocusedRunAsk(null);
            notify({ kind: "info", text: `The question of ${ask.handle} is no longer open.` });
            return;
        }
        if (activeAsk() !== null || shownPause() !== null) {
            dialogPush(() => (
                <DialogPanel title={`Answer ${live.ask.handle}`} size="lg" footer={`${chordLabel(KEYS.escape)} close`}>
                    <RunAskPrompt
                        ask={live.ask}
                        countdown={(() => {
                            const at = live.ask.fallbackAt;
                            return at === undefined ? undefined : fallbackCountdown(at, clockMs());
                        })()}
                        queuedCount={0}
                        busy={runAskBusy()}
                        onAnswer={(reply: AnswerRunAskBody) => {
                            dialogClose();
                            answerDockedRunAsk(analysisId, live.runId, live.ask, reply);
                        }}
                        onAskChat={() => {
                            dialogClose();
                            askChatAboutRunAsk(live.ask);
                        }}
                        onFocusReady={(r: BoxRenderable) => queueMicrotask(() => r.focus())}
                    />
                </DialogPanel>
            ));
            return;
        }
        setFocusedRunAsk({ analysisId, runId: live.runId, askId: live.ask.askId });
        if (!isWide() && detailOpen()) closeDetail();
        queueMicrotask(() => {
            const current = shownRunAsk();
            if (current !== null && current.runId === live.runId && current.ask.askId === live.ask.askId) {
                runAskPromptRef?.focus();
            }
        });
    }
    function answerRunFromSidebar(run?: RunSummary): void {
        if (run?.ask === undefined) return;
        answerSpecificRunAsk(run.runId, run.ask);
    }
    function focusThreadAttentionFromSidebar(): void {
        if (renderer.getSelection()?.getSelectedText()) return;
        if (!isWide() && detailOpen()) closeDetail();
        queueMicrotask(() => (promptRef ?? pausePromptRef ?? runAskPromptRef)?.focus());
    }
    function retryTransferFromSidebar(kind: TransferKind): void {
        if (renderer.getSelection()?.getSelectedText()) return;
        void (async () => {
            const res = await createTransfer({ kind });
            if (res.isOk()) {
                const start = res.value.starts[0];
                if (start?.outcome === "started") notify({ kind: "info", text: `Restarted ${kind} transfer.` });
                else if (start?.outcome === "already_running") notify({ kind: "info", text: `${kind} transfer is already running.` });
                else notify({ kind: "info", text: `Checked ${kind} transfer.` });
                void refreshTransferState().unwrapOr(null);
            } else {
                notify({ kind: "error", text: `Could not restart ${kind} transfer: ${describeClientError(res.error)}` });
            }
        })();
    }
    function openRunsFromSidebar(): void {
        if (renderer.getSelection()?.getSelectedText()) return;
        openRuns();
    }
    async function openFailedFlightFromSidebar(flightId: string): Promise<void> {
        if (renderer.getSelection()?.getSelectedText()) return;
        // The store reads FRESH at open: the line the user clicked is a poll-old
        // snapshot, and a row a retry already claimed must not open as failed.
        const read = await refreshTransferState();
        if (read.isErr()) return;
        const flight = storeFlightLines().find((entry) => entry.id === flightId && entry.state === "failed");
        if (flight === undefined) return;
        dialogPush(() => <FailedFlightDialog flight={flight} onClose={() => dialogClose()} />);
    }

    /** Whether an approval or a pause waits for its keys. */
    const promptIsDocked = (): boolean => activeAsk() !== null || shownPause() !== null;

    /** Move the focus from the stream to the composer after a paste or an answer. The focus of a dialog, a prompt, or a pane stays. */
    function returnToComposer(): void {
        if (promptIsDocked()) return;
        const answered = answerCame && askedThread === workspace.sessionId && chatStatus() !== "busy";
        if ((pasteWaits || answered) && scrollPaneRef?.focused) textareaRef?.focus();
    }

    // The terminal gives a paste only to the focused widget, and nothing outside a text field takes one.
    usePaste((event) => {
        if (renderer.currentFocusedEditor !== null || textareaRef === null) return;
        event.preventDefault();
        textareaRef.gotoBufferEnd();
        textareaRef.handlePaste(event);
        pastedDraft = textareaRef.plainText.trim();
        pasteWaits = true;
        const isCovered = dialogIsOpen() || (detailOpen() && !isWide());
        if (!isCovered && !promptIsDocked() && !runAskPromptRef?.focused) textareaRef.focus();
    });

    createEffect(
        on(
            chatStatus,
            (status) => {
                // The status turns busy only when the stream names the turn, thus a send alone is no answer.
                if (status !== "busy" && askedThread === workspace.sessionId) answerCame = true;
                queueMicrotask(returnToComposer);
            },
            { defer: true },
        ),
    );

    // The single root keyboard handler that drives the keymap engine. Every binding below is a
    // declarative layer; the dispatcher picks the winner — no hand-branched if/else here.
    useKeymapRoot();

    // Three-way ctrl+c: dismiss dialog → abort stream → quit. Always active (no `mode` gate),
    // high priority so it wins over any modal binding that shares the chord.
    // A dialog may VETO its dismissal (busy prompt, dirty config). The first vetoed press stops
    // there — the veto blocks accidental dismissal and the dialog shows its own feedback; a quick
    // second press escalates past the stuck dialog to the next tier, keeping a panic exit within
    // two keystrokes.
    let lastVetoAt = 0;
    const VETO_ESCALATE_WINDOW_MS = 1500;
    useBindings(() => ({
        priority: 100,
        bindings: [
            {
                chord: resolveKeybind("app.abort"),
                run: () => {
                    if (dialogIsOpen()) {
                        // When text is selected inside a dialog, ctrl+c copies instead of dismissing —
                        // matches OpenCode's selection-aware behavior.
                        const selected = renderer.getSelection()?.getSelectedText();
                        if (selected) {
                            void writeClipboard(selected).then((copied) => {
                                if (copied.isOk()) notify({ kind: "info", text: "Copied to clipboard" });
                            });
                            renderer.clearSelection();
                            return;
                        }
                        if (dialogClose("dismiss")) {
                            lastVetoAt = 0;
                            return;
                        }
                        const now = Date.now();
                        const escalate = now - lastVetoAt < VETO_ESCALATE_WINDOW_MS;
                        lastVetoAt = now;
                        if (!escalate) return;
                    }
                    if (chatStatus() === "busy") {
                        conversation.abort();
                        return;
                    }
                    void quit();
                },
            },
        ],
    }));

    // esc clears a live text selection — and nothing else. The layer config is the exported
    // `selectionClearLayer` factory (its full rationale lives on that export); registering it via a
    // thunk re-invokes it each keystroke so `enabled` re-reads the live selection. The render test
    // installs the SAME factory, so the two can never drift.
    useBindings(() => selectionClearLayer(renderer));

    function runCommandById(id: string): void {
        const cmd = commands.find((c) => c.id === id);
        if (cmd) void runCommand(cmd, workspace);
    }

    // Open the most recent openable artifact card in the transcript (the `o` binding). Covers the
    // dominant "the agent just showed me something" case with zero transcript-focus machinery; the
    // "Browse artifacts…" palette command reaches the long tail.
    function openLatestArtifact(): void {
        const analysis = workspace.analysis;
        const latest = analysis ? conversation.sessionOpenables(analysis.id)[0] : undefined;
        if (!latest) {
            notify({ kind: "info", text: "No artifacts to open yet." });
            return;
        }
        openArtifact(latest.analysisId, latest.entry);
    }

    // True while an answer is in flight, passed to the prompt as `busy`: its action keys go inert and
    // the feedback input dims, so a second keypress cannot double-answer before the gateway resolves.
    const [answerBusy, setAnswerBusy] = createSignal(false);

    // Answer the head ask through `POST {A}/asks/:askId/answer`. `applied` drains the entry (the gateway's
    // terminal re-emit on the turn stream also reconciles the transcript card); a stale ask (404, or 409
    // for an ask already answered) still drains it with a notice — the ledger has already moved past this
    // ask and holding the prompt open would wedge the queue. Any other failure (e.g. the server is gone)
    // leaves the entry in place: the write failed, the ask may still be answerable, so the user can retry
    // rather than lose the decision.
    //
    // `onSettled` runs only in the three branches that advance the queue (applied / 404 / 409) — never on
    // the error branch or the unscoped early return. The composer answer path uses it to defer its buffer
    // clear to settle time: a failed write keeps the typed token so the user can retry the submit rather
    // than lose the decision.
    function answerAsk(askId: string, reply: AskReply, onSettled?: () => void): void {
        const analysisId = workspace.analysis?.id;
        if (analysisId === undefined) return;
        setAnswerBusy(true);
        void answerAskOnServer(analysisId, askId, reply).match(
            () => {
                setAnswerBusy(false);
                // Echo the user's own typed reject feedback onto the transcript card. The gateway
                // already carried it to the ledger and the model-facing denial; this is the only
                // path that surfaces it to the user. Order-safe vs the gateway's terminal re-emit:
                // noteAskFeedback and reconcileAskCard both spread the same card, so they converge.
                if (reply.kind === "reject" && reply.feedback) conversation.noteAskFeedback(askId, reply.feedback);
                settleAsk(askId);
                onSettled?.();
            },
            (e) => {
                setAnswerBusy(false);
                const stale = e.type === "http" && (e.body.error === "not_found" || e.body.error === "conflict");
                if (stale) {
                    notify({
                        kind: "info",
                        text: e.body.error === "not_found" ? "That approval is no longer pending." : "That approval was already answered.",
                    });
                    settleAsk(askId);
                    onSettled?.();
                    return;
                }
                // Leave the entry queued — the write failed, so the ask may still be answerable.
                notify({ kind: "error", text: `Could not answer the approval: ${describeClientError(e)}` });
            },
        );
    }

    // Focus choreography for the docked prompt, gated on a change of HEAD-ASK IDENTITY — never on queue
    // length. When a new head ask appears, move focus to the prompt's box so its target-gated keys
    // engage and the composer is blurred (gating submits during the busy turn); when the queue drains,
    // restore focus to the composer. The identity gate is load-bearing: `activeAsk()` also tracks the
    // queue length, so an enqueue BEHIND the head re-runs this effect — but the head prompt may hold a
    // focused feedback input mid-edit (in feedback mode its layer binds only esc), and refocusing the
    // outer box would blur that input and silently drop keystrokes. `focusedAskId` remembers the ask we
    // last focused, so a length change with an unchanged head is inert. The renderable is not focusable
    // synchronously — the established queueMicrotask ref pattern.
    let focusedAskId: string | null = null;
    createEffect(() => {
        const head = activeAsk();
        // On narrow terminals, an open detail pane hides the chat column (`visible={false}`). Never
        // pull keyboard focus onto a hidden approval prompt; once the pane closes, this effect re-runs
        // and focuses the prompt cleanly.
        const hiddenByNarrowDetail = detailOpen() && !isWide();
        if (hiddenByNarrowDetail) return;
        if (head) {
            if (head.askId !== focusedAskId) {
                focusedAskId = head.askId;
                queueMicrotask(() => {
                    if (!(detailOpen() && !isWide())) promptRef?.focus();
                });
            }
        } else if (focusedAskId !== null) {
            focusedAskId = null;
            // An async drain must never strand a mid-turn user in INSERT: while the turn still runs the
            // resting state is NORMAL on the pane, where the interrupt/retract/scroll affordances live and
            // the hint stays honest; only a turn that has already ended hands focus back to the composer to
            // type again. Snapshot the busy read here, at drain, so the microtask focuses the settled choice.
            const refocus = askDrainRefocusTarget(chatStatus() === "busy", scrollPaneRef, textareaRef);
            queueMicrotask(() => {
                if (!(detailOpen() && !isWide())) refocus?.focus();
                // A stream that holds the focus already gives no focus event.
                returnToComposer();
            });
        }
    });

    // The pause that docks: none while an ask is docked, because the two prompts share the slot and the ask needs
    // an answer before its turn can go on.
    const shownPause = (): ReturnType<typeof dockedPause> => (activeAsk() === null ? dockedPause() : null);

    // The open ask of a run agent that docks: none while an approval or a pause docks, because the three prompts share
    // the slot. The person answers it here, and no chat answers it. It takes no focus by itself, thus the chat stays
    // usable while the run waits. An answered ask hides at once, before the next read of the runs drops it.
    const [answeredRunAsks, setAnsweredRunAsks] = createSignal<ReadonlySet<string>>(new Set());
    const [focusedRunAsk, setFocusedRunAsk] = createSignal<{ readonly analysisId: string; readonly runId: string; readonly askId: string } | null>(null);
    const [runAskBusy, setRunAskBusy] = createSignal(false);
    // The countdown of a fallback reads the clock at each read of the runs, thus it needs no timer of its own.
    const clockMs = createMemo(() => {
        runsSnapshot();
        return Date.now();
    });
    let runAskPromptRef: BoxRenderable | null = null;
    const openRunAsks = (): { readonly runId: string; readonly ask: RunAskView }[] => {
        const snap = runsSnapshot();
        if (snap.kind !== "loaded") return [];
        return snap.runs.flatMap((run) => (run.ask === undefined || answeredRunAsks().has(run.ask.askId) ? [] : [{ runId: run.runId, ask: run.ask }]));
    };
    const shownRunAsk = (): { readonly analysisId: string; readonly runId: string; readonly ask: RunAskView } | null => {
        const analysisId = workspace.analysis?.id;
        if (analysisId === undefined || activeAsk() !== null || shownPause() !== null) return null;
        const asks = openRunAsks();
        const pinned = focusedRunAsk();
        if (pinned !== null && pinned.analysisId === analysisId) {
            const match = asks.find((entry) => entry.runId === pinned.runId && entry.ask.askId === pinned.askId);
            if (match !== undefined) return { analysisId, ...match };
        }
        const first = asks[0];
        return first === undefined ? null : { analysisId, ...first };
    };
    // Each read of the runs makes new objects, thus the dock keys on the id of the ask and keeps its mode.
    const shownRunAskId = createMemo(() => shownRunAsk()?.ask.askId);
    function answerDockedRunAsk(originAnalysisId: string, runId: string, ask: RunAskView, reply: AnswerRunAskBody): void {
        if (workspace.analysis?.id !== originAnalysisId || runAskBusy()) return;
        setRunAskBusy(true);
        const hide = (): void => {
            setAnsweredRunAsks((answered) => new Set([...answered, ask.askId]));
            setFocusedRunAsk((cur) => (cur?.askId === ask.askId ? null : cur));
        };
        void answerRunAsk(originAnalysisId, runId, ask.askId, reply)
            .match(
                () => {
                    if (workspace.analysis?.id !== originAnalysisId) return;
                    hide();
                    notify({ kind: "info", text: `${ask.handle} got your answer.` });
                },
                (e) => {
                    if (workspace.analysis?.id !== originAnalysisId) return;
                    if (e.type === "http" && e.status === 409) {
                        hide();
                        notify({ kind: "info", text: `The question of ${ask.handle} is answered already.` });
                    } else notify({ kind: "error", text: `Could not answer ${ask.handle}: ${describeClientError(e)}` });
                },
            )
            .then(() => {
                setRunAskBusy(false);
                queueMicrotask(() => textareaRef?.focus());
            });
    }
    function askChatAboutRunAsk(ask: RunAskView): void {
        if (!textareaRef) return;
        seedTextareaText(textareaRef, `Help me answer the question of ${ask.handle}: "${ask.question}"`);
        textareaRef.focus();
    }

    // The remedy of the server for the wait that the prompt shows: only the cause `credential` has one.
    function remedyFor(pause: TurnScope & { readonly wait: TurnWait }): string | undefined {
        return pause.wait.cause.kind === "credential" ? remedyOf(pause.analysisId, pause.turnId) : undefined;
    }

    // True while a resume of the docked pause is in flight: its action keys go inert.
    const [pauseBusy, setPauseBusy] = createSignal(false);

    // Resume the paused turn through `POST {A}/paused-work/:workId/resume`. The prompt goes when the frame `running`
    // of each wait arrives, not at the answer of the route. A 404 means that no wait of the turn is left: it resumed
    // or stopped already, thus the prompt goes now.
    function resumePause(scope: TurnScope): void {
        setPauseBusy(true);
        void resumePausedWork(scope.analysisId, scope.turnId).match(
            () => setPauseBusy(false),
            (e) => {
                setPauseBusy(false);
                if (e.type === "http" && e.body.error === "not_found") {
                    clearTurnPause(scope.turnId);
                    notify({ kind: "info", text: "The turn is no longer paused." });
                    return;
                }
                notify({ kind: "error", text: `Could not resume the turn: ${describeClientError(e)}` });
            },
        );
    }

    // Hold the turn through `POST {A}/paused-work/:workId/hold`: its waits in `retrying` move to `paused`. The frame
    // `paused` of each wait updates the prompt. A 404 means that no wait of the turn is left.
    function holdPause(scope: TurnScope): void {
        setPauseBusy(true);
        void holdPausedWork(scope.analysisId, scope.turnId).match(
            () => setPauseBusy(false),
            (e) => {
                setPauseBusy(false);
                if (e.type === "http" && e.body.error === "not_found") {
                    clearTurnPause(scope.turnId);
                    notify({ kind: "info", text: "The turn is no longer paused." });
                    return;
                }
                notify({ kind: "error", text: `Could not hold the turn: ${describeClientError(e)}` });
            },
        );
    }

    // The same focus choreography as the docked ask, gated on the identity of the paused turn.
    let focusedPauseTurn: string | null = null;
    createEffect(() => {
        const pause = shownPause();
        if (pause) {
            if (pause.turnId !== focusedPauseTurn) {
                focusedPauseTurn = pause.turnId;
                queueMicrotask(() => pausePromptRef?.focus());
            }
        } else if (focusedPauseTurn !== null) {
            focusedPauseTurn = null;
            const refocus = askDrainRefocusTarget(chatStatus() === "busy", scrollPaneRef, textareaRef);
            queueMicrotask(() => {
                refocus?.focus();
                returnToComposer();
            });
        }
    });

    // A frame of a pause carries no remedy, and the list of the paused work does. The row of a pause lands before its
    // frame, thus one read at the dock of a credential pause finds the remedy that the poll has not read yet.
    createEffect(
        on(
            () => {
                const pause = dockedPause();
                return pause !== null && pause.wait.cause.kind === "credential" ? `${pause.analysisId}\u0000${pause.turnId}` : null;
            },
            (key) => {
                const pause = dockedPause();
                if (key === null || pause === null || remedyOf(pause.analysisId, pause.turnId) !== undefined) return;
                void refreshPausedWork(pause.analysisId);
            },
        ),
    );

    // Per-palette selection highlight. Dark themes keep OpenTUI's native highlight (each cell's fg becomes
    // its selection bg) — vivid against their bright syntax; light themes invert into mush, so there we
    // flatten the bg to `bgActive` and leave the fg alone (each token keeps its syntax color). Applied on
    // mouse-DOWN, not the `selection` event which only fires on mouse-up — too late for the first drag
    // frame; walked over the tree because markdown's internal text/code children take no `selectionBg` prop.
    function applySelectionColors(): void {
        const bg = themeVariant() === "light" ? theme().bgActive : undefined;
        const visit = (r: Renderable): void => {
            // text/code/diff/textarea expose the setters, a box doesn't; the `in` guards narrow to them.
            if ("selectionBg" in r) {
                r.selectionBg = bg; // undefined = native highlight; reassigned each call so a theme switch re-derives
                if ("selectionFg" in r) r.selectionFg = undefined;
            }
            for (const child of r.getChildren()) visit(child);
        };
        visit(renderer.root);
    }

    // Copy-on-select (see TEXT-SELECTION-CLIPBOARD-REPORT.md): OpenTUI owns the selection, we just read,
    // write, toast, clear. On the root box so a release anywhere copies.
    // Unconditional for now — the report's Windows explicit-copy flag can become a config knob if asked.
    function copySelection(): void {
        const text = renderer.getSelection()?.getSelectedText();
        if (!text) return; // empty → a plain click, not a drag
        void writeClipboard(text).then((copied) => {
            if (copied.isOk()) notify({ kind: "info", text: "Copied to clipboard" });
        });
        renderer.clearSelection();
    }

    // Base chat keys, live only in base mode: opening a dialog pushes MODE_MODAL (effect below),
    // which suspends this whole layer at once — the declarative replacement for `if (dialogOpen)`.
    // Each app key has a direct chord AND a `<leader>` sequence (the leader, ctrl+x by default,
    // begins a chord the which-key panel documents live). desc/group feed that panel.
    useBindings(() => ({
        mode: MODE_BASE,
        bindings: [
            { chord: resolveKeybind("app.command-palette"), run: () => dialogPush(() => <CommandPalette commands={commands} />) },
            { chord: resolveKeybind("app.toggle-sidebar"), run: () => setSidebarOpen((open) => !open) },
            { chord: resolveKeybind("plan.explore-steps"), run: () => runCommandById("plan.explore-steps") },
            { chord: resolveKeybind("app.activity-panel-next"), run: focusNextSubject },
            { chord: resolveKeybind("app.activity-panel-toggle"), run: toggleActivityPanel },
            {
                chord: leaderSeq("k"),
                run: () => dialogPush(() => <CommandPalette commands={commands} />),
                desc: "Command palette",
                group: "App",
            },
            { chord: leaderSeq("b"), run: () => setSidebarOpen((open) => !open), desc: "Toggle sidebar", group: "App" },
            { chord: leaderSeq("p"), run: toggleActivityPanel, desc: "Toggle activity panel", group: "View" },
            { chord: leaderSeq("]"), run: focusNextSubject, desc: "Next active work", group: "View" },
            { chord: leaderSeq("a"), run: () => runCommandById("analysis.switch"), desc: "Switch analysis", group: "Analysis" },
            { chord: leaderSeq("n"), run: () => runCommandById("analysis.new"), desc: "New analysis", group: "Analysis" },
            { chord: leaderSeq("r"), run: openRuns, desc: "Runs", group: "Analysis" },
            { chord: leaderSeq("d"), run: toggleDetailPaneFocus, desc: "Toggle detail pane focus", group: "View" },
            { chord: leaderSeq("g"), run: () => openAgentConversation(), desc: "Agent conversation", group: "View" },
            // The retry of a transfer row: the sidebar renders a terminal
            // failure row, and this key starts that transfer again through the
            // same detached children. The palette carries the same retry.
            // `f` for a FAILED transfer — `t` belongs to the theme picker, and
            // one chord dispatches its first full match only.
            {
                chord: leaderSeq("f"),
                run: () =>
                    void retryTerminalTransfers().then((started) =>
                        notify(
                            started > 0
                                ? { kind: "info", text: `${started} transfer(s) started again.` }
                                : { kind: "info", text: "No failed transfer to retry." },
                        ),
                    ),
                desc: "Retry failed transfers",
                group: "App",
            },
            // The pair walks between a conversation and the report session it spawned — one chord back to
            // the parent, the other forward to a child. `leaderKeybind` and not `leaderSeq`, which takes a
            // literal suffix and would bypass the user's remap of the id.
            {
                chord: leaderKeybind("session.open-parent"),
                run: () => void openParentSession(workspace),
                desc: "Open the parent conversation",
                group: "Session",
            },
            {
                chord: leaderKeybind("session.open-report"),
                run: () => void openReportSession(workspace),
                desc: "Open a report session",
                group: "Session",
            },
            { chord: leaderSeq("t"), run: () => runCommandById("view.theme"), desc: "Change theme", group: "View" },
            { chord: leaderSeq("l"), run: () => runCommandById("analysis.refresh-local-files"), desc: "Refresh Local files", group: "Analysis" },
            { chord: leaderSeq("e"), run: openTurnError, desc: "Turn error details", group: "App" },
            { chord: leaderSeq("q"), run: () => void quit(), desc: "Quit", group: "App" },
        ],
    }));

    // The abort of the run the panel shows. A layer of its own, so that which-key lists the chord only
    // while the panel shows a run (a disabled layer is absent from dispatch and from the overlay), and
    // MODE_BASE suspends it while the confirmation is open. `leaderKeybind` keeps the final stroke
    // remappable.
    useBindings(() => ({
        mode: MODE_BASE,
        enabled: activityPanelVisible() && focusedSubject()?.kind === "run",
        bindings: [
            {
                chord: leaderKeybind("app.activity-panel-abort"),
                run: () => void abortFocusedRun(workspace.analysis?.id ?? null, { confirm: confirmRunAbort }),
                desc: "Abort the active run",
                group: "View",
            },
        ],
    }));

    // Esc returns from the conversation of an agent to the chat, in each mode. The priority is above the interrupt and the
    // mode keys of the chat, and below the clear of a text selection, which keeps its esc.
    useBindings(() => ({
        mode: MODE_BASE,
        priority: 40,
        enabled: viewedAgent() !== null,
        bindings: [{ chord: KEYS.escape, run: closeAgentView, desc: "Back to the chat", group: "View" }],
    }));

    // The send now of a queued message, live once a message waited long enough. Ctrl+Enter reaches the TUI only on a
    // terminal with the kitty keyboard protocol, thus the leader chord gives the same action on each terminal. The
    // layer wins over the submit of the composer, because the root dispatches before the focused editor.
    useBindings(() => ({
        mode: MODE_BASE,
        enabled: conversation.canSendNow(),
        bindings: [
            { chord: resolveKeybind("chat.send-now"), run: () => void conversation.sendNow(), desc: "Send the queued message now", group: "Chat" },
            { chord: leaderKeybind("chat.send-now-leader"), run: () => void conversation.sendNow(), desc: "Send the queued message now", group: "Chat" },
        ],
    }));

    // The stop of the background call the panel shows, on the chord of the run abort. Its turn runs on.
    useBindings(() => ({
        mode: MODE_BASE,
        enabled: activityPanelVisible() && focusedSubject()?.kind === "call",
        bindings: [
            {
                chord: leaderKeybind("app.activity-panel-abort"),
                run: () => void stopFocusedCall(workspace.analysis?.id ?? null),
                desc: "Stop the background call",
                group: "View",
            },
        ],
    }));

    // A focus-`target` layer: clear-input (ctrl+u) is live only while the chat textarea is focused —
    // the fine-grained complement to `mode`, so it never fires when a dialog input owns focus. esc
    // FOCUSES the stream's ScrollPane (NORMAL mode) — never a bare blur, so focus always lands on a
    // widget. The pane's own focus-gated layer (see ScrollPane) supplies the vim scroll keys.
    useBindings(() => ({
        mode: MODE_BASE,
        target: textareaRef,
        bindings: [
            { chord: resolveKeybind("app.clear-input"), run: () => textareaRef?.setText(""), desc: "Clear input", group: "Input" },
            { chord: KEYS.escape, run: () => scrollPaneRef?.focus(), desc: "Scroll mode (vim keys)", group: "Input" },
        ],
    }));

    // Up-arrow retracts the just-sent message back into the composer. The layer config is the exported
    // `retractLayer` factory (its full rationale lives on that export); registering it via a thunk
    // re-invokes it each keystroke so `enabled` re-reads the live buffer + retract window. The dispatch
    // test installs the SAME factory, so the two can never drift.
    useBindings(() => retractLayer({ target: textareaRef, conversation }));

    // Up-arrow ALSO retracts from the stream pane — the post-submit resting state where the user sits after
    // an accepted submit. The layer config is the exported `paneRetractLayer` factory (full rationale on
    // that export); the thunk re-invokes it each keystroke so `enabled` re-reads the retract window. Its
    // priority outranks the pane's scroll layer, so `up` retracts during the window and reverts to scroll
    // the moment the gate closes. The dispatch test installs the SAME factory, so the two can never drift.
    useBindings(() => paneRetractLayer({ pane: scrollPaneRef, composer: textareaRef, conversation }));

    // Shell-style prompt-history recall on the composer's up/down — what `up` means whenever the retract
    // window is not open. The hook owns the whole vertical (its key layer, the position it walks) and hands
    // back only the affordance state the ChatBar renders; the composer arrives as a getter because the ref
    // below is assigned after this runs and the layer re-reads it each keystroke.
    const recall = usePromptRecall(() => textareaRef);

    // NORMAL-mode companion layer, live while the stream's pane is focused: returning to INSERT is
    // chat-specific (dialog panes have no input to return to), so it lives here, not in ScrollPane.
    // esc while the pane is focused matches no binding and the native scrollbox handler has no
    // escape case — the deliberate no-op that keeps focus from ever landing nowhere. The shared
    // ctrl+u never clashes across the two layers: each is gated to a disjoint focus target.
    useBindings(() => ({
        mode: MODE_BASE,
        target: scrollPaneRef,
        bindings: [
            { chord: { key: "i" }, run: () => textareaRef?.focus(), desc: "Insert mode", group: "Input" },
            { chord: KEYS.enter, run: () => textareaRef?.focus(), desc: "Focus input", group: "Input" },
            { chord: resolveKeybind("artifact.open-latest"), run: openLatestArtifact, desc: "Open latest artifact", group: "Artifacts" },
        ],
    }));

    // Double-press interrupt. The layer config is the exported `interruptLayer` factory (its full
    // rationale lives on that export); registering it via a thunk re-invokes it each keystroke so
    // `enabled` re-reads the live busy/selection state. The dispatch test installs the SAME factory, so
    // the two can never drift.
    useBindings(() =>
        interruptLayer({
            target: scrollPaneRef,
            busy: () => chatStatus() === "busy",
            selectedText: () => renderer.getSelection()?.getSelectedText() ?? "",
            conversation,
        }),
    );

    // TODO(robustness): minimal slash-command stub — only quit aliases for now. Replace with a
    // proper registry (parser, help listing, extensible command map) when the slash system lands.
    const QUIT_ALIASES = new Set(["quit", "exit", "q", "bye", "ciao"]);

    async function handleSubmit(): Promise<void> {
        const composer = textareaRef;
        const text = composer?.editBuffer.getText().trim();
        if (composer === null || !text) return;

        if (text.startsWith("/")) {
            const name = splitWhitespace(text.slice(1))[0]?.toLowerCase();
            if (name && QUIT_ALIASES.has(name)) {
                composer.setText("");
                if (chatStatus() === "busy") {
                    conversation.abort();
                    notify({ kind: "info", text: "Stream aborted — /quit again to exit" });
                    return;
                }
                renderer.destroy();
                await shutdown(0);
                return;
            }
        }

        // While an ask is docked the composer is a SECOND answer path. Intercept here — after the /quit
        // alias, before the busy gate — keyed on the ask queue (`activeAsk()`), not `chatStatus`: the
        // queue is the source of truth that an answer is expected, and an ask only ever pends inside a
        // busy turn anyway. The precedence lives in the pure `askSubmitAction`; execute its verdict here.
        const head = activeAsk();
        const action: AskSubmitAction = head !== null && text === pastedDraft ? { kind: "refuse" } : askSubmitAction(text, head !== null, answerBusy());
        switch (action.kind) {
            case "swallow":
                // The first answer is already in flight and the prompt renders its busy state, so a
                // notice would add nothing; drop this repeat and retain the draft so the user can
                // re-submit if the in-flight answer ultimately fails.
                return;
            case "answer": {
                // `answer` is reachable only when an ask is docked, so `head` is non-null here.
                if (head === null) return;
                // NO focus move here on purpose: the settle/drain choreography (the head-identity effect
                // above) owns every post-answer transition. Duplicating a focus move at submit time would
                // race that effect and re-create the double-focus-owner bug the identity gate prevents.
                // The buffer clear is deferred to settle time (onSettled): a failed gateway write keeps
                // the typed token so this submit can be retried instead of vanishing.
                answerAsk(head.askId, action.reply, () => textareaRef?.setText(""));
                return;
            }
            case "refuse":
                // Refuse without touching the buffer — return before any clear so the draft survives —
                // and name the y/a/n answer path so the pending approval is discoverable instead of a
                // silent swallow.
                notify({ kind: "info", text: "An approval is pending — answer y, a, or n (or use the prompt above)." });
                return;
            case "passthrough":
                break;
            default: {
                const _exhaustive: never = action;
                throw new Error(`unhandled ask-submit action: ${JSON.stringify(_exhaustive)}`);
            }
        }

        // The normal-turn gates live in the pure `turnSubmitAction`; this executes its verdict. Every
        // refusal below returns BEFORE the buffer clear, so the typed text survives to be re-sent —
        // that retention is why each gate is a `return` and not a fall-through.
        const turn = turnSubmitAction({
            // Before boot completes there is no conversation agent to drive. The boot animation + gated
            // input affordance already tell the user why, so the refusal is silent. Quit still works —
            // the three-way ctrl+c chord and the /quit alias above both bypass this gate.
            ready: bootState().phase === "ready",
            analysisId: workspace.analysis?.id ?? null,
            sessionId: workspace.sessionId,
        });
        switch (turn.kind) {
            case "wait":
                return;
            case "no-analysis":
                // A ready runtime is always analysis-scoped (boot only fires for an analysis chat), so
                // this guards an unreachable state rather than crashing on a missing id.
                conversation.setError("No analysis is open — cannot start a turn.");
                return;
            case "unbound":
                // The thread is bound by a Postgres round-trip fired on the same `ready` edge that opened
                // the gate above, so a submit typed during the boot animation can land in the window
                // before it resolves — with no thread id to append the turn to. A notice, not the error
                // banner: nothing failed, and the very next submit lands once the bind completes.
                notify({ kind: "info", text: `Opening the conversation${GLYPHS.ellipsis}` });
                return;
            case "send":
                break;
            default: {
                const _exhaustive: never = turn;
                throw new Error(`unhandled turn-submit action: ${JSON.stringify(_exhaustive)}`);
            }
        }
        composer.setText("");
        // Only an accepted submit reaches here — every refusal above returned with focus and text intact.
        // The resting state of a running turn is NORMAL on the pane: esc-esc interrupt, up-arrow retract, and
        // the scroll keys all live on the pane. Move focus now, at submit time — the `await` below resolves
        // only when the whole turn ends, far too late.
        scrollPaneRef?.focus();
        askedThread = turn.sessionId;
        answerCame = false;

        // The conversation store owns the request lifecycle (the turn-scoped AbortController + the
        // shared turn engine); resolve percent-encoded `@` references into canonical paths before send.
        await conversation.send({ sessionId: turn.sessionId, analysisId: turn.analysisId, userText: resolveDraftReferences(text) });
    }

    /** The phase that shows the boot animation or the failed-boot message: `booting`, `failed`, or a Postgres job that runs. */
    const bootIndicatorPhase = (): BootState["phase"] | undefined => {
        const boot = bootState();
        if (boot.phase === "booting" || boot.phase === "failed") return boot.phase;
        return boot.phase === "setup" && boot.job?.state === "running" ? boot.phase : undefined;
    };

    // The failed message the boot gate surfaces in the chat column; `undefined` while merely booting.
    const bootFailureMessage = (): string | undefined => {
        const boot = bootState();
        return boot.phase === "failed" ? boot.message : undefined;
    };

    const statusState = (): { text: string; tone: StatusTone } =>
        headerStatusOf(bootState(), chatStatus(), backgroundItems().filter((item) => item.state === "running").length, modelRetry());

    // The open session's scope, read once here and rendered by two surfaces below (see
    // {@link sessionScopeOf}). Both reads are of this one derivation, so the footer and the header
    // cannot mark two different scopes on one screen.
    const sessionScope = (): SessionScope | undefined => sessionScopeOf(openThread());

    // The footer prints the scope in its own upper case, beside INSERT/NORMAL — the mode words set the
    // case of that row, and a lowercase word there would read as a hint rather than a state. The report
    // scope takes the accent treatment; the analysis scope is the ordinary case and stays muted, so the
    // mark means something exactly when it appears.
    const scopeWord = (): { word: string; accent: boolean } | undefined => {
        const scope = sessionScope();
        return scope === undefined ? undefined : { word: scope.toUpperCase(), accent: scope === "report" };
    };

    // The interrupt affordance for the ChatBar footer, derived from the live bindings + the armed signal
    // so it can never drift from the real keys: in NORMAL the esc hint (muted resting form, distinct armed
    // form once the window is armed); in INSERT the one-press abort chord that interrupts while typing; and
    // nothing at all in the honesty gates. Every input is a reactive read, so the thunk re-derives whenever
    // any of them moves; the gate + wording + mode split live in the pure {@link interruptHintFor}. Passed
    // to ChatBar as plain data — it keeps its no-domain-imports rule.
    const interruptHint = (): { label: string; armed: boolean } | undefined =>
        interruptHintFor({
            busy: chatStatus() === "busy",
            insertMode: composerFocused(),
            dialogOpen: dialogIsOpen(),
            askDocked: activeAsk() !== null,
            armed: conversation.interruptArmed(),
            interruptKey: keybindLabel("app.interrupt"),
            abortKey: keybindLabel("app.abort"),
        });

    return (
        <WorkspaceContext.Provider value={workspace}>
            <TerminalSizeContext.Provider value={dims}>
                <box
                    flexDirection="column"
                    width="100%"
                    height="100%"
                    backgroundColor={theme().bg}
                    onMouseDown={applySelectionColors}
                    onMouseUp={copySelection}
                >
                    {/* Header */}
                    <StatusBar
                        title="inflexa"
                        subtitle={workspace.analysis?.name}
                        // The header names the ANALYSIS, and a report session is not it — so the segment
                        // rides only on a report row. The analysis scope needs no segment here: the subtitle
                        // beside it already is that statement.
                        scope={sessionScope() === "report" ? "report" : undefined}
                        state={statusState()}
                        // The working directory is a wide-terminal-only affordance: at/above the breakpoint the
                        // rail and a comfortable chat both fit, so the path earns its space; below it the sidebar
                        // carries the path instead, so gating here keeps it on exactly one surface at any width.
                        path={dims().width >= size.breakpointWide ? contractHome(workspace.workingDir) : undefined}
                        hints={[keybindLabel("app.command-palette"), keybindLabel("app.toggle-sidebar"), keybindLabel("app.abort")]}
                    />

                    {/* Main row: the chat column beside the full-height sidebar. Showing the sidebar
                shrinks the chat column (stream + input together) — the opencode layout. */}
                    <box flexDirection="row" flexGrow={1} minHeight={0} width="100%">
                        <box flexDirection="column" flexGrow={1} minHeight={0} visible={!detailOpen() || isWide()}>
                            <box flexDirection="column" flexGrow={1} minHeight={0} visible={viewedAgent() === null}>
                                <Chat
                                    onScrollPaneRef={(r: ScrollBoxRenderable) => {
                                        scrollPaneRef = r;
                                        // A dialog, a prompt, or a pane that closes gives the focus back to the stream.
                                        r.on("focused", () => queueMicrotask(returnToComposer));
                                    }}
                                    onOpenPlan={openPlanInDetail}
                                    onRunPlan={(planId) => void runPlanFromCard(planId)}
                                    onOpenRun={openRunInDetail}
                                    onReference={insertDraftReference}
                                />
                            </box>
                            <Show when={viewedAgent()}>
                                {(agent: Accessor<AgentInstance>) => (
                                    <AgentConversation
                                        agent={agentInstances().find((live) => live.threadId === agent().threadId) ?? agent()}
                                        entries={agentViewEntries()}
                                        closeKeyLabel={chordLabel(KEYS.escape)}
                                    />
                                )}
                            </Show>

                            {/* The run-activity panel: the focused active run's frontier, at chat width.
                        Sits between the stream and the input, and contributes ZERO rows when no run is
                        active or the user dismissed it — an idle chat composes exactly as it did before
                        the panel existed. It paints its own full-width flexShrink={0} background row
                        (the 1-cell scrollbox-bleed rule). Complements the sidebar RUNS section rather
                        than repeating it: the rail owns the step list, this owns the frontier detail the
                        rail's 40 columns cannot hold. */}
                            <Show when={activityPanelVisible()}>
                                <ActivityPanel
                                    subject={focusedSubject() ?? undefined}
                                    activity={focusedSubjectActivity()}
                                    activeCount={activeSubjectCount()}
                                    position={focusedSubjectPosition()}
                                    nextKeyLabel={keybindLabel("app.activity-panel-next")}
                                    dismissKeyLabel={keybindLabel("app.activity-panel-toggle")}
                                    abortKeyLabel={sequenceLabel(leaderKeybind("app.activity-panel-abort"))}
                                    onNext={focusNextSubject}
                                    onOpenRun={openRunInDetail}
                                />
                            </Show>

                            {/* Boot animation / failed-boot message, shown until the runtime is ready. A
                        full-width box painted with the app background and flexShrink={0}: it sits
                        directly below the Chat stream's flexGrow scrollbox, so it must opaquely reclaim
                        its rows (the documented 1-cell scrollbox bleed) and keep them on a short
                        terminal — the Chat stream yields the squeeze instead. paddingLeft aligns it with
                        the stream content. Keyed on the phase, thus a new boot after a failure mounts a
                        fresh indicator whose age starts at 0. */}
                            <Show when={bootIndicatorPhase()} keyed>
                                <box width="100%" flexShrink={0} backgroundColor={theme().bg} paddingLeft={1} paddingRight={1}>
                                    <BootIndicator message={bootFailureMessage()} />
                                </box>
                            </Show>

                            {/* Docked approval prompt — mounted only while an ask is pending, directly below the
                        Chat stream's flexGrow scrollbox. AskPrompt paints its own full-width flexShrink={0}
                        background row (the 1-cell scrollbox-bleed rule), so it opaquely reclaims its rows. It
                        docks here, never as a modal over the transcript, so the user can see what they are
                        approving. `keyed` mounts a FRESH prompt per head ask (choice/feedback mode resets and
                        the focus target is re-handed) as the queue advances. */}
                            <Show when={activeAsk()} keyed>
                                {(ask: PendingAsk) => (
                                    <AskPrompt
                                        title={ask.title}
                                        command={ask.command}
                                        detail={ask.detail}
                                        queuedCount={queuedCount()}
                                        busy={answerBusy()}
                                        onApprove={(kind: "once" | "always") => answerAsk(ask.askId, { kind })}
                                        onReject={(feedback?: string) => answerAsk(ask.askId, { kind: "reject", feedback: feedback || undefined })}
                                        onFocusReady={(r: BoxRenderable) => (promptRef = r)}
                                    />
                                )}
                            </Show>

                            {/* Docked ask of a run agent — in the slot of the approval prompt when no approval and no
                        pause docks. Keyed on the ask, thus each ask mounts a fresh prompt in its choice mode. */}
                            <Show when={shownRunAskId()} keyed>
                                {(_askId: string) => (
                                    <Show when={shownRunAsk()}>
                                        {(shown: Accessor<{ readonly analysisId: string; readonly runId: string; readonly ask: RunAskView }>) => (
                                            <RunAskPrompt
                                                ask={shown().ask}
                                                countdown={(() => {
                                                    const at = shown().ask.fallbackAt;
                                                    return at === undefined ? undefined : fallbackCountdown(at, clockMs());
                                                })()}
                                                queuedCount={openRunAsks().length - 1}
                                                busy={runAskBusy()}
                                                onAnswer={(reply: AnswerRunAskBody) =>
                                                    answerDockedRunAsk(shown().analysisId, shown().runId, shown().ask, reply)
                                                }
                                                onAskChat={() => askChatAboutRunAsk(shown().ask)}
                                                onFocusReady={(r: BoxRenderable) => (runAskPromptRef = r)}
                                            />
                                        )}
                                    </Show>
                                )}
                            </Show>

                            {/* Docked pause prompt — mounted while a workflow of the turn of the open thread waits in a
                        pause, in the slot of the ask prompt and in its form. NON-keyed: each frame of the pause mints a
                        fresh value, and a keyed mount would tear the prompt down and drop its focus at each one. */}
                            <Show when={shownPause()}>
                                {(pause: Accessor<NonNullable<ReturnType<typeof dockedPause>>>) => (
                                    <PausePrompt
                                        state={pause().wait.state}
                                        cause={describePauseCause(pause().wait)}
                                        remedy={remedyFor(pause())}
                                        nextRetry={nextRetryOf(pause().wait) ?? undefined}
                                        othersWaiting={pause().others}
                                        busy={pauseBusy()}
                                        onResume={() => resumePause(pause())}
                                        onHold={() => holdPause(pause())}
                                        onStop={() => conversation.stopPausedTurn(pause())}
                                        onFocusReady={(r: BoxRenderable) => (pausePromptRef = r)}
                                    />
                                )}
                            </Show>

                            {/* Input area — gated (submits refused, gate shown in the affordance) until boot is ready.
                        The gate reason distinguishes still-booting from a terminal boot failure so the
                        placeholder is honest; `ready` passes no gate (input open). */}
                            <ChatBar
                                gate={bootState().phase === "ready" ? undefined : bootState().phase === "failed" ? "failed" : "booting"}
                                onTextareaRef={(r: TextareaRenderable) => {
                                    textareaRef = r;
                                    queueMicrotask(() => r.focus());
                                }}
                                onSubmit={() => void handleSubmit()}
                                // Mirror the composer's focus (INSERT ↔ NORMAL) so `interruptHint` can pick the
                                // INSERT vs NORMAL variant — the SAME `onFocusChange` seam the ChatBar footer reads
                                // for its mode word.
                                onFocusChange={(focused) => {
                                    setComposerFocused(focused);
                                    if (!focused) return;
                                    pasteWaits = false;
                                    answerCame = false;
                                    askedThread = null;
                                }}
                                scope={scopeWord()}
                                interruptHint={interruptHint()}
                                canRecall={recall.canRecall()}
                            />
                        </box>

                        {/* Common detail pane: beside chat on wide terminals (replacing sidebar slot), full-width on narrow terminals. */}
                        <Show when={detailTop()}>
                            {(target: Accessor<DetailTarget>) => (
                                <DetailPane
                                    analysisId={workspace.analysis?.id ?? ""}
                                    threadId={workspace.sessionId}
                                    target={target()}
                                    depth={detailDepth()}
                                    wide={isWide()}
                                    onBack={popDetail}
                                    onClose={closeDetail}
                                    onOpenRun={(runId, title) => replaceDetail({ kind: "run", runId, title })}
                                    onApprovalMessage={conversation.appendApprovalMessage}
                                    onPushRun={(run: RunSummary) => pushDetail({ kind: "run", runId: run.runId, title: run.planTitle })}
                                    onOpenPlan={(planId) => replaceDetail({ kind: "plan", planId })}
                                    onConfirmCancel={confirmDetailRunCancel}
                                    onAnswerRunAsk={(runId, ask) => answerSpecificRunAsk(runId, ask)}
                                    onDiagnoseInChat={insertDiagnosePrompt}
                                    onReference={insertDraftReference}
                                    onPaneRef={(r) => (detailPaneRef = r)}
                                />
                            )}
                        </Show>

                        {/* Full-height analysis rail: spans both the stream and the input; ctrl+b toggles it. Hidden while detail pane occupies the slot. */}
                        <Show when={sidebarOpen() && !detailOpen()}>
                            <Sidebar
                                onOpenRuns={openRunsFromSidebar}
                                onOpenRun={openRunInDetail}
                                onAnswerRun={answerRunFromSidebar}
                                onFocusAttention={focusThreadAttentionFromSidebar}
                                onRetryTransfer={retryTransferFromSidebar}
                                onOpenParentSession={() => void openParentSession(workspace)}
                                onOpenAgent={openAgentFromSidebar}
                                onOpenFailedFlight={(flightId) => void openFailedFlightFromSidebar(flightId)}
                            />
                        </Show>
                    </box>

                    {/* Transient toast (single slot, auto-dismissed). Mounted on the root box so feedback
                        stays visible even when a narrow detail pane hides the chat column. */}
                    <Show when={currentNotice()} keyed>
                        {(n: Notice) => (
                            <box
                                position="absolute"
                                top={1}
                                right={2}
                                zIndex={zIndex.toast}
                                width={Math.min(60, dims().width - 6, n.text.length + 6)}
                                backgroundColor={theme().bgRaised}
                                border
                                borderColor={noticeColor(n.kind)}
                                paddingLeft={1}
                                paddingRight={1}
                            >
                                <text fg={noticeColor(n.kind)}>
                                    {n.kind === "error" ? GLYPHS.cross : n.kind === "warn" ? GLYPHS.warning : GLYPHS.circle} {n.text}
                                </text>
                            </box>
                        )}
                    </Show>

                    {/* which-key: while a leader sequence is pending, lists the reachable next keys.
                Base-mode only, so it never overlaps a modal (a dialog suppresses base bindings). */}
                    <WhichKey />

                    {/* Dialog host: the module-level stack + overlay, extracted to dialog_host.tsx.
                A direct child of the full-screen root box (not a Portal — see dialog_host).
                Focus restore is uniform: some widget (textarea or scroll pane) is always focused
                when a dialog opens, so the saved focus is never null. */}
                    <DialogOverlay />
                </box>
            </TerminalSizeContext.Provider>
        </WorkspaceContext.Provider>
    );
}
