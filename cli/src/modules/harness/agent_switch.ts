import { randomUUIDv7 } from "bun";
import type { ChatProvider } from "@inflexa-ai/harness";

import { Bus } from "../../lib/bus.ts";
import type { StampedEvent } from "../../types/events.ts";
import type { ProvModelId } from "../../types/prov.ts";
import type { AgentEffort, AgentName, ResolvedModelConnection } from "./config.ts";

// The live role-model switch. Two cooperating pieces live here because they
// are one decision: an agent-work GAUGE that reads whether any agent work is in flight, and the
// pending-selection CONTROLLER that applies a persisted agent pick either immediately (gauge idle) or
// at the moment the LAST in-flight work settles (gauge busy). Both are process singletons — there is
// one embedded runtime per process (`runtime.ts`), so one gauge and one controller.
//
// The mechanism is reconstruction-at-idle, never a mid-flight field flip. Application rebuilds the
// affected agent's provider instance and — for the sandbox agent — its provenance emitters WITH the new
// `{provider}/{model}` name stamped at construction, then swaps them
// atomically while the gauge is idle so no request observes a mix. The registered DBOS workflows are
// NOT re-registered: they reach the swapped objects through stable delegating handles injected once at
// composition — the agent's {@link SwappableChatProvider} and the sandbox emitters' delegating
// `artifactRegistry` / `emitProvenance` (re-pointed by the `swapSandboxEmitters` closure the boot
// supplies). A swap replaces only the cli-owned inner behind each handle, so no field of a
// consumer-held object is ever mutated and correctness never rides on when a workflow reads its deps.
// In-flight work keeps the instances it started with because the swap waits for idle.

/**
 * A {@link ChatProvider} whose delegated inner target can be swapped at runtime. The agent's provider on
 * the composition, the run-engine deps bundles, the conversation agent's sub-agents, and the chat-turn
 * deps all capture THIS stable reference, so a single {@link SwappableChatProvider.swap} at the
 * idle transition re-points every one of them at once. `bind` reads the current inner at CALL time, so
 * the next run that binds a model follows the swap.
 */
export type SwappableChatProvider = ChatProvider & {
    /**
     * Replace the delegated inner target. Called ONLY at the idle transition — the
     * caller (the controller) swaps while {@link isAgentWorkIdle} holds, so no in-flight request ever
     * observes a mid-flight change of model.
     */
    swap(next: ChatProvider): void;
    /**
     * The live inner target. Introspection only — production reads an agent's current model from
     * {@link currentAgentModels}, never by unwrapping this. Kept so the invariant that coincident
     * agents share ONE underlying provider instance stays assertable through the per-agent wrappers.
     */
    readonly current: ChatProvider;
};

/**
 * Wrap a provider so its inner target can be swapped later. `capabilities` reads through to the current
 * inner; both agent providers advertise `{ toolCalling: true }`, so the value is stable across swaps and
 * a consumer that snapshots it stays correct.
 */
export function createSwappableProvider(initial: ChatProvider): SwappableChatProvider {
    let inner = initial;
    const handle: SwappableChatProvider = {
        get capabilities() {
            return inner.capabilities;
        },
        // The advertised request-timeout limit reads through to the current inner. A getter, not a
        // snapshot, because a swap re-points the inner and the harness deadline helpers
        // (`effectiveDeadlineMs`) read the value at call time from this stable handle.
        get requestTimeoutMs() {
            return inner.requestTimeoutMs;
        },
        get current() {
            return inner;
        },
        // The fallback model of a declined request and the provider of another model read through to the current
        // inner, thus the loop moves a run to a fallback model over the connection of the live selection.
        get refusalFallbackModel() {
            return inner.refusalFallbackModel;
        },
        bind(binding) {
            return inner.bind(binding);
        },
        // The handle stands for the model of the current inner, thus that model, or an inner that serves one model
        // only, gives the handle back, and the loop sees no move.
        withModel(modelId) {
            const other = inner.withModel?.(modelId);
            return other === undefined || other === inner ? handle : other;
        },
        swap(next) {
            inner = next;
        },
    };
    return handle;
}

/**
 * The live inner provider behind a possibly-swappable handle, or the provider itself when it is a plain
 * one. Lets a caller compare the UNDERLYING instances of two agent handles — proving that agents on the
 * same model share one instance — without unwrapping the delegating wrapper by hand.
 */
export function agentProviderInner(provider: ChatProvider): ChatProvider {
    return isSwappable(provider) ? provider.current : provider;
}

