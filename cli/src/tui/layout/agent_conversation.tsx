import { For, Match, Switch } from "solid-js";
import type { JSX } from "solid-js";

import { theme } from "../theme.ts";
import { GLYPHS, space } from "../../lib/design_system.ts";
import { AgentLine } from "../components/agent_line.tsx";
import { Bold, Fg } from "../components/emphasis.tsx";
import { ScrollPane } from "../components/scroll_pane.tsx";
import { ToolBlock } from "../components/tool_block.tsx";
import { AGENT_STATE_WORD } from "../hooks/agents.ts";
import type { AgentViewEntry } from "../hooks/agent_view.ts";
import type { AgentInstance } from "../../api/conversation.ts";

/** Props for {@link AgentConversation}. */
export type AgentConversationProps = {
    agent: AgentInstance;
    entries: readonly AgentViewEntry[];
    /** The label of the key that returns the main view to the chat. */
    closeKeyLabel: string;
};

/** The text of a message that the instance got: its title, then its text. */
function messageText(message: Extract<AgentViewEntry, { kind: "message" }>): string {
    return message.detail === undefined ? message.title : `${message.title}: ${message.detail}`;
}

/** The line of a turn of the instance: it runs, or it ended with its outcome. */
function turnLabel(state: Extract<AgentViewEntry, { kind: "turn" }>["state"]): string {
    return state === "running" ? "turn started" : `turn ended ${GLYPHS.middot} ${state}`;
}

/**
 * The read-only conversation of one agent instance in the main view: a header with the handle, the state, and the
 * generation, then the messages that the instance got, its turns, and the calls of its turns. It has no input, because
 * only the chat agent sends to an instance.
 */
export function AgentConversation(props: AgentConversationProps): JSX.Element {
    return (
        <box flexDirection="column" flexGrow={1} minHeight={0}>
            <box width="100%" flexShrink={0} paddingLeft={1} paddingRight={1} paddingTop={1}>
                <text fg={theme().fgMuted}>
                    <Bold>
                        <Fg role="fg">{props.agent.handle}</Fg>
                    </Bold>
                    {` ${GLYPHS.middot} ${AGENT_STATE_WORD[props.agent.state]} ${GLYPHS.middot} gen ${props.agent.generation} ${GLYPHS.middot} read-only ${GLYPHS.middot} ${props.closeKeyLabel} returns to the chat`}
                </text>
            </box>
            <ScrollPane focusOnMount={false} flexGrow={1} minHeight={0} stickyScroll stickyStart="bottom" paddingLeft={1} paddingRight={1} paddingTop={1}>
                <For each={props.entries}>
                    {(entry) => (
                        <Switch>
                            <Match when={entry.kind === "message" ? entry : undefined}>
                                {(message) => <AgentLine view={{ way: "in", text: messageText(message()) }} />}
                            </Match>
                            <Match when={entry.kind === "turn" ? entry : undefined}>
                                {(turn) => (
                                    <box paddingBottom={space.sm}>
                                        <text fg={theme().fgMuted}>{turnLabel(turn().state)}</text>
                                    </box>
                                )}
                            </Match>
                            <Match when={entry.kind === "call" ? entry : undefined}>
                                {(call) => (
                                    <ToolBlock name={call().name} detail={call().detail} status={call().status} durationMs={call().durationMs} inlineStatus />
                                )}
                            </Match>
                        </Switch>
                    )}
                </For>
            </ScrollPane>
        </box>
    );
}
