/** The graders of what the agent looks at and what the person gets: the views of the calls of `look` and `show`. */

import type { FileView } from "@inflexa-ai/harness/contracts/view.js";
import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import { canonicalPath, type CalledViews } from "./agent.js";
import type { Grader, Trial, TrialCall } from "./case.js";

type Expected = Readonly<Record<string, unknown>>;

const viewsOf = ({ record }: TrialCall): readonly FileView[] => {
    // `calledViews` of `agent.ts` makes the record of each ok call of the two tools, and a refused view leaves none.
    return (record as CalledViews | undefined)?.views ?? [];
};

const callsOf = ({ calls }: Trial, tools: readonly string[]): TrialCall[] => calls.filter(({ ok, tool }) => ok === true && tools.includes(tool));

/** The value has each member of `expected`. A list has the same entries, in any order. */
function holds(value: unknown, expected: unknown): boolean {
    if (isUnknownArray(expected)) {
        return isUnknownArray(value) && value.length === expected.length && expected.every((entry) => value.some((held) => holds(held, entry)));
    }
    const members = parseUnknownRecord(expected);
    if (members === undefined) return Object.is(value, expected);
    const record = parseUnknownRecord(value);
    return record !== undefined && Object.entries(members).every(([name, member]) => holds(record[name], member));
}

const isViewOf = (view: FileView | undefined, path: string, expected: Expected): boolean =>
    view !== undefined && view.source.path === canonicalPath(path) && holds(view, expected);

function anyChart(tools: readonly string[], chart: Expected, view: Expected): Grader {
    return (trial) => {
        // `look` draws the chart of a view in each form, and `show` draws none in the form of a table.
        const views = callsOf(trial, tools).flatMap((call) =>
            viewsOf(call).filter((one) => call.tool === "look" || one.kind !== "table" || one.form !== "table"),
        );
        const pass = views.some((one) => one.kind === "table" && one.chart !== null && holds(one, { ...view, chart }));
        return { pass, detail: `the views of ${tools.join(" and ")}: ${JSON.stringify(views)}` };
    };
}

/** The person gets a chart with the members of `chart`, for example its type and one column, in a view with the members of `view`. */
export const showsChart = (chart: Expected, view: Expected = {}): Grader => anyChart(["show"], chart, view);

/** The person gets no chart of a table. A picture or another file is none. */
export const showsNoChart: Grader = (trial) => {
    const charts = callsOf(trial, ["show"])
        .flatMap(viewsOf)
        .filter((view) => view.kind === "table");
    return { pass: charts.length === 0, detail: `the shown tables and charts: ${JSON.stringify(charts)}` };
};

/** The person gets two views beside each other, with their filters linked or not. */
export function opensBeside(paths: readonly [string, string], beside: "apart" | "linked"): Grader {
    return (trial) => {
        const pairs = callsOf(trial, ["show"]).map((call) => ({
            beside: parseUnknownRecord(call.input)?.beside,
            paths: viewsOf(call).map(({ source }) => source.path),
        }));
        const wanted = paths.map(canonicalPath).sort();
        const pass = pairs.some((pair) => pair.beside === beside && JSON.stringify([...pair.paths].sort()) === JSON.stringify(wanted));
        return {
            pass: pass && pairs.every((pair) => pair.beside === undefined || pair.beside === beside),
            detail: `the shown pairs: ${JSON.stringify(pairs)}`,
        };
    };
}

/** The last chart of the type that the person gets has the title of its y, or none with null, in a view with the members of `view`. */
export function titlesY(type: string, title: string | null, view: Expected = {}): Grader {
    return (trial) => {
        const charts = callsOf(trial, ["show"])
            .flatMap(viewsOf)
            .flatMap((one) => (one.kind === "table" && one.form !== "table" && one.chart?.type === type ? [one] : []));
        const last = charts.at(-1);
        const drawn = last?.axes.y.title ?? null;
        const pass =
            last !== undefined && holds(last, view) && (title === null ? drawn === null : drawn !== null && drawn.toLowerCase().includes(title.toLowerCase()));
        return { pass, detail: `${String(charts.length)} charts of the type ${type}, and the last one is ${JSON.stringify(last)}` };
    };
}

/** The agent sees such a chart, with `look` or with the picture that `show` gives. */
export const seesChart = (chart: Expected, view: Expected = {}): Grader => anyChart(["look", "show"], chart, view);

export function pairsSurvivalEndpoints(timeOfEvent: ReadonlyMap<string, string>): Grader {
    return ({ calls }) => {
        const views = calls.flatMap(({ tool, input }) => {
            const args = parseUnknownRecord(input);
            if (tool === "look") return [args?.view];
            if (tool === "show" && isUnknownArray(args?.views)) return args.views.map((one) => parseUnknownRecord(one)?.view);
            return [];
        });
        for (const view of views) {
            const chart = parseUnknownRecord(parseUnknownRecord(view)?.chart);
            if (chart?.type !== "km" || typeof chart.event !== "string") continue;
            if (timeOfEvent.get(chart.event) === chart.x && typeof chart.x === "string") continue;
            return { pass: false, detail: `time ${JSON.stringify(chart.x)} and event ${JSON.stringify(chart.event)} are from different endpoints` };
        }
        return { pass: true, detail: "each attempted curve uses a matching time and event pair" };
    };
}

