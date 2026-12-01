import { Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";

import { theme } from "../theme.ts";
import { GLYPHS, space } from "../../lib/design_system.ts";
import { Fg } from "./emphasis.tsx";

/** One message between the chat agent and an agent instance, as one quiet line. `out` goes to the instance, and `in` comes from it. */
export type AgentLineView = {
    readonly way: "out" | "in";
    readonly text: string;
    /** What the instance does with the message: it works on it, it reported, or the call ended in a different way. */
    readonly state?: string;
    /** The latest progress note of the instance, or what it does now, while it works. */
    readonly activity?: string;
    /** The body of a message from a run agent: the fallback of its ask, or its report. */
    readonly note?: string;
};

/** One quiet line of a message between the chat agent and an agent instance, with the latest note of a working instance under it. */
export function AgentLine(props: { view: AgentLineView }): JSX.Element {
    return (
        <box flexDirection="column" paddingBottom={space.sm}>
            <text fg={theme().fgMuted}>
                <Fg role="accent">{props.view.way === "out" ? GLYPHS.arrowRight : GLYPHS.arrowLeft}</Fg>
                {` ${props.view.text}`}
                <Show when={props.view.state}>{(state: Accessor<string>) => ` ${GLYPHS.middot} ${state()}`}</Show>
            </text>
            <Show when={props.view.activity ?? props.view.note}>
                {(line: Accessor<string>) => (
                    <box paddingLeft={space.md}>
                        <text fg={theme().fgSubtle}>{line()}</text>
                    </box>
                )}
            </Show>
        </box>
    );
}
