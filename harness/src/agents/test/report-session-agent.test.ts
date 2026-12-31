import { testTurnScope, createInMemoryCatalog, createInMemorySkillStore, testCatalogServices } from "../../catalog/memory.js";
import { describe, test, expect } from "bun:test";
import { collapseWhitespace } from "../../lib/text.js";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import { Pool } from "pg";

import type { ToolOutputStore } from "../../loop/tool-output.js";
import { resolveReportAssetFromInstallation } from "../../report-render/asset-lookup.js";
import { createReportSessionAgent, REPORT_SESSION_AGENT_ID, REPORT_SESSION_PROVIDER_OPTIONS } from "../report-session-agent.js";
import { runLoop } from "../../loop/run-loop.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { ChartBlockSchema, ClaimBlockSchema } from "../../contracts/report-blocks.js";
import { reportSessionPrompt } from "../../prompts/report-session.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import type { ThreadStore } from "../../memory/thread-store.js";
import type { ReportSessionStateStore } from "../../state/report-session-state.js";
import type { ReportVersionStore } from "../../state/report-versions.js";
import type { ReportSessionStateGateway } from "../../tools/report-authoring/authoring-tools.js";
import { unlistedToolsOf } from "../../tools/__fixtures__/reads.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { makeFakeWorkspaceFs } from "../sandbox/__fixtures__/deps.js";
import type { AgentCatalog } from "../../catalog/types.js";

// The composition root closes over its deps but never touches them at
// construction — every factory just calls `defineTool`. Bare stubs suffice for
// asserting the assembled `AgentDefinition`'s shape.
const unusedEmbedding: EmbeddingProvider = {
    dimensions: 1536,
    embed() {
        throw new Error("not used at composition time");
    },
};
const refuseGateway: ReportSessionStateGateway = {
    load() {
        throw new Error("not used at composition time");
    },
    persist() {
        throw new Error("not used at composition time");
    },
    claimScript() {
        throw new Error("not used at composition time");
    },
    saveRenderedView() {
        throw new Error("not used at composition time");
    },
    stampSeenChart() {
        throw new Error("not used at composition time");
    },
};
const refuseStore: ReportVersionStore = {
    record() {
        throw new Error("not used at composition time");
    },
    getVersion() {
        throw new Error("not used at composition time");
    },
    getThreadVersion() {
        throw new Error("not used at composition time");
    },
    getThreadView() {
        throw new Error("not used at composition time");
    },
};
const refuseThreads: Pick<ThreadStore, "getThread" | "setAutoTitle"> = {
    getThread() {
        throw new Error("not used at composition time");
    },
    setAutoTitle() {
        throw new Error("not used at composition time");
    },
};
const refuseDerivations: Pick<ReportSessionStateStore, "appendDerivation"> = {
    appendDerivation() {
        throw new Error("not used at composition time");
    },
};

function buildAgent(toolOutputStore?: ToolOutputStore, catalog: AgentCatalog = createInMemoryCatalog(), gateway = refuseGateway) {
    return createReportSessionAgent({
        model: "anthropic/claude-opus-4-8",
        pool: new Pool(),
        embedding: unusedEmbedding,
        workspaceFs: makeFakeWorkspaceFs(),
        gateway,
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/sessions", id)),
        store: refuseStore,
        threads: refuseThreads,
        derivations: refuseDerivations,
        toolOutputStore,
        resolveAsset: resolveReportAssetFromInstallation,
        services: testCatalogServices(catalog),
    }).forTurn(testTurnScope());
}

// The read surface toward the analysis. The roster roams the tree read-only.
const READ_SURFACE = ["read_file", "list_files", "file_stat", "grep", "workspace_search", "inspect_run", "inspect_data_profile"] as const;

// The composition surface: the draft gate, the pinned-artifact listing tool, the
// preview tool, the look tool, and the record tool. These ids are what
// makes the report path a report path.
const COMPOSITION_SURFACE = ["finish_draft", "list_pinned_artifacts", "preview_report", "look_at_block", "record_report_version"] as const;

// The edits of the draft run in a script, thus a script builds a section in one call.
const DRAFT_EDITS = ["add_block", "change_block", "remove_block", "move_block", "set_title", "read_outline", "read_block"] as const;

// The skill tools of the reporter. They read only the attached skills, thus they change no analysis.
const SKILL_TOOLS = ["skill_search", "skill_read"] as const;

