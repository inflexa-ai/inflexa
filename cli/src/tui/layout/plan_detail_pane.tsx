import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import type { TemplateDetail } from "../../api/customization.ts";
import type { ApprovePlanBody, PlanApprovalConflict, PlanApprovalResult, PlanView } from "../../api/runs.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { fetchTemplate } from "../../client/customization.ts";
import { approvePlan, fetchPlan } from "../../client/runs.ts";
import { GLYPHS, space } from "../../lib/design_system.ts";
import { readPlanCard } from "../../modules/harness/chat_printer.ts";
import type { PlanCardStepView } from "../../types/session.ts";
import { Bold, Fg } from "../components/emphasis.tsx";
import { planFlaggedCount, planGroundingLine } from "../components/plan_card_block.tsx";
import { groupStepsByLayer, type PlanLayer } from "../components/plan_layers.ts";
import { DetailScrollBody } from "../components/scroll_pane.tsx";
import { formatScopedReference, primaryClickHandlers, type PlanCardFallback } from "../hooks/detail_pane.ts";
import { notify } from "../hooks/notice.ts";
import { KEYS, MODE_BASE, useBindings } from "../keymap.ts";
import { theme, type Notice } from "../theme.ts";

/** Injectable server/UI operations for {@link PlanDetailPane}. Production callers omit `opts`. */
export type PlanDetailOpts = {
    readonly loadPlan: (analysisId: string, planId: string) => ResultAsync<PlanView, ClientError>;
    readonly approvePlan: (analysisId: string, planId: string, body: ApprovePlanBody) => ResultAsync<PlanApprovalResult, ClientError>;
    readonly loadTemplate: (id: string, version?: number) => ResultAsync<TemplateDetail, ClientError>;
    readonly notify: (notice: Notice) => void;
};

/** Default production {@link PlanDetailOpts}. */
export const DEFAULT_PLAN_DETAIL_OPTS: PlanDetailOpts = {
    loadPlan: (analysisId, planId) => fetchPlan(analysisId, planId),
    approvePlan: (analysisId, planId, body) => approvePlan(analysisId, planId, body),
    loadTemplate: (id, version) => fetchTemplate(id, version),
    notify,
};

/** Lifecycle state derived from a loaded {@link PlanView}. */
export type PlanLifecycleState =
    | { readonly kind: "superseded"; readonly supersededBy: string }
    | { readonly kind: "launched"; readonly latestRunId: string; readonly runCount: number }
    | { readonly kind: "proposed" };

/** Derive the user-facing lifecycle state of a stored plan from its server view. */
export function planLifecycleState(view: PlanView): PlanLifecycleState {
    if (view.supersededBy !== null) return { kind: "superseded", supersededBy: view.supersededBy };
    const latest = view.runIds[0];
    if (latest !== undefined) return { kind: "launched", latestRunId: latest, runCount: view.runIds.length };
    return { kind: "proposed" };
}

/** Human-readable explanation for every 409 conflict returned by `POST {A}/plans/:planId/approve`. */
export function describePlanApprovalConflict(conflict: PlanApprovalConflict): string {
    switch (conflict.reason) {
        case "superseded":
            return `Superseded by plan ${conflict.supersededBy}. Open the newer plan to run it.`;
        case "plan_invalid":
            return conflict.errors.length > 0 ? `Plan is invalid: ${conflict.errors.join("; ")}` : "Plan failed validation.";
        case "packages_missing": {
            const parts: string[] = [];
            if (conflict.missing.length > 0) parts.push(`missing: ${conflict.missing.join(", ")}`);
            if (conflict.collisions.length > 0) parts.push(`conflicts: ${conflict.collisions.join(", ")}`);
            if (conflict.unavailable) parts.push(conflict.unavailable);
            return parts.length > 0 ? `Required packages are not ready (${parts.join("; ")}).` : "Required packages are not ready.";
        }
        case "agent_unavailable":
            return `Agent unavailable for: ${conflict.steps.map((s) => `${s.stepId} (${s.agentId})`).join(", ")}.`;
        case "template_not_shared":
            return `Template ${conflict.template} is not shared (owner: ${conflict.owner}).`;
        case "not_authorized":
            return conflict.kind === "credential"
                ? "Model credentials are not authorized — check your provider sign-in."
                : conflict.transient
                  ? "Authorization failed transiently — try again."
                  : "Not authorized to run this plan.";
        case "suspended":
            return "Runs are currently suspended on this server.";
        default: {
            const _exhaustive: never = conflict;
            throw new Error(`unhandled plan approval conflict: ${JSON.stringify(_exhaustive)}`);
        }
    }
}

