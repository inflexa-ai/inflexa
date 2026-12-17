import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ok, okAsync, type Result } from "neverthrow";
import type { ChatFrame } from "@inflexa-ai/harness/contracts/index.js";

import type { ThreadStreamEvent } from "../../api/conversation.ts";
import type { ClientError } from "../../client/api.ts";
import { commands } from "../commands.tsx";
import { openThreadStream, resetHotState, type ThreadStreamOpts } from "../hooks/conversation.ts";
import { __resetDetailPaneForTest, detailTop } from "../hooks/detail_pane.ts";
import type { Workspace } from "../contexts/workspace.ts";
import { streamOf } from "../../test_support/stream.ts";

const source = { agentId: "tui-chat", callPath: ["tui-chat"] };

/** The events of the stream of a thread, as the client reads them off the server, then a stream that stays open. */
async function* eventsOf(events: readonly ThreadStreamEvent[]): AsyncGenerator<Result<ThreadStreamEvent, ClientError>> {
    yield* streamOf(events.map((event) => ok(event)));
    await new Promise(() => undefined);
}

function unexpected(name: string): () => never {
    return () => {
        throw new Error(`the test did not expect a call of ${name}`);
    };
}

describe("plan.explore-steps", () => {
    beforeEach(() => {
        resetHotState();
        __resetDetailPaneForTest();
    });
    afterEach(() => {
        resetHotState();
        __resetDetailPaneForTest();
    });

    test("is hidden without a plan, then opens the latest plan in the common detail pane", async () => {
        const workspace: Workspace = {
            analysis: null,
            sessionId: "session-1",
            workingDir: "/work",
            project: null,
            anchor: null,
            itemCount: null,
            openDialog: () => {},
            closeDialog: () => {},
            openSession: () => {},
            refreshScope: () => Promise.resolve(),
            quit: async () => {},
        };
        const command = commands.find((candidate) => candidate.id === "plan.explore-steps");
        expect(command).toBeDefined();
        if (!command) return;
        expect(command.enabled?.(workspace)).toBe(false);

        // The server streams the plan part of the turn, then its `finish` frame. A part frame is flat on
        // the wire: `{ type, ...data, source }`.
        const plan = {
            type: "data-plan",
            source,
            id: "plan-card-1",
            planId: "pln-00000001",
            title: "Branching plan",
            steps: [
                {
                    id: "T1S1",
                    name: "Load inputs",
                    agent: "analyst",
                    question: "Which inputs are valid?",
                    acceptance_criteria: ["Inputs validated"],
                    depends_on: [],
                    maxSteps: 30,
                },
            ],
        } satisfies ChatFrame;
        const events = [
            { type: "turn-started", turnId: "turn-1", origin: "user", openedAt: "2026-10-02T00:00:00.000Z", cursor: "c1" },
            { type: "frame", turnId: "turn-1", frame: plan, cursor: "c2" },
            { type: "frame", turnId: "turn-1", frame: { type: "finish", source, finishReason: "stop" }, cursor: "c3" },
            { type: "turn-ended", turnId: "turn-1", outcome: "done", cursor: "c4" },
        ] satisfies ThreadStreamEvent[];
        let ended!: () => void;
        const turnEnded = new Promise<void>((resolve) => {
            ended = resolve;
        });
        const opts: ThreadStreamOpts = {
            streamThread: () => okAsync(eventsOf(events)),
            fetchBackground: () => okAsync({ items: [], total: 0, page: 0, perPage: 0, hasMore: false }),
            fetchAgents: () => okAsync({ agents: [], total: 0, page: 0, perPage: 0, hasMore: false }),
            fetchTurn: () => {
                ended();
                return okAsync({
                    turnId: "turn-1",
                    threadId: "session-1",
                    analysisId: "analysis-1",
                    status: "done",
                    startedAt: "2026-10-02T00:00:00.000Z",
                    opened: true,
                });
            },
            sleep: unexpected("sleep"),
        };
        void openThreadStream("analysis-1", "session-1", opts);
        await turnEnded;
        await Promise.sleep(0);
        expect(command.enabled?.(workspace)).toBe(true);

        await command.run(workspace);
        const frame = detailTop();
        expect(frame?.kind).toBe("plan");
        if (frame?.kind !== "plan") return;
        expect(frame.planId).toBe("pln-00000001");
        expect(frame.fallback?.title).toBe("Branching plan");
        expect(frame.fallback?.steps[0]?.name).toBe("Load inputs");
    });
});
