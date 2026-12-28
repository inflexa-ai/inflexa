import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import { unwrap } from "solid-js/store";
import type { AnalogyReportPart, ChatMessage, FileReferencePart, SubAgentActivityEntry, TokenUsageRollup } from "@inflexa-ai/harness/contracts/index.js";
import { repeatedPlanIndexes, supersededFileReferences } from "@inflexa-ai/harness/contracts/index.js";
import type { ToolCallOutcome } from "@inflexa-ai/harness/contracts/chat-events.js";

import { syntaxStyle, theme } from "../theme.ts";
import { space, GLYPHS, MARKERS, type ThemeColors } from "../../lib/design_system.ts";
import { formatTokenFigureLabelled } from "../../lib/usage_format.ts";
import { ThinkingBlock } from "../components/thinking_block.tsx";
import type { NestedCallView, ToolBlockProps } from "../components/tool_block.tsx";
import { ToolStatusBlock, type ToolCallSummary } from "../components/tool_status_block.tsx";
import { DiffBlock } from "../components/diff_block.tsx";
import { PlanCardBlock } from "../components/plan_card_block.tsx";
import { RunCardBlock, type RunCardState } from "../components/run_card_block.tsx";
import { PresentationBlock } from "../components/presentation_block.tsx";
import { OpenableCardBlock, type OpenableRowView } from "../components/openable_card_block.tsx";
import { ReportSessionBlock } from "../components/report_session_block.tsx";
import { ReportRenderedBlock } from "../components/report_rendered_block.tsx";
import { AnalogyReportBlock, type AnalogyReportView } from "../components/analogy_report_block.tsx";
import { Bold, Fg, Italic } from "../components/emphasis.tsx";
import { useWorkspace } from "../contexts/workspace.ts";
import { reportChildren } from "../hooks/report_children.ts";
import { agentTargetOf, isRunAgentHandle, reporterOf } from "../hooks/agents.ts";
import { AgentLine, type AgentLineView } from "../components/agent_line.tsx";
import { isKnownPart, readFileReference, readPlanCard, readPresentation, type FileReferenceReadout } from "../../modules/harness/chat_printer.ts";
import type { ResolvedArtifact } from "../../api/artifacts.ts";
import { resolveArtifacts } from "../../client/artifacts.ts";
import { openArtifact, openArtifactFolder } from "../hooks/artifacts.ts";
import { formatScopedReference } from "../hooks/detail_pane.ts";
import { activeRunProgress, runsSnapshot, RUN_STATUS_TERMINAL } from "../hooks/sidebar_live.ts";
import type { ThreadSummary } from "../../api/conversation.ts";
import type { LiveAskPart, LiveToolCallPart, MessageDelivery, OpenableEntry, Part, PlanCardStepView } from "../../types/session.ts";

/**
 * Resolve a run card's settled state from the sidebar's ledger snapshots, by the `runId` the card
 * already carries — no new persisted field, and nothing the card has to have been told at launch.
 *
 * Returns `undefined` when the run simply is not in what has been read. That is the common case for
 * scroll-back: the runs snapshot holds only the newest few rows, so an older card's run was never
 * fetched. Not-fetched is not the same as not-found, and rendering "unavailable" for it would put a
 * false negative on every historical card. `unavailable` is reserved for a positive finding — the
 * read itself failed — so the card says so only when there is something to say.
 */
export function resolveRunCardState(runId: string): RunCardState | undefined {
    // A run that is currently active resolves to NO state: the card renders its launch record and
    // nothing else, because live progress belongs to the rail and the run-activity panel. This has to
    // be answered before the ladder below rather than folded into it — the two run reads can leave
    // `runsSnapshot` at `unavailable` while the active-run map still holds this run, and reporting a
    // run known to be live as unresolvable is the one falsehood this function exists to avoid.
    if (activeRunProgress().has(runId)) return undefined;

    const snap = runsSnapshot();
    if (snap.kind === "unavailable") return { kind: "unavailable" };
    if (snap.kind !== "loaded") return undefined;

    const row = snap.runs.find((r) => r.runId === runId);
    if (!row || !RUN_STATUS_TERMINAL[row.status]) return undefined;

    const start = Date.parse(row.startedAt);
    const end = row.completedAt === null ? NaN : Date.parse(row.completedAt);
    // Counts are deliberately absent: a terminal run has left `activeRunProgress`, taking its step
    // counts with it, and a reloaded transcript never had them. The block omits the segment rather
    // than printing a fabricated `0/0`.
    return {
        kind: "settled",
        status: row.status,
        durationMs: Number.isNaN(start) || Number.isNaN(end) ? null : end - start,
        error: row.error,
    };
}

/** Resolve the newest known run id for a plan from the live runs snapshot so launched cards show Open run. */
export function resolvePlanLaunchedRunId(planId: string): string | undefined {
    const snap = runsSnapshot();
    if (snap.kind !== "loaded") return undefined;
    const row = snap.runs.find((r) => r.planId === planId);
    return row?.runId;
}

/** The header suffix of each delivery state of a message. */
const DELIVERY_LABEL: Record<MessageDelivery, string> = {
    sending: "sending",
    queued: "queued",
    taken: "taken",
    not_delivered: "not delivered",
};

