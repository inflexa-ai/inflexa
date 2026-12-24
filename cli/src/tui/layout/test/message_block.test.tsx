import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";

import type { CompactionPart } from "@inflexa-ai/harness/contracts/index.js";

import { GLYPHS } from "../../../lib/design_system.ts";
import { agentNotificationLine, groupTurnParts, MessageBlock, referenceTokenOfEntry, resolvePlanLaunchedRunId } from "../message_block.tsx";
import { WorkspaceContext } from "../../contexts/workspace.ts";
import { buildWorkspace } from "../../../test_support/builders.ts";
import { WithTerminalSize } from "../../../test_support/terminal_size.tsx";
import type { LiveTextPart, Part } from "../../../types/session.ts";

// Guards the streaming-vs-finalized markdown bug: @opentui/core's `<markdown streaming={false}>`
// renders nothing, so a finalized/reloaded text part used to vanish the moment the stream ended.
// MessageBlock pins streaming=true; these assert the text survives in BOTH states. The markdown
// uses internalBlockMode="top-level", which parses asynchronously, so we poll frames rather than
// capture a single one.
function textPart(text: string): LiveTextPart {
    return { type: "text", text, key: "p1" };
}

async function frameWith(node: Parameters<typeof testRender>[0], needle: string, size = { width: 40, height: 6 }, timeoutMs = 2000): Promise<string> {
    const setup = await testRender(() => <WithTerminalSize>{node()}</WithTerminalSize>, size);
    try {
        const start = Date.now();
        for (;;) {
            await setup.renderOnce();
            const f = setup.captureCharFrame();
            if (f.includes(needle) || Date.now() - start > timeoutMs) return f;
            await Promise.sleep(10);
        }
    } finally {
        setup.renderer.destroy();
    }
}

describe("MessageBlock text rendering", () => {
    test("a finalized (non-streaming) text part renders its stored text", async () => {
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={[textPart("finalized answer")]} streamPartId={() => null} streamText={() => ""} />,
            "finalized answer",
        );
        expect(frame).toContain("finalized answer");
    });

    test("a streaming part renders the live stream text, not the (empty) stored text", async () => {
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={[textPart("")]} streamPartId={() => "p1"} streamText={() => "live tokens"} />,
            "live tokens",
        );
        expect(frame).toContain("live tokens");
    });
});

// The user turn's body rides a left border rule; the border glyph eats one gutter cell, so the body pads
// by space.sm (1) inside the box instead of space.md (2) to land in the SAME column as an assistant body.
// This pins that alignment invariant: break the border-1 + padding-1 === md arithmetic and the two body
// texts stop starting in the same column. Rendered together so the columns share one coordinate system.
describe("MessageBlock user-turn left rule alignment", () => {
    /** Column (0-based) at which `needle` starts on its frame row, or -1 if not found. */
    function columnOf(frame: string, needle: string): number {
        for (const line of frame.split("\n")) {
            const idx = line.indexOf(needle);
            if (idx !== -1) return idx;
        }
        return -1;
    }

    test("a user body and an assistant body start in the same column, and the user body carries the border glyph", async () => {
        const frame = await frameWith(
            () => (
                <box flexDirection="column" width="100%">
                    <MessageBlock index={1} role="user" parts={[textPart("USERBODY")]} streamPartId={() => null} streamText={() => ""} />
                    <MessageBlock index={2} role="assistant" parts={[textPart("ASSTBODY")]} streamPartId={() => null} streamText={() => ""} />
                </box>
            ),
            "ASSTBODY",
        );
        const userCol = columnOf(frame, "USERBODY");
        const asstCol = columnOf(frame, "ASSTBODY");
        expect(userCol).toBeGreaterThanOrEqual(0);
        expect(asstCol).toBeGreaterThanOrEqual(0);
        expect(userCol).toBe(asstCol);
        // The left rule ("│", U+2502) sits in the gutter of the user body row; the assistant body has none.
        const userRow = frame.split("\n").find((line) => line.includes("USERBODY")) ?? "";
        const asstRow = frame.split("\n").find((line) => line.includes("ASSTBODY")) ?? "";
        expect(userRow).toContain("│");
        expect(asstRow).not.toContain("│");
    });
});

