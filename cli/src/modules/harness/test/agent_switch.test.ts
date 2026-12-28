import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fixedTurnAgent, type AgentDefinition, type AgentSession, type ChatProvider, type ChatTurns, type RunProvenanceEvent } from "@inflexa-ai/harness";

import { repliesOf } from "../../../test_support/prov_events.ts";
import { createRunProvenanceEmitter } from "../prov_bridge.ts";
import { buildChatSession, runChatTurn } from "../turn.ts";
import {
    __resetGaugeForTest,
    clearAgentSwitch,
    createSwappableProvider,
    currentAgentEfforts,
    currentAgentModels,
    enterChatTurn,
    installAgentSwitch,
    isAgentWorkIdle,
    onAgentStateChange,
    pendingAgentSelections,
    requestAgentModelChange,
    agentProviderInner,
    type AgentSelection,
    type SwappableChatProvider,
} from "../agent_switch.ts";
import type { AgentEffort } from "../config.ts";

// A provider stub tagged (in `TAGS`) with its bound model and effort so a swap is observable by identity. The switch
// only rebuilds and swaps handles, and never binds a model, thus `bind` refuses and names the inner that
// it reached — the one test that binds reads which inner the handle delegated to from that refusal.
const TAGS = new WeakMap<ChatProvider, AgentSelection>();
function fakeProvider({ model, effort }: AgentSelection): ChatProvider {
    const provider: ChatProvider = {
        capabilities: { toolCalling: true },
        bind: () => {
            throw new Error(`bind reached ${model}`);
        },
    };
    TAGS.set(provider, { model, effort });
    return provider;
}

function tagOf(handle: SwappableChatProvider): AgentSelection {
    const tag = TAGS.get(agentProviderInner(handle));
    if (tag === undefined) throw new Error("the handle does not delegate to a provider of fakeProvider");
    return tag;
}

/** Read the bound model of the inner provider an agent's swappable handle currently delegates to. */
function agentModel(handle: SwappableChatProvider): string {
    return tagOf(handle).model;
}

/** Read the bound effort of the inner provider an agent's swappable handle currently delegates to. */
function agentEffort(handle: SwappableChatProvider): AgentEffort {
    return tagOf(handle).effort;
}

/** A selection at the effort `setup` boots each agent on, unless the case names another. */
function sel(model: string, effort: AgentEffort = "medium"): AgentSelection {
    return { model, effort };
}

// Install a switch over faked wiring. The run events go through the real emitter, thus the gauge reads the real bus members.
function setup(
    models: { conversation: string; sandbox: string; observer: string } = {
        conversation: "claude-conv",
        sandbox: "claude-sand",
        observer: "claude-small",
    },
): {
    swappable: Record<"conversation" | "sandbox" | "observer", SwappableChatProvider>;
    rebuildCount: () => number;
    emitRunStarted: (runId: string) => void;
    emitRunCompleted: (runId: string) => void;
} {
    const swappable = {
        conversation: createSwappableProvider(fakeProvider(sel(models.conversation))),
        sandbox: createSwappableProvider(fakeProvider(sel(models.sandbox))),
        observer: createSwappableProvider(fakeProvider(sel(models.observer))),
    };
    const emitRunEvent = createRunProvenanceEmitter(repliesOf("anthropic"));
    let rebuilds = 0;

    installAgentSwitch({
        swappable,
        rebuildProvider: (selection) => {
            rebuilds += 1;
            return fakeProvider(selection);
        },
        connection: { mode: "cliproxy", provider: "anthropic", agents: {} },
        initialSelections: {
            conversation: sel(models.conversation),
            sandbox: sel(models.sandbox),
            observer: sel(models.observer),
        },
    });

    const runStarted = (runId: string): RunProvenanceEvent => ({
        type: "run_started",
        analysisId: "an-1",
        runId,
        planSummary: "p",
        stepCount: 1,
        atMs: 1,
    });
    const runCompleted = (runId: string): RunProvenanceEvent => ({
        type: "run_completed",
        analysisId: "an-1",
        runId,
        status: "completed",
        atMs: 9,
        durationMs: 8,
    });
    return {
        swappable,
        rebuildCount: () => rebuilds,
        emitRunStarted: (runId) => emitRunEvent(runStarted(runId)),
        emitRunCompleted: (runId) => emitRunEvent(runCompleted(runId)),
    };
}