/** `createSwappableProvider` is the only producer of a provider with both `current` and `swap`, so the two members identify its handle. */
function isSwappable(provider: ChatProvider): provider is SwappableChatProvider {
    return "current" in provider && "swap" in provider;
}

// ---- Agent-work gauge ---------------------------------------------------------------------------

// One token per discrete unit of in-flight agent work. Idle ⇔ empty. A Set keyed by a stable id makes
// enter/leave idempotent, which is what lets DBOS recovery re-emit `run_started` for a reclaimed run
// without double-counting it. Kinds and their tokens:
//   chat turn      `chat-turn:<uuid>`     — bracketed in `runChatTurn`.
//   analysis run   `run:<runId>`          — driven by the `prov.run_started`/`prov.run_completed` bus,
//                                            which covers cli-launched, chat-launched (`execute_analysis`,
//                                            outliving its turn), AND DBOS-recovered runs (re-emitted).
//   data profile   `data-profile:<id>`    — fed by a host observer via `noteDataProfileState` (see its
//                                            doc for why this channel is push-fed rather than self-owned).
const inFlightWork = new Set<string>();

// Fired once each time the LAST in-flight work settles (the set transitions to empty). The controller
// subscribes to apply pending selections; a plain callback so nothing here depends on the TUI.
const idleListeners = new Set<() => void>();

/**
 * Whether NO agent work is in flight. The switch's gate: a selection applies immediately only when this
 * is true, and a pending selection lands the moment this becomes true. Any kind the gauge cannot observe
 * is left to fail closed by its own channel (a data profile stays busy until its host observer clears it
 * — see {@link noteDataProfileState}); the gauge never invents idleness.
 */
export function isAgentWorkIdle(): boolean {
    return inFlightWork.size === 0;
}

function enterWork(token: string): void {
    inFlightWork.add(token);
}

function leaveWork(token: string): void {
    // Unknown token → no-op: an idempotent leave never drives the set below the work actually present.
    if (!inFlightWork.delete(token)) return;
    if (inFlightWork.size === 0) {
        // Snapshot first: an idle handler applies a swap, which adds no work, but copying keeps the
        // iteration robust against a listener unsubscribing mid-notify.
        for (const cb of [...idleListeners]) cb();
    }
}

/**
 * Register a callback fired each time the gauge transitions to idle (the last in-flight work settled).
 * Internal to the switch — the controller uses it to drain pending selections. Returns an unsubscribe.
 */
function onAgentWorkIdle(cb: () => void): () => void {
    idleListeners.add(cb);
    return () => {
        idleListeners.delete(cb);
    };
}

/**
 * Bracket one chat turn as in-flight work. Called by `runChatTurn` (the shared turn engine both the TUI
 * and REPL drive), so a switch requested mid-turn defers to the turn boundary: the returned `leave`
 * runs in the turn's `finally`, and if it empties the gauge the pending switch lands before the next
 * turn begins. Idempotent — a double `leave` is safe.
 */
export function enterChatTurn(): () => void {
    const token = `chat-turn:${randomUUIDv7()}`;
    enterWork(token);
    let left = false;
    return () => {
        if (left) return;
        left = true;
        leaveWork(token);
    };
}

/**
 * Report a data profile's run state into the gauge. Push-fed by a host observer (the TUI's live
 * data-profile status watch) rather than owned here, because the data
 * profile is a fire-and-forget DBOS workflow (`DBOS.startWorkflow`, handle not surfaced) that emits NO
 * `prov.*` bus events, so its running phase is observable ONLY through the `cortex_analysis_state`
 * ledger — which a synchronous gauge cannot read at decision time. The runtime module therefore cannot
 * self-observe a profile the way it observes runs (bus) and chat turns (call-site bracket); it exposes
 * THIS seam so the surface that already polls that ledger feeds start/settle. Absent such a feed a
 * post-boot profile is untracked — a documented boundary the TUI status wiring closes.
 */
export function noteDataProfileState(analysisId: string, running: boolean): void {
    const token = `data-profile:${analysisId}`;
    if (running) enterWork(token);
    else leaveWork(token);
}

/** Test hook: drop all gauge state (tokens + idle listeners). Test-only. */
export function __resetGaugeForTest(): void {
    inFlightWork.clear();
    idleListeners.clear();
}

// ---- Pending-selection controller + public seam ------------------------------------------------

