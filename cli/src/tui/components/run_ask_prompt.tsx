import { createSignal, For, Show } from "solid-js";
import type { JSX } from "solid-js";
import type { BoxRenderable } from "@opentui/core";

import type { AnswerRunAskBody, RunAskView } from "../../api/runs.ts";
import { GLYPHS } from "../../lib/design_system.ts";
import { useBindings, KEYS, MODE_BASE, type LayerConfig } from "../keymap.ts";
import { primaryClickHandlers } from "../hooks/detail_pane.ts";
import { useDialogBindings, useDialogEntry } from "./dialog/dialog_host.tsx";
import { PromptFrame } from "./prompt_frame.tsx";
import { TextInput } from "./text_input.tsx";
import { Bold, Fg } from "./emphasis.tsx";

/** The keys of the options of an ask, in their order. An ask has at most four options. */
const OPTION_KEYS = ["1", "2", "3", "4"] as const;

/** The time until the fallback of an ask applies, for example `23h 41m`, or `now` at and after the deadline. */
export function fallbackCountdown(fallbackAt: string, nowMs: number): string {
    const minutes = Math.ceil((Date.parse(fallbackAt) - nowMs) / 60_000);
    if (!(minutes > 0)) return "now";
    const hours = Math.floor(minutes / 60);
    return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`;
}

export type RunAskPromptProps = {
    ask: RunAskView;
    /** The time until the fallback applies, from {@link fallbackCountdown}. Absent for an ask with no fallback. */
    countdown?: string;
    /** How many further asks of run agents wait behind this one. */
    queuedCount: number;
    /** True while an answer is in flight. The keys do nothing then. */
    busy?: boolean;
    /** True for a static gallery exhibit: the input never takes focus, and a click answers nothing. */
    inert?: boolean;
    onAnswer: (reply: AnswerRunAskBody) => void;
    /** Put a request for help with this ask into the composer of the chat. */
    onAskChat: () => void;
    onFocusReady?: (r: BoxRenderable) => void;
};

/**
 * The docked ask of a run agent: the person answers it here, and no chat answers it. It sits in the slot of the
 * approval prompt, but it takes no focus by itself, thus the chat stays usable while the run waits. The person
 * focuses it from the "needs you" row of the sidebar, or with a click on it.
 *
 * In the choice mode the box holds focus: `1` to `4` pick an option, `w` writes an answer, `s` sends the suggestion
 * of a chat, `f` accepts the fallback, and `c` asks the chat for help. In the answer mode a {@link TextInput} takes
 * the answer, and esc returns. As in the approval prompt, the bare keys are legal only because the layer is gated on
 * the focus of the prompt.
 */
export function RunAskPrompt(props: RunAskPromptProps): JSX.Element {
    const [writing, setWriting] = createSignal(false);
    const dialog = useDialogEntry();
    let boxRef: BoxRenderable | null = null;

    function answer(reply: AnswerRunAskBody): void {
        if (props.busy || props.inert) return;
        props.onAnswer(reply);
    }

    function pick(index: number): void {
        const option = props.ask.options[index];
        if (option !== undefined) answer({ kind: "option", id: option.id });
    }

    function startWriting(): void {
        if (props.busy || props.inert) return;
        setWriting(true);
    }

    function stopWriting(): void {
        setWriting(false);
        queueMicrotask(() => boxRef?.focus());
    }

    function submitWritten(value: string): void {
        const text = value.trim();
        if (text.length === 0) return;
        answer({ kind: "answer", text });
    }

    const promptBindings = (): LayerConfig["bindings"] =>
        writing()
            ? [{ chord: KEYS.escape, run: stopWriting, desc: "Back", group: "Run ask" }]
            : [
                  ...props.ask.options.map((option, index) => ({
                      chord: { key: OPTION_KEYS[index] ?? "" },
                      run: () => pick(index),
                      desc: option.label,
                      group: "Run ask",
                  })),
                  { chord: { key: "w" }, run: startWriting, desc: "Write an answer", group: "Run ask" },
                  ...(props.ask.suggestion === undefined
                      ? []
                      : [
                            {
                                chord: { key: "s" },
                                run: () => answer({ kind: "answer", text: props.ask.suggestion ?? "" }),
                                desc: "Send the suggestion",
                                group: "Run ask",
                            },
                        ]),
                  ...(props.ask.fallback === undefined
                      ? []
                      : [{ chord: { key: "f" }, run: () => answer({ kind: "fallback" }), desc: "Accept the fallback", group: "Run ask" }]),
                  { chord: { key: "c" }, run: () => props.onAskChat(), desc: "Ask the chat", group: "Run ask" },
              ];

    if (dialog !== null) {
        useDialogBindings(() => ({
            target: writing() ? null : boxRef,
            priority: 20,
            bindings: promptBindings(),
        }));
    } else {
        useBindings(() => ({
            mode: MODE_BASE,
            target: boxRef,
            bindings: promptBindings(),
        }));
    }

    const hint = (key: string, label: string, run: () => void): JSX.Element => (
        <text selectable={false} {...primaryClickHandlers(() => (props.inert ? undefined : run()))}>
            <Fg role="accent">
                <Bold>{key}</Bold>
            </Fg>
            <Fg role="fgMuted">{` ${label}  `}</Fg>
        </text>
    );

    return (
        <PromptFrame
            inert={props.inert}
            onReady={(r) => {
                boxRef = r;
                dialog?.setInitialFocus(r);
                props.onFocusReady?.(r);
            }}
        >
            <text>
                <Fg role="fg">
                    <Bold>{`${props.ask.handle} asks you`}</Bold>
                </Fg>
                <Show when={props.queuedCount > 0}>
                    <Fg role="fgSubtle">{`  +${props.queuedCount} more`}</Fg>
                </Show>
            </text>
            <text>
                <Fg role="tool">{props.ask.question}</Fg>
            </text>
            <For each={props.ask.options}>
                {(option, index) => (
                    <text selectable={false} {...primaryClickHandlers(() => (props.inert ? undefined : pick(index())))}>
                        <Fg role="accent">
                            <Bold>{OPTION_KEYS[index()] ?? ""}</Bold>
                        </Fg>
                        <Fg role="fg">{` ${option.label}`}</Fg>
                        <Show when={option.id === props.ask.fallbackOption}>
                            <Fg role="fgMuted">{` ${GLYPHS.middot} the fallback`}</Fg>
                        </Show>
                    </text>
                )}
            </For>
            <text>
                <Fg role="fgMuted">
                    {props.ask.fallback === undefined
                        ? "The run waits for your answer."
                        : `In ${props.countdown ?? "time"}, ${props.ask.handle} takes: ${props.ask.fallback}`}
                </Fg>
            </text>
            <Show when={props.ask.suggestion}>
                {(suggestion) => (
                    <text>
                        <Fg role="fgMuted">{`Suggested by the chat: ${suggestion()}`}</Fg>
                    </text>
                )}
            </Show>
            <Show
                when={!writing()}
                fallback={
                    <>
                        <TextInput chrome="compact" placeholder="your answer" autoFocus={!(props.inert ?? false)} busy={props.busy} onSubmit={submitWritten} />
                        <text>
                            <Fg role="fgMuted">{`enter send ${GLYPHS.middot} esc back`}</Fg>
                        </text>
                    </>
                }
            >
                <box flexDirection="row">
                    {hint("w", "write", startWriting)}
                    <Show when={props.ask.suggestion !== undefined}>
                        {hint("s", "send the suggestion", () => answer({ kind: "answer", text: props.ask.suggestion ?? "" }))}
                    </Show>
                    <Show when={props.ask.fallback !== undefined}>{hint("f", "accept the fallback", () => answer({ kind: "fallback" }))}</Show>
                    {hint("c", "ask the chat", () => props.onAskChat())}
                </box>
            </Show>
        </PromptFrame>
    );
}