beforeEach(() => {
    __resetGaugeForTest();
    clearAgentSwitch();
});
afterEach(() => {
    clearAgentSwitch();
    __resetGaugeForTest();
});

describe("agent-work gauge", () => {
    test("a chat turn holds the gauge busy until its bracket settles", () => {
        expect(isAgentWorkIdle()).toBe(true);
        const leave = enterChatTurn();
        expect(isAgentWorkIdle()).toBe(false);
        leave();
        expect(isAgentWorkIdle()).toBe(true);
        // A second leave is a no-op — the bracket cannot drive the gauge below the work actually present.
        leave();
        expect(isAgentWorkIdle()).toBe(true);
    });

    test("runs are tracked by the run bus: started ⇒ busy, completed ⇒ idle", () => {
        const h = setup();
        expect(isAgentWorkIdle()).toBe(true);
        h.emitRunStarted("run-1");
        expect(isAgentWorkIdle()).toBe(false);
        h.emitRunCompleted("run-1");
        expect(isAgentWorkIdle()).toBe(true);
    });
});

describe("the swappable provider", () => {
    test("binds through the inner that it holds at the time of the call, thus a held handle follows a swap", () => {
        const handle = createSwappableProvider(fakeProvider(sel("claude-before")));
        const session: AgentSession = {
            ...buildChatSession("an-1", "t-1"),
            provenance: { agentId: "conv", callPath: ["conv"] },
        };

        handle.swap(fakeProvider(sel("claude-after")));

        expect(() => handle.bind({ session, live: true })).toThrow("bind reached claude-after");
    });
    test("gives the provider of another model and the fallback model of its current inner", () => {
        const other = fakeProvider(sel("claude-other"));
        const inner: ChatProvider = {
            ...fakeProvider(sel("claude-before")),
            refusalFallbackModel: "claude-other",
            withModel: (modelId) => (modelId === "claude-other" ? other : inner),
        };
        const handle = createSwappableProvider(inner);

        expect(handle.refusalFallbackModel).toBe("claude-other");
        expect(handle.withModel?.("claude-other")).toBe(other);
    });

    test("gives itself back for the model of its inner and for an inner that serves one model only", () => {
        const inner: ChatProvider = {
            ...fakeProvider(sel("claude-before")),
            withModel: () => inner,
        };
        const handle = createSwappableProvider(inner);
        const single = createSwappableProvider(fakeProvider(sel("claude-before")));

        expect(handle.withModel?.("claude-before")).toBe(handle);
        expect(single.withModel?.("claude-other")).toBe(single);
    });
});

describe("agent switch — idle applies immediately", () => {
    test("switching the sandbox model while idle applies now and rebuilds the provider", () => {
        const h = setup();
        const result = requestAgentModelChange("sandbox", sel("claude-new"));

        expect(result).toEqual({ status: "applied" });
        expect(agentModel(h.swappable.sandbox)).toBe("claude-new");
        expect(currentAgentModels().sandbox).toBe("claude-new");
    });

    test("switching the chat model while idle re-points only the conversation agent", () => {
        const h = setup({
            conversation: "same-model",
            sandbox: "same-model",
            observer: "same-model",
        });
        const sandboxInnerBefore = agentProviderInner(h.swappable.sandbox);

        const result = requestAgentModelChange("conversation", sel("claude-chat-new"));

        expect(result).toEqual({ status: "applied" });
        expect(agentModel(h.swappable.conversation)).toBe("claude-chat-new");
        // The sandbox agent's inner is untouched (independent per-agent handles).
        expect(agentProviderInner(h.swappable.sandbox)).toBe(sandboxInnerBefore);
    });

    test("selecting the model an agent already runs is a no-op that reports applied without a rebuild", () => {
        const h = setup();
        const result = requestAgentModelChange("sandbox", sel("claude-sand"));

        expect(result).toEqual({ status: "applied" });
        expect(h.rebuildCount()).toBe(0);
        expect(pendingAgentSelections().size).toBe(0);
    });

    test("an effort-only change while idle rebuilds the provider at the new effort", () => {
        const h = setup();
        const result = requestAgentModelChange("sandbox", sel("claude-sand", "high"));

        expect(result).toEqual({ status: "applied" });
        expect(h.rebuildCount()).toBe(1);
        expect(agentModel(h.swappable.sandbox)).toBe("claude-sand");
        expect(agentEffort(h.swappable.sandbox)).toBe("high");
        expect(currentAgentEfforts()).toEqual({
            conversation: "medium",
            sandbox: "high",
            observer: "medium",
        });
    });
});

