import { describe, test, expect } from "bun:test";
import { wrapLanguageModel, type ModelMessage } from "ai";
import { okAsync } from "neverthrow";

import { assembleMessages, memoryOrgGuard, memoryViewStateOf, reauthorizeMemoryCards, type AssembleMessagesArgs } from "../message-assembly.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { presentAt, presentFirst, presentLast } from "../../lib/present.js";
import { contextRecordOf, isSyntheticUserMessage } from "../../memory/ai-sdk-message-storage.js";
import type { MemoryContextRecord, MemoryPort, MemoryReadTurnInput } from "../../memory/port.js";
import type { ThreadHistory } from "../../memory/thread-history.js";
import { NOT_RUN_TOOL_RESULT } from "../../memory/tool-call-integrity.js";
import { liveIdentity, turnCredentials } from "../../loop/turn-credentials.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { NO_PINNED_FINDINGS } from "../../workspace/pinned-findings.js";

const CARD_TEXT = "[Analysis memory]\nNo adopted goal yet.";
const ROSTER = "[Agent Roster]\nThe agents of this conversation. Each one keeps its context between your messages.\n- planner-1: idle, 1 report(s)";

function stubHistory(window: ModelMessage[]): ThreadHistory {
    const unreachable = (): never => {
        throw new Error("this history stub serves loadRecent only");
    };
    return {
        appendTurn: () => okAsync(undefined),
        writeTurn: unreachable,
        loadRecent: () => okAsync(window),
        loadAll: () => okAsync([]),
        loadPage: unreachable,
        loadMessage: unreachable,
        retractLastTurn: unreachable,
        latestSeq: unreachable,
        latestTurnAt: unreachable,
        countUserTurnsAfter: unreachable,
    };
}

const SEED = "the report brief";
const RECENT = "a recent turn";

/**
 * A store that stands in for a compacted thread: the seed message stays in front
 * of the view only when the read keeps the first turn.
 */
function seedKeepingHistory(): ThreadHistory {
    return {
        ...stubHistory([]),
        loadRecent: (_threadId, options) =>
            okAsync(
                options?.keepFirstTurn === true
                    ? [
                          { role: "user", content: SEED },
                          { role: "user", content: RECENT },
                      ]
                    : [{ role: "user", content: RECENT }],
            ),
    };
}

function stubMemory(
    opts: {
        readonly cardText?: string;
        readonly cardCursor?: number;
        readonly cardSeen?: readonly string[];
        readonly delta?: MemoryContextRecord | null;
        readonly onReadTurn?: (input: MemoryReadTurnInput) => void;
        /** The preferences of `user-1`, by organization. */
        readonly preferences?: Readonly<Record<string, readonly string[]>>;
    } = {},
): MemoryPort {
    const unreachable = (): never => {
        throw new Error("this memory stub serves readTurn only");
    };
    const cardText = opts.cardText ?? CARD_TEXT;
    const cardCursor = opts.cardCursor ?? 0;
    const cardSeen = opts.cardSeen ?? [];
    return {
        write: unreachable,
        recall: ({ scope }) => {
            if (scope.kind !== "user") return unreachable();
            const texts = scope.userId === "user-1" ? (opts.preferences?.[scope.orgId] ?? []) : [];
            const hits = texts.map((text, i) => ({
                preference: {
                    id: `p-${i}`,
                    seq: i + 1,
                    orgId: scope.orgId,
                    userId: scope.userId,
                    text,
                    active: true,
                    at: "2026-12-27T00:00:00.000Z",
                    source: "stated" as const,
                    author: { kind: "person" as const, id: scope.userId },
                },
                score: 1,
            }));
            return okAsync({ kind: "user" as const, hits });
        },
        readView: unreachable,
        readTurn: (input) => {
            opts.onReadTurn?.(input);
            if (input.fresh) {
                return okAsync({
                    records: [{ kind: "memory-card", text: cardText, cursor: cardCursor, seenEntryIds: cardSeen }],
                    cursor: cardCursor,
                });
            }
            if (opts.delta !== undefined && opts.delta !== null) {
                return okAsync({ records: [opts.delta], cursor: opts.delta.cursor });
            }
            return okAsync({ records: [], cursor: input.cursor ?? 0 });
        },
    };
}