const PlanApprovalConflictSchema: z.ZodType<PlanApprovalConflict> = z.union([
    z.object({ reason: z.literal("superseded"), supersededBy: z.string() }),
    z.object({ reason: z.literal("plan_invalid"), errors: z.array(z.string()) }),
    z.object({
        reason: z.literal("packages_missing"),
        missing: z.array(z.string()),
        collisions: z.array(z.string()),
        unavailable: z.string().optional(),
    }),
    z.object({ reason: z.literal("agent_unavailable"), steps: z.array(z.object({ stepId: z.string(), agentId: z.string() })) }),
    z.object({ reason: z.literal("template_not_shared"), template: z.string(), owner: z.string() }),
    z.object({ reason: z.literal("not_authorized"), kind: z.literal("failed"), transient: z.boolean() }),
    z.object({ reason: z.literal("not_authorized"), kind: z.literal("credential") }),
    z.object({ reason: z.literal("suspended") }),
]);

export function parseApprovalConflict(error: ClientError): PlanApprovalConflict | null {
    if (error.type !== "http" || error.status !== 409) return null;
    const parsed = PlanApprovalConflictSchema.safeParse(error.body.details);
    return parsed.success ? parsed.data : null;
}

/** Props for {@link PlanDetailPane}. */
export type PlanDetailPaneProps = {
    readonly analysisId: string;
    readonly threadId: string | null;
    readonly planId: string;
    readonly fallback?: PlanCardFallback;
    readonly initialStepId?: string;
    readonly onOpenRun: (runId: string, title?: string) => void;
    readonly onOpenPlan: (planId: string) => void;
    readonly onReference: (ref: string) => void;
    readonly onPaneRef?: (r: ScrollBoxRenderable) => void;
    readonly focusOnMount?: boolean;
    readonly opts?: Partial<PlanDetailOpts>;
};

type PlanLoadState =
    | { readonly kind: "loading" }
    | { readonly kind: "loaded"; readonly view: PlanView; readonly title: string; readonly steps: readonly PlanCardStepView[] }
    | { readonly kind: "unavailable"; readonly reason: string };

function stepTemplateRef(step: PlanCardStepView): string | null {
    const raw = (step.template ?? step.grounding?.template ?? "").trim();
    return raw === "" ? null : raw;
}

function stepTemplateSource(step: PlanCardStepView): "custom" | "knowledge" | null {
    const ref = stepTemplateRef(step);
    if (ref === null) return null;
    if (step.templateSource !== undefined) return step.templateSource;
    return ref.startsWith("custom/") || ref.startsWith("custom:") || step.templateUrl !== undefined ? "custom" : "knowledge";
}

/** Parsed custom template lookup key preserving any pinned integer version (`custom/<id>@<n>`). */
export type CustomTemplateLookup = {
    readonly key: string;
    readonly id: string;
    readonly version?: number;
};

/**
 * Parse a step's template reference for the custom template endpoint (`GET /api/v1/templates/:id?version=`).
 * Returns `null` for knowledge-plane templates or non-integer versions so the custom catalog is never
 * queried with an unrelated or unpinned identifier.
 */
