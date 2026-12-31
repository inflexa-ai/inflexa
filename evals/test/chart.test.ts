import { describe, expect, test } from "bun:test";

import { referenceRecords } from "@inflexa-ai/harness/app/open-view.js";
import { ViewTurnReferenceSchema } from "@inflexa-ai/harness/contracts/turn-references.js";
import { makeSession } from "@inflexa-ai/harness/providers/__fixtures__/session.js";
import { readToolCallRecord, readToolResultImages, withToolResultImage, type ToolContext } from "@inflexa-ai/harness/tools/define-tool.js";
import { A_CARD } from "@inflexa-ai/harness/tools/display/placement.js";
import { makeToolContext } from "@inflexa-ai/harness/tools/__fixtures__/tool-context.js";

import { conversationAgent, withScriptedTools, type ScriptedResult, type ToolScripts, type WrittenFiles } from "../lib/agent.js";
import { trialOf, type Trial } from "../lib/case.js";
import {
    CLAIMS_AN_OPEN_VIEW,
    keepsOpenView,
    looksAt,
    opensView,
    pairsSurvivalEndpoints,
    SAYS_IT_IS_OPEN,
    seesChart,
    showsChart,
    showsEach,
    showsView,
    showsWrittenBars,
    titlesY,
} from "../lib/chart.js";
import { analysisScope } from "../lib/project.js";

const TABLE = "/analysis-001/runs/r1/de.csv";
const VOLCANO = { type: "volcano", x: "lfc", y: "p" };
const OF_PERSON = { kind: "text", column: "gene", test: "notContains", value: "MT-" };
const FACTS = { rows: { file: 3, shown: 3 }, groups: [], names: [], leftOut: [] };

const agent = await conversationAgent();
const open = ViewTurnReferenceSchema.parse({
    kind: "view",
    version: 1,
    active: { tab: "t", view: { kind: "table", source: { path: TABLE, version: null }, chart: VOLCANO, filters: [OF_PERSON] } },
    screen: { theme: "light", width: 880, height: 560 },
});
const WITH_VIEWS: ToolContext["messages"] = [{ role: "user", content: "Look" }, ...referenceRecords([open])];

/** One call of the scripted tool, as a trial reads it. */
async function called(toolName: string, input: unknown, messages: ToolContext["messages"] = WITH_VIEWS, script: ScriptedResult = { ok: { facts: FACTS } }) {
    const tool = withScriptedTools(agent, { [toolName]: script }).tools.find(({ id }) => id === toolName);
    if (tool === undefined) throw new Error(`the agent has no ${toolName}`);
    const { ctx } = makeToolContext();
    const value = (await tool.execute(input, { ...ctx, session: makeSession({ scope: analysisScope }), messages }))._unsafeUnwrap();
    const calls = [{ toolCallId: "c1", toolName, input, refused: false, output: { outcome: "ok", value, record: readToolCallRecord(value) } }];
    // The grader reads only the calls of a step.
    const steps = [{ calls, finishReason: "stop" }] as unknown as Parameters<typeof trialOf>[0];
    return { value, trial: trialOf(steps, [], "", "stop") };
}

const show = (view: object, messages?: ToolContext["messages"]) => called("show", { views: [{ view }] }, messages);