/**
 * What one agent runs: its model and its reasoning effort. The provider bakes both in at construction,
 * and Anthropic discards its message cache when the effort changes between calls. Thus an effort change
 * is a switch like a model change, and it waits for idle the same way.
 */
export type AgentSelection = { readonly model: string; readonly effort: AgentEffort };

function sameSelection(a: AgentSelection, b: AgentSelection): boolean {
    return a.model === b.model && a.effort === b.effort;
}

/**
 * The boot-supplied wiring the switch reconstructs through. The boot owns provider construction and the
 * emitter re-point (both need construction details — connection, key, deps references — that stay in
 * `runtime.ts`); the switch owns the WHEN. Passed once to {@link installAgentSwitch}.
 */
export type AgentSwitchWiring = {
    /** Each agent's stable delegating provider handle — the object every consumer captured; swapping its inner is the agent swap. */
    readonly swappable: Readonly<Record<AgentName, SwappableChatProvider>>;
    /** Construct a fresh inner {@link ChatProvider} bound to the selection over the shared connection (the boot's own construction path). */
    readonly rebuildProvider: (selection: AgentSelection) => ChatProvider;
    /**
     * Re-point the sandbox agent's provenance emitters (artifact registry + run-lifecycle emitter) at
     * new inners constructed WITH `name`. Supplied by the boot because it owns the emitter holder the
     * run-engine bundles injected as stable delegating handles; a re-point swaps only the inner behind
     * those handles, so every FUTURE step re-stamps while in-flight steps keep theirs — and a workflow
     * that snapshotted its deps field still observes the change.
     */
    readonly swapSandboxEmitters: (name: ProvModelId) => void;
    /** The connection of the boot — constant across an agent swap, so only the model half of the provenance name changes. */
    readonly connection: ResolvedModelConnection;
    /** The selection each agent booted on — the switch's starting `current` state. */
    readonly initialSelections: Readonly<Record<AgentName, AgentSelection>>;
};

type ActiveSwitch = {
    readonly wiring: AgentSwitchWiring;
    /** The selection each agent is CURRENTLY running (updated the instant a swap applies). */
    readonly current: Record<AgentName, AgentSelection>;
    /** Agents with a persisted selection not yet applied to the live runtime (busy at request time). */
    readonly pending: Map<AgentName, AgentSelection>;
    /** Detach the run-bus tracking + idle-drain subscriptions installed for this runtime. */
    readonly detach: () => void;
};

let active: ActiveSwitch | null = null;

// TUI reactors, notified on any current/pending change. Module-level so they survive the
// callback registration pattern; cleared when the runtime tears down.
const stateListeners = new Set<() => void>();

function notifyStateChange(): void {
    for (const cb of [...stateListeners]) cb();
}

/**
 * Apply an agent selection to the live runtime NOW (the caller guarantees the gauge is idle): rebuild the
 * agent's provider inner and swap it into the stable handle; for the sandbox agent also re-point its
 * provenance emitters so subsequent step/command events carry the new `{provider}/{model}` name. The
 * conversation agent has no provenance emitter (chat turns write the Solid store, not the bus), so only
 * its provider swaps. Mutates `current` and clears any `pending` for the agent.
 */
function applyAgent(state: ActiveSwitch, agent: AgentName, selection: AgentSelection): void {
    state.wiring.swappable[agent].swap(state.wiring.rebuildProvider(selection));
    // The provenance name carries the model only, thus an effort-only change keeps the emitters.
    if (agent === "sandbox" && state.current.sandbox.model !== selection.model) {
        state.wiring.swapSandboxEmitters(`${state.wiring.connection.provider}/${selection.model}`);
    }
    state.current[agent] = selection;
    state.pending.delete(agent);
}

/** Drain every pending selection at the idle transition. No-op when nothing is pending. */
function applyPending(state: ActiveSwitch): void {
    if (state.pending.size === 0) return;
    for (const [agent, selection] of [...state.pending]) applyAgent(state, agent, selection);
    notifyStateChange();
}

/**
 * Install the switch over a freshly-booted runtime's wiring (called once per boot, BEFORE `launchDbos`
 * so the run-bus subscription catches DBOS recovery's re-emitted `run_started`). Subscribes the gauge's
 * run tracking to the bus and its pending drain to the idle transition. Replaces any prior install
 * (a re-boot after teardown).
 */
