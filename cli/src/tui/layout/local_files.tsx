import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { JSX } from "solid-js";

import { linkNoticeOf, type ItemStateView, type ItemView, type SourceView } from "../../api/sources.ts";
import { formatIecBytes } from "../../lib/bytes.ts";
import { GLYPHS } from "../../lib/design_system.ts";
import { displayPath } from "../../lib/project_name.ts";
import { Fg } from "../components/emphasis.tsx";
import { theme } from "../theme.ts";

/** The Local files of a project in the rail: the source, and the first page of its items. */
export type LocalFilesView = {
    source: SourceView | null;
    items: readonly ItemView[];
    /** The count of all the items, also those past the page. */
    total: number;
};

const [localFilesVersion, setLocalFilesVersion] = createSignal(0);

/** A count that each change of the Local files by this client bumps. The rail reads the Local files again at each bump. Read in a tracking scope. */
export const localFilesChanges = localFilesVersion;

/** Tell the rail that the Local files changed, for example after a refresh, an add, or a remove. */
export function pokeLocalFiles(): void {
    setLocalFilesVersion((n) => n + 1);
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function sourceLine(source: SourceView): string {
    const state = source.state;
    if (state.kind === "staging")
        return state.total === null ? `staging ${state.done} files${GLYPHS.ellipsis}` : `staging ${state.done} of ${state.total} files${GLYPHS.ellipsis}`;
    return `${plural(source.stagedFiles, "file")} ${GLYPHS.middot} ${formatIecBytes(source.stagedBytes)}`;
}

function stateText(state: ItemStateView): string {
    switch (state.kind) {
        case "new":
            return "new";
        case "ready":
            return plural(state.stagedFiles, "file");
        case "unreachable":
            return state.reason.replaceAll("_", " ");
        case "refused":
            return `refused: ${state.rule.replaceAll("_", " ")}`;
        default: {
            const exhaustive: never = state;
            throw new Error(`unhandled item state: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function ItemRow(props: { item: ItemView }): JSX.Element {
    const name = (): string => `${displayPath(props.item.entry)}${props.item.isDir ? "/" : ""}`;
    return (
        <text fg={theme().fgMuted}>
            <Switch>
                <Match when={props.item.state.kind === "ready"}>
                    <Fg role="success">{GLYPHS.check}</Fg>
                </Match>
                <Match when={props.item.state.kind === "unreachable"}>
                    <Fg role="warning">{GLYPHS.warning}</Fg>
                </Match>
                <Match when={props.item.state.kind === "refused"}>
                    <Fg role="error">{GLYPHS.cross}</Fg>
                </Match>
                <Match when={props.item.state.kind === "new"}>{GLYPHS.middot}</Match>
            </Switch>{" "}
            <Fg role="fg">{name()}</Fg> {stateText(props.item.state)}
        </text>
    );
}

/** The rows of the Local files: the state of the source, its alerts, and one row for each item with its state. */
export function LocalFilesRows(props: { view: LocalFilesView }): JSX.Element {
    return (
        <Show when={props.view.source} keyed fallback={<text fg={theme().fgMuted}>no Local files</text>}>
            {(source: SourceView) => (
                <box flexDirection="column">
                    <text fg={theme().fgMuted}>
                        Local files {GLYPHS.middot} {sourceLine(source)}
                    </text>
                    <Show when={source.sizeAlert}>
                        <text fg={theme().fgMuted}>
                            <Fg role="warning">{GLYPHS.warning}</Fg> more than 500 GB staged
                        </text>
                    </Show>
                    <Show when={source.copyWarning} keyed>
                        {(warning: string) => (
                            <text fg={theme().fgMuted}>
                                <Fg role="warning">{GLYPHS.warning}</Fg> {warning}
                            </text>
                        )}
                    </Show>
                    <Show when={linkNoticeOf(source.lastPassCounts)} keyed>
                        {(notice: string) => (
                            <text fg={theme().fgMuted}>
                                <Fg role="warning">{GLYPHS.warning}</Fg> {notice}
                            </text>
                        )}
                    </Show>
                    <For each={props.view.items}>{(item) => <ItemRow item={item} />}</For>
                    <Show when={props.view.total > props.view.items.length}>
                        <text fg={theme().fgMuted}>
                            {GLYPHS.ellipsis} {plural(props.view.total - props.view.items.length, "more item")}
                        </text>
                    </Show>
                </box>
            )}
        </Show>
    );
}