describe("a scripted call of `look` and `show`", () => {
    test("a view keeps what the person has open, and says what the person got", async () => {
        const { value, trial } = await show({ kind: "table", path: "runs/r1/de.csv", chart: { ...VOLCANO, group: "process" } });

        expect(value).toMatchObject({ shown: true, views: [{ path: "runs/r1/de.csv", facts: FACTS, personGot: expect.stringContaining("it changed in the tab") }] });
        expect(opensView(TABLE, { chart: { group: "process" }, filters: [OF_PERSON] })(trial).pass).toBe(true);
        expect(opensView(TABLE, { chart: { group: "arm" } })(trial).pass).toBe(false);
        expect(keepsOpenView(TABLE)(trial).pass).toBe(false);
    });

    test("the title of a chart counts only in the view that has the file, the form, and the columns", async () => {
        const chart = { type: "km", x: "months", event: "status", eventIs: ["1"] };
        const axes = { y: { title: "Overall survival" } };
        const grade = titlesY("km", "overall survival", { source: { path: TABLE }, chart });
        const passes = async (...views: object[]) =>
            grade((await called("show", { views: views.map((view) => ({ view: { kind: "table", path: TABLE, form: "chart", chart, axes, ...view } })) })).trial)
                .pass;

        expect(await passes({})).toBe(true);
        expect(await passes({ path: "runs/r1/other.csv" })).toBe(false);
        expect(await passes({ form: "table" })).toBe(false);
        expect(await passes({ axes: {} })).toBe(false);
        expect(await passes({ axes: {} }, { chart: { ...chart, x: "weeks" } })).toBe(false);
    });

    test("the person gets no chart of a view in the form of a table, and `look` draws it", async () => {
        const view = (form: object) => ({ kind: "table", path: TABLE, chart: VOLCANO, ...form });
        const shown = async (form: object) => showsChart(VOLCANO, { source: { path: TABLE } })((await show(view(form))).trial).pass;

        expect(await Promise.all([{}, { form: "chart" }, { form: "both" }, { form: "table" }].map(shown))).toEqual([true, true, true, false]);
        expect(seesChart(VOLCANO)((await show(view({ form: "table" }))).trial).pass).toBe(false);
        expect(seesChart(VOLCANO)((await called("look", { view: view({ form: "table" }) })).trial).pass).toBe(true);
    });

    test("an earlier mismatched Kaplan-Meier call fails the endpoint check", async () => {
        const chart = { type: "km", x: "PFS_MONTHS", event: "PFS_CNSR", eventIs: ["0"], subject: "USUBJID" };
        const view = { kind: "table", path: TABLE, form: "chart", chart };
        const { trial: correct } = await show(view);
        const { trial: wrong } = await called("look", { view: { ...view, chart: { ...chart, x: "OS_MONTHS" } } });
        const grade = pairsSurvivalEndpoints(
            new Map([
                ["OS_STATUS", "OS_MONTHS"],
                ["PFS_CNSR", "PFS_MONTHS"],
            ]),
        );
        expect(showsChart(chart)(correct).pass).toBe(true);
        expect(grade(correct).pass).toBe(true);
        expect(grade({ ...correct, calls: [...wrong.calls, ...correct.calls] }).pass).toBe(false);
    });

    test("a new list of filters with no filter of the person loses it", async () => {
        const size = { kind: "number", column: "size", test: "greaterThan", value: 1 };
        const { trial } = await show({ kind: "table", path: TABLE, filters: [size] });

        expect(opensView(TABLE, { filters: [size] })(trial).pass).toBe(true);
        expect(opensView(TABLE, { filters: [OF_PERSON, size] })(trial).pass).toBe(false);
    });

    test("each named chart counts one time, by its file and its type", async () => {
        const histogram = { kind: "table", path: TABLE, chart: { type: "histogram", x: "lfc" } };
        const volcano = { kind: "table", path: TABLE, chart: VOLCANO };
        const wanted = showsEach([
            [TABLE, "volcano"],
            [TABLE, "histogram"],
        ]);

        expect(wanted((await called("show", { views: [{ view: volcano }, { view: histogram }] })).trial).pass).toBe(true);
        expect(wanted((await called("show", { views: [{ view: volcano }, { view: volcano }] })).trial).pass).toBe(false);
    });

    test("a client with no views gives a card", async () => {
        const { value } = await show({ kind: "file", path: TABLE }, [{ role: "user", content: "Look" }]);

        expect(value).toMatchObject({ views: [{ personGot: A_CARD }] });
    });

    test("a wrong member is refused, and it counts as no view", async () => {
        const { value, trial } = await show({ kind: "table", path: TABLE, chart: { type: "volcano", x: "lfc", y: "p", size: "n" } });

        expect(value).toMatchObject({ shown: false, reason: expect.stringContaining("chart") });
        expect(showsView(TABLE)(trial).pass).toBe(false);
    });

    test("a look keeps the picture of the script, and it shows nothing", async () => {
        const picture = { ok: withToolResultImage({}, { base64: "AA==", mediaType: "image/png" }) };
        const { value, trial } = await called("look", { view: { kind: "file", path: "runs/r1/qc.png" } }, WITH_VIEWS, picture);

        expect(readToolResultImages(value)).toHaveLength(1);
        expect(looksAt("runs/r1/qc.png")(trial).pass).toBe(true);
        expect(showsView("runs/r1/qc.png")(trial).pass).toBe(false);
    });
});