// A tool that starts a run or writes an analysis has no place on this roster. Its
// absence is the whole guarantee — no runtime guard blocks these; the roster omits
// them.
const FORBIDDEN = ["generate_plan", "execute_analysis", "write_file", "edit_file", "execute_command", "remember", "update_working_memory"] as const;

describe("createReportSessionAgent", () => {
    test("assembles the report AgentDefinition with the report-session id", async () => {
        const agent = await buildAgent();
        expect(agent.id).toBe(REPORT_SESSION_AGENT_ID);
        expect(agent.id).toBe("report-session");
        expect(agent.model).toBe("anthropic/claude-opus-4-8");
        // A full session drives more small tool calls than a conversation turn,
        // thus the cap matches the report runner (REPORT_AGENT_MAX_STEPS).
        expect(agent.maxIterations).toBe(200);
    });

    test("has no tool that nobody listed as one that gives the content of a file or none", async () => {
        expect(unlistedToolsOf(await buildAgent({ put: () => okAsync(undefined), get: () => okAsync(null) }))).toEqual([]);
    });

    test("asks for one tool call for each reply on each request of the conversation", async () => {
        const agent = await buildAgent();
        const { provider, calls } = scriptedModel([reply([text("done")])], { capabilities: { toolCalling: true } });

        await runLoop(agent, [{ role: "user", content: "Write the report." }], makeSession(), {
            provider,
            emit: () => undefined,
            signal: new AbortController().signal,
        });

        expect(calls[0]?.providerOptions).toMatchObject({ anthropic: { disableParallelToolUse: true }, openai: { parallelToolCalls: false } });
    });

    test("holds the analysis read surface", async () => {
        const ids = new Set((await buildAgent()).tools.map((tool) => tool.id));
        for (const expected of READ_SURFACE) {
            expect(ids.has(expected)).toBe(true);
        }
    });

    test("holds the composition tools, and the edits of the draft as script tools", async () => {
        const agent = await buildAgent();
        const ids = new Set(agent.tools.map((tool) => tool.id));
        for (const expected of COMPOSITION_SURFACE) {
            expect(ids.has(expected)).toBe(true);
        }
        const scripted = new Set(agent.scriptTools?.map((tool) => tool.id));
        for (const edit of DRAFT_EDITS) {
            expect(scripted.has(edit)).toBe(true);
            expect(ids.has(edit)).toBe(false);
        }
    });

    test("holds no run starter and no mutate tool", async () => {
        const ids = new Set((await buildAgent()).tools.map((tool) => tool.id));
        for (const forbidden of FORBIDDEN) {
            expect(ids.has(forbidden)).toBe(false);
        }
    });

    test("holds exactly the read surface, the composition surface, and the skill tools, and no more", async () => {
        const ids = (await buildAgent()).tools.map((tool) => tool.id);
        // The roster is the whole guarantee — assert the exact set, so a later
        // wiring that adds a run starter or a mutate tool fails here.
        expect(new Set(ids)).toEqual(new Set([...READ_SURFACE, ...COMPOSITION_SURFACE, ...SKILL_TOOLS]));
    });

    test("each turn adds the connectors and the skill index that the catalog attaches to the reporter", async () => {
        const catalog = createInMemoryCatalog({
            skills: createInMemorySkillStore([{ name: "report-style", description: "The house style of a report." }]),
            agents: [{ kind: "builtin", id: "reporter", enabled: true, add: { connectors: ["pubmed"], skills: ["report-style"] }, remove: {} }],
        });

        const plain = await buildAgent();
        const attached = await buildAgent(undefined, catalog);

        expect(attached.scriptTools?.map((tool) => tool.id)).toEqual([...(plain.scriptTools ?? []).map((tool) => tool.id), "pubmed"]);
        expect(attached.tools.map((tool) => tool.id)).toEqual(plain.tools.map((tool) => tool.id));
        expect(plain.systemPrompt).not.toContain("## Your Skills");
        expect(attached.systemPrompt).toContain("- `report-style`: The house style of a report.");
    });

    test("a script derives a small table from the pinned evidence, and builds a chart file", async () => {
        const agent = await buildAgent();

        expect(agent.scriptTools?.map((tool) => tool.id)).toEqual([...DRAFT_EDITS, "read_table", "write_derived", "read_pdf", "render_chart"]);
        expect(agent.scriptScratch).toBeDefined();
    });

    test("a script whose earlier run changed the report does not run again", async () => {
        const session = makeSession({ scope: { kind: "analysis", analysisId: "analysis-1", projectId: "p1", threadId: "t-1" } });
        const agent = await buildAgent(undefined, undefined, {
            ...refuseGateway,
            load: () =>
                Promise.resolve({
                    outcome: "found",
                    state: { document: { title: "", sections: [] }, snapshot: { artifacts: {} } },
                    analysisId: "analysis-1",
                    token: null,
                    seenCharts: {},
                    renderedHash: null,
                    derivations: [],
                }),
            claimScript: () => Promise.resolve({ outcome: "claimed", changes: ["add-block t9"] }),
        });
        const { ctx } = makeToolContext();

        const refusal = await agent.refuseScript?.({ ...ctx, session, turn: { turnId: "turn-1", atMs: 0 } }, "run-2");

        expect(refusal?.error).toContain("The changes of that run: add-block t9");
    });

    test("a tool output store adds read_tool_output after grep, and no store leaves it out", async () => {
        const store: ToolOutputStore = { put: () => okAsync(undefined), get: () => okAsync(null) };

        const withStore = (await buildAgent(store)).tools.map((tool) => tool.id);
        const withoutStore = (await buildAgent()).tools.map((tool) => tool.id);

        expect(withStore[withStore.indexOf("grep") + 1]).toBe("read_tool_output");
        expect(withoutStore).not.toContain("read_tool_output");
        expect(withStore.filter((id) => id !== "read_tool_output")).toEqual(withoutStore);
    });

    test("tool ids are unique", async () => {
        const { tools } = await buildAgent();
        expect(new Set(tools.map((tool) => tool.id)).size).toBe(tools.length);
    });

    test("the system prompt composes SOUL with the identity and the conversational layers", async () => {
        const { systemPrompt } = await buildAgent();
        expect(systemPrompt).toContain("# SOUL — Execution Core");
        expect(systemPrompt).toContain("# SOUL — Identity");
        expect(systemPrompt).toContain("# SOUL — Conversational Style");
        expect(systemPrompt).toContain("# Report Builder");
    });

    test("the prompt module names no path, no format, and no dataset", () => {
        // A reviewer reads the module: no location, no format promise, no dataset
        // name. A slash is the first sign of a path or a slash-shaped format.
        expect(reportSessionPrompt).not.toContain("/");
        for (const format of ["HTML", "CSV", "JSON", ".html", ".md"]) {
            expect(reportSessionPrompt.toLowerCase()).not.toContain(format.toLowerCase());
        }
        for (const dataset of ["MSigDB", "CollecTRI"]) {
            expect(reportSessionPrompt).not.toContain(dataset);
        }
        // The grounding rule is explicit: no number from memory.
        expect(reportSessionPrompt).toContain("never from memory");
    });

    test("the prompt holds the text of the block contract that says how a claim prints", async () => {
        const rule = ClaimBlockSchema.shape.content.shape.prose.description ?? "";
        expect(rule).toContain("The page prints the sentence as you write it, thus write each number of the claim into it.");
        expect((await buildAgent()).systemPrompt).toContain(rule);
    });

    test("the prompt holds the chart guide of the block contract", async () => {
        const guide = ChartBlockSchema.shape.chartType.description ?? "";
        expect(guide).toContain("`km` (x time, y survival, group arm, low, high, censor, risk)");
        expect((await buildAgent()).systemPrompt).toContain(guide);
    });

    test("the prompt teaches the zero-p rule and the notation agreement", () => {
        // The fault, its honest phrasing, and the page that renders the bound are
        // stable substrings, thus the assertion does not couple to the full prose.
        expect(reportSessionPrompt).toContain("Never write a zero p-value into a sentence");
        expect(reportSessionPrompt).toContain("below the resolution of the test");
        // A column bounds the zero, thus the promise names the two blocks that carry
        // one. A metric card holds one cell, thus the look catches its printed value.
        expect(reportSessionPrompt).toContain("A table and a chart render the honest bound");
        expect(reportSessionPrompt).toContain("A metric card reads one cell");
        // The prose reads the printed form, and the look settles the agreement.
        expect(reportSessionPrompt).toContain("Quote a number as the report prints it");
        expect(reportSessionPrompt).toContain("the sentence and the card agree");
    });

    test("the prompt teaches the reader words of a gene set", () => {
        // The rule and its home for the raw token are stable substrings.
        expect(reportSessionPrompt).toContain("Name a gene set in reader words");
        // The token stays where the evidence puts it, and the appendix is a region
        // that the renderer writes and never a place that the agent authors into.
        expect(reportSessionPrompt).toContain("it stays in the table cell that holds it");
        expect(reportSessionPrompt).toContain("The renderer writes the");
    });

    test("the prompt teaches derive-and-chart as an obligation with its artifact test", () => {
        // The rule and its two cases stay at the mechanism level, thus the assertion
        // pins the preset and the orientation and never a dataset or a column.
        expect(reportSessionPrompt).toContain("Derive that table and");
        // The pinned evidence decides the case, thus a figure image is not the test.
        expect(reportSessionPrompt).toContain("The test is the pinned evidence");
        expect(reportSessionPrompt).toContain("A pinned ranked-set table takes the horizontal bar");
        expect(reportSessionPrompt).toContain("Pinned survival columns take the");
        expect(reportSessionPrompt).toContain("`km`");
        // The two cases are obligations, and the busy category set is refused in words.
        expect(reportSessionPrompt).toContain("Both cases are");
        expect(reportSessionPrompt).toContain("a busy category set is not an exemption");
    });

    test("the prompt makes the figure block the last choice, and names the chart plots through the chart guide", () => {
        expect(reportSessionPrompt).toContain("A figure block is the last choice");
        // The permitted uses are pictures that no table can carry.
        for (const use of ["a microscopy image", "a schematic", "a genome browser track"]) {
            expect(reportSessionPrompt).toContain(use);
        }
        expect(collapseWhitespace(reportSessionPrompt)).toContain("the section Chart Types gives each chart type and each preset");
        for (const plot of ["a volcano", "a dot plot", "an embedding", "a forest plot", "a radar"]) {
            expect(reportSessionPrompt).not.toContain(plot);
        }
        // The anti-pattern entry names the run figure of such a plot.
        const doNot = reportSessionPrompt.slice(reportSessionPrompt.indexOf("## Do NOT"));
        expect(doNot).toContain("Use a run figure for a plot that a chart draws");
    });

    test("the prompt teaches the preset of a field plot, its statistics, its track, and its trees", () => {
        const rule = reportSessionPrompt.slice(reportSessionPrompt.indexOf("A plot of a field takes its preset"));
        expect(rule).toStartWith("A plot of a field takes its preset");
        const paragraph = collapseWhitespace(rule.slice(0, rule.indexOf("\n\n")));
        // A printed statistic is grounded, thus it binds one cell as a statistic of the chart block.
        expect(paragraph).toContain("binds as a statistic of the chart block");
        // A second table of the figure resolves as the binding does.
        expect(paragraph).toContain("binds as the track of the chart block");
        // A clustered heatmap carries its dendrograms, thus the edge table of each clustered axis binds as a tree.
        expect(paragraph).toContain("binds as the tree of that axis");
        // The paragraph names the mechanism and no dataset, and it states no count.
        expect(Array.from(paragraph).some((char) => char >= "0" && char <= "9")).toBe(false);
    });

    test("the prompt teaches the headline derivation", () => {
        // The derivation comes first, and a value that it cannot give stays out.
        expect(reportSessionPrompt).toContain("derive the headline table first");
        expect(reportSessionPrompt).toContain("Leave out a value that the evidence does not hold");
    });

    test("the prompt teaches the declarations, the row bound, and the composed column", () => {
        // The two declaration maps and the bound are stable substrings, thus a
        // binding that ships raw column names cannot pass as guidance.
        expect(reportSessionPrompt).toContain("Declare the column meanings and");
        expect(reportSessionPrompt).toContain("the display labels on it");
        expect(reportSessionPrompt).toContain("Set the row bound on a large table");
        // The bound has two sizes, and the asset is the reason that a wide one is free.
        expect(reportSessionPrompt).toContain("The row bound has two sizes");
        expect(reportSessionPrompt).toContain("A tight bound serves an evidence table");
        expect(reportSessionPrompt).toContain("A wide bound serves a browsable table");
        // The composed display column is a small derivation, thus the agent does it with no question.
        expect(reportSessionPrompt).toContain("composed display column");
        expect(reportSessionPrompt).toContain("Such a column is a small derivation: do it");
    });

    test("the prompt ends the probes at the block call", () => {
        // A metric binds a number, and an enumeration composes as the list.
        expect(reportSessionPrompt).toContain("A metric binds a numeric cell");
        expect(reportSessionPrompt).toContain("composes as the typed list");
    });

    test("the prompt states the outcome of the verification and the gate of the record", () => {
        // The two verification tools and the gate are stable substrings, thus the
        // assertion does not couple to the full prose.
        expect(reportSessionPrompt).toContain("look_at_block");
        expect(reportSessionPrompt).toContain("record_report_version");
        // The record refuses a chart that no look saw since its last change.
        expect(reportSessionPrompt).toContain("refuses while a chart has no look");
        // The stored version never trails the page.
        expect(reportSessionPrompt).toContain("each record replaces it");
        expect(reportSessionPrompt).toContain("After the user accepts an amend, record again");
        // A matter of taste starts no repair, and the order of the tools is not prescribed.
        expect(reportSessionPrompt).toContain("A matter of taste is not a");
        expect(reportSessionPrompt).not.toContain("Run it in order");
        // A thread holds one version, thus a record never refuses as a second one.
        expect(reportSessionPrompt).not.toContain("A thread holds one version.");
    });

    test("the look names the faults that the preview and the pictures show", () => {
        // Each fault is a stable substring, thus a look that judges by taste alone
        // cannot pass as guidance.
        expect(reportSessionPrompt).toContain("clipped or overlapping text");
        expect(reportSessionPrompt).toContain("a raw column\nname");
        expect(reportSessionPrompt).toContain("an unreadable precision");
        // A metric card carries no column to bound a zero, thus the look is where a
        // printed zero p-value gets caught.
        expect(reportSessionPrompt).toContain("a printed zero p-value");
        expect(reportSessionPrompt).toContain("a number in the prose that differs\nfrom its card");
        expect(reportSessionPrompt).toContain("an empty chart");
        // A picture that carries the evidence of a table is the fault that the
        // chart-first rule exists to end, and a caption states what the plot shows.
        expect(reportSessionPrompt).toContain("a raster figure where a pinned table can carry a chart");
        expect(reportSessionPrompt).toContain("a\nstatistic baked inside an image");
        expect(reportSessionPrompt).toContain("a caption that promises what the plot does not show");
        // A found fault ends in a repair, thus the agent never reports one instead.
        expect(reportSessionPrompt).toContain("A found fault is a repair, and never a note");
    });

    test("the prompt names the listing tool as the orientation source and bans the hash probe", () => {
        // The path-only rule and its anti-pattern are stable substrings, thus the
        // assertion does not couple to the full prose.
        expect(reportSessionPrompt).toContain("list_pinned_artifacts");
        expect(reportSessionPrompt).toContain("orientation source");
        expect(reportSessionPrompt).toContain("names the path alone");
        expect(reportSessionPrompt).toContain("stamps the hash");
        expect(reportSessionPrompt).toContain("Probe for a hash");
        // The authoring input carries no hash field, thus the entry bans a typed hash. The listing has a
        // paragraph of its own, thus this entry restates none of it.
        expect(reportSessionPrompt).toContain("never type one");
        expect(reportSessionPrompt).not.toContain("names the paths that a reference can bind to");
    });

    test("the prompt teaches the citation blocks and their pinned-evidence bound", () => {
        // The citation rule and its anti-pattern are stable substrings, thus the
        // assertion does not couple to the full prose.
        expect(reportSessionPrompt).toContain("citation blocks");
        expect(reportSessionPrompt).toContain("citation of the pinned evidence");
        expect(reportSessionPrompt).toContain("does not resolve");
        // The listing tool is the route to a pinned citation, thus the agent never learns one from a
        // refusal. The shape of the field rides the description of the tool, thus the prompt names none.
        expect(reportSessionPrompt).toContain("`citations` field");
        expect(reportSessionPrompt).toContain("never take a citation out");
        expect(reportSessionPrompt).not.toContain("idKind");
    });

    test("the prompt bans the hand-built reference section", () => {
        // The ban and its alternative are stable substrings, thus a report that carries
        // its own list of sources cannot pass as guidance.
        expect(reportSessionPrompt).toContain("Build no References section of your own");
        expect(reportSessionPrompt).toContain("A citation block sits beside the content");
        // The renderer owns the list, thus the appendix is not a block that the agent adds.
        expect(reportSessionPrompt).toContain("the renderer writes the References appendix");
    });

    test("the prompt carries the argument spine", () => {
        // The spine order and the two prose rules are stable substrings, thus the
        // assertion does not couple to the full prose.
        expect(reportSessionPrompt).toContain("compose the argument spine");
        expect(reportSessionPrompt).toContain("the findings, in order of strength");
        expect(reportSessionPrompt).toContain("the negative result, in its honest place");
        expect(reportSessionPrompt).toContain("the limits of the evidence");
        // The flow of a paper carries no chapter name of one.
        expect(reportSessionPrompt).toContain("never gives the chapter names");
        expect(reportSessionPrompt).toContain('"Abstract"');
        expect(reportSessionPrompt).toContain('"Literature review"');
        expect(reportSessionPrompt).toContain('"Prior work"');
        // Each section opens with its topic sentence, and no evidence precedes it.
        expect(reportSessionPrompt).toContain("opens with its topic sentence");
        expect(reportSessionPrompt).toContain("before the sentence that tells the reader what to see");
        expect(reportSessionPrompt).toContain("The evidence illustrates the prose");
        expect(reportSessionPrompt).toContain("The findings of the brief give the order of the findings");
    });

    test("the prompt proposes an outline for a brief with no findings, and adds no block before the answer", () => {
        expect(reportSessionPrompt).toContain("When the brief has no Findings section, the brief is thin.");
        expect(reportSessionPrompt).toContain("propose an outline");
        expect(reportSessionPrompt).toContain("Ask if it is right, end your turn, and add no block.");
        expect(reportSessionPrompt).toContain("never each result of the");
    });

    test("the prompt asks for no batch of calls, because the provider options allow one call for each reply", () => {
        expect(REPORT_SESSION_PROVIDER_OPTIONS).toMatchObject({ anthropic: { disableParallelToolUse: true }, openai: { parallelToolCalls: false } });
        expect(reportSessionPrompt).not.toContain("together in one reply");
    });

    test("the prompt divides a derivation from a chart knob", () => {
        // The tool name, the three reshaping cases, and the per-row bound are stable
        // substrings, thus the assertion does not couple to the full prose.
        expect(reportSessionPrompt).toContain("derive the table in `run_script`");
        expect(reportSessionPrompt).not.toContain("derive_table");
        expect(reportSessionPrompt).toContain("a pivot, and an aggregate are such reshaping");
        // The exclusion is chart-scoped. A table carries no knob, thus its composed
        // display column derives and the two paragraphs agree. Each substring sits on
        // one line of the prompt, thus a line wrap cuts none of them.
        expect(reportSessionPrompt).toContain("transform of a chart is not: a chart block reads the column that it needs");
        expect(reportSessionPrompt).toContain("A table carries no such knob");
        expect(reportSessionPrompt).toContain("column of a table derives");
        // A derived table is evidence of the session, thus it binds like a pinned one.
        expect(reportSessionPrompt).toContain("binds like any pinned artifact");
    });

    test("the prompt carries the chart-first rule", () => {
        // The preference and its table condition are stable substrings, thus the
        // assertion does not couple to the full prose.
        expect(reportSessionPrompt).toContain("Prefer a chart block when a table artifact holds the data");
        expect(reportSessionPrompt).toContain("It serves a picture that no table can carry");
    });

    test("the prompt carries the headline obligations", () => {
        // The cohort-and-yield lead, the caveat ban, the absence branch, the
        // contrast rule are stable substrings.
        expect(reportSessionPrompt).toContain("leads with the cohort and the yield");
        expect(reportSessionPrompt).toContain("the group split");
        expect(reportSessionPrompt).toContain("carries a caveat is not a headline");
        expect(reportSessionPrompt).toContain("the pinned evidence holds no cohort value");
        expect(reportSessionPrompt).toContain("headline leads with what the evidence gives");
        expect(reportSessionPrompt).toContain("The card set carries its own contrast");
        // The page owns the notation of a number, thus the prose never rounds one of its own.
        expect(reportSessionPrompt).not.toContain("Round a number in the prose");
        // A row of fewer than three cards states no comparison, thus the summary has none.
        expect(reportSessionPrompt).toContain("A summary holds three cards or more");
        expect(reportSessionPrompt).toContain("With fewer than three values, write no card row");
    });

    test("the definition carries no per-session value in the prompt", async () => {
        const { systemPrompt } = await buildAgent();
        // A per-session value (a thread id, an analysis id, a resolved path) breaks
        // the cacheable prefix. The report layer names only tools and rules.
        expect(systemPrompt).not.toContain("/sessions");
        expect(systemPrompt).not.toContain("report-sessions");
    });
});