function contentText(m: ModelMessage): string {
    return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
}

describe("assembleMessages", () => {
    test("gives the view as the history, the user input, and then the agent roster and the memory card", async () => {
        const window: ModelMessage[] = [
            { role: "user", content: "earlier question" },
            { role: "assistant", content: "earlier answer" },
        ];
        const { history, userMessage, contextRecords } = await assembleMessages({
            threadId: "thread-1",
            threadType: "conversation",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "what is BRCA1?",
            rosterContext: ROSTER,
            history: stubHistory(window),
            memory: stubMemory(),
        });

        expect(history).toEqual(window);
        expect(userMessage.content).toBe("what is BRCA1?");
        expect(contextRecords.map(contentText)).toEqual([ROSTER, CARD_TEXT]);
    });

    test("the assembled sequence is a valid Anthropic message sequence", async () => {
        const { history, userMessage, contextRecords } = await assembleMessages({
            threadId: "thread-1",
            threadType: "conversation",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "hello",
            rosterContext: ROSTER,
            history: stubHistory([]),
            memory: stubMemory(),
        });
        const messages = [...history, userMessage, ...contextRecords];
        expect(presentFirst(messages).role).toBe("user");
        expect(isSyntheticUserMessage(presentFirst(messages))).toBe(false);
        expect(messages.length).toBe(3);
        expect(messages.every((m) => m.role === "user" || m.role === "assistant")).toBe(true);
    });

    test("redacts a secret in the user input", async () => {
        const seenInputs: MemoryReadTurnInput[] = [];
        const { userMessage } = await assembleMessages({
            threadId: "t",
            threadType: "conversation",
            analysisId: "a",
            userId: "user-1",
            userInput: "my key is AKIAIOSFODNN7EXAMPLE keep it safe",
            rosterContext: ROSTER,
            history: stubHistory([]),
            memory: stubMemory({ onReadTurn: (input) => seenInputs.push(input) }),
        });
        expect(userMessage.content).toContain("[REDACTED: AWS Access Key]");
        expect(userMessage.content).not.toContain("AKIAIOSFODNN7EXAMPLE");
        // Memory recall receives the redacted text, never the raw secret.
        expect(seenInputs[0]?.userMessage).toContain("[REDACTED: AWS Access Key]");
        expect(seenInputs[0]?.userMessage).not.toContain("AKIAIOSFODNN7EXAMPLE");
    });

    test("keeps user input free of credentials after character normalization", async () => {
        const seenInputs: MemoryReadTurnInput[] = [];
        const { userMessage } = await assembleMessages({
            threadId: "t",
            threadType: "conversation",
            analysisId: "a",
            userId: "user-1",
            userInput: "my key is AKIA\u0000IOSFODNN7EXAMPLE keep it safe",
            rosterContext: ROSTER,
            history: stubHistory([]),
            memory: stubMemory({ onReadTurn: (input) => seenInputs.push(input) }),
        });
        expect(userMessage.content).toBe("my key is [REDACTED: AWS Access Key] keep it safe");
        expect(seenInputs[0]?.userMessage).toBe("my key is [REDACTED: AWS Access Key] keep it safe");
    });

    test("keeps user input free of credentials across normalization", async () => {
        const seenInputs: MemoryReadTurnInput[] = [];
        const { userMessage } = await assembleMessages({
            threadId: "t",
            threadType: "conversation",
            analysisId: "a",
            userId: "user-1",
            userInput: "prefix\u0007AKIAIOSFODNN7EXAMPLE suffix",
            rosterContext: ROSTER,
            history: stubHistory([]),
            memory: stubMemory({ onReadTurn: (input) => seenInputs.push(input) }),
        });
        expect(userMessage.content).toBe("prefix[REDACTED: AWS Access Key] suffix");
        expect(seenInputs[0]?.userMessage).toBe("prefix[REDACTED: AWS Access Key] suffix");
    });

    test("does NOT redact a 40-mer in the user input", async () => {
        const fortyMer = "ACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT";
        expect(fortyMer.length).toBe(40);
        const { userMessage } = await assembleMessages({
            threadId: "t",
            threadType: "conversation",
            analysisId: "a",
            userId: "user-1",
            userInput: `align this sequence ${fortyMer} please`,
            rosterContext: ROSTER,
            history: stubHistory([]),
            memory: stubMemory(),
        });
        expect(userMessage.content).toContain(fortyMer);
    });

    test("a report thread of a person with no preference gets no memory record", async () => {
        const { contextRecords } = await assembleMessages({
            threadId: "thread-report",
            threadType: "report",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "draft the summary",
            rosterContext: ROSTER,
            history: stubHistory([]),
            memory: stubMemory(),
        });

        expect(contextRecords.map(contentText)).toEqual([ROSTER]);
    });

    test("a report thread gets the preferences of the person one time, and nothing else of the memory", async () => {
        const memory = stubMemory({ preferences: { "org-1": ["Use Vancouver citations.", "Write for clinicians."] } });
        const turn = (window: ModelMessage[]) =>
            assembleMessages({
                threadId: "thread-report",
                threadType: "report",
                analysisId: "analysis-1",
                userId: "user-1",
                orgId: "org-1",
                userInput: "draft the summary",
                rosterContext: ROSTER,
                history: stubHistory(window),
                memory,
            });

        const first = await turn([]);
        const second = await turn([first.userMessage, ...first.contextRecords]);

        expect(first.contextRecords.map(contentText)).toEqual([
            ROSTER,
            "[Preferences from earlier chats]\nYour preferences:\n- Use Vancouver citations.\n- Write for clinicians.",
        ]);
        expect(second.contextRecords).toEqual([]);
    });

    test("a report thread in another organization loses the preferences of the first one", async () => {
        const memory = stubMemory({ preferences: { "org-1": ["Use Vancouver citations."], "org-2": ["Write in British English."] } });
        const turn = (orgId: string | undefined, window: ModelMessage[]) =>
            assembleMessages({
                threadId: "thread-report",
                threadType: "report",
                analysisId: "analysis-1",
                userId: "user-1",
                orgId,
                userInput: "draft the summary",
                history: stubHistory(window),
                memory,
            });

        const first = await turn("org-1", []);
        const window = [first.userMessage, ...first.contextRecords];
        const other = await turn("org-2", window);
        const none = await turn(undefined, window);

        expect(contentText(presentLast(first.contextRecords))).toContain("Vancouver");
        expect(other.history.map(contentText).join()).not.toContain("Vancouver");
        expect(contentText(presentLast(other.contextRecords))).toContain("British English");
        expect(none.history.map(contentText).join()).not.toContain("Vancouver");
        expect(none.contextRecords).toEqual([]);
    });

    test("a report thread drops a preference that a memory gives for another person or organization", async () => {
        const memory = stubMemory({ preferences: { "org-1": ["Write for clinicians."] } });
        const cardFor = async (owner: { readonly orgId: string; readonly userId: string }) => {
            const leaky: MemoryPort = { ...memory, recall: (input) => memory.recall({ ...input, scope: { kind: "user", ...owner } }) };
            const { contextRecords } = await assembleMessages({
                threadId: "thread-report",
                threadType: "report",
                analysisId: "analysis-1",
                userId: "user-1",
                orgId: "org-2",
                userInput: "draft the summary",
                history: stubHistory([]),
                memory: leaky,
            });
            return contextRecords;
        };

        expect(await cardFor({ orgId: "org-1", userId: "user-1" })).toEqual([]);
    });

    test("a pinned-findings record comes with a new list only, and an empty list only after a list", async () => {
        const turn = (pinned: string | undefined, window: ModelMessage[]) =>
            assembleMessages({
                threadId: "thread-1",
                threadType: "conversation",
                analysisId: "analysis-1",
                userId: "user-1",
                userInput: "go on",
                pinnedFindingsContext: pinned === undefined ? undefined : { text: pinned, analysisIds: ["analysis-2"] },
                history: stubHistory(window),
                memory: stubMemory(),
            });
        const pinsOf = (records: readonly ModelMessage[]) => records.filter((record) => contextRecordOf(record)?.kind === "pinned-findings").map(contentText);
        const list = "[Pinned Findings]\n- this analysis, finding f1: MX1 rises.";

        const never = await turn(NO_PINNED_FINDINGS, []);
        const first = await turn(list, []);
        const window = [first.userMessage, ...first.contextRecords];

        expect(pinsOf(never.contextRecords)).toEqual([]);
        expect(pinsOf(first.contextRecords)).toEqual([list]);
        expect(pinsOf((await turn(list, window)).contextRecords)).toEqual([]);
        expect(pinsOf((await turn(undefined, window)).contextRecords)).toEqual([]);
        expect(pinsOf((await turn(NO_PINNED_FINDINGS, window)).contextRecords)).toEqual([NO_PINNED_FINDINGS]);
    });

    test("a report thread loads a view that keeps the seed", async () => {
        const { history } = await assembleMessages({
            threadId: "thread-report",
            threadType: "report",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "draft the summary",
            rosterContext: ROSTER,
            history: seedKeepingHistory(),
            memory: stubMemory(),
        });

        expect(contentText(presentFirst(history))).toBe(SEED);
    });

    test("a conversation thread loads a view without the seed", async () => {
        const { history } = await assembleMessages({
            threadId: "thread-conversation",
            threadType: "conversation",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "draft the summary",
            rosterContext: ROSTER,
            history: seedKeepingHistory(),
            memory: stubMemory(),
        });

        expect(history.map(contentText)).not.toContain(SEED);
    });

    test("a conversation thread gets a memory-card record on a fresh view", async () => {
        const { contextRecords } = await assembleMessages({
            threadId: "thread-conversation",
            threadType: "conversation",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "draft the summary",
            rosterContext: ROSTER,
            history: stubHistory([]),
            memory: stubMemory(),
        });

        expect(contextRecords.map(contentText)).toEqual([ROSTER, CARD_TEXT]);
        expect(contextRecordOf(presentLast(contextRecords))?.kind).toBe("memory-card");
    });

    test("sanitization is not applied to the history", async () => {
        const secret = "AKIAIOSFODNN7EXAMPLE";
        const window: ModelMessage[] = [{ role: "user", content: `prior turn mentioned ${secret}` }];
        const { history } = await assembleMessages({
            threadId: "t",
            threadType: "conversation",
            analysisId: "a",
            userId: "user-1",
            userInput: "continue",
            rosterContext: ROSTER,
            history: stubHistory(window),
            memory: stubMemory(),
        });
        expect(contentText(presentFirst(history))).toContain(secret);
    });

    /** {@link stubHistory} typed over the AI SDK shape, for a window that carries tool parts. */
    function modelHistory(window: ModelMessage[]): ThreadHistory {
        return {
            ...stubHistory([]),
            loadRecent: () => okAsync(window),
        };
    }

    /** Returns a fresh array each call, like a real store read. */
    function danglingWindow(): ModelMessage[] {
        return [
            { role: "user", content: "earlier question" },
            {
                role: "assistant",
                content: [
                    { type: "text", text: "on it" },
                    { type: "tool-call", toolCallId: "tu-x", toolName: "remember", input: {} },
                ],
            },
            { role: "user", content: "and then?" },
        ];
    }

    function assembleDangling(logger = createCapturingLogger()) {
        return assembleMessages({
            threadId: "thread-1",
            threadType: "conversation",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "what happened?",
            rosterContext: ROSTER,
            history: { ...stubHistory([]), loadRecent: () => okAsync(danglingWindow()) },
            memory: stubMemory(),
            logger,
        });
    }

    test("answers a stored dangling tool call in place and logs the answer", async () => {
        const logger = createCapturingLogger();

        const { history } = await assembleDangling(logger);

        expect(history[1]).toEqual(presentAt(danglingWindow(), 1));
        expect(history[2]).toEqual({
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    toolCallId: "tu-x",
                    toolName: "remember",
                    output: { type: "error-text", value: NOT_RUN_TOOL_RESULT },
                },
            ],
        });
        expect(history[3]).toEqual({ role: "user", content: "and then?" });
        const warn = logger.records.find((r) => r.level === "warn");
        expect(warn?.msg).toContain("unanswered tool calls answered in thread history");
        expect(warn?.fields).toMatchObject({ threadId: "thread-1", toolCallIds: ["tu-x"], tools: ["remember"] });
    });

    test("two assemblies of one window send byte-identical messages", async () => {
        const first = await assembleDangling();
        const second = await assembleDangling();

        expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    });

    test("keeps an answered tool call untouched and logs nothing", async () => {
        const logger = createCapturingLogger();
        const window: ModelMessage[] = [
            { role: "user", content: "earlier question" },
            { role: "assistant", content: [{ type: "tool-call", toolCallId: "tu-1", toolName: "read_file", input: {} }] },
            { role: "tool", content: [{ type: "tool-result", toolCallId: "tu-1", toolName: "read_file", output: { type: "json", value: {} } }] },
        ];

        const { history } = await assembleMessages({
            threadId: "thread-1",
            threadType: "conversation",
            analysisId: "analysis-1",
            userId: "user-1",
            userInput: "continue",
            rosterContext: ROSTER,
            history: modelHistory(window),
            memory: stubMemory(),
            logger,
        });

        expect(history).toEqual(window);
        expect(logger.records).toEqual([]);
    });
});