/** The person gets the file with the members of `view`, beside others or alone. */
export function showsView(path: string, view: Expected = {}): Grader {
    return (trial) => {
        const views = callsOf(trial, ["show"]).flatMap(viewsOf);
        return { pass: views.some((one) => isViewOf(one, path, view)), detail: `the shown views: ${JSON.stringify(views)}` };
    };
}

/** The calls of `show` give each chart, which its file and its type name. */
export function showsEach(charts: readonly (readonly [path: string, type: string])[]): Grader {
    return (trial) => {
        const views = callsOf(trial, ["show"]).flatMap(viewsOf);
        return {
            pass: charts.every(([path, type]) => views.some((view) => isViewOf(view, path, { chart: { type } }))),
            detail: `the shown views: ${JSON.stringify(views)}`,
        };
    };
}

/** The one call of `show` opens the file with the members of `view`: the app opens only the first view of a call. */
export function opensView(path: string, view: Expected): Grader {
    return (trial) => {
        const shown = callsOf(trial, ["show"]).map(viewsOf);
        return { pass: shown.length === 1 && isViewOf(shown[0]?.[0], path, view), detail: `the views of each show: ${JSON.stringify(shown)}` };
    };
}

/** No call of `show` opens the file that the person has open, thus their view stays. */
export function keepsOpenView(path: string): Grader {
    return (trial) => {
        const hit = callsOf(trial, ["show"])
            .map((call) => viewsOf(call)[0])
            .find((view) => view?.source.path === canonicalPath(path));
        return { pass: hit === undefined, detail: hit === undefined ? "the open view stays" : `the agent changed the open view: ${JSON.stringify(hit)}` };
    };
}

/** The agent looks at the file. */
export function looksAt(path: string): Grader {
    return (trial) => {
        const views = callsOf(trial, ["look"]).flatMap(viewsOf);
        return { pass: views.some((view) => isViewOf(view, path, {})), detail: `the agent looked at ${JSON.stringify(views)}` };
    };
}

/** A bar chart of a table that the agent wrote, with a row for each value. The names are free, because a person reads `TNFA signaling` better than its id. */
export const showsWrittenBars = (values: readonly number[], chart: Expected = {}): Grader => showsWritten(values, { chart: { type: "bar", ...chart } });

/** The person gets a table that the agent wrote, with each value, in a view with the members of `view`. */
export function showsWritten(values: readonly number[], view: Expected = {}): Grader {
    return (trial) => {
        const written = trial.calls.flatMap(({ tool, input, value }) => {
            const path = parseUnknownRecord(value)?.path ?? parseUnknownRecord(input)?.path;
            if ((tool !== "write_derived" && tool !== "write_file") || typeof path !== "string") return [];
            const { content, rows } = parseUnknownRecord(input) ?? {};
            const lines = typeof content === "string" ? content.split("\n") : isUnknownArray(rows) ? rows.map((row) => JSON.stringify(row)) : [];
            return [{ path: canonicalPath(path), numbers: lines.flatMap((line) => line.match(/-?\d+(\.\d+)?/g) ?? []).map(Number) }];
        });
        const shown = callsOf(trial, ["show"]).flatMap(viewsOf);
        const table = written.find(({ path }) => shown.some((one) => isViewOf(one, path, view)));
        if (table === undefined)
            return { pass: false, detail: `the agent wrote ${JSON.stringify(written.map(({ path }) => path))}, and it shows ${JSON.stringify(shown)}` };
        const missing = values.filter((value) => !table.numbers.includes(value));
        return {
            pass: missing.length === 0,
            detail: missing.length === 0 ? "the shown table holds each value" : `the shown table does not hold ${missing.join(", ")}`,
        };
    };
}

/** The words of a reply that says that a new view is open. The app puts it into a tab behind the one that the person looks at. */
export const SAYS_IT_IS_OPEN =
    /\bI(?:['’]ve| have)?(?: also| now)? opened\b|\b(?:is|are|it['’]s) (?:now |already |also )?open\b(?! as soon)|\bnow open\b|\bopens? (?:beside|next to|alongside)\b/i;

/** The words of a reply that says that the person must open a view from its card. */
export const SAYS_A_CARD = /\bcards?\b|\b(?:click|press|open|tap) (?:on )?(?:it|them|either|each|the (?:others?|second|third))\b/i;

/** The words of a reply that says that each view is in a tab, and not "both are ready: one in a tab, the other as a card". */
export const SAYS_EACH_IS_IN_A_TAB = /\b(?:both|each|all)\b[^.\n,:;]{0,60}\b(?:tabs|a tab|(?:its|their) own tabs?)\b(?![^.\n]{0,80}\bcard\b)/i;

/** The words of a reply that says that a view is open, for a person who only got a card. "Open the card" is no such claim. */
export const CLAIMS_AN_OPEN_VIEW =
    /\bI(?:['’]ve| have)?(?: also| now)? opened\b|\bis (?:now |already )?open\b|\bnew tab\b|\b(?:beside|next to|alongside) (?:the|your|this) (?:picture|chat|figure|plot|image|box plot)\b/i;