/** Props for {@link MessageBlock}. */
export type MessageBlockProps = {
    /** 1-based position of this turn in the rendered conversation, shown beside the role label. */
    index: number;
    /**
     * Who authored the turn — selects the gutter marker and its color. `system` is not a turn: it is a
     * record that the host appended to the thread, or the divider of a compaction.
     */
    role: ChatMessage["role"];
    /**
     * Assistant-only turn duration in ms, shown beside the number. Two sources feed one prop — the live
     * turn stamps it at settlement, and a transcript reload reads back what the turn append stored — thus
     * a reopened conversation shows the time that the live header showed. Omitted on a user turn, before
     * the turn finishes, and on a row that predates the durable field. A measured zero still renders,
     * because a turn that settled inside one millisecond took a time that somebody measured.
     */
    durationMs?: number;
    /**
     * Assistant-only: what the whole turn consumed, rendered beside the duration as an input figure and
     * an output figure. Omitted whenever the run reported nothing — the meta line then shows the
     * duration alone, with no zero and no placeholder, because "no provider reported anything" and
     * "nothing was spent" are different facts and only the second one is a number.
     */
    turnUsage?: TokenUsageRollup;
    /**
     * Assistant-only: the turn was interrupted after it had streamed output, so the header carries a muted
     * "interrupted" marker. Two sources feed one flag — the live abort path sets it directly, and a
     * transcript reload re-derives it from the persisted message's `interrupted` marker, so a restarted app
     * renders the same marker the live view showed. Never set on a user turn; a no-output abort has no
     * assistant message to carry it (that empty shell is dropped rather than marked).
     */
    interrupted?: boolean;
    /** The number of the turn with the id, when the transcript shows it. A background call names the turn that took its end. */
    turnNumberOf?: (turnId: string) => number | undefined;
    /** Assistant-only: what started the turn when a person did not, as a muted suffix of the header. */
    origin?: "notification";
    /** User-only: where a message of this client is on its way to a turn, as a muted suffix of the header. */
    delivery?: MessageDelivery;
    /**
     * User-only: the keys that act on a queued message, as labels of the bindings: the send now, when the message waited
     * long enough, and the withdraw. Absent: the suffix names no key.
     */
    queuedKeys?: { readonly sendNow?: string; readonly withdraw?: string };
    /** System-only: the inbox item that the message shows. An item between the chat agent and an agent instance renders as one quiet line. */
    notification?: ChatMessage["notification"];
    /** The turn's parts: the harness parts, plus the mock thinking/file-edit kinds of the gallery. */
    parts: Part[];
    /** The key of the text part currently streaming, or null — read reactively. */
    streamPartId: Accessor<string | null>;
    /** The live streaming text for the streaming part — read reactively. */
    streamText: Accessor<string>;
    /** Open a plan card directly in the common detail pane. */
    onOpenPlan?: (planId: string, fallback: { readonly title: string; readonly steps: PlanCardStepView[] }) => void;
    /** Approve and launch a plan directly from its card. */
    onRunPlan?: (planId: string) => void;
    /** Open a run directly in the common detail pane. */
    onOpenRun?: (runId: string, title?: string) => void;
    /** Insert a `@` reference from a card into the chat composer. */
    onReference?: (ref: string) => void;
};

/**
 * The lifecycle that a tool block shows for the outcome of a call.
 *
 * The harness records a call's whole terminal state in one field, so this is a total mapping with
 * nothing left to infer — which is the point: two hosts reading the same projection cannot disagree
 * about what a call did, and the `never` branch makes a state added later a build failure here
 * rather than a silent mis-render.
 *
 * `backgrounded` — a message moved the call out of its turn — shows the state of the background call.
 *
 * An absent outcome is a live call still in flight. `incomplete` — a reloaded call that the turn cut
 * off — maps to the same `running`, which is what actually happened. It does not read as live because
 * the message carries the interruption badge; the marker and that badge together say "in flight when
 * the turn was cut off", so a renderer must not show one without the other.
 */
function toolStatus(outcome: ToolCallOutcome | undefined): ToolBlockProps["status"] {
    switch (outcome) {
        case "ok":
        case "error":
        case "denied":
            return outcome;
        case "backgrounded":
            return "background";
        case "incomplete":
            return "interrupted";
        case undefined:
            return "running";
        default: {
            const unhandled: never = outcome;
            throw new Error(`unhandled tool call outcome: ${String(unhandled)}`);
        }
    }
}

/** The nested calls under one root tool call, as {@link ToolBlock} draws them. */
type NestedCalls = { readonly nested: NestedCallView[]; readonly dropped: number };

function nestedCallOf(entry: SubAgentActivityEntry): NestedCallView {
    const durationMs = entry.endedAt === undefined ? undefined : Date.parse(entry.endedAt) - Date.parse(entry.startedAt);
    return {
        tool: entry.tool,
        label: entry.label,
        status: toolStatus(entry.outcome),
        durationMs: durationMs === undefined || Number.isNaN(durationMs) ? undefined : durationMs,
    };
}

