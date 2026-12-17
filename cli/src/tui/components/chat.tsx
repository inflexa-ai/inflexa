import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { JSX } from "solid-js";
import { CliRenderEvents, type ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/solid";

import { theme } from "../theme.ts";
import { MessageBlock, ReportSessionEntry } from "../layout/message_block.tsx";
import { Welcome } from "./welcome.tsx";
import { ThinkingIndicator } from "./thinking_indicator.tsx";
import { ScrollPane } from "./scroll_pane.tsx";
import { useWorkspace } from "../contexts/workspace.ts";
import type { AnchorView } from "../../api/analyses.ts";
import { chatStatus } from "../hooks/status.ts";
import { bootState } from "../hooks/boot.ts";
import { messages, streamText, streamPartId, errorMsg, openConversation, resetHotState } from "../hooks/conversation.ts";
import { reportChildren, watchReportChildren } from "../hooks/report_children.ts";
import { isKnownPart } from "../../modules/harness/chat_printer.ts";
import { chordLabel, KEYS, leaderKeybind, resolveKeybind, sequenceLabel } from "../keymap.ts";
import type { PlanCardFallback } from "../hooks/detail_pane.ts";

/**
 * The live conversation: the sticky message stream plus the error banner. State (the message store,
 * the streaming buffer, the error) lives in `hooks/conversation.ts`; the transcript arrives through
 * that store's adapter of the turn stream of the server, and this component owns only the reactive
 * transcript load tied to the open session and the server boot. The `Sidebar` reads the same store's `messageCount`, so the store is shared rather than private here.
 */
export type ChatProps = {
    /**
     * Receives the stream's scroll pane on mount. Scroll keys live inside `ScrollPane`; App needs
     * the ref only as a focus target — `esc` focuses it (NORMAL mode) and the `i`/enter layer is
     * gated on it.
     */
    onScrollPaneRef: (r: ScrollBoxRenderable) => void;
    /** Open a plan card directly in the common detail pane. */
    onOpenPlan?: (planId: string, fallback: PlanCardFallback) => void;
    /** Approve and launch a plan directly from its card. */
    onRunPlan?: (planId: string) => void;
    /** Open a run card directly in the common detail pane. */
    onOpenRun?: (runId: string, title?: string) => void;
    /** Insert a `@` reference from a card into the chat composer. */
    onReference?: (ref: string) => void;
};

export function Chat(props: ChatProps): JSX.Element {
    const ws = useWorkspace();

    // The report sessions of the open thread. The store (`hooks/report_children.ts`) owns the read and
    // the refresh edge; the persisted `data-child-session-started` part inside each turn owns the
    // position, and `MessageBlock` renders the entry there. A failed listing gives no children, thus the
    // transcript stays whole. What remains here is the TAIL: the children that no mounted part claims.
    watchReportChildren(ws);

    // The thread ids that a mounted report spawn claims, computed ONCE for each change of the messages.
    // A claimed child renders at its part; the rest render at the tail below — a session spawned before
    // the part became durable, or a part whose message left the mounted window.
    const claimedThreadIds = createMemo((): Set<string> => {
        const claimed = new Set<string>();
        for (const message of messages) {
            for (const part of message.parts) {
                if (isKnownPart(part) && part.type === "data-child-session-started" && part.threadType === "report") claimed.add(part.threadId);
            }
        }
        return claimed;
    });
    const tailThreadIds = (): string[] =>
        reportChildren()
            .filter((child) => !claimedThreadIds().has(child.id))
            .map((child) => child.id);

    // Turn number per store position, computed ONCE per messages change rather than per row.
    //
    // It counts TURNS, so `system` entries — records this app appended for out-of-band work, which
    // nobody said, and compaction dividers — take no number: numbering them would claim a turn happened
    // where none did, and would renumber every turn after a run finished. They still occupy a slot here
    // (holding their preceding turn's count) purely so the array can be indexed by store position;
    // `MessageBlock` renders no number for them.
    //
    // A memo rather than the obvious per-row `slice().filter().length`: that form is O(n²) over
    // MESSAGE_CAP rows AND makes every row's number depend on the whole array, so one append
    // recomputes all of them.
    const turnNumbers = createMemo((): number[] => {
        let turns = 0;
        return messages.map((m) => (m.role === "system" ? turns : ++turns));
    });
    // The number of the first message of each turn that the stream of the thread wrote, for "see turn N" of a
    // background call. A reloaded message names no turn.
    const turnNumberById = createMemo((): ReadonlyMap<string, number> => {
        const numbers = new Map<string, number>();
        const turns = turnNumbers();
        for (const [index, m] of messages.entries()) {
            if (m.turnId !== undefined && !numbers.has(m.turnId)) numbers.set(m.turnId, turns[index] ?? 0);
        }
        return numbers;
    });

    // Load the transcript from the server, then read the stream of the thread, reacting to BOTH the bound thread AND the server boot
    // reaching `ready` — the server reads the thread from Postgres, and the thread itself is bound only
    // at that same edge. On an in-place session swap, reset the hot state before loading the new
    // thread. `on` runs once immediately, then on each thread/phase change.
    createEffect(
        on(
            () => [ws.sessionId, bootState().phase] as const,
            ([sessionId, phase], prev) => {
                const prevSessionId = prev?.[0];
                if (prevSessionId !== undefined && prevSessionId !== sessionId) resetHotState();
                // No thread bound yet (pre-`ready`, or its resolution still in flight) means there is
                // nothing to read; the chat renders empty until the bind lands and re-fires this effect.
                // An unscoped chat likewise has no analysis for its cards to resolve against.
                if (phase === "ready" && ws.analysis && sessionId !== null) void openConversation(ws.analysis.id, sessionId);
            },
        ),
    );

    // The send-now key that reaches the TUI on this terminal. Ctrl+Enter needs the kitty keyboard protocol, which the
    // terminal reports at the start or a moment later. Each other terminal gives a plain Enter, thus the leader chord.
    const renderer = useRenderer();
    const [kittyKeys, setKittyKeys] = createSignal(renderer.capabilities?.kitty_keyboard === true);
    const onCapabilities = (): void => {
        setKittyKeys(renderer.capabilities?.kitty_keyboard === true);
    };
    renderer.on(CliRenderEvents.CAPABILITIES, onCapabilities);
    onCleanup(() => renderer.off(CliRenderEvents.CAPABILITIES, onCapabilities));
    const sendNowLabel = (): string => (kittyKeys() ? chordLabel(resolveKeybind("chat.send-now")) : sequenceLabel(leaderKeybind("chat.send-now-leader")));
    // The retract takes back the newest queued message alone, thus only that one names the withdraw key.
    const newestQueuedId = createMemo((): string | null => {
        for (let i = messages.length - 1; i >= 0; i--) {
            const m = messages[i];
            if (m?.delivery === "queued") return m.id;
        }
        return null;
    });

    // Anchor for the welcome block, from the workspace store, which reads `GET {A}` at each swap.
    const anchor = (): AnchorView | null => ws.anchor;

    return (
        <box flexDirection="column" flexGrow={1} minHeight={0}>
            {/* focusOnMount=false: the ChatBar textarea owns focus at startup (INSERT); esc hands
            focus to this pane, which is when its scroll keys go live. */}
            <ScrollPane
                onRef={(r: ScrollBoxRenderable) => props.onScrollPaneRef(r)}
                focusOnMount={false}
                flexGrow={1}
                stickyScroll
                stickyStart="bottom"
                paddingLeft={1}
                paddingRight={1}
                paddingTop={1}
            >
                <Show when={messages.length === 0}>
                    <Welcome
                        greeting="welcome to inflexa"
                        anchorPath={anchor()?.cachedPath}
                        markerWritten={anchor()?.markerWritten}
                        hints={["ctrl+k commands", "ctrl+j newline", "ctrl+x leader", "esc scroll mode"]}
                    />
                </Show>
                {/* The displayed number is the 1-based TURN position within the mounted window (capped
                at MESSAGE_CAP); for sessions under the cap it is the true turn number, and even past
                it a running counter is what the numbering is for. `index()` is the STORE position and
                cannot supply it once event entries are interleaved — see `turnNumbers`. */}
                <For each={messages}>
                    {(msg, index) => (
                        <MessageBlock
                            index={turnNumbers()[index()] ?? 0}
                            role={msg.role}
                            durationMs={msg.durationMs}
                            turnUsage={msg.usage}
                            interrupted={msg.interrupted}
                            delivery={msg.delivery}
                            queuedKeys={
                                msg.delivery === "queued"
                                    ? {
                                          sendNow: msg.sendNow === true ? sendNowLabel() : undefined,
                                          withdraw: msg.id === newestQueuedId() ? chordLabel(KEYS.up) : undefined,
                                      }
                                    : undefined
                            }
                            origin={msg.origin}
                            notification={msg.notification}
                            turnNumberOf={(turnId) => turnNumberById().get(turnId)}
                            parts={msg.parts}
                            streamPartId={streamPartId}
                            streamText={streamText}
                            onOpenPlan={props.onOpenPlan}
                            onRunPlan={props.onRunPlan}
                            onOpenRun={props.onOpenRun}
                            onReference={props.onReference}
                        />
                    )}
                </For>
                {/* The tail: each live child that no mounted `report-session` part claims. A session
                spawned before the part became durable has no part to sit at, and a part whose message
                left the mounted window is not mounted either — the tail keeps both reachable. */}
                <For each={tailThreadIds()}>{(threadId) => <ReportSessionEntry threadId={threadId} />}</For>

                {/* Live "thinking" indicator: sits under the last (assistant) turn for the whole busy
                window — before the first token and while text streams below it — so the wait reads as
                active. Inside the scrollbox so it scrolls with the conversation, not as fixed chrome. */}
                <Show when={chatStatus() === "busy"}>
                    <ThinkingIndicator />
                </Show>
            </ScrollPane>

            {/* Error banner: onAccent is the readable foreground on the filled error background
                (replaces the prior bg-reuse hack of painting fg with the app background). It takes the
                rows of its wrapped text, because the remedy comes last in the message; flexShrink={0}
                keeps those rows on a short terminal, and the stream yields the squeeze instead. */}
            <Show when={errorMsg()}>
                <box width="100%" flexShrink={0} backgroundColor={theme().error} paddingLeft={1} paddingRight={1}>
                    <text fg={theme().onAccent}>{errorMsg()}</text>
                </box>
            </Show>
        </box>
    );
}
