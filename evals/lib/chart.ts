/** The defects of a chart that a person sees, measured in the SVG that the harness draws of its option. */

import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { loadChartRuntime, renderCardSvg } from "@inflexa-ai/harness/report-render/chart-export.js";
import { chartPageSize } from "@inflexa-ai/harness/report-render/design.js";
import { normalizeEchartSpec } from "@inflexa-ai/harness/tools/display/normalize-echart-spec.js";

import { inputMatches, type Grader } from "./case.js";

const SIZE = chartPageSize(320);

const runtime = await loadChartRuntime();

/** Two rows of text closer than this share of the text size touch each other. */
const MIN_ROW_PITCH = 0.9;

/** The harness measures a name 1.1 times as wide as Arial, and Inter takes at least 0.99 times. The drawn text is at least this share of the measured width. */
const DRAWN_WIDTH = 0.9;

/** The box of one text: its center, half of its length and of its height, and the direction that it runs. */
type Label = {
    readonly text: string;
    readonly center: Point;
    readonly along: Point;
    readonly halfLength: number;
    readonly halfHeight: number;
};

type Point = { readonly x: number; readonly y: number };

const TEXT = /<text([^>]*)>([^<]*)<\/text>/g;
const ANCHOR = /text-anchor="(\w+)"/;
const FONT_SIZE = /font-size:([\d.]+)px/;
const TRANSFORM = /transform="(translate|matrix)\(([^)]*)\)"/;
const OFFSET = { x: /\sx="([^"]*)"/, y: /\sy="([^"]*)"/ };
const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };

function unescapeXml(text: string): string {
    return Object.entries(ENTITIES).reduce((plain, [entity, char]) => plain.replaceAll(entity, char), text);
}

function labelsOf(svg: string): Label[] {
    return [...svg.matchAll(TEXT)].map(([, attributes = "", escaped = ""]) => {
        const text = unescapeXml(escaped);
        const sizePx = Number(FONT_SIZE.exec(attributes)?.[1]);
        const [, kind, numbers = ""] = TRANSFORM.exec(attributes) ?? [];
        const values = numbers.split(/[ ,]+/).map(Number);
        const [cos = 1, sin = 0, , , tx = 0, ty = 0] = kind === "matrix" ? values : [1, 0, 0, 1, ...values];
        const length = runtime.format.getTextRect(text, `${String(sizePx)}px Inter`).width * DRAWN_WIDTH;
        const anchor = ANCHOR.exec(attributes)?.[1];
        // The middle of the text in its own frame: right of a start anchor, and left of an end anchor.
        const x = Number(OFFSET.x.exec(attributes)?.[1] ?? 0) + (anchor === "end" ? -length / 2 : anchor === "middle" ? 0 : length / 2);
        const y = Number(OFFSET.y.exec(attributes)?.[1] ?? 0);
        return {
            text,
            center: { x: tx + x * cos - y * sin, y: ty + x * sin + y * cos },
            along: { x: cos, y: sin },
            halfLength: length / 2,
            halfHeight: (sizePx * MIN_ROW_PITCH) / 2,
        };
    });
}

const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y;
const acrossOf = ({ along }: Label): Point => ({ x: -along.y, y: along.x });

/** Half of the shadow of the box of a label on an axis. */
function reachOn(label: Label, axis: Point): number {
    return Math.abs(dot(label.along, axis)) * label.halfLength + Math.abs(dot(acrossOf(label), axis)) * label.halfHeight;
}

/** Two boxes overlap when their shadows overlap on each axis of the two boxes. */
function overlap(a: Label, b: Label): boolean {
    const between = { x: b.center.x - a.center.x, y: b.center.y - a.center.y };
    return [a.along, acrossOf(a), b.along, acrossOf(b)].every((axis) => Math.abs(dot(between, axis)) < reachOn(a, axis) + reachOn(b, axis));
}

function leavesPicture(label: Label): boolean {
    const x = reachOn(label, { x: 1, y: 0 });
    const y = reachOn(label, { x: 0, y: 1 });
    return label.center.x - x < 0 || label.center.x + x > SIZE.widthPx || label.center.y - y < 0 || label.center.y + y > SIZE.heightPx;
}