describe("MessageBlock quiet compaction", () => {
    const divider: CompactionPart = {
        type: "data-compaction",
        id: "c-1",
        status: "done",
        tokensBefore: 162_000,
        tokensAfter: 14_000,
        durationMs: 21_000,
    };

    test("a system entry whose only part is a compaction part renders nothing", async () => {
        const frame = await frameWith(
            () => <MessageBlock index={1} role="system" parts={[divider]} streamPartId={() => null} streamText={() => ""} />,
            "Summarized",
            { width: 60, height: 6 },
            60,
        );
        expect(frame).not.toContain("Summarized");
        expect(frame).not.toContain("│");
    });

    test("a system entry of a record keeps its left rule", async () => {
        const frame = await frameWith(
            () => <MessageBlock index={1} role="system" parts={[textPart("RECORD")]} streamPartId={() => null} streamText={() => ""} />,
            "RECORD",
        );
        expect(frame.split("\n").find((line) => line.includes("RECORD"))).toContain("│");
    });
});

describe("MessageBlock plan approval", () => {
    const approval: Part = { type: "data-plan-approval", planId: "pln-0000000a", runId: "r-approved", approvedAt: "2026-10-13T10:00:00.000Z" };
    const card: Part = {
        type: "data-run-card",
        id: "run-card-r-approved",
        runId: "r-approved",
        planId: "pln-0000000a",
        title: "Differential expression",
        stepCount: 3,
    };

    // The run card resolves its state against module-level run snapshots that other files can leave in any state, thus
    // the case reads only what every state shows: the title and the run id of the launch record.
    test("a reloaded approval shows its line and its run card in one event entry", async () => {
        const frame = await frameWith(
            () => <MessageBlock index={1} role="system" parts={[approval, card]} streamPartId={() => null} streamText={() => ""} />,
            "Approved pln-0000000a.",
            { width: 60, height: 14 },
        );

        expect(frame).toContain("Approved pln-0000000a.");
        expect(frame).toContain("Differential expression");
        expect(frame).toContain("r-approved");
        expect(frame.split("\n").find((line) => line.includes("Approved pln-0000000a."))).toContain("│");
    });

    test("an approval whose run card could not be read still shows its line", async () => {
        const frame = await frameWith(
            () => <MessageBlock index={1} role="system" parts={[approval]} streamPartId={() => null} streamText={() => ""} />,
            "Approved pln-0000000a.",
        );

        expect(frame).toContain("Approved pln-0000000a.");
        expect(frame).not.toContain("data-plan-approval");
    });
});

describe("MessageBlock compact tool status", () => {
    const liveCalls: Part[] = [
        { type: "tool-call", toolCallId: "t1", toolName: "ok_call", outcome: "ok", durationMs: 14 },
        { type: "tool-call", toolCallId: "t2", toolName: "live_call", detail: "qc.R" },
        { type: "tool-call", toolCallId: "t4", toolName: "failed_call", outcome: "error", detail: "out/report.html" },
        { type: "tool-call", toolCallId: "t5", toolName: "denied_call", outcome: "denied" },
    ];

    test("shows one live tool line while running and keeps error and denied calls visible", async () => {
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={liveCalls} streamPartId={() => null} streamText={() => ""} />,
            "denied_call",
            { width: 80, height: 14 },
        );
        expect(frame).toContain(`${GLYPHS.circleHalf} Running: live_call qc.R`);
        expect(frame).not.toContain("ok_call");
        const row = (name: string): string => frame.split("\n").find((line) => line.includes(name)) ?? "";
        expect(row("failed_call")).toContain("error");
        expect(row("failed_call")).toContain("out/report.html");
        expect(row("denied_call")).toContain("denied");
    });

    test("collapses completed ok calls into one per-turn disclosure line", async () => {
        const doneCalls: Part[] = [
            { type: "tool-call", toolCallId: "t1", toolName: "read_file", outcome: "ok", durationMs: 14 },
            { type: "tool-call", toolCallId: "t2", toolName: "list_files", outcome: "ok", durationMs: 26 },
        ];
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={doneCalls} streamPartId={() => null} streamText={() => ""} />,
            "Ran 2 tools",
            { width: 80, height: 10 },
        );
        expect(frame).toContain(`${GLYPHS.triangleRight} Ran 2 tools ${GLYPHS.middot} 40ms`);
        expect(frame).not.toContain("read_file");
        expect(frame).not.toContain("list_files");
    });
});