/** Map an analogy report part to the view of its block. The sources of a solution are its papers, then its repositories. */
function analogyReportViewOf(part: AnalogyReportPart): AnalogyReportView {
    const report = part.report;
    if ("error" in report) return { kind: "failed", message: report.error.message };
    return {
        kind: "report",
        problem: report.problemSummary,
        analogies: report.analogies.map((analogy) => ({
            domain: analogy.targetDomain,
            title: analogy.analogyTitle,
            coverage: analogy.coverage,
            mappings: analogy.objectMappings.map((mapping) => ({
                source: mapping.source,
                target: mapping.target,
            })),
            solutions: analogy.solutions.map((solution) => ({
                title: solution.title,
                relevance: solution.relevance,
                sources: [...solution.sources.map((source) => source.url), ...solution.githubRepos.map((repo) => repo.url)],
            })),
        })),
    };
}

/**
 * The nested calls of each root tool call of a turn, by the id of that call. The harness gives them as one
 * `data-subagent-activity` part for each root call, and the tool block of that call draws them.
 */
export function nestedCallsByCall(parts: readonly Part[]): ReadonlyMap<string, NestedCalls> {
    const byCall = new Map<string, NestedCalls>();
    for (const part of parts) {
        if (!isKnownPart(part) || part.type !== "data-subagent-activity") continue;
        byCall.set(part.toolCallId, {
            nested: part.entries.map(nestedCallOf),
            dropped: part.dropped,
        });
    }
    return byCall;
}

/** Whether two file cards show the same files, thus an earlier card keeps its resolved rows when a later part lands. */
function sameFiles(a: FileReferencePart | null, b: FileReferencePart | null): boolean {
    if (a === b) return true;
    if (a === null || b === null || a.files.length !== b.files.length) return false;
    return a.files.every((file, i) => file.path === b.files[i]?.path);
}

/** The one-line tagged mention of a part that has no renderer here — observed, never swallowed. */
function mention(type: string): string {
    return `[part:${type}]`;
}

/** A text body of a turn, through the `<markdown>` renderable. An empty body renders nothing. */
function MarkdownBody(props: { content: string; paddingLeft: number }): JSX.Element {
    return (
        <Show when={props.content}>
            {/* Mirror opencode's markdown config exactly. `streaming` is pinned true, NOT
                isStreaming(): in @opentui/core 0.4.0 `<markdown streaming={false}>` renders
                nothing (verified headlessly), so a finalized/reloaded part would vanish the
                instant the stream ends. `internalBlockMode="top-level"` is the streaming
                block mode — without it, incrementally-grown content left inline syntax
                (`**bold**`) rendered as raw literal `**`. */}
            <markdown
                content={props.content}
                fg={theme().fg}
                syntaxStyle={syntaxStyle()}
                streaming={true}
                internalBlockMode="top-level"
                paddingLeft={props.paddingLeft}
            />
        </Show>
    );
}

/** What an instance did with the call that started its turn, by the state of the background call. */
const AGENT_CALL_STATE: Readonly<Record<NonNullable<LiveToolCallPart["backgroundState"]>, string>> = {
    running: "works",
    done: "reported",
    failed: "failed",
    canceled: "stopped",
    interrupted: "interrupted",
};

/**
 * The line of a call of the chat agent that sends to an agent instance, or `undefined` for each other call. A call
 * that ended at once answered a question of the instance. Each other call started a turn of the instance in the
 * background. A refused or a failed call keeps its tool block, because its error is the information.
 */
export function agentCallLine(part: LiveToolCallPart): AgentLineView | undefined {
    const target = agentTargetOf(part);
    if (target === undefined || part.outcome === "error" || part.outcome === "denied") return undefined;
    if (part.outcome === "ok")
        return {
            way: "out",
            text: target.start ? `started the ${target.name} agent` : `messaged the ${target.name}`,
        };
    const state = AGENT_CALL_STATE[part.backgroundState ?? "running"];
    return {
        way: "out",
        text: target.start ? `started the ${target.name} agent` : `asked the ${target.name}`,
        state,
        activity: state === "works" ? part.activity : undefined,
    };
}

/**
 * The line of a notification from an agent instance: `null` for a note that the line of its call shows already, and
 * `undefined` for each other notification. The text of a notification is the title of its item, then its detail. The
 * title starts with the handle of the sender. The detail of the ask of a run agent has a second line: the fallback, and
 * the time when it applies.
 */
export function agentNotificationLine(notification: ChatMessage["notification"], text: string): AgentLineView | null | undefined {
    if (notification === undefined) return undefined;
    const [title = "", detail = "", ...rest] = text.split("\n");
    const note = rest.join(" ").trim() || undefined;
    switch (notification.kind) {
        case "agent.ask":
            return { way: "in", text: detail === "" ? `the ${title}` : `the ${title}: ${detail}`, note };
        // The call that started a planner shows its progress. A run agent has no such call.
        case "agent.progress": {
            const sender = title.split(" ", 1)[0] ?? "";
            return isRunAgentHandle(sender) ? { way: "in", text: `the ${sender}: ${detail}` } : null;
        }
        // The report of a run agent ends its run, and no call of this thread shows it.
        case "agent.report":
            return { way: "in", text: `the ${title}`, note: [detail, ...rest].join(" ").trim() || undefined };
        case "call.done": {
            // The result of a call that ran a turn of an agent starts with the header of its report.
            const reporter = reporterOf(text);
            return reporter === undefined ? undefined : { way: "in", text: `the ${reporter} reported` };
        }
        default:
            return undefined;
    }
}

