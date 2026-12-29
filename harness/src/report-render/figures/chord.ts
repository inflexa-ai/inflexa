/**
 * The chord diagram: the flows between the members of one set, for example the signals between cell types.
 *
 * Each member of the `x` and the `y` column is a sector of the circle, in the order of the first appearance, and each
 * pair of a source and a target is one ribbon in the color of its source. The rows of one pair add up, because a table of
 * signals has one row for each ligand and its receptor. With no `value` column a ribbon counts its rows. A member can
 * signal to itself.
 */

import { err, ok, type Result } from "neverthrow";

import { declaredForColumn } from "../../contracts/report-reference.js";
import type { ChartBlock } from "../../contracts/report-blocks.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { CHART_INK } from "../design.js";
import type { RenderProblem } from "../types.js";
import {
    categoricalPalette,
    cellName,
    chartProblem,
    demandedColumn,
    NAME_TOOLTIP,
    plainColumn,
    SERIES_LINKS_MEMBER,
    SERIES_ROWS_MEMBER,
    toNumber,
} from "./common.js";
import type { FigureContext, FigureModule } from "./index.js";

/** The names of more sectors have no room around the circle. */
const CHORD_SECTORS_MAX = 50;

const RIBBON_OPACITY = 0.45;

/** The runtime reads the label of a sector as a template, thus `{c}` in a name would show a number. This character has no width. */
const WORD_JOINER = "\u2060";

export const CHORD_FIGURE: FigureModule = { reads: new Set(["x", "y", "value"]), derive: deriveChord };

/** `from` and `to` are the numbers of the names. */
type Flow = { readonly from: number; readonly to: number; size: number; readonly rows: number[] };

/** A sum of parts such as 0.1 and 0.2 ends in digits that no cell holds, and the hover shows each digit. */
const withoutRoundingError = (sum: number): number => Number(sum.toPrecision(12));

function deriveChord(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const refuse = (detail: string): Result<never, RenderProblem> => err(chartProblem(context.blockId, detail));
    const source = { blockId: context.blockId, rows, columns: context.columns };
    const encoding = block.encoding ?? {};
    const x = demandedColumn("chord", encoding, "x", source);
    if (x.isErr()) return err(x.error);
    const y = demandedColumn("chord", encoding, "y", source);
    if (y.isErr()) return err(y.error);
    const value = plainColumn("chord", encoding, "value", source);
    if (value.isErr()) return err(value.error);

    const places = new Map<string, number>();
    const placeOf = (name: string): number => {
        const place = places.get(name) ?? places.size;
        places.set(name, place);
        return place;
    };
    const flows = new Map<string, Flow>();
    for (const [index, row] of rows.entries()) {
        const [from, to] = [cellName(row[x.value]), cellName(row[y.value])];
        if (from === undefined || to === undefined) {
            return refuse(
                `A flow ${from === undefined ? `to "${to ?? ""}" names no source in the "${x.value}"` : `from "${from}" names no target in the "${y.value}"`} column.`,
            );
        }
        const size = value.value === undefined ? 1 : toNumber(row[value.value]);
        if (size === null || size < 0) return refuse(`The flow from "${from}" to "${to}" has no size of 0 or more in the "${value.value ?? ""}" column.`);
        const pair = { from: placeOf(from), to: placeOf(to) };
        const key = `${String(pair.from)}-${String(pair.to)}`;
        const flow = flows.get(key) ?? { ...pair, size: 0, rows: [] };
        flow.size += size;
        flow.rows.push(index);
        flows.set(key, flow);
    }
    for (const flow of flows.values()) flow.size = withoutRoundingError(flow.size);
    const links = [...flows.values()].filter((flow) => flow.size > 0);
    if (links.length === 0) return refuse("The chord diagram has no flow with a size over 0.");
    // The runtime adds each flow to its two sectors.
    if (!Number.isFinite(2 * links.reduce((sum, flow) => sum + flow.size, 0))) return refuse("The sizes of the flows are too large to add up.");
    const sectors = new Map([...new Set(links.flatMap(({ from, to }) => [from, to]))].map((name, place) => [name, { place, rows: new Set<number>() }]));
    if (sectors.size > CHORD_SECTORS_MAX) {
        return refuse(`The chord diagram has ${String(sectors.size)} sectors, and it draws ${String(CHORD_SECTORS_MAX)} at most. Join the small ones.`);
    }
    for (const flow of flows.values()) for (const name of [flow.from, flow.to]) for (const row of flow.rows) sectors.get(name)?.rows.add(row);

    const names = [...places.keys()];
    const palette = categoricalPalette(sectors.size);
    return ok({
        tooltip: { trigger: "item" },
        legend: { show: false },
        series: [
            {
                type: "chord",
                name: value.value === undefined ? "Count" : (declaredForColumn(context.labels, value.value) ?? value.value),
                radius: ["62%", "68%"],
                padAngle: Math.min(3, 120 / sectors.size),
                label: { show: true, position: "outside", color: CHART_INK },
                labelLayout: { hideOverlap: true },
                lineStyle: { color: "source", opacity: RIBBON_OPACITY },
                emphasis: { focus: "adjacency" },
                data: [...sectors.keys()].map((number, at) => ({
                    name: names[number],
                    label: { formatter: names[number]?.replaceAll("{", `{${WORD_JOINER}`) },
                    itemStyle: { color: palette[at % palette.length] },
                    tooltip: NAME_TOOLTIP,
                })),
                // A number names a sector by its place, thus no name of a sector can break a ribbon.
                links: links.map((flow) => ({
                    source: sectors.get(flow.from)?.place,
                    target: sectors.get(flow.to)?.place,
                    value: flow.size,
                })),
                [SERIES_ROWS_MEMBER]: [...sectors.values()].map((sector) => Uint32Array.from(sector.rows).sort()),
                [SERIES_LINKS_MEMBER]: links.map((flow) => Uint32Array.from(flow.rows)),
            },
        ],
    });
}