describe("MessageBlock unknown parts", () => {
    test("a part with no renderer shows a one-line tagged mention, not nothing", async () => {
        // A frame keeps a `data-*` type that the harness union does not name, thus such a part can reach the renderer.
        const unknown: Part = { type: "data-widget" };
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={[unknown]} streamPartId={() => null} streamText={() => ""} />,
            "[part:data-widget]",
        );
        expect(frame).toContain("[part:data-widget]");
    });
});

describe("MessageBlock analogy report", () => {
    test("an analogy report part renders the collapsed block, not the mention of an unknown part", async () => {
        const parts: Part[] = [
            {
                type: "data-analogy-report",
                id: "call-analogy-1",
                report: {
                    schemaVersion: "1",
                    problemSummary: "Noisy induction of a reporter",
                    problemObjects: [],
                    problemRelations: [],
                    keyTerms: [],
                    analogies: [
                        {
                            targetDomain: "control_theory",
                            analogyTitle: "Gene circuit as a feedback loop",
                            objectMappings: [{ source: "promoter", target: "controller", rationale: "Both set the input." }],
                            sharedRelations: "",
                            coverage: "available",
                            solutions: [
                                {
                                    title: "Model predictive control",
                                    sourceDomain: "control_theory",
                                    description: "",
                                    keyConcepts: [],
                                    relevance: "Plans the dose.",
                                    sources: [{ url: "https://arxiv.org/abs/2103.04120", title: "MPC" }],
                                    githubRepos: [{ url: "https://github.com/do-mpc/do-mpc" }],
                                },
                            ],
                        },
                    ],
                },
            },
        ];
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={parts} streamPartId={() => null} streamText={() => ""} />,
            "Model predictive control",
            { width: 80, height: 12 },
        );
        expect(frame).toContain(`Analogies ${GLYPHS.middot} 1 domain ${GLYPHS.middot} 1 analogy with solutions`);
        expect(frame).toContain("for: Noisy induction of a reporter");
        expect(frame).toContain(`control_theory ${GLYPHS.middot} Gene circuit as a feedback loop`);
        expect(frame).not.toContain("part:data-analogy-report");
    });

    test("an extraction-failed envelope renders the error block with its message", async () => {
        const parts: Part[] = [
            {
                type: "data-analogy-report",
                id: "call-analogy-2",
                report: { schemaVersion: "1", error: { kind: "extraction-failed", message: "The problem is empty." } },
            },
        ];
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={parts} streamPartId={() => null} streamText={() => ""} />,
            "The problem is empty.",
            { width: 80, height: 10 },
        );
        expect(frame).toContain("Analogy report failed");
        expect(frame).toContain("The problem is empty.");
    });
});

describe("MessageBlock nested calls and grouping", () => {
    test("skips data-subagent-activity when grouping consecutive tool calls and never renders it as an unknown part", async () => {
        const parts: Part[] = [
            { type: "tool-call", toolCallId: "tc-1", toolName: "run_script", outcome: "ok", durationMs: 1100 },
            {
                type: "data-subagent-activity",
                id: "subagent-activity-tc-1",
                toolCallId: "tc-1",
                entries: [
                    {
                        agentId: "run_script",
                        callPath: ["conversation", "run_script"],
                        tool: "get_pubmed_articles",
                        label: "GSE12345",
                        startedAt: "2026-10-29T10:00:00.000Z",
                        endedAt: "2026-10-29T10:00:00.400Z",
                        outcome: "ok",
                    },
                ],
                dropped: 0,
            },
            { type: "tool-call", toolCallId: "tc-2", toolName: "read_file", outcome: "ok", durationMs: 100 },
        ];
        const grouped = groupTurnParts(parts);
        expect(grouped).toHaveLength(1);
        expect(grouped[0]?.kind).toBe("tools");
        if (grouped[0]?.kind === "tools") expect(grouped[0].calls.map((c) => c.toolCallId)).toEqual(["tc-1", "tc-2"]);

        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={parts} streamPartId={() => null} streamText={() => ""} />,
            "Ran 2 tools",
            { width: 80, height: 10 },
        );
        expect(frame).toContain(`Ran 2 tools ${GLYPHS.middot} 1.2s`);
        expect(frame).not.toContain("part:data-subagent-activity");
    });
});