/**
 * One chat turn: a role-colored gutter marker (`>` you / `<` assistant) and label, then each part
 * rendered as its own gutter-marked block under it. This is the bridge from the harness parts to the
 * domain-agnostic block widgets in `components/`: it switches on the part discriminant and maps a card
 * to its view through the shared reader that the REPL printer also uses, thus a live card and its reload
 * render alike. The `never`-typed default makes a new part kind without a renderer a compile error.
 * The streaming text part renders from the live stream accessors and flips to the stored text once
 * the part completes.
 */
/** One grouped item rendered inside a turn: either a single non-tool part or a consecutive run of non-agent tool calls. */
export type TurnRenderItem =
    { readonly kind: "part"; readonly part: Part; readonly index: number } | { readonly kind: "tools"; readonly calls: readonly LiveToolCallPart[] };

function isSilentSideChannelPart(part: Part): boolean {
    if (!isKnownPart(part)) return false;
    return (
        part.type === "data-subagent-activity" ||
        part.type === "data-tool-progress" ||
        part.type === "data-model-retry" ||
        part.type === "data-pause" ||
        part.type === "data-compaction"
    );
}

/** Group all non-agent tool calls across one turn into a single compact status block at the first call site. */
export function groupTurnParts(parts: readonly Part[]): TurnRenderItem[] {
    const allTools: LiveToolCallPart[] = [];
    const items: TurnRenderItem[] = [];
    let toolSlotInserted = false;
    for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        if (part === undefined) continue;
        if (isSilentSideChannelPart(part)) continue;
        if (!isKnownPart(part) && part.type === "tool-call" && agentCallLine(part) === undefined) {
            allTools.push(part);
            if (!toolSlotInserted) {
                items.push({ kind: "tools", calls: allTools });
                toolSlotInserted = true;
            }
            continue;
        }
        items.push({ kind: "part", part, index });
    }
    return items;
}

/**
 * Format a safe, analysis-scoped `@` composer reference for an openable entry.
 * Uses only existing analysis-relative or cross-analysis (`/<analysisId>/...`) paths — never
 * absolute host paths, unwritten materialized presentation paths, or display titles.
 */
export function referenceTokenOfEntry(entry: OpenableEntry): string {
    switch (entry.target.kind) {
        case "workspace-file":
            return formatScopedReference("file", entry.target.path);
        case "echart":
            return entry.target.dataPath !== undefined && entry.target.dataPath !== "" ? formatScopedReference("file", entry.target.dataPath) : "";
        case "svg":
        case "unavailable":
            return "";
        default: {
            const _exhaustive: never = entry.target;
            throw new Error(`unhandled openable target: ${JSON.stringify(_exhaustive)}`);
        }
    }
}