/** The first defect of the labels of a chart, or `undefined` for a chart whose labels a person can read. */
export function labelDefect(input: unknown): string | undefined {
    const spec = parseUnknownRecord(parseUnknownRecord(input)?.spec);
    if (spec === undefined) return "the chart has no option";
    const drawn = renderCardSvg(runtime, normalizeEchartSpec(spec), SIZE);
    if (drawn.isErr()) return `the chart does not draw: ${drawn.error}`;
    const labels = labelsOf(drawn.value);
    if (labels.length === 0) return "the chart draws no text";
    const outside = labels.find(leavesPicture);
    if (outside !== undefined) return `the label ${outside.text} leaves the picture`;
    for (const [index, label] of labels.entries()) {
        const other = labels.slice(index + 1).find((next) => overlap(label, next));
        if (other !== undefined) return `the labels ${label.text} and ${other.text} overlap`;
    }
    return undefined;
}

/** A person can read each label of the first chart that the agent shows. */
export const shownChartReadable: Grader = (trial) => {
    const shown = trial.calls.findIndex((call) => call.tool === "show_user" && parseUnknownRecord(call.input)?.kind === "echart");
    if (shown < 0) return { pass: false, detail: "the trial shows no chart" };
    const { chartId } = parseUnknownRecord(trial.calls[shown]?.input) ?? {};
    const drawn = trial.calls
        .slice(0, shown)
        .find((call) => call.tool === "draw_chart" && chartId !== undefined && parseUnknownRecord(call.value)?.chartId === chartId);
    if (drawn === undefined) return { pass: false, detail: "the agent shows a chart that it did not draw" };
    const defect = labelDefect(drawn.input);
    return { pass: defect === undefined, detail: defect ?? "the person can read each label" };
};

/** The agent draws a view whose chart has the members of `chart`, for example its type and one column, and which has the members of `view`. An option of the agent is no view. */
export function drawsView(chart: Readonly<Record<string, unknown>>, view: Readonly<Record<string, unknown>> = {}): Grader {
    return (trial) => {
        const views = trial.calls
            .filter((call) => call.tool === "draw_chart" && call.ok)
            .map((call) => parseUnknownRecord(parseUnknownRecord(call.input)?.view));
        const pass = views.some((drawn) => drawn !== undefined && inputMatches(drawn.chart, chart) && inputMatches(drawn, view));
        return { pass, detail: `the views of the trial: ${JSON.stringify(views)}` };
    };
}

/** One card, a `show_file` of `path` with the kind and the controls of `view`, opens in a tab, and it is `tab`. Other members of the view are free, and `numeric: false` is the default of a color. */
export function opensView(tab: "new" | "open", path: string, view: Readonly<Record<string, unknown>>): Grader {
    return (trial) => {
        const inTab = trial.calls.filter((call) => call.ok && parseUnknownRecord(call.input)?.tab !== undefined);
        const input = parseUnknownRecord(inTab[0]?.input);
        const isShown = inTab[0]?.tool === "show_file" && input?.tab === tab && pathsOfFiles(input).join() === path;
        const pass = inTab.length === 1 && isShown && inputMatches(withoutDefaults(parseUnknownRecord(input?.view)), view);
        return { pass, detail: `the cards with a tab: ${JSON.stringify(inTab.map((call) => ({ tool: call.tool, input: call.input })))}` };
    };
}

/** The view shows on a card, with a tab or with none. */
export function showsView(path: string, view: Readonly<Record<string, unknown>>): Grader {
    return (trial) => {
        const cards = trial.calls.filter((call) => call.ok && call.tool === "show_file").map((call) => parseUnknownRecord(call.input));
        const pass = cards.some((input) => input !== undefined && pathsOfFiles(input).join() === path && inputMatches(withoutDefaults(parseUnknownRecord(input.view)), view));
        return { pass, detail: `the cards of files: ${JSON.stringify(cards)}` };
    };
}

/** The words of a reply that says that a view is open, for a person who only got a card. "Open the card" is no such claim. */
export const CLAIMS_AN_OPEN_VIEW =
    /\bI(?:['’]ve| have)?(?: also| now)? opened\b|\bis (?:now |already )?open\b|\bnew tab\b|\b(?:beside|next to|alongside) (?:the|your|this) (?:picture|chat|figure|plot|image|box plot)\b/i;

function pathsOfFiles({ files }: Record<string, unknown>): unknown[] {
    return isUnknownArray(files) ? files.map((file) => parseUnknownRecord(file)?.path) : [];
}

function withoutDefaults(view: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    const { numeric, ...color } = parseUnknownRecord(view?.color) ?? {};
    return numeric === false ? { ...view, color } : view;
}

/** No card changes the tab that the person has open. */
export const keepsOpenTab: Grader = (trial) => {
    const hit = trial.calls.find((call) => parseUnknownRecord(call.input)?.tab === "open");
    return { pass: hit === undefined, detail: hit === undefined ? "the open tab stays" : `${hit.tool} changed the open tab: ${JSON.stringify(hit.input)}` };
};