export function parseCustomTemplateLookup(step: PlanCardStepView): CustomTemplateLookup | null {
    if (stepTemplateSource(step) !== "custom") return null;
    const ref = stepTemplateRef(step);
    if (ref === null) return null;
    const stripped = ref.startsWith("custom/") ? ref.slice("custom/".length) : ref.startsWith("custom:") ? ref.slice("custom:".length) : ref;
    const at = stripped.lastIndexOf("@");
    if (at === -1) {
        return stripped === "" ? null : { key: ref, id: stripped };
    }
    const id = stripped.slice(0, at);
    const rawVersion = stripped.slice(at + 1);
    if (id === "" || rawVersion === "") return null;
    const parsedVersion = Number(rawVersion);
    if (!Number.isInteger(parsedVersion) || parsedVersion < 1) return null;
    return { key: ref, id, version: parsedVersion };
}

/**
 * Plan detail surface inside the common detail pane:
 * - Topological layer list (`L1`, `L2`, ...) at every width with selectable steps.
 * - Selected step inspector: open-step goal/acceptance/constraints, template ref/source/slots/script.
 * - Collapsed Grounding and Caveats disclosures (hidden by default).
 * - Direct `Run plan` approval (`POST {A}/plans/:planId/approve`) transitioning to Run detail,
 *   plus explicit handling for launched, superseded, stale (`started: false`), conflict (409), and unavailable states.
 */