export function MessageBlock(props: MessageBlockProps): JSX.Element {
    // `· #N`, plus `· <dur>` and `· <in> in · <out> out` for a completed assistant turn, through the
    // shared Date.formatDuration and token-figure vocabularies. User turns carry no figure — the cost
    // was not incurred by the party that sent the message — and a not-yet-finished turn has none.
    const meta = (): string => {
        const assistant = props.role === "assistant";
        const dur = assistant && props.durationMs !== undefined ? ` ${GLYPHS.middot} ${Date.formatDuration(props.durationMs)}` : "";
        // The LONG form, unlike the rail's run and step rows. This header runs the full width of the
        // stream and carries three or four facts at most, so it has the cells to spend; and it is the
        // one place a figure appears on EVERY turn, which makes it the place a reader learns to read
        // the notation — words teach it, arrows assume it has already been taught.
        //
        // The headline pair only. The rollup's other three quantities are breakdowns, and a breakdown
        // is honest only where there is room to label what it is a breakdown OF — which a one-line
        // header does not have. The formatter yields "" when the provider reported neither.
        const usage = assistant && props.turnUsage !== undefined ? formatTokenFigureLabelled(props.turnUsage) : "";
        // Guarded so an unreported turn appends nothing at all — not a separator with empty figures
        // after it, which would read as a measurement that failed to print.
        const spend = usage === "" ? "" : ` ${GLYPHS.middot} ${usage}`;
        return `  ${GLYPHS.middot} #${props.index}${dur}${spend}`;
    };
    // Body indent, kept gutter-aligned across roles. An assistant body pads by space.md (2). A user
    // body rides a left border rule (the quoted-content idiom), whose glyph eats one gutter cell — so it
    // pads by space.sm (1) instead: border(1) + padding(1) === space.md, landing user and assistant
    // body text in the SAME column. This sum is the invariant: change one term and the other must move
    // to match, or the two roles misalign under their headers.
    const bodyPadLeft = (): number => (props.role === "user" ? space.sm : space.md);
    // The keys of a queued message follow its state: `ctrl+enter sends now · ↑ withdraws`.
    const queuedHint = (delivery: MessageDelivery): string => {
        const keys = props.queuedKeys;
        if (delivery !== "queued" || keys === undefined) return "";
        const sendNow = keys.sendNow === undefined ? "" : ` ${GLYPHS.middot} ${keys.sendNow} sends now`;
        const withdraw = keys.withdraw === undefined ? "" : ` ${GLYPHS.middot} ${keys.withdraw} withdraws`;
        return `${sendNow}${withdraw}`;
    };
    // Compaction runs quietly behind the scenes — hide compaction-only system messages completely.
    const compactionOnly = (): boolean => props.role === "system" && props.parts.length > 0 && props.parts.every((part) => part.type === "data-compaction");
    // A part object never changes in place: cache wrapper objects by part reference so `<For>` never
    // remounts unchanged cards (which would re-trigger artifact resolution) when later stream parts arrive.
    const nestedByCall = createMemo((): ReadonlyMap<string, NestedCalls> => nestedCallsByCall(props.parts));
    // A card that repeats an earlier card of the turn shows less, or nothing. See the harness rule of each one.
    const repeatedPlans = createMemo(() => repeatedPlanIndexes(props.parts));
    const supersededFiles = createMemo(() => supersededFileReferences(props.parts));
    const toolSentinel = { kind: "tools" as const };
    const groupedParts = createMemo((): readonly TurnRenderItem[] => groupTurnParts(props.parts));
    // Cache wrappers by `(index, part)` so `<For>` never remounts unchanged cards when later parts append,
    // while still keeping distinct wrappers if the same part object appears at two different positions.
    const partWrappers = new Map<number, { readonly kind: "part"; readonly part: Part; readonly index: number }>();
    const turnToolCalls = createMemo((): readonly LiveToolCallPart[] => {
        for (const item of groupedParts()) {
            if (item.kind === "tools") return item.calls;
        }
        return [];
    });
    const renderItems = createMemo((): readonly ({ readonly kind: "tools" } | { readonly kind: "part"; readonly part: Part; readonly index: number })[] => {
        const liveIndexes = new Set<number>();
        const out = groupedParts().map((item) => {
            if (item.kind === "tools") return toolSentinel;
            liveIndexes.add(item.index);
            const cached = partWrappers.get(item.index);
            if (cached !== undefined && cached.part === item.part) return cached;
            const fresh = { kind: "part" as const, part: item.part, index: item.index };
            partWrappers.set(item.index, fresh);
            return fresh;
        });
        for (const key of partWrappers.keys()) {
            if (!liveIndexes.has(key)) partWrappers.delete(key);
        }
        return out;
    });
    const toolSummaryOf = (part: LiveToolCallPart): ToolCallSummary => ({
        toolCallId: part.toolCallId,
        name: part.toolName,
        detail: part.detail,
        status: toolStatus(part.outcome),
        background:
            part.outcome === "backgrounded"
                ? {
                      state: part.backgroundState ?? "running",
                      endedTurn: part.backgroundEndedInTurnId === undefined ? undefined : props.turnNumberOf?.(part.backgroundEndedInTurnId),
                  }
                : undefined,
        durationMs: part.durationMs,
        activity: part.activity,
        nested: nestedByCall().get(part.toolCallId)?.nested,
        nestedDropped: nestedByCall().get(part.toolCallId)?.dropped,
    });
    const parts = (): JSX.Element => (
        <For each={renderItems()}>
            {(item): JSX.Element => {
                if (item.kind === "tools") {
                    return <ToolStatusBlock calls={turnToolCalls().map(toolSummaryOf)} />;
                }
                const part = item.part;
                const index = (): number => item.index;
                // The parts the part registry does not hold — the core text and tool-call parts, the mock
                // parts, and a newer emitter's `data-*` record. The registry guard runs BEFORE the
                // discriminant switch, because every known part is also assignable to the passthrough record
                // and only the guard narrows past it. Each part here renders by its local shape; an unknown
                // record renders the mention.
                if (!isKnownPart(part)) {
                    switch (part.type) {
                        case "text": {
                            // The content switches source: the live `streamText` while the part streams, and
                            // the stored `part.text` once it is flushed.
                            const isStreaming = (): boolean => props.streamPartId() === part.key;
                            return <MarkdownBody content={isStreaming() ? props.streamText() : part.text} paddingLeft={bodyPadLeft()} />;
                        }
                        case "thinking":
                            return <ThinkingBlock text={part.text} durationMs={part.durationMs} />;
                        case "tool-call": {
                            const agentLine = agentCallLine(part);
                            if (agentLine !== undefined) return <AgentLine view={agentLine} />;
                            return <ToolStatusBlock calls={[toolSummaryOf(part)]} />;
                        }
                        case "file-edit":
                            return <DiffBlock path={part.path} diff={part.diff} added={part.added} removed={part.removed} />;
                        default:
                            return <MarkdownBody content={mention(part.type)} paddingLeft={bodyPadLeft()} />;
                    }
                }
                switch (part.type) {
                    case "data-plan": {
                        const plan = readPlanCard(part);
                        return (
                            <Show when={!repeatedPlans().has(index())}>
                                <PlanCardBlock
                                    planId={plan.planId}
                                    title={plan.title}
                                    steps={plan.steps}
                                    runId={resolvePlanLaunchedRunId(plan.planId)}
                                    onView={
                                        props.onOpenPlan === undefined ? undefined : (id) => props.onOpenPlan?.(id, { title: plan.title, steps: plan.steps })
                                    }
                                    onRun={props.onRunPlan}
                                    onOpenRun={props.onOpenRun}
                                    onReference={
                                        props.onReference === undefined ? undefined : () => props.onReference?.(formatScopedReference("plan", plan.planId))
                                    }
                                />
                            </Show>
                        );
                    }
                    case "data-run-card":
                        return (
                            <RunCardBlock
                                runId={part.runId}
                                title={part.title}
                                stepCount={part.stepCount}
                                state={resolveRunCardState(part.runId)}
                                onOpen={props.onOpenRun === undefined ? undefined : (id) => props.onOpenRun?.(id, part.title)}
                                onReference={props.onReference === undefined ? undefined : () => props.onReference?.(formatScopedReference("run", part.runId))}
                            />
                        );
                    case "data-plan-approval":
                        return <MarkdownBody content={`Approved ${part.planId}.`} paddingLeft={bodyPadLeft()} />;
                    case "data-presentation": {
                        // The reader deep-copies the chart spec, and a store proxy cannot be cloned, thus
                        // the reader gets the plain part that the proxy wraps.
                        const view = readPresentation(unwrap(part));
                        return view.shape === "inline" ? (
                            <PresentationBlock title={view.title} body={view.body} />
                        ) : (
                            <OpenableCard title={view.title} entries={[view.entry]} onReference={props.onReference} />
                        );
                    }
                    case "data-analogy-report":
                        return <AnalogyReportBlock view={analogyReportViewOf(part)} />;
                    case "data-file-reference": {
                        // A later card of the turn can take a file after this card mounts, thus the kept files stay reactive.
                        const kept = createMemo(
                            (): FileReferencePart | null => {
                                const superseded = supersededFiles().get(index());
                                return superseded === undefined ? part : superseded;
                            },
                            undefined,
                            { equals: sameFiles },
                        );
                        const view = createMemo((): FileReferenceReadout | null => {
                            const card = kept();
                            return card === null ? null : readFileReference(card);
                        });
                        return (
                            <Show when={view()}>
                                {(v): JSX.Element => (
                                    <OpenableCard title={v().title} entries={v().entries} folderPath={v().folderPath} onReference={props.onReference} />
                                )}
                            </Show>
                        );
                    }
                    case "data-ask":
                        return <AskCard part={part} />;
                    case "data-child-session-started":
                        return part.threadType === "report" ? (
                            <ReportSessionEntry threadId={part.threadId} />
                        ) : (
                            <MarkdownBody content={mention(part.type)} paddingLeft={bodyPadLeft()} />
                        );
                    case "data-compaction":
                        return null;
                    // The docked pause prompt is the surface of a pause, and the latest part of a wait that
                    // ended reads `running`, which has nothing to show. Thus the transcript shows no pause.
                    case "data-pause":
                        return null;
                    // The tool block of the root call draws these. See `nestedCallsByCall`.
                    case "data-subagent-activity":
                        return null;
                    case "data-report-rendered":
                        return <ReportRenderedEntry title={part.title} renderedAt={part.renderedAt} />;
                    // The parts that the conversation has no first-class renderer for: the sidebar parts of a run.
                    case "data-run-started":
                    case "data-dag-state":
                    case "data-step-activity":
                    case "data-activity-entry":
                    case "data-step-file-tree":
                    case "data-step-output":
                    case "data-step-summary":
                    case "data-step-usage":
                    case "data-step-blocked":
                    case "data-run-synthesis":
                    case "data-synthesis-progress":
                    case "data-run-completed":
                    case "data-run-failed":
                        return <MarkdownBody content={mention(part.type)} paddingLeft={bodyPadLeft()} />;
                    case "data-model-retry":
                        // The header shows a retry of a model request, and the part never lands in a message.
                        return null;
                    case "data-file-region":
                        // The part tells an open viewer of the file about the region. The terminal has none, and the tool block shows the call.
                        return null;
                    case "data-tool-progress":
                        // The block of the call shows the progress, and the part never lands in a message.
                        return null;
                    // The banner of a filtered turn shows a stop.
                    case "data-model-refusal":
                        return part.outcome === "fallback" ? (
                            <MarkdownBody content={`_Answered by ${part.model}, because the requested model declined._`} paddingLeft={bodyPadLeft()} />
                        ) : null;
                    default: {
                        // Exhaustive: a new part kind without a case fails the build here. The registry guard
                        // above already routed every type this build does not know to its own rendering, thus
                        // this arm is unreachable at run time and only the `never` assignment does work.
                        const unknownPart: never = part;
                        return <MarkdownBody content={mention(String(unknownPart))} paddingLeft={bodyPadLeft()} />;
                    }
                }
            }}
        </For>
    );
    const agentNotice = (): AgentLineView | null | undefined => {
        const first = props.parts[0];
        return props.role === "system" && first?.type === "text" ? agentNotificationLine(props.notification, first.text) : undefined;
    };
    return (
        <Show when={!compactionOnly()}>
            <Show
                when={agentNotice() === undefined}
                fallback={<Show when={agentNotice()}>{(view: Accessor<AgentLineView>) => <AgentLine view={view()} />}</Show>}
            >
                <box width="100%" flexDirection="column" paddingBottom={space.sm}>
                    <Show
                        when={props.role === "system"}
                        fallback={
                            <>
                                <text fg={theme()[props.role === "user" ? MARKERS.you.role : MARKERS.assistant.role]}>
                                    <Bold>{props.role === "user" ? `${MARKERS.you.glyph} You` : `${MARKERS.assistant.glyph} Inflexa`}</Bold>
                                    <Fg role="fgMuted">{meta()}</Fg>
                                    <Show when={props.interrupted}>
                                        <Fg role="fgMuted">{` ${GLYPHS.middot} interrupted`}</Fg>
                                    </Show>
                                    <Show when={props.origin === "notification"}>
                                        <Fg role="fgMuted">{` ${GLYPHS.middot} started by a notification`}</Fg>
                                    </Show>
                                    <Show when={props.delivery}>
                                        {(delivery: Accessor<MessageDelivery>) => (
                                            <Fg
                                                role={delivery() === "not_delivered" ? "error" : "fgMuted"}
                                            >{` ${GLYPHS.middot} ${DELIVERY_LABEL[delivery()]}${queuedHint(delivery())}`}</Fg>
                                        )}
                                    </Show>
                                </text>
                                <Show when={props.role === "user"} fallback={parts()}>
                                    <box flexDirection="column" border={["left"]} borderColor={theme().user}>
                                        {parts()}
                                    </box>
                                </Show>
                            </>
                        }
                    >
                        <box flexDirection="column" border={["left"]} borderColor={theme().fgSubtle} paddingLeft={space.sm}>
                            {parts()}
                        </box>
                    </Show>
                </box>
            </Show>
        </Show>
    );
}