describe("MessageBlock report render", () => {
    test("a render of the page shows as one line that names the document", async () => {
        const ws = buildWorkspace({ sessionId: "thread-r" });
        const parts: Part[] = [{ type: "data-report-rendered", id: "render-1", renderedAt: new Date().toISOString(), title: "Interferon response" }];
        const frame = await frameWith(
            () => (
                <WorkspaceContext.Provider value={ws}>
                    <MessageBlock index={1} role="assistant" parts={parts} streamPartId={() => null} streamText={() => ""} />
                </WorkspaceContext.Provider>
            ),
            "Page rendered",
            { width: 80, height: 6 },
        );
        expect(frame).toContain("Page rendered: Interferon response");
        expect(frame).not.toContain("part:data-report-rendered");
    });
});

// The harness rules decide which cards of one turn repeat an earlier card: the first plan card of an id stays, and the
// latest file card keeps each file.
describe("MessageBlock repeated cards", () => {
    const plan: Part = { type: "data-plan", id: "pres-a", planId: "pln-0000000a", title: "Interferon plan" };
    function fileCard(id: string, ...paths: string[]): Part {
        return { type: "data-file-reference", id, files: paths.map((path) => ({ path })) };
    }
    function occurrences(frame: string, needle: string): number {
        return frame.split(needle).length - 1;
    }

    test("a show_plan card of the plan that a planner showed in the turn renders nothing", async () => {
        const parts: Part[] = [plan, { type: "tool-call", toolCallId: "c2", toolName: "show_plan", outcome: "ok" }, plan];
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" parts={parts} streamPartId={() => null} streamText={() => ""} />,
            "Interferon plan",
            { width: 80, height: 20 },
        );

        expect(frame).toContain("Ran 1 tool");
        expect(occurrences(frame, "Interferon plan")).toBe(1);
    });

    test("a file of another analysis with no name shows a neutral mark, and an own file shows none", async () => {
        const files = [{ path: "runs/r/other.csv", fromAnalysis: { analysisId: "a2" } }, { path: "runs/r/own.csv" }];
        const parts: Part[] = [{ type: "data-file-reference", id: "fr-n", files }];
        const frame = await frameWith(
            () => (
                <WorkspaceContext.Provider value={buildWorkspace()}>
                    <MessageBlock index={1} role="assistant" parts={parts} streamPartId={() => null} streamText={() => ""} />
                </WorkspaceContext.Provider>
            ),
            "own.csv",
            { width: 80, height: 20 },
        );

        expect(frame).toContain("other.csv from another analysis");
        expect(occurrences(frame, "from another analysis")).toBe(1);
        expect(frame).not.toContain("a2");
    });

    test("a file card loses a file to a card that the turn shows later", async () => {
        const [parts, setParts] = createSignal<Part[]>([fileCard("fr-a", "s/brief.pdf", "s/c1.js")]);
        const setup = await testRender(
            () => (
                <WithTerminalSize>
                    <WorkspaceContext.Provider value={buildWorkspace()}>
                        <MessageBlock index={1} role="assistant" parts={parts()} streamPartId={() => null} streamText={() => ""} />
                    </WorkspaceContext.Provider>
                </WithTerminalSize>
            ),
            { width: 80, height: 20 },
        );
        try {
            await setup.renderOnce();
            const before = setup.captureCharFrame();
            expect(before.indexOf("brief.pdf")).toBeLessThan(before.indexOf("c1.js"));

            setParts((prev) => [...prev, fileCard("fr-b", "s/brief.pdf")]);
            await setup.renderOnce();
            const after = setup.captureCharFrame();
            expect(occurrences(after, "brief.pdf")).toBe(1);
            expect(occurrences(after, "c1.js")).toBe(1);
            expect(after.indexOf("c1.js")).toBeLessThan(after.indexOf("brief.pdf"));
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("agentNotificationLine", () => {
    const line = (kind: string, text: string) => agentNotificationLine({ kind, itemId: `${kind}:1` }, text);

    test("the ask of a run agent gives its question, and the fallback with its time under it", () => {
        expect(line("agent.ask", "run-3f9a1c2e asks\nWhich column is the batch?\nIf nobody answers by 2026-12-02T14:00:00Z: use run_date.")).toEqual({
            way: "in",
            text: "the run-3f9a1c2e asks: Which column is the batch?",
            note: "If nobody answers by 2026-12-02T14:00:00Z: use run_date.",
        });
    });

    test("an ask with no fallback has no note", () => {
        expect(line("agent.ask", "planner-1 asks\nWhich organism?")).toEqual({ way: "in", text: "the planner-1 asks: Which organism?", note: undefined });
    });

    test("the progress of a run agent is a line, and the progress of a planner shows on its call", () => {
        expect(line("agent.progress", "run-3f9a1c2e works\nThe normalization is done.")).toEqual({
            way: "in",
            text: "the run-3f9a1c2e: The normalization is done.",
        });
        expect(line("agent.progress", "planner-1 works\nReads the profile.")).toBeNull();
    });

    test("the report of a run agent carries the synthesis path or the reason under it", () => {
        expect(line("agent.report", "run-3f9a1c2e reports\nThe synthesis is ready. The full synthesis is at runs/x/synthesis.json.")).toEqual({
            way: "in",
            text: "the run-3f9a1c2e reports",
            note: "The synthesis is ready. The full synthesis is at runs/x/synthesis.json.",
        });
    });
});

describe("groupTurnParts turn-wide tool grouping", () => {
    test("folds all non-agent tool calls across one turn into a single tools entry even when prose sits between them", () => {
        const parts: Part[] = [
            { type: "tool-call", toolCallId: "t1", toolName: "read_file", detail: "a.csv", outcome: "ok", durationMs: 10 },
            { type: "text", text: "Checking counts next." },
            { type: "tool-call", toolCallId: "t2", toolName: "grep", detail: "TP53", outcome: "ok", durationMs: 25 },
            { type: "text", text: "Done." },
        ];
        const grouped = groupTurnParts(parts);
        const toolEntries = grouped.filter((item) => item.kind === "tools");
        expect(toolEntries).toHaveLength(1);
        expect(toolEntries[0]?.kind === "tools" ? toolEntries[0].calls.map((c) => c.toolCallId) : []).toEqual(["t1", "t2"]);
    });

    test("resolvePlanLaunchedRunId returns undefined when no runs are loaded for that plan", () => {
        expect(resolvePlanLaunchedRunId("plan-not-launched")).toBeUndefined();
    });

    test("referenceTokenOfEntry preserves cross-analysis paths and analysis-scoped chart paths without leaking host paths", () => {
        expect(referenceTokenOfEntry({ name: "counts.csv", target: { kind: "workspace-file", path: "/a2/counts.csv" } })).toBe("@file:/a2/counts.csv");
        expect(referenceTokenOfEntry({ name: "Volcano Plot", target: { kind: "echart", presId: "pres-1", spec: {}, dataPath: "results/de.csv" } })).toBe(
            "@file:results/de.csv",
        );
        expect(referenceTokenOfEntry({ name: "Self-contained Chart", target: { kind: "echart", presId: "pres-2", spec: {} } })).toBe("");
        expect(referenceTokenOfEntry({ name: "Inline SVG", target: { kind: "svg", presId: "pres-3", markup: "<svg/>" } })).toBe("");
        expect(referenceTokenOfEntry({ name: "Missing", target: { kind: "unavailable", reason: "deleted" } })).toBe("");
    });

    test("an interrupted (incomplete) tool call renders interrupted and does not suppress completed tool history", async () => {
        const parts: Part[] = [
            { type: "tool-call", toolCallId: "t1", toolName: "read_file", detail: "a.csv", outcome: "ok", durationMs: 120 },
            { type: "tool-call", toolCallId: "t2", toolName: "run_r", detail: "qc.R", outcome: "incomplete" },
        ];
        const frame = await frameWith(
            () => <MessageBlock index={1} role="assistant" interrupted={true} parts={parts} streamPartId={() => null} streamText={() => ""} />,
            "Ran 1 tool",
            { width: 80, height: 12 },
        );
        expect(frame).toContain("Ran 1 tool");
        expect(frame).toContain("interrupted");
        expect(frame).not.toContain("Running: run_r");
    });
});