describe("agent switch — busy schedules, then lands at settlement", () => {
    test("a switch behind a run is scheduled, and it lands when the run settles", () => {
        const h = setup();
        h.emitRunStarted("run-1");

        const result = requestAgentModelChange("sandbox", sel("claude-next"));
        expect(result).toEqual({ status: "scheduled" });
        expect(pendingAgentSelections().get("sandbox")).toEqual(sel("claude-next"));
        // Not yet applied — the provider still delegates to the old inner.
        expect(agentModel(h.swappable.sandbox)).toBe("claude-sand");

        // The run settles → last in-flight work gone → the pending switch lands.
        h.emitRunCompleted("run-1");
        expect(agentModel(h.swappable.sandbox)).toBe("claude-next");
        expect(currentAgentModels().sandbox).toBe("claude-next");
        expect(pendingAgentSelections().size).toBe(0);
    });

    test("a switch behind a streaming chat turn defers to the turn boundary", () => {
        const h = setup();
        const leaveTurn = enterChatTurn();

        const result = requestAgentModelChange("conversation", sel("claude-chat-next"));
        expect(result).toEqual({ status: "scheduled" });
        expect(agentModel(h.swappable.conversation)).toBe("claude-conv");

        // The turn finishes → the swap lands before the next turn begins.
        leaveTurn();
        expect(agentModel(h.swappable.conversation)).toBe("claude-chat-next");
        expect(pendingAgentSelections().size).toBe(0);
    });

    // The gesture under test: switching the chat model WHILE a turn runs. This drives the actual turn engine of the
    // server (`runChatTurn`) — NOT a bare `enterChatTurn` — and requests the switch from INSIDE the turn. It proves the
    // gauge bracket the real engine installs holds for the WHOLE turn: the switch defers, the in-flight provider inner
    // is never re-pointed mid-turn, and the swap lands only after the turn settles.
    test("switching mid-turn through the real runChatTurn schedules the swap; it lands after the turn", async () => {
        const h = setup();

        // Snapshotted at the instant the switch is requested mid-turn, so the assertions can prove the
        // gauge was busy and the provider inner untouched AT THAT MOMENT (not merely by the end). An array
        // (not a `let … | null`) so control-flow narrowing doesn't collapse the closure-written value to null.
        const midTurn: { status: string; idle: boolean; innerModel: string }[] = [];

        // Chat turns standing in for the harness: the wait for the outcome yields to the loop, and requests the
        // chat-model switch while the turn is genuinely mid-flight, inside `runChatTurn`'s gauge bracket.
        const conversationAgent: AgentDefinition = {
            id: "conv",
            systemPrompt: "",
            model: "claude-conv",
            tools: [],
            maxIterations: 1,
        };
        const chatTurns: ChatTurns = {
            stopCall: () => Promise.resolve({ kind: "not_found" }),
            readCall: async function* () {},
            open: () => Promise.resolve({ kind: "started", turnId: "turn-1", itemId: "m-1", agent: fixedTurnAgent(conversationAgent) }),
            async *read() {},
            backgroundOf: () => Promise.resolve([]),
            instancesOf: () => Promise.resolve([]),
            async *readThread() {},
            withdraw: () => Promise.resolve({ kind: "not_found" }),
            interrupt: () => Promise.resolve({ kind: "not_found" }),
            threadCursor: () => Promise.resolve({ turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 }),
            attentionOf: () => Promise.resolve(null),
            stop: () => Promise.resolve(),
            answer: () => Promise.resolve("not_found"),
            outcome: async () => {
                await Promise.resolve();
                const result = requestAgentModelChange("conversation", sel("claude-mid-stream"));
                midTurn.push({ status: result.status, idle: isAgentWorkIdle(), innerModel: agentModel(h.swappable.conversation) });
                await Promise.resolve();
                return { status: "done", finishReason: "stop", opened: true, durationMs: 0, fallbackText: "done" };
            },
        };

        const outcome = await runChatTurn(
            {
                chatTurns,
                session: buildChatSession("an-1", "t-1"),
                signal: new AbortController().signal,
                analysisId: "an-1",
                threadId: "t-1",
                messageId: "m-1",
                userInput: "?",
            },
            // No identity: this case is about the model switch, thus the turn stamps no author.
            { readAuthor: () => null },
        );

        expect(outcome.kind).toBe("ok");
        // Mid-turn: the gauge was BUSY (the real bracket held), so the switch was SCHEDULED and the
        // in-flight provider inner was NEVER re-pointed — no request observed a mid-flight model change.
        expect(midTurn).toEqual([{ status: "scheduled", idle: false, innerModel: "claude-conv" }]);
        // The swap lands only once the turn's bracket settles, before any next turn.
        expect(isAgentWorkIdle()).toBe(true);
        expect(agentModel(h.swappable.conversation)).toBe("claude-mid-stream");
        expect(currentAgentModels().conversation).toBe("claude-mid-stream");
        expect(pendingAgentSelections().size).toBe(0);
    });

    test("the swap waits for the LAST in-flight work, not the first to settle", () => {
        const h = setup();
        const leaveTurn = enterChatTurn();
        h.emitRunStarted("run-1");

        requestAgentModelChange("sandbox", sel("claude-last"));
        expect(pendingAgentSelections().get("sandbox")).toEqual(sel("claude-last"));

        // Chat turn ends, but the run is still in flight → still pending.
        leaveTurn();
        expect(agentModel(h.swappable.sandbox)).toBe("claude-sand");
        expect(pendingAgentSelections().size).toBe(1);

        // The run settles → now idle → applied.
        h.emitRunCompleted("run-1");
        expect(agentModel(h.swappable.sandbox)).toBe("claude-last");
        expect(pendingAgentSelections().size).toBe(0);
    });

    test("an effort-only change behind a chat turn is scheduled, then lands at the turn boundary", () => {
        const h = setup();
        const leaveTurn = enterChatTurn();

        expect(requestAgentModelChange("conversation", sel("claude-conv", "xhigh"))).toEqual({
            status: "scheduled",
        });
        expect(pendingAgentSelections().get("conversation")).toEqual(sel("claude-conv", "xhigh"));
        expect(agentEffort(h.swappable.conversation)).toBe("medium");

        leaveTurn();
        expect(agentEffort(h.swappable.conversation)).toBe("xhigh");
        expect(currentAgentEfforts()?.conversation).toBe("xhigh");
        expect(pendingAgentSelections().size).toBe(0);
    });
});

describe("agent switch — state notifications + no active runtime", () => {
    test("onAgentStateChange fires on schedule and on apply", () => {
        const h = setup();
        let notifications = 0;
        const unsub = onAgentStateChange(() => {
            notifications += 1;
        });

        h.emitRunStarted("run-1");
        requestAgentModelChange("sandbox", sel("claude-x")); // scheduled → 1 notify
        expect(notifications).toBe(1);
        h.emitRunCompleted("run-1"); // applied at idle → 1 notify
        expect(notifications).toBe(2);

        unsub();
        requestAgentModelChange("conversation", sel("claude-y")); // idle apply, but unsubscribed
        expect(notifications).toBe(2);
    });

    test("a change requested with no live runtime reports scheduled (config persists it for next boot)", () => {
        // No `installAgentSwitch` this test — the beforeEach cleared any prior controller.
        expect(requestAgentModelChange("sandbox", sel("whatever"))).toEqual({
            status: "scheduled",
        });
        expect(currentAgentModels()).toEqual({ conversation: "", sandbox: "", observer: "" });
        expect(currentAgentEfforts()).toBeNull();
        expect(pendingAgentSelections().size).toBe(0);
    });
});