/**
 * A render of the page of the open report session. A click opens the page through the same flow as the
 * "Open report page" command, which writes the HTML file again. The flow is imported at the click,
 * because the command module reaches this layout through the design gallery.
 */
function ReportRenderedEntry(props: { title?: string; renderedAt: string }): JSX.Element {
    const ws = useWorkspace();
    const open = (): void => {
        void import("../commands.tsx").then((commands) => commands.openReportPage(ws));
    };
    return <ReportRenderedBlock title={props.title} renderedLabel={Date.relativeAge(Date.parse(props.renderedAt))} onOpen={open} />;
}

/**
 * The transcript entry for one report session, anchored by its persisted `data-child-session-started`
 * part (thread type `report`) and joined by thread id against the live report-children listing. The listing is the authority for the
 * session: its title, its activity stamp, and its liveness come from the row, thus a part whose row
 * the listing does not hold — an archived child, or a listing that failed — renders nothing. `Chat`
 * renders the same entry at the transcript tail for a row that no mounted part claims, for example a
 * session spawned before the part became durable.
 *
 * Reads the workspace context for the in-place open, thus a mount outside the provider is a wiring
 * bug — the same rule as each other consumer of {@link useWorkspace}.
 */
export function ReportSessionEntry(props: { threadId: string }): JSX.Element {
    const ws = useWorkspace();
    const row = (): ThreadSummary | undefined => reportChildren().find((child) => child.id === props.threadId);
    // An unscoped chat has no analysis to open a session against, thus the click does nothing.
    const open = (): void => {
        const analysis = ws.analysis;
        if (!analysis) return;
        ws.openSession(props.threadId, ws.workingDir, analysis);
    };
    // The title is pg-owned and seeded from the first message of the session, thus a row can
    // legitimately carry none. Say so rather than render a blank line, as the sidebar SESSION rail does.
    return (
        <Show when={row()}>
            {(child: Accessor<ThreadSummary>): JSX.Element => (
                <ReportSessionBlock title={child().title ?? "untitled"} activityLabel={Date.relativeAge(Date.parse(child().updatedAt))} onOpen={open} />
            )}
        </Show>
    );
}