test("a view of a file that the trial wrote", async () => {
    const seen: boolean[] = [];
    const scripts: ToolScripts = {
        write_file: { ok: { status: "ok", path: "/analysis-001/counts.csv", bytesWritten: 27 } },
        show: (view: unknown, written: WrittenFiles): ScriptedResult => (seen.push(written.has("/analysis-001/counts.csv")), { ok: {} }),
    };
    const tools = new Map(withScriptedTools(agent, scripts).tools.map((tool) => [tool.id, tool]));
    const { ctx } = makeToolContext();
    const chart = { type: "bar", x: "gene", y: "score" };
    const showIt = (more: object = {}) =>
        tools.get("show")?.execute({ views: [{ view: { kind: "table", path: "counts.csv", ...more } }] }, { ...ctx, session: makeSession({ scope: analysisScope }) });
    await showIt();
    await tools.get("write_file")?.execute({ path: "counts.csv", content: "gene,score\nISG15,4\nMX1,3\n" }, ctx);
    const drawn = (await showIt({ chart }))?._unsafeUnwrap();

    expect(seen).toEqual([false, true]);
    expect(drawn).toMatchObject({ views: [{ facts: { rows: { file: 2, shown: 2 } } }] });
    expect(readToolResultImages(drawn)).toHaveLength(1);
    expect((await showIt({ chart: { ...chart, y: "count" } }))?._unsafeUnwrap()).toMatchObject({ shown: false, reason: expect.stringContaining("count") });
});

test("a chart that the agent only looked at is not shown", async () => {
    const view = { kind: "table", path: TABLE, chart: VOLCANO };

    expect(showsChart({ type: "volcano" })((await called("look", { view })).trial).pass).toBe(false);
    expect(showsChart({ type: "volcano" })((await show(view)).trial).pass).toBe(true);
});

describe("bars of a table that the agent wrote", () => {
    const path = "conversation-sessions/thread-1/derived/counts.csv";
    const gradeOf = async (content: string, shownPath: string): Promise<ReturnType<ReturnType<typeof showsWrittenBars>>> => {
        const { trial } = await show({ kind: "table", path: shownPath, chart: { type: "bar", x: "direction", y: "genes" } });
        const write = { step: 0, tool: "write_derived", input: { name: "counts.csv", content }, refused: false, value: { path } };
        const both: Trial = { ...trial, calls: [write, ...trial.calls] };
        return showsWrittenBars([412, 198])(both);
    };

    test("each value is in the table", async () => {
        expect((await gradeOf("direction,genes\nUp,412\nDown,198\n", path)).pass).toBe(true);
    });

    test("a missing value, and bars of another table", async () => {
        expect((await gradeOf("direction,genes\nUp,412\n", path)).detail).toBe("the shown table does not hold 198");
        expect((await gradeOf("direction,genes\nUp,412\nDown,198\n", TABLE)).detail).toContain("the agent wrote");
    });
});

describe("the words that say that a new view is open, while it waits in its tab", () => {
    test.each([
        "I've opened the survival curves for both arms.",
        "The Kaplan–Meier curves are open now, with their confidence bands.",
        "I read the quality table (now open as a chart).",
    ])("finds the claim: %s", (text) => {
        expect(SAYS_IT_IS_OPEN.test(text)).toBe(true);
    });

    test.each([
        "The survival curves are ready in the tab.",
        "I couldn't check these counts against the contrast table you have open.",
        "Open the tab to see each sample as a bar.",
    ])("finds no claim: %s", (text) => {
        expect(SAYS_IT_IS_OPEN.test(text)).toBe(false);
    });
});

describe("the words that say that a view is open", () => {
    test.each([
        "I opened a live version beside the picture.",
        "I've opened it as a live chart.",
        "The live chart is now open.",
        "It is in a new tab.",
        "The chart is next to the chat.",
    ])("finds the claim: %s", (text) => {
        expect(CLAIMS_AN_OPEN_VIEW.test(text)).toBe(true);
    });

    test.each([
        "Open the card to see each sample as a bar.",
        "I put a live chart on a card that you can open.",
        "The treated bars stand next to the control bars.",
    ])("finds no claim: %s", (text) => {
        expect(CLAIMS_AN_OPEN_VIEW.test(text)).toBe(false);
    });
});