export function PlanDetailPane(props: PlanDetailPaneProps): JSX.Element {
    const resolvedOpts = (): PlanDetailOpts => (props.opts ? { ...DEFAULT_PLAN_DETAIL_OPTS, ...props.opts } : DEFAULT_PLAN_DETAIL_OPTS);
    const [loadState, setLoadState] = createSignal<PlanLoadState>({ kind: "loading" });
    const [selectedStepId, setSelectedStepId] = createSignal<string | null>(props.initialStepId ?? null);
    const [groundingOpen, setGroundingOpen] = createSignal(false);
    const [caveatsOpen, setCaveatsOpen] = createSignal(false);
    const [approving, setApproving] = createSignal(false);
    const [approvalError, setApprovalError] = createSignal<string | null>(null);
    const [templateCache, setTemplateCache] = createSignal<ReadonlyMap<string, TemplateDetail | "unavailable">>(new Map());

    let scrollRef: ScrollBoxRenderable | null = null;
    const lifecycleGuard = { mounted: true };
    onCleanup(() => {
        lifecycleGuard.mounted = false;
    });

    createEffect(() => {
        const analysisId = props.analysisId;
        const planId = props.planId;
        setLoadState({ kind: "loading" });
        setApproving(false);
        setApprovalError(null);
        setGroundingOpen(false);
        setCaveatsOpen(false);
        setSelectedStepId(props.initialStepId ?? null);
        const guard = { active: true };
        onCleanup(() => {
            guard.active = false;
        });
        void (async () => {
            const result = await resolvedOpts().loadPlan(analysisId, planId);
            if (!guard.active) return;
            if (result.isOk()) {
                const view = result.value;
                const card = view.plan !== null ? readPlanCard(view.plan) : null;
                const title = card?.title || props.fallback?.title || planId;
                const steps = card?.steps ?? props.fallback?.steps ?? [];
                setLoadState({ kind: "loaded", view, title, steps });
                const current = selectedStepId();
                if (current === null || !steps.some((s) => s.id === current)) {
                    setSelectedStepId(steps[0]?.id ?? null);
                }
            } else {
                if (props.fallback !== undefined && props.fallback.steps.length > 0) {
                    setSelectedStepId((cur) => cur ?? props.fallback?.steps[0]?.id ?? null);
                }
                setLoadState({ kind: "unavailable", reason: describeClientError(result.error) });
            }
        })();
    });

    const steps = createMemo((): readonly PlanCardStepView[] => {
        const state = loadState();
        if (state.kind === "loaded") return state.steps;
        return props.fallback?.steps ?? [];
    });

    const layers = createMemo((): PlanLayer<PlanCardStepView>[] => groupStepsByLayer(steps()));

    const orderedSteps = createMemo((): readonly PlanCardStepView[] => layers().flatMap((layer) => layer.steps));

    const selectedStep = createMemo((): PlanCardStepView | null => {
        const list = orderedSteps();
        const id = selectedStepId();
        return (id === null ? undefined : list.find((s) => s.id === id)) ?? list[0] ?? null;
    });

    // Lazily fetch custom template body/slots using the exact pinned version (never querying custom catalog for knowledge refs).
    createEffect(() => {
        const step = selectedStep();
        if (step === null) return;
        const lookup = parseCustomTemplateLookup(step);
        if (lookup === null) return;
        if (templateCache().has(lookup.key)) return;
        const guard = { active: true };
        onCleanup(() => {
            guard.active = false;
        });
        void (async () => {
            const res = await resolvedOpts().loadTemplate(lookup.id, lookup.version);
            if (!guard.active) return;
            if (res.isOk()) {
                const detail = res.value;
                const versionMatches = lookup.version === undefined || detail.version === lookup.version;
                const idMatches = detail.id === lookup.id;
                setTemplateCache((prev) => new Map(prev).set(lookup.key, idMatches && versionMatches ? detail : "unavailable"));
            } else {
                setTemplateCache((prev) => new Map(prev).set(lookup.key, "unavailable"));
            }
        })();
    });

    const lifecycle = createMemo((): PlanLifecycleState | null => {
        const state = loadState();
        return state.kind === "loaded" ? planLifecycleState(state.view) : null;
    });
    const launchedLifecycle = (): Extract<PlanLifecycleState, { kind: "launched" }> | undefined => {
        const l = lifecycle();
        return l?.kind === "launched" ? l : undefined;
    };
    const supersededLifecycle = (): Extract<PlanLifecycleState, { kind: "superseded" }> | undefined => {
        const l = lifecycle();
        return l?.kind === "superseded" ? l : undefined;
    };
    const unavailableState = (): Extract<PlanLoadState, { kind: "unavailable" }> | undefined => {
        const s = loadState();
        return s.kind === "unavailable" ? s : undefined;
    };

    const title = (): string => {
        const state = loadState();
        if (state.kind === "loaded") return state.title;
        return props.fallback?.title || props.planId;
    };

    const canRun = (): boolean => {
        const state = loadState();
        if (state.kind !== "loaded" || approving()) return false;
        return state.view.supersededBy === null && props.threadId !== null;
    };

    function moveSelection(delta: -1 | 1): void {
        const list = orderedSteps();
        if (list.length === 0) return;
        const cur = selectedStep();
        const idx = cur === null ? 0 : list.findIndex((s) => s.id === cur.id);
        const next = list[Math.max(0, Math.min(list.length - 1, idx + delta))];
        if (next !== undefined) {
            setSelectedStepId(next.id);
            scrollRef?.scrollChildIntoView(`plan-step-${next.id}`);
        }
    }

    async function handleApprove(): Promise<void> {
        const state = loadState();
        const threadId = props.threadId;
        if (state.kind !== "loaded" || approving()) return;
        if (state.view.supersededBy !== null) {
            setApprovalError(`Superseded by plan ${state.view.supersededBy}.`);
            return;
        }
        if (threadId === null) {
            setApprovalError("Conversation is not ready yet — wait for the chat to connect.");
            return;
        }
        const originAnalysisId = props.analysisId;
        const originPlanId = props.planId;
        const originTitle = title();
        const opts = resolvedOpts();
        setApproving(true);
        setApprovalError(null);
        const newestRunId = state.view.runIds[0] ?? null;
        const result = await opts.approvePlan(originAnalysisId, originPlanId, { threadId, newestRunId });
        if (!lifecycleGuard.mounted || props.analysisId !== originAnalysisId || props.planId !== originPlanId) return;
        setApproving(false);
        if (result.isOk()) {
            const approved = result.value;
            if (!approved.started) {
                opts.notify({ kind: "info", text: `Run ${approved.runId} is already active or newer for this plan — opening it.` });
            } else {
                opts.notify({ kind: "info", text: `Started run ${approved.runId}.` });
            }
            props.onOpenRun(approved.runId, originTitle);
        } else {
            const conflict = parseApprovalConflict(result.error);
            if (conflict !== null) {
                setApprovalError(describePlanApprovalConflict(conflict));
            } else {
                setApprovalError(`Could not start run: ${describeClientError(result.error)}`);
            }
        }
    }

    function referenceCurrent(): void {
        const step = selectedStep();
        props.onReference(formatScopedReference("plan", props.planId, step?.id));
    }

    useBindings(() => ({
        mode: MODE_BASE,
        target: scrollRef,
        priority: 20,
        bindings: [
            { chord: KEYS.down, run: () => moveSelection(1), desc: "Next step", group: "Plan" },
            { chord: KEYS.up, run: () => moveSelection(-1), desc: "Previous step", group: "Plan" },
            { chord: { key: "j" }, run: () => moveSelection(1), desc: "Next step", group: "Plan" },
            { chord: { key: "k" }, run: () => moveSelection(-1), desc: "Previous step", group: "Plan" },
            { chord: { key: "g" }, run: () => setGroundingOpen((open) => !open), desc: "Toggle grounding", group: "Plan" },
            { chord: { key: "c" }, run: () => setCaveatsOpen((open) => !open), desc: "Toggle caveats", group: "Plan" },
            { chord: { key: "r" }, run: () => void handleApprove(), desc: "Run plan", group: "Plan" },
            {
                chord: { key: "o" },
                run: () => {
                    const life = lifecycle();
                    if (life?.kind === "launched") props.onOpenRun(life.latestRunId, title());
                },
                desc: "Open run",
                group: "Plan",
            },
            {
                chord: { key: "s" },
                run: () => {
                    const life = lifecycle();
                    if (life?.kind === "superseded") props.onOpenPlan(life.supersededBy);
                },
                desc: "Open superseding plan",
                group: "Plan",
            },
            { chord: { key: "@" }, run: referenceCurrent, desc: "Reference in composer", group: "Plan" },
        ],
    }));

    const groundingSummary = createMemo(() => planGroundingLine(steps()));
    const flagged = createMemo(() => planFlaggedCount(steps()));

    return (
        <DetailScrollBody
            focusOnMount={props.focusOnMount}
            onRef={(r: ScrollBoxRenderable) => {
                scrollRef = r;
                props.onPaneRef?.(r);
            }}
        >
            <box flexDirection="column" paddingBottom={space.sm}>
                <text>
                    <Fg role="accent">{`${GLYPHS.circle} `}</Fg>
                    <Fg role="fg">
                        <Bold>{title()}</Bold>
                    </Fg>
                </text>
                <text>
                    <Fg role="fgMuted">{`${props.planId} ${GLYPHS.middot} ${steps().length} ${steps().length === 1 ? "step" : "steps"}`}</Fg>
                    <Show when={lifecycle()?.kind === "proposed"}>
                        <Fg role="accent">{` ${GLYPHS.middot} proposed`}</Fg>
                    </Show>
                    <Show when={launchedLifecycle()}>
                        {(launched: Accessor<Extract<PlanLifecycleState, { kind: "launched" }>>) => (
                            <Fg role="success">{` ${GLYPHS.middot} launched (${launched().latestRunId})`}</Fg>
                        )}
                    </Show>
                    <Show when={supersededLifecycle()}>
                        {(sup: Accessor<Extract<PlanLifecycleState, { kind: "superseded" }>>) => (
                            <Fg role="warning">{` ${GLYPHS.middot} superseded by ${sup().supersededBy}`}</Fg>
                        )}
                    </Show>
                    <Show when={loadState().kind === "loading"}>
                        <Fg role="fgMuted">{` ${GLYPHS.middot} loading${GLYPHS.ellipsis}`}</Fg>
                    </Show>
                </text>
                <Show when={unavailableState()}>
                    {(unavailable: Accessor<Extract<PlanLoadState, { kind: "unavailable" }>>) => (
                        <text>
                            <Fg role="warning">{`${GLYPHS.warning} Plan unavailable from server: ${unavailable().reason}`}</Fg>
                        </text>
                    )}
                </Show>
                <Show when={flagged() > 0}>
                    <text>
                        <Fg role="warning">{`${GLYPHS.warning} ${flagged()} ${flagged() === 1 ? "step" : "steps"} flagged in grounding`}</Fg>
                    </text>
                </Show>
                <Show when={approvalError()}>
                    {(msg: Accessor<string>) => (
                        <text>
                            <Fg role="error">{`${GLYPHS.cross} ${msg()}`}</Fg>
                        </text>
                    )}
                </Show>
            </box>

            {/* Direct actions row */}
            <box flexDirection="row" gap={space.md} paddingBottom={space.sm}>
                <Show when={canRun()}>
                    {(() => {
                        const click = primaryClickHandlers(() => void handleApprove());
                        return (
                            <text selectable={false} onMouseDown={click.onMouseDown} onMouseUp={click.onMouseUp}>
                                <Fg role="success">{approving() ? `[Starting${GLYPHS.ellipsis}]` : "[r] Run plan"}</Fg>
                            </text>
                        );
                    })()}
                </Show>
                <Show when={launchedLifecycle()}>
                    {(launched: Accessor<Extract<PlanLifecycleState, { kind: "launched" }>>) => {
                        const click = primaryClickHandlers(() => props.onOpenRun(launched().latestRunId, title()));
                        return (
                            <text selectable={false} onMouseDown={click.onMouseDown} onMouseUp={click.onMouseUp}>
                                <Fg role="accent">{`[o] Open run ${GLYPHS.arrowUpRight}`}</Fg>
                            </text>
                        );
                    }}
                </Show>
                <Show when={supersededLifecycle()}>
                    {(sup: Accessor<Extract<PlanLifecycleState, { kind: "superseded" }>>) => {
                        const click = primaryClickHandlers(() => props.onOpenPlan(sup().supersededBy));
                        return (
                            <text selectable={false} onMouseDown={click.onMouseDown} onMouseUp={click.onMouseUp}>
                                <Fg role="warning">{`[s] Open newer plan ${GLYPHS.arrowUpRight}`}</Fg>
                            </text>
                        );
                    }}
                </Show>
                {(() => {
                    const click = primaryClickHandlers(referenceCurrent);
                    return (
                        <text selectable={false} onMouseDown={click.onMouseDown} onMouseUp={click.onMouseUp}>
                            <Fg role="fgMuted">[@] Reference</Fg>
                        </text>
                    );
                })()}
            </box>

            {/* Layered step list */}
            <Show when={layers().length > 0} fallback={<text fg={theme().fgMuted}>No steps in this plan.</text>}>
                <box flexDirection="column" paddingBottom={space.sm}>
                    <For each={layers()}>
                        {(layer) => (
                            <box flexDirection="column" paddingBottom={space.sm}>
                                <text>
                                    <Fg role="fgMuted">
                                        <Bold>{layer.label}</Bold>
                                    </Fg>
                                </text>
                                <For each={layer.steps}>
                                    {(step) => {
                                        const active = (): boolean => selectedStep()?.id === step.id;
                                        const tplRef = stepTemplateRef(step);
                                        const isFlagged = step.grounding?.status === "flagged";
                                        return (
                                            <box id={`plan-step-${step.id}`}>
                                                <text onMouseDown={() => setSelectedStepId(step.id)}>
                                                    <Fg role={active() ? "accent" : "fgSubtle"}>{active() ? `${GLYPHS.chevronRight} ` : "  "}</Fg>
                                                    <Fg role={active() ? "accent" : "fg"}>{step.name}</Fg>
                                                    <Fg role="fgMuted">{` ${GLYPHS.middot} ${tplRef !== null ? `template:${tplRef}` : "open"}`}</Fg>
                                                    <Show when={isFlagged}>
                                                        <Fg role="warning">{` ${GLYPHS.warning}`}</Fg>
                                                    </Show>
                                                </text>
                                            </box>
                                        );
                                    }}
                                </For>
                            </box>
                        )}
                    </For>
                </box>
            </Show>

            {/* Selected step inspector */}
            <Show when={selectedStep()}>
                {(step: Accessor<PlanCardStepView>) => {
                    const tplRef = (): string | null => stepTemplateRef(step());
                    const tplSource = (): "custom" | "knowledge" | null => stepTemplateSource(step());
                    const customLookup = (): CustomTemplateLookup | null => parseCustomTemplateLookup(step());
                    const loadedTemplate = (): TemplateDetail | null => {
                        const lookup = customLookup();
                        if (lookup === null) return null;
                        const entry = templateCache().get(lookup.key);
                        return entry !== undefined && entry !== "unavailable" ? entry : null;
                    };
                    const templatePreviewUnavailable = (): boolean => {
                        const ref = tplRef();
                        if (ref === null) return false;
                        const lookup = customLookup();
                        if (lookup === null) return true;
                        return templateCache().get(lookup.key) === "unavailable";
                    };
                    return (
                        <box flexDirection="column" border={["top"]} borderColor={theme().border} paddingTop={space.sm}>
                            <text>
                                <Fg role="fg">
                                    <Bold>{step().name}</Bold>
                                </Fg>
                                <Fg role="fgMuted">{` ${GLYPHS.middot} ${step().id}`}</Fg>
                                <Show when={step().depends_on.length > 0}>
                                    <Fg role="fgMuted">{` ${GLYPHS.middot} after ${step().depends_on.join(", ")}`}</Fg>
                                </Show>
                            </text>

                            <Show when={step().question}>
                                <box flexDirection="column" paddingTop={space.sm}>
                                    <text>
                                        <Fg role="fgMuted">Goal</Fg>
                                    </text>
                                    <text>
                                        <Fg role="fg">{step().question}</Fg>
                                    </text>
                                </box>
                            </Show>

                            <Show when={tplRef()}>
                                {(ref: Accessor<string>) => (
                                    <box flexDirection="column" paddingTop={space.sm}>
                                        <text>
                                            <Fg role="fgMuted">Template: </Fg>
                                            <Fg role="tool">{ref()}</Fg>
                                            <Show when={tplSource()}>{(src: Accessor<"custom" | "knowledge">) => <Fg role="fgMuted">{` (${src()})`}</Fg>}</Show>
                                        </text>
                                        <Show when={(step().grounding?.settings.length ?? 0) > 0}>
                                            <box flexDirection="column" paddingLeft={space.sm}>
                                                <For each={step().grounding?.settings ?? []}>
                                                    {(setting) => (
                                                        <text>
                                                            <Fg role="fgMuted">{`${setting.name} = `}</Fg>
                                                            <Fg role="fg">{setting.value}</Fg>
                                                            <Show when={setting.source !== ""}>
                                                                <Fg role="fgMuted">{` (${setting.source})`}</Fg>
                                                            </Show>
                                                        </text>
                                                    )}
                                                </For>
                                            </box>
                                        </Show>
                                        <Show when={loadedTemplate()}>
                                            {(detail: Accessor<TemplateDetail>) => {
                                                const scriptLabel = (): string => {
                                                    const d = detail();
                                                    const lang = d.language !== undefined ? ` (${d.language})` : "";
                                                    const ep = d.entrypoint !== undefined && d.entrypoint !== "" ? ` ${GLYPHS.middot} ${d.entrypoint}` : "";
                                                    return `Script v${d.version}${lang}${ep}`;
                                                };
                                                return (
                                                    <box flexDirection="column" paddingTop={space.sm}>
                                                        <text>
                                                            <Fg role="fgMuted">{scriptLabel()}</Fg>
                                                        </text>
                                                        <text>
                                                            <Fg role="fg">{detail().body.split("\n").slice(0, 12).join("\n")}</Fg>
                                                        </text>
                                                    </box>
                                                );
                                            }}
                                        </Show>
                                        <Show when={templatePreviewUnavailable()}>
                                            <text paddingLeft={space.sm}>
                                                <Fg role="fgMuted">
                                                    {tplSource() === "knowledge"
                                                        ? "Knowledge template — script preview unavailable locally."
                                                        : "Pinned template version unavailable for preview."}
                                                </Fg>
                                            </text>
                                        </Show>
                                    </box>
                                )}
                            </Show>

                            <Show when={step().acceptance_criteria.length > 0}>
                                <box flexDirection="column" paddingTop={space.sm}>
                                    <text>
                                        <Fg role="fgMuted">Acceptance criteria</Fg>
                                    </text>
                                    <For each={step().acceptance_criteria}>
                                        {(criterion) => (
                                            <text>
                                                <Fg role="fg">{`  - ${criterion}`}</Fg>
                                            </text>
                                        )}
                                    </For>
                                </box>
                            </Show>

                            <Show when={step().constraints.length > 0}>
                                <box flexDirection="column" paddingTop={space.sm}>
                                    <text>
                                        <Fg role="fgMuted">Constraints</Fg>
                                    </text>
                                    <For each={step().constraints}>
                                        {(constraint) => (
                                            <text>
                                                <Fg role="fg">{`  - ${constraint}`}</Fg>
                                            </text>
                                        )}
                                    </For>
                                </box>
                            </Show>

                            {/* Collapsed disclosures: Grounding & Caveats */}
                            <Show when={step().grounding !== undefined || groundingSummary() !== null}>
                                <box flexDirection="column" paddingTop={space.sm}>
                                    <text onMouseDown={() => setGroundingOpen((open) => !open)}>
                                        <Fg role="fgMuted">
                                            {(() => {
                                                const summary = groundingSummary();
                                                const suffix = summary !== null ? ` ${GLYPHS.middot} ${summary}` : "";
                                                return `${groundingOpen() ? GLYPHS.triangleDown : GLYPHS.triangleRight} [g] Grounding${suffix}`;
                                            })()}
                                        </Fg>
                                    </text>
                                    <Show when={groundingOpen() && step().grounding !== undefined}>
                                        <box flexDirection="column" paddingLeft={space.md}>
                                            <text>
                                                <Fg role="fgMuted">{`status: ${step().grounding?.status ?? ""} ${GLYPHS.middot} release ${step().grounding?.snapshot ?? ""}`}</Fg>
                                            </text>
                                            <Show when={step().grounding?.reason}>
                                                <text>
                                                    <Fg role="fg">{step().grounding?.reason}</Fg>
                                                </text>
                                            </Show>
                                            <For each={step().grounding?.rules ?? []}>
                                                {(rule) => (
                                                    <text>
                                                        <Fg role="fgMuted">{`  rule ${rule.id}${rule.title ? `: ${rule.title}` : ""}`}</Fg>
                                                    </text>
                                                )}
                                            </For>
                                            <For each={step().grounding?.departures ?? []}>
                                                {(dep) => (
                                                    <text>
                                                        <Fg role="warning">{`  departure ${dep.rule}: ${dep.reason}`}</Fg>
                                                    </text>
                                                )}
                                            </For>
                                            <For each={step().grounding?.sources ?? []}>
                                                {(src) => (
                                                    <text>
                                                        <Fg role="fgMuted">
                                                            {`  source: ${src.title} (${src.year})${src.ref ? ` ${GLYPHS.middot} ${src.ref}` : ""}`}
                                                        </Fg>
                                                    </text>
                                                )}
                                            </For>
                                        </box>
                                    </Show>
                                </box>
                            </Show>

                            <Show when={step().caveats.length > 0}>
                                <box flexDirection="column" paddingTop={space.sm}>
                                    <text onMouseDown={() => setCaveatsOpen((open) => !open)}>
                                        <Fg role="fgMuted">{`${caveatsOpen() ? GLYPHS.triangleDown : GLYPHS.triangleRight} [c] Caveats (${step().caveats.length})`}</Fg>
                                    </text>
                                    <Show when={caveatsOpen()}>
                                        <box flexDirection="column" paddingLeft={space.md}>
                                            <For each={step().caveats}>
                                                {(caveat) => (
                                                    <text>
                                                        <Fg role="fgMuted">{`  - ${caveat}`}</Fg>
                                                    </text>
                                                )}
                                            </For>
                                        </box>
                                    </Show>
                                </box>
                            </Show>
                        </box>
                    );
                }}
            </Show>
        </DetailScrollBody>
    );
}