/**
 * Wire the openable entries of a harness part (a pixel-shaped presentation, or a file reference) to the
 * pure {@link OpenableCardBlock}: resolve each entry's display path and degraded state at render time
 * (open-time resolution — the part stores only the reference), and hand clicks to the shared opener.
 * Co-located with {@link MessageBlock}, its only caller. The server resolves the whole card in one
 * request (`POST {A}/artifacts/resolve`); parts are immutable after receipt, so one resolution for each
 * analysis is correct.
 *
 * The entries resolve against the analysis of the open workspace: the transcript of a session belongs to
 * that analysis, and a swap resets the transcript. Thus a mount outside the workspace provider is a
 * wiring bug, the same rule as {@link ReportSessionEntry}. Until the server answers, and when it cannot,
 * no path shows: a row reads "path could not be resolved", and only an `unavailable` entry is degraded,
 * because that is the one fact the reference itself holds.
 */
function OpenableCard(props: { title?: string; entries: OpenableEntry[]; folderPath?: string; onReference?: (ref: string) => void }): JSX.Element {
    const ws = useWorkspace();
    const analysisId = (): string => ws.analysis?.id ?? "";
    const [resolved, setResolved] = createSignal<readonly (ResolvedArtifact | null | undefined)[] | null>(null);
    createEffect(() => {
        const id = analysisId();
        setResolved(null);
        if (id === "") return;
        // An answer for an analysis that is no longer open must not paint over the rows of the new one.
        let current = true;
        onCleanup(() => {
            current = false;
        });
        const cardEntries = props.entries;
        void resolveArtifacts(id, { entries: cardEntries.map((entry) => entry.target), materialize: false }).match(
            (answer) => {
                if (current) setResolved(answer.entries);
            },
            () => undefined,
        );
    });
    const rows = (): OpenableRowView[] =>
        props.entries.map((entry, i) => {
            const r = resolved()?.[i];
            return {
                name: entry.name,
                caption: entry.caption,
                path: r?.path ?? null,
                degraded: r?.degraded ?? entry.target.kind === "unavailable",
                from: entry.fromAnalysis && (entry.fromAnalysis.name || "another analysis"),
            };
        });
    function openFolder(): void {
        const folderPath = props.folderPath;
        if (folderPath) openArtifactFolder(analysisId(), folderPath);
    }
    return (
        <OpenableCardBlock
            title={props.title}
            rows={rows()}
            folderLabel={props.folderPath ? "Open containing folder" : undefined}
            onOpen={(index) => {
                const entry = props.entries[index];
                if (entry) openArtifact(analysisId(), entry);
            }}
            onReference={
                props.onReference === undefined
                    ? undefined
                    : (index) => {
                          const entry = props.entries[index];
                          if (!entry) return;
                          const token = referenceTokenOfEntry(entry);
                          if (token !== "") props.onReference?.(token);
                      }
            }
            onOpenFolder={props.folderPath ? openFolder : undefined}
        />
    );
}