export function installAgentSwitch(wiring: AgentSwitchWiring): void {
    if (active) active.detach();

    const runBusHandler = (event: StampedEvent): void => {
        // Runs are the one kind observed purely through the bus: `run_started`/`run_completed` fire from
        // the execute-analysis body at both terminal boundaries (success AND failure) and re-fire on
        // recovery, so the run-id Set stays accurate without a call-site bracket.
        if (event.type === "prov.run_started") enterWork(`run:${event.run.runId}`);
        else if (event.type === "prov.run_completed") leaveWork(`run:${event.outcome.runId}`);
    };
    Bus.on("inflexa", runBusHandler);

    const state: ActiveSwitch = {
        wiring,
        current: { ...wiring.initialSelections },
        pending: new Map(),
        detach: () => {
            Bus.off("inflexa", runBusHandler);
            unsubIdle();
        },
    };
    const unsubIdle = onAgentWorkIdle(() => applyPending(state));
    active = state;
}

/**
 * Tear down the switch for the current runtime: detach its bus + idle subscriptions, drop its
 * pending/current state, clear the reactors, and reset the gauge (a fresh runtime starts with a clean
 * gauge). Called from the runtime's shutdown hook and on a failed boot.
 */
export function clearAgentSwitch(): void {
    if (active) active.detach();
    active = null;
    stateListeners.clear();
    inFlightWork.clear();
}

/**
 * Apply — or schedule — an agent model or effort change on the LIVE runtime. Assumes the
 * caller already persisted the pick to `models.agents.<agent>` and `models.efforts.<agent>` (config is the durable truth; this handles
 * only the runtime application). Returns `applied` when the change took effect immediately (the gauge
 * was idle, or the model already matched), or `scheduled` when it was recorded pending because agent
 * work is in flight — it will apply the moment the last in-flight work settles. A change requested with
 * no live runtime is reported `scheduled`: nothing runs to apply it to, and the next boot reads the
 * persisted config.
 */
export function requestAgentModelChange(agent: AgentName, selection: AgentSelection): { status: "applied" } | { status: "scheduled" } {
    const state = active;
    if (!state) return { status: "scheduled" };

    // Already on this selection: clear any stale pending for the agent and report applied — the runtime
    // needs no work, and a lingering pending would misreport the agent as mid-switch.
    if (sameSelection(state.current[agent], selection) && !state.pending.has(agent)) return { status: "applied" };
    if (sameSelection(state.current[agent], selection)) {
        state.pending.delete(agent);
        notifyStateChange();
        return { status: "applied" };
    }

    if (isAgentWorkIdle()) {
        applyAgent(state, agent, selection);
        notifyStateChange();
        return { status: "applied" };
    }
    state.pending.set(agent, selection);
    notifyStateChange();
    return { status: "scheduled" };
}

/**
 * The model each agent is CURRENTLY running — the live authority the status surface renders (it tracks
 * swaps, unlike the boot store's one-time snapshot). Empty strings before a runtime installs (the
 * palette/status are boot-gated, so callers see real values).
 */
export function currentAgentModels(): Record<AgentName, string> {
    if (!active) return { conversation: "", sandbox: "", observer: "" };
    const { conversation, sandbox, observer } = active.current;
    return { conversation: conversation.model, sandbox: sandbox.model, observer: observer.model };
}

/** The connection that the live runtime booted on, or `null` before a runtime installs. The config can already name a different one. */
export function liveModelConnection(): ResolvedModelConnection | null {
    return active?.wiring.connection ?? null;
}

/** The effort each agent is CURRENTLY running, or `null` before a runtime installs. */
export function currentAgentEfforts(): Record<AgentName, AgentEffort> | null {
    if (!active) return null;
    const { conversation, sandbox, observer } = active.current;
    return { conversation: conversation.effort, sandbox: sandbox.effort, observer: observer.effort };
}

/**
 * The agents with a selection persisted but not yet applied to the live runtime (a switch scheduled
 * behind in-flight work), as a readonly snapshot. Empty when nothing is pending.
 */
export function pendingAgentSelections(): ReadonlyMap<AgentName, AgentSelection> {
    if (!active) return new Map();
    return new Map(active.pending);
}

/**
 * Subscribe to agent-state changes (a swap applied, or a selection scheduled/cleared) with a plain
 * callback — the TUI adapts this to Solid itself. Returns an unsubscribe. Fires AFTER the state has
 * updated, so a handler reads the new {@link currentAgentModels}/{@link pendingAgentSelections}.
 */
export function onAgentStateChange(cb: () => void): () => void {
    stateListeners.add(cb);
    return () => {
        stateListeners.delete(cb);
    };
}