describe("assembleMessages — context records", () => {
    function argsOver(window: readonly ModelMessage[], overrides: Partial<AssembleMessagesArgs> = {}): AssembleMessagesArgs {
        return {
            threadId: "thread-1",
            threadType: "conversation",
            analysisId: "analysis-1",
            userId: "user-1",
            orgId: "org-1",
            userInput: "next question",
            rosterContext: ROSTER,
            history: { ...stubHistory([]), loadRecent: () => okAsync([...window]) },
            memory: stubMemory(),
            ...overrides,
        };
    }

    /** The stored rows of one earlier turn: its user message and the records of its opening. */
    async function storedTurn(overrides: Partial<AssembleMessagesArgs> = {}): Promise<ModelMessage[]> {
        const { userMessage, contextRecords } = await assembleMessages(argsOver([], overrides));
        return [userMessage, ...contextRecords, { role: "assistant", content: [{ type: "text", text: "an answer" }] }];
    }

    const kindsOf = (records: readonly ModelMessage[]): (string | undefined)[] => records.map((record) => contextRecordOf(record)?.kind);

    test("gives each kind after the user message, in order, when the window holds no record", async () => {
        const { history, contextRecords } = await assembleMessages(argsOver([]));

        expect(kindsOf(contextRecords)).toEqual(["agent-roster", "memory-card"]);
        expect(history).toEqual([]);
        expect(contextRecords.every((record) => isSyntheticUserMessage(record))).toBe(true);
    });

    test("gives no record on a subsequent turn when nothing changed and readTurn returns empty", async () => {
        const seenInputs: MemoryReadTurnInput[] = [];
        const memory = stubMemory({
            cardCursor: 4,
            cardSeen: ["mem_1", "mem_2"],
            onReadTurn: (input) => seenInputs.push(input),
        });
        const window = await storedTurn({ memory });

        const { history, contextRecords } = await assembleMessages(argsOver(window, { memory }));

        expect(contextRecords).toEqual([]);
        expect(history).toEqual(window);
        expect(seenInputs[0]?.fresh).toBe(true);
        expect(seenInputs[1]?.fresh).toBe(false);
        expect(seenInputs[1]?.cursor).toBe(4);
        expect(seenInputs[1]?.seenEntryIds).toEqual(["mem_1", "mem_2"]);
    });

    test("appends a memory-delta record and accumulates cursor and seenEntryIds across turns", async () => {
        const turn1Memory = stubMemory({ cardCursor: 3, cardSeen: ["mem_1"] });
        const window1 = await storedTurn({ memory: turn1Memory });

        const turn2Memory = stubMemory({
            delta: {
                kind: "memory-delta",
                text: "[New in analysis memory]\n- [finding mem_4, run run12345, high] BRCA1 upregulated",
                cursor: 5,
                seenEntryIds: ["mem_4"],
            },
        });
        const turn2 = await assembleMessages(argsOver(window1, { memory: turn2Memory }));
        expect(kindsOf(turn2.contextRecords)).toEqual(["memory-delta"]);
        expect(presentFirst(turn2.contextRecords).content).toContain("BRCA1 upregulated");

        const window2 = [...window1, turn2.userMessage, ...turn2.contextRecords, { role: "assistant" as const, content: "noted" }];
        expect(memoryViewStateOf(window2, "org-1")).toEqual({
            hasCard: true,
            cursor: 5,
            seenEntryIds: ["mem_1", "mem_4"],
        });
    });

    test("gives no memory record on a report thread", async () => {
        const { contextRecords } = await assembleMessages(argsOver([], { threadType: "report" }));

        expect(kindsOf(contextRecords)).toEqual(["agent-roster"]);
    });

    test("strips stored preferences from replayed memory-card when orgId changes or becomes undefined", async () => {
        const orgACardMemory: MemoryPort = {
            write: () => {
                throw new Error("unused");
            },
            recall: () => {
                throw new Error("unused");
            },
            readView: () => {
                throw new Error("unused");
            },
            readTurn: (input) => {
                if (input.fresh) {
                    const text =
                        input.orgId === "org-a"
                            ? "[Analysis memory]\nYour preferences:\n- Secret Org A style\nNo adopted goal yet."
                            : "[Analysis memory]\nNo adopted goal yet.";
                    return okAsync({
                        records: [{ kind: "memory-card", text, cursor: 1, seenEntryIds: [], orgId: input.orgId === "org-a" ? "org-a" : undefined }],
                        cursor: 1,
                    });
                }
                return okAsync({ records: [], cursor: input.cursor ?? 0 });
            },
        };

        const windowOrgA = await storedTurn({ orgId: "org-a", memory: orgACardMemory });
        expect(windowOrgA.map(contentText).join("\n")).toContain("Secret Org A style");

        // Same org keeps the stored card untouched.
        const sameOrg = await assembleMessages(argsOver(windowOrgA, { orgId: "org-a", memory: orgACardMemory }));
        expect(sameOrg.history.map(contentText).join("\n")).toContain("Secret Org A style");
        expect(sameOrg.contextRecords).toEqual([]);

        // Different org (or undefined org) strips Org A preferences from replayed history and emits a fresh card.
        const switchedOrg = await assembleMessages(argsOver(windowOrgA, { orgId: "org-b", memory: orgACardMemory }));
        expect(switchedOrg.history.map(contentText).join("\n")).not.toContain("Secret Org A style");
        expect(kindsOf(switchedOrg.contextRecords)).toEqual(["memory-card"]);

        // Switching from a zero-preference org card to another org still detects org change and requests a fresh card.
        const zeroPrefOrgBWindow = await storedTurn({ orgId: "org-b", memory: orgACardMemory });
        const switchedToOrgA = await assembleMessages(argsOver(zeroPrefOrgBWindow, { orgId: "org-a", memory: orgACardMemory }));
        expect(kindsOf(switchedToOrgA.contextRecords)).toEqual(["memory-card"]);
        expect(switchedToOrgA.contextRecords.map(contentText).join("\n")).toContain("Secret Org A style");

        // Custom adapter card using another heading is redacted wholesale on org switch instead of relying on prose matching.
        const customAdapterMemory: MemoryPort = {
            ...orgACardMemory,
            readTurn: (input) =>
                input.fresh
                    ? okAsync({ records: [{ kind: "memory-card", text: "Custom Heading:\n- Custom Org A secret", cursor: 1, seenEntryIds: [] }], cursor: 1 })
                    : okAsync({ records: [], cursor: input.cursor ?? 0 }),
        };
        const customWindow = await storedTurn({ orgId: "org-a", memory: customAdapterMemory });
        const customSwitched = await assembleMessages(argsOver(customWindow, { orgId: "org-b", memory: orgACardMemory }));
        expect(customSwitched.history.map(contentText).join("\n")).not.toContain("Custom Org A secret");

        // Stored `recall_memory` user-scope tool results from org-a are stripped on org-b, other user, or unbound replay.
        const recallToolMsg: ModelMessage = {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    toolCallId: "tc-recall-1",
                    toolName: "recall_memory",
                    output: {
                        type: "json",
                        value: {
                            scope: "user",
                            hits: [
                                {
                                    score: 0.9,
                                    preference: {
                                        id: "p1",
                                        seq: 1,
                                        orgId: "org-a",
                                        userId: "user-1",
                                        text: "Org A recalled preference",
                                        source: "stated",
                                        author: { kind: "person", id: "user-1" },
                                        at: "2026-12-17T00:00:00.000Z",
                                        active: true,
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
        };
        expect(JSON.stringify(reauthorizeMemoryCards([recallToolMsg], "org-a", "user-1"))).toContain("Org A recalled preference");
        expect(JSON.stringify(reauthorizeMemoryCards([recallToolMsg], "org-b", "user-1"))).not.toContain("Org A recalled preference");
        expect(JSON.stringify(reauthorizeMemoryCards([recallToolMsg], "org-a", "user-2"))).not.toContain("Org A recalled preference");
        expect(JSON.stringify(reauthorizeMemoryCards([recallToolMsg], undefined, "user-1"))).not.toContain("Org A recalled preference");

        // memoryOrgGuard re-authorizes provider-level prompt messages against session.identity.org.
        const guardSessionOrgA = {
            ...makeSession({
                user: "user-1",
                scope: { kind: "analysis", analysisId: "analysis-1", projectId: "proj-1", threadId: "thread-1" },
            }),
            identity: { user: "user-1", org: "org-a" },
        };
        const guardSessionOrgB = { ...guardSessionOrgA, identity: { user: "user-1", org: "org-b" } };
        const scripted = scriptedModel([reply([text("first")]), reply([text("second")])]);
        const wrappedOrgA = wrapLanguageModel({
            model: scripted.provider.bind({ session: guardSessionOrgA, live: false }).model,
            middleware: memoryOrgGuard({ session: guardSessionOrgA, userId: "user-1" }),
        });
        const wrappedOrgB = wrapLanguageModel({
            model: scripted.provider.bind({ session: guardSessionOrgB, live: false }).model,
            middleware: memoryOrgGuard({ session: guardSessionOrgB, userId: "user-1" }),
        });
        const basePrompt = [
            {
                role: "user" as const,
                content: [{ type: "text" as const, text: "[Analysis memory]\nYour preferences:\n- Live Org A pref\nNo adopted goal yet." }],
                providerOptions: {
                    cortex: {
                        synthetic: true,
                        contextKind: "memory-card",
                        contextHash: "hash-1",
                        memoryOrgId: "org-a",
                    },
                },
            },
            {
                role: "tool" as const,
                content: [
                    {
                        type: "tool-result" as const,
                        toolCallId: "tc-recall-2",
                        toolName: "recall_memory",
                        output: {
                            type: "json" as const,
                            value: {
                                scope: "user",
                                hits: [{ score: 1, preference: { orgId: "org-a", userId: "user-1", text: "Recalled Org A pref" } }],
                            },
                        },
                    },
                ],
            },
        ];
        await wrappedOrgA.doStream({ prompt: basePrompt });
        expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Live Org A pref");
        expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Recalled Org A pref");

        await wrappedOrgB.doStream({ prompt: basePrompt });
        expect(JSON.stringify(scripted.calls[1]?.prompt)).not.toContain("Live Org A pref");
        expect(JSON.stringify(scripted.calls[1]?.prompt)).not.toContain("Recalled Org A pref");

        // On resume, replacing credential + identity via turnCredentials.put updates liveIdentity immediately
        // so memoryOrgGuard strips stale preferences from the opening tenant on the next model call.
        const resumeThread = "thread-resume-tenant-swap";
        turnCredentials.put(resumeThread, { auth: guardSessionOrgA.auth, identity: { user: "user-1", org: "org-a" } });
        try {
            const liveSession = {
                ...guardSessionOrgA,
                identity: liveIdentity(() => turnCredentials.identityOf(resumeThread) ?? { user: "user-1", org: "org-a" }),
            };
            const liveScripted = scriptedModel([reply([text("before-resume")]), reply([text("after-resume")])]);
            const wrappedLive = wrapLanguageModel({
                model: liveScripted.provider.bind({ session: liveSession, live: false }).model,
                middleware: memoryOrgGuard({ session: liveSession }),
            });

            await wrappedLive.doStream({ prompt: basePrompt });
            expect(JSON.stringify(liveScripted.calls[0]?.prompt)).toContain("Live Org A pref");

            turnCredentials.put(resumeThread, { auth: guardSessionOrgB.auth, identity: { user: "user-1", org: "org-b" } });
            await wrappedLive.doStream({ prompt: basePrompt });
            expect(JSON.stringify(liveScripted.calls[1]?.prompt)).not.toContain("Live Org A pref");
            expect(JSON.stringify(liveScripted.calls[1]?.prompt)).not.toContain("Recalled Org A pref");
        } finally {
            turnCredentials.drop(resumeThread);
        }
    });
});
