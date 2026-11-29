import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fixedTurnAgent, type AgentDefinition, type AgentSession, type ChatProvider, type ChatTurns, type RunProvenanceEvent } from "@inflexa-ai/harness";

import { Bus } from "../../../lib/bus.ts";
import type { StampedEvent } from "../../../types/events.ts";
import { createSwappableSandboxEmitters } from "../prov_bridge.ts";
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
    noteDataProfileState,
    onAgentStateChange,
    pendingAgentSelections,
    requestAgentModelChange,
    agentProviderInner,
    type AgentSelection,
    type SwappableChatProvider,
} from "../agent_switch.ts";
import type { AgentEffort } from "../config.ts";
import { present } from "../../../lib/present.ts";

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

// Install a switch over faked wiring. `swapSandboxEmitters` matches `runtime.ts`'s realization: it
// delegates to a REAL {@link createSwappableSandboxEmitters} holder, and the returned emit helpers read
// that holder's stable emitter at call time — so an event emitted before a swap carries the old name and
// one after carries the new, exactly as an in-flight run's steps vs. a post-swap run's steps would.
function setup(
    models: { conversation: string; sandbox: string; utility: string } = {
        conversation: "claude-conv",
        sandbox: "claude-sand",
        utility: "claude-utility",
    },
): {
    swappable: Record<"conversation" | "sandbox" | "utility", SwappableChatProvider>;
    rebuildCount: () => number;
    emitterSwapNames: string[];
    emitRunStarted: (runId: string) => void;
    emitRunCompleted: (runId: string) => void;
    emitStepCompleted: () => void;
} {
    const swappable = {
        conversation: createSwappableProvider(fakeProvider(sel(models.conversation))),
        sandbox: createSwappableProvider(fakeProvider(sel(models.sandbox))),
        utility: createSwappableProvider(fakeProvider(sel(models.utility))),
    };
    const emitters = createSwappableSandboxEmitters(`anthropic/${models.sandbox}`);
    const emitterSwapNames: string[] = [];
    let rebuilds = 0;

    installAgentSwitch({
        swappable,
        rebuildProvider: (selection) => {
            rebuilds += 1;
            return fakeProvider(selection);
        },
        // `runtime.ts` realizes this seam as `emitters.swap(name)`; the fake delegates to the SAME real
        // holder so the emit helpers below read through the stable delegating handle the boot injects.
        // `emitterSwapNames` is a test-observation layered on top (proving the controller called the seam
        // with the composed name), never a substitute for the holder's own swap.
        swapSandboxEmitters: (name) => {
            emitterSwapNames.push(name);
            emitters.swap(name);
        },
        modelProvider: "anthropic",
        initialSelections: {
            conversation: sel(models.conversation),
            sandbox: sel(models.sandbox),
            utility: sel(models.utility),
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
    const stepCompleted: RunProvenanceEvent = {
        type: "step_completed",
        analysisId: "an-1",
        runId: "run-1",
        stepId: "step-1",
        status: "completed",
        atMs: 5,
    };

    return {
        swappable,
        rebuildCount: () => rebuilds,
        emitterSwapNames,
        emitRunStarted: (runId) => emitters.emitProvenance(runStarted(runId)),
        emitRunCompleted: (runId) => emitters.emitProvenance(runCompleted(runId)),
        emitStepCompleted: () => emitters.emitProvenance(stepCompleted),
    };
}

// Bus spy — capture every emitted event so a `prov.step_completed`'s recorded model can be asserted
// across a swap. Always detach in cleanup so no listener leaks across tests.
let captured: StampedEvent[] = [];
function spy(event: StampedEvent): void {
    captured.push(event);
}

function lastStepModel(): string {
    const step = [...captured].reverse().find((e) => e.type === "prov.step_completed");
    if (step === undefined) throw new Error("no prov.step_completed captured");
    return step.model;
}

beforeEach(() => {
    __resetGaugeForTest();
    clearAgentSwitch();
    captured = [];
    Bus.on("inflexa", spy);
});
afterEach(() => {
    Bus.off("inflexa", spy);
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

    test("a data profile reported running holds the gauge busy until reported settled (indeterminate defers)", () => {
        setup();
        noteDataProfileState("an-1", true);
        expect(isAgentWorkIdle()).toBe(false);
        noteDataProfileState("an-1", false);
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
    test("switching the sandbox model while idle applies now, rebuilds the provider, and re-stamps the emitters", () => {
        const h = setup();
        const result = requestAgentModelChange("sandbox", sel("claude-new"));

        expect(result).toEqual({ status: "applied" });
        expect(agentModel(h.swappable.sandbox)).toBe("claude-new");
        expect(currentAgentModels().sandbox).toBe("claude-new");
        expect(h.emitterSwapNames).toEqual(["anthropic/claude-new"]);
        // The next step records the NEW name.
        h.emitStepCompleted();
        expect(lastStepModel()).toBe("anthropic/claude-new");
    });

    test("switching the chat model while idle re-points only the conversation agent (not sandbox, no emitter swap)", () => {
        const h = setup({
            conversation: "same-model",
            sandbox: "same-model",
            utility: "same-model",
        });
        const sandboxInnerBefore = agentProviderInner(h.swappable.sandbox);

        const result = requestAgentModelChange("conversation", sel("claude-chat-new"));

        expect(result).toEqual({ status: "applied" });
        expect(agentModel(h.swappable.conversation)).toBe("claude-chat-new");
        // The sandbox agent's inner is untouched (independent per-agent handles) and no emitter swapped
        // (the conversation agent drives no provenance).
        expect(agentProviderInner(h.swappable.sandbox)).toBe(sandboxInnerBefore);
        expect(h.emitterSwapNames).toEqual([]);
    });

    test("switching utility while idle repoints only utility and never swaps sandbox provenance emitters", () => {
        const h = setup({
            conversation: "same-model",
            sandbox: "same-model",
            utility: "same-model",
        });
        const conversationBefore = agentProviderInner(h.swappable.conversation);
        const sandboxBefore = agentProviderInner(h.swappable.sandbox);

        expect(requestAgentModelChange("utility", sel("claude-utility-new"))).toEqual({
            status: "applied",
        });

        expect(agentModel(h.swappable.utility)).toBe("claude-utility-new");
        expect(agentProviderInner(h.swappable.conversation)).toBe(conversationBefore);
        expect(agentProviderInner(h.swappable.sandbox)).toBe(sandboxBefore);
        expect(h.emitterSwapNames).toEqual([]);
    });

    test("selecting the model an agent already runs is a no-op that reports applied without a rebuild", () => {
        const h = setup();
        const result = requestAgentModelChange("sandbox", sel("claude-sand"));

        expect(result).toEqual({ status: "applied" });
        expect(h.rebuildCount()).toBe(0);
        expect(pendingAgentSelections().size).toBe(0);
    });

    test("an effort-only change while idle rebuilds the provider at the new effort and keeps the provenance emitters", () => {
        const h = setup();
        const result = requestAgentModelChange("sandbox", sel("claude-sand", "high"));

        expect(result).toEqual({ status: "applied" });
        expect(h.rebuildCount()).toBe(1);
        expect(agentModel(h.swappable.sandbox)).toBe("claude-sand");
        expect(agentEffort(h.swappable.sandbox)).toBe("high");
        expect(currentAgentEfforts()).toEqual({
            conversation: "medium",
            sandbox: "high",
            utility: "medium",
        });
        // The provenance name carries the model only, thus the emitters stay.
        expect(h.emitterSwapNames).toEqual([]);
    });
});

describe("agent switch — busy schedules, then lands at settlement", () => {
    test("a switch behind a run is scheduled; the in-flight run records the OLD model, post-swap steps the NEW", () => {
        const h = setup();
        h.emitRunStarted("run-1");

        // The in-flight run's steps still record the model that started it.
        h.emitStepCompleted();
        expect(lastStepModel()).toBe("anthropic/claude-sand");

        const result = requestAgentModelChange("sandbox", sel("claude-next"));
        expect(result).toEqual({ status: "scheduled" });
        expect(pendingAgentSelections().get("sandbox")).toEqual(sel("claude-next"));
        // Not yet applied — the provider still delegates to the old inner and no emitter re-stamped.
        expect(agentModel(h.swappable.sandbox)).toBe("claude-sand");
        expect(h.emitterSwapNames).toEqual([]);

        // The run settles → last in-flight work gone → the pending switch lands.
        h.emitRunCompleted("run-1");
        expect(agentModel(h.swappable.sandbox)).toBe("claude-next");
        expect(currentAgentModels().sandbox).toBe("claude-next");
        expect(pendingAgentSelections().size).toBe(0);
        // Subsequent steps record the NEW name.
        h.emitStepCompleted();
        expect(lastStepModel()).toBe("anthropic/claude-next");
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

    test("a utility switch waits for the chat turn that may be using it for routing", () => {
        const h = setup();
        const leaveTurn = enterChatTurn();

        expect(requestAgentModelChange("utility", sel("claude-utility-next"))).toEqual({
            status: "scheduled",
        });
        expect(agentModel(h.swappable.utility)).toBe("claude-utility");
        expect(pendingAgentSelections().get("utility")).toEqual(sel("claude-utility-next"));

        leaveTurn();
        expect(agentModel(h.swappable.utility)).toBe("claude-utility-next");
        expect(pendingAgentSelections().has("utility")).toBe(false);
    });

    // The gesture under test: switching the chat model WHILE a response streams. This drives the actual
    // TUI turn engine (`runChatTurn`,
    // which `conversation.send` awaits) — NOT a bare `enterChatTurn` — with a multi-chunk streaming
    // provider, and requests the switch from INSIDE the stream. It proves the gauge bracket the real
    // engine installs holds for the WHOLE streamed turn: the switch defers, the in-flight provider inner
    // is never re-pointed mid-stream, every chunk is delivered untruncated, and the swap lands only after
    // the turn settles. This is the level the (non-)defect lives at — the request path, not presentation.
    test("switching mid-stream through the real runChatTurn never truncates the stream; the swap lands after the turn", async () => {
        const h = setup();

        const emitted: string[] = [];
        // Snapshotted at the instant the switch is requested mid-stream, so the assertions can prove the
        // gauge was busy and the provider inner untouched AT THAT MOMENT (not merely by the end). An array
        // (not a `let … | null`) so control-flow narrowing doesn't collapse the closure-written value to null.
        const midStream: { status: string; idle: boolean; innerModel: string }[] = [];

        // Chat turns standing in for the harness: the read streams several text deltas with an await
        // between each (a real network stream yields to the loop), and at the third delta requests the
        // chat-model switch — the reported gesture. The awaits ensure the switch is requested while the
        // turn is genuinely mid-flight, inside `runChatTurn`'s gauge bracket.
        const chunks = ["Each ", "analysis ", "row ", "carries ", "a slug."];
        const source = { agentId: "conv", callPath: ["conv"] };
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
            open: () => Promise.resolve({ kind: "started", turnId: "turn-1", agent: fixedTurnAgent(conversationAgent) }),
            async *read() {
                for (let i = 0; i < chunks.length; i++) {
                    await Promise.resolve();
                    yield { type: "text-delta", text: present(chunks[i]), source };
                    emitted.push(present(chunks[i]));
                    if (i === 2) {
                        const result = requestAgentModelChange("conversation", sel("claude-mid-stream"));
                        midStream.push({
                            status: result.status,
                            idle: isAgentWorkIdle(),
                            innerModel: agentModel(h.swappable.conversation),
                        });
                    }
                }
            },
            stop: () => Promise.resolve(),
            answer: () => Promise.resolve("not_found"),
            outcome: () =>
                Promise.resolve({
                    status: "done",
                    finishReason: "stop",
                    opened: true,
                    durationMs: 0,
                    fallbackText: chunks.join(""),
                }),
        };

        const outcome = await runChatTurn(
            {
                chatTurns,
                session: buildChatSession("an-1", "t-1"),
                emit: () => {},
                signal: new AbortController().signal,
                analysisId: "an-1",
                threadId: "t-1",
                userInput: "?",
            },
            // No identity: this case is about the model switch, thus the turn stamps no author.
            { readAuthor: () => null },
        );

        // The stream ran to completion — every chunk delivered, none dropped.
        expect(emitted).toEqual(chunks);
        expect(outcome.kind).toBe("ok");
        // Mid-stream: the gauge was BUSY (the real bracket held), so the switch was SCHEDULED and the
        // in-flight provider inner was NEVER re-pointed — no request observed a mid-flight model change.
        expect(midStream).toEqual([{ status: "scheduled", idle: false, innerModel: "claude-conv" }]);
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

    test("a switch behind a running data profile schedules, then lands when the profile is reported settled", () => {
        const h = setup();
        noteDataProfileState("an-1", true);

        expect(requestAgentModelChange("sandbox", sel("claude-after-profile"))).toEqual({
            status: "scheduled",
        });
        expect(agentModel(h.swappable.sandbox)).toBe("claude-sand");

        noteDataProfileState("an-1", false);
        expect(agentModel(h.swappable.sandbox)).toBe("claude-after-profile");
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
        expect(currentAgentModels()).toEqual({ conversation: "", sandbox: "", utility: "" });
        expect(currentAgentEfforts()).toBeNull();
        expect(pendingAgentSelections().size).toBe(0);
    });
});