/**
 * Map an ask card's status to its gutter marker: a caution sign while pending, then a settled outcome
 * glyph in the matching status color (approved → success check, rejected → error cross, and a hollow
 * no-decision dot for a turn that aborted or an ask that expired). The status word carries the exact
 * meaning; the marker gives it an at-a-glance color.
 *
 * Pending is the caution sign rather than the half-circle so the app keeps ONE marker per meaning. The
 * half-circle denotes system-busy everywhere else here — chat thinking, harness booting, a running
 * sidebar entry — but a pending ask is not the system working; it is the system stopped, waiting on the
 * user, which is exactly what caution means. It is also the same glyph the docked approval prompt
 * shows, so one pending ask no longer wears two different markers depending on where you look at it.
 */
function askMarker(status: LiveAskPart["status"]): { glyph: string; role: keyof ThemeColors } {
    switch (status) {
        case "pending":
            return { glyph: GLYPHS.warning, role: "warning" };
        case "resolved":
            return { glyph: GLYPHS.check, role: "success" };
        case "rejected":
            return { glyph: GLYPHS.cross, role: "error" };
        case "aborted":
        case "expired":
            return { glyph: GLYPHS.circleHollow, role: "fgMuted" };
        default: {
            // Exhaustive: a new ask status without a marker fails the build here.
            const _exhaustive: never = status;
            return _exhaustive;
        }
    }
}

/**
 * The ask-card block: a status-colored marker with the approval headline and its status word, the exact
 * command being approved on the line below, and an optional detail line. A reload gives the terminal
 * status that the harness closed the ask with, and never the reject feedback, which is live screen state.
 * Co-located with {@link MessageBlock}, its only caller.
 */
function AskCard(props: { part: LiveAskPart }): JSX.Element {
    const marker = (): { glyph: string; role: keyof ThemeColors } => askMarker(props.part.status);
    const heading = (): string => props.part.title || props.part.command;
    return (
        <box flexDirection="column" paddingBottom={space.sm}>
            <text>
                <Fg role={marker().role}>{`${marker().glyph} `}</Fg>
                <Fg role="fg">{heading()}</Fg>
                <Fg role="fgMuted">{` ${GLYPHS.middot} ${props.part.status}`}</Fg>
            </text>
            <text paddingLeft={space.md}>
                <Fg role="fgMuted">{props.part.command}</Fg>
            </text>
            <Show when={props.part.detail}>
                {(detail: Accessor<string>): JSX.Element => (
                    <text paddingLeft={space.md}>
                        <Fg role="fgSubtle">{detail()}</Fg>
                    </text>
                )}
            </Show>
            {/* The user's own typed reject feedback, echoed onto the card by the answering surface — quoted
            muted so it reads as their words, not the tool's. Only a rejection carries feedback. */}
            <Show when={props.part.status === "rejected" && props.part.feedback}>
                {(feedback: Accessor<string>): JSX.Element => (
                    <text paddingLeft={space.md}>
                        <Fg role="fgMuted">feedback: </Fg>
                        <Fg role="fgSubtle">
                            <Italic>{feedback()}</Italic>
                        </Fg>
                    </text>
                )}
            </Show>
        </box>
    );
}
