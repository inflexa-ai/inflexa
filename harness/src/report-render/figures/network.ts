/**
 * The network: nodes and the edges between them, for example enriched terms that share genes, or proteins that interact.
 *
 * One row is one edge between the node of the `x` column and the node of the `y` column. A row with an empty `y` is the
 * node `x` itself, and its `size`, `group`, or `color` cell gives the look of the node. A table of edges alone draws too.
 *
 * - The rows of one pair, in either direction, are one edge with the largest weight, because a table of interactions
 *   often lists each pair two times.
 * - The figure gives each node its place. The layout of the chart runtime reads a random value, thus the picture of an
 *   agent and the plot of an app would differ.
 * - A name that meets another one hides, and the tooltip of its node names it.
 */

import { err, ok, type Result } from "neverthrow";

import { declaredForColumn } from "../../contracts/report-reference.js";
import type { ChartBlock } from "../../contracts/report-blocks.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { CHART_INK, CHART_PAGE_TEXT_PX, CHART_PAGE_WIDTH_PX, CHART_PALETTE, GUIDE_LINE_COLOR, MUTED_CHART_COLOR, SIZE_CHANNEL_RANGE_PX } from "../design.js";
import type { RenderProblem } from "../types.js";
import {
    categoryName,
    chartProblem,
    cellName,
    COLOR_BESIDE_GROUP,
    colorScale,
    continuousScale,
    demandedColumn,
    firstAppearance,
    groupColors,
    NAME_TOOLTIP,
    noNumberFault,
    plainColumn,
    POINT_LEGEND_ICON,
    SERIES_LINKS_MEMBER,
    SERIES_ROWS_MEMBER,
    sizeLegend,
    toNumber,
} from "./common.js";
import { largest, smallest } from "./dense.js";
import type { FigureContext, FigureModule } from "./index.js";
import { textWidthPx } from "./label-room.js";
import { classFault } from "./oncoprint.js";

/** The layout compares each pair of nodes in each step, and more nodes than this are no longer a readable figure. */
const NETWORK_NODES_MAX = 300;
const NETWORK_EDGES_MAX = 2_000;

/** The diameter of a node with no size, and of a node whose size is unknown beside sized ones, in pixels. */
const NODE_PX = 14;

const EDGE_WIDTH_PX = [0.75, 4] as const;
const EDGE_OPACITY = 0.4;

/** The part of the chart at the right that the scale of the colors and the legend of the sizes take, in percent. */
const KEY_BAND_PCT = 18;
/** The part of the chart that the half of a name takes beside the outer nodes, in percent. A longer name can be cut. */
const NAMES_MAX_PCT = 20;

export const NETWORK_FIGURE: FigureModule = { reads: new Set(["x", "y", "value", "size", "group", "color"]), derive: deriveNetwork };

type Node = { readonly name: string; readonly rows: number[]; row?: ChartRow };
type Edge = { readonly from: number; readonly to: number; readonly rows: number[]; weight: number | undefined };

function readGraph(rows: readonly ChartRow[], x: string, y: string, value: string | undefined): Result<{ nodes: Node[]; edges: Edge[] }, string> {
    const nodes: Node[] = [];
    const places = new Map<string, number>();
    const nodeAt = (name: string): { readonly place: number; readonly node: Node } => {
        const place = places.get(name) ?? nodes.length;
        const node = nodes[place] ?? { name, rows: [] };
        if (place === nodes.length) {
            nodes.push(node);
            places.set(name, place);
        }
        return { place, node };
    };
    const edges = new Map<string, Edge>();
    for (const [index, row] of rows.entries()) {
        const [from, to] = [cellName(row[x]), cellName(row[y])];
        if (from === undefined) return err(`A row${to === undefined ? "" : ` of the node "${to}"`} names no node in the "${x}" column.`);
        const first = nodeAt(from);
        first.node.rows.push(index);
        if (to === undefined) {
            if (first.node.row !== undefined) return err(`The node "${from}" has two rows with an empty "${y}" cell. Give one row for each node.`);
            first.node.row = row;
            continue;
        }
        if (from === to) return err(`The node "${from}" has an edge to itself. An edge joins two nodes.`);
        const second = nodeAt(to);
        second.node.rows.push(index);
        const weight = value === undefined ? undefined : toNumber(row[value]);
        if (weight === null || (weight !== undefined && weight < 0)) {
            return err(`The edge from "${from}" to "${to}" has no weight of 0 or more in the "${value ?? ""}" column.`);
        }
        const [low, high] = [Math.min(first.place, second.place), Math.max(first.place, second.place)];
        const held = edges.get(`${String(low)}-${String(high)}`);
        if (held === undefined) edges.set(`${String(low)}-${String(high)}`, { from: first.place, to: second.place, rows: [index], weight });
        else {
            held.rows.push(index);
            if (weight !== undefined) held.weight = Math.max(held.weight ?? weight, weight);
        }
    }
    return ok({ nodes, edges: [...edges.values()] });
}

const LAYOUT_STEPS = 300;
/** The plot is wider than high, thus the nodes spread in the same shape. */
const LAYOUT_WIDTH = 1.5;
const FIRST_STEP = 0.15;
const GRAVITY = 1.2;
/** The runtime moves the ends of a line to whole units, thus one unit of a place is about one pixel of the page. */
const UNITS = 400;

/**
 * The place of each node after the method of Fruchterman and Reingold: each pair of nodes pushes apart, each edge pulls
 * its two nodes together, and a pull to the middle keeps the separate parts in the plot. The nodes start on a circle in
 * the order of the rows, thus the same table gives the same places.
 */
function networkPlaces(count: number, edges: readonly Pick<Edge, "from" | "to">[]): [number, number][] {
    const spring = Math.sqrt(LAYOUT_WIDTH / Math.max(1, count));
    const xs = Float64Array.from({ length: count }, (_, at) => (LAYOUT_WIDTH / 2) * Math.cos((2 * Math.PI * at) / count));
    const ys = Float64Array.from({ length: count }, (_, at) => 0.5 * Math.sin((2 * Math.PI * at) / count));
    const at = (list: Float64Array, place: number): number => list[place] ?? 0;
    for (let step = 0; step < LAYOUT_STEPS; step += 1) {
        const [pushX, pushY] = [new Float64Array(count), new Float64Array(count)];
        const push = (place: number, x: number, y: number): void => {
            pushX[place] = at(pushX, place) + x;
            pushY[place] = at(pushY, place) + y;
        };
        for (let one = 0; one < count; one += 1) {
            push(one, -GRAVITY * at(xs, one), -GRAVITY * LAYOUT_WIDTH * at(ys, one));
            for (let other = one + 1; other < count; other += 1) {
                const [dx, dy] = [at(xs, one) - at(xs, other), at(ys, one) - at(ys, other)];
                const force = (spring * spring) / Math.max(1e-9, dx * dx + dy * dy);
                push(one, dx * force, dy * force);
                push(other, -dx * force, -dy * force);
            }
        }
        for (const { from, to } of edges) {
            const [dx, dy] = [at(xs, from) - at(xs, to), at(ys, from) - at(ys, to)];
            const force = Math.hypot(dx, dy) / spring;
            push(from, -dx * force, -dy * force);
            push(to, dx * force, dy * force);
        }
        const most = FIRST_STEP * (1 - step / LAYOUT_STEPS);
        for (let place = 0; place < count; place += 1) {
            const length = Math.hypot(at(pushX, place), at(pushY, place));
            const part = length > most ? most / length : 1;
            xs[place] = at(xs, place) + at(pushX, place) * part;
            ys[place] = at(ys, place) + at(pushY, place) * part;
        }
    }
    return Array.from({ length: count }, (_, place) => [rounded(UNITS * at(xs, place)), rounded(UNITS * at(ys, place))]);
}

const rounded = (value: number): number => Math.round(value * 1e4) / 1e4;

/** The place of a value between two ends, in the unit of a range. One value alone takes the low end. */
function scaled(value: number, [low, high]: readonly [number, number], [small, big]: readonly [number, number]): number {
    return high > low ? small + ((value - low) / (high - low)) * (big - small) : small;
}

const extentOf = (values: readonly number[]): readonly [number, number] => [smallest(values) ?? 0, largest(values) ?? 0];

function deriveNetwork(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const refuse = (detail: string): Result<never, RenderProblem> => err(chartProblem(context.blockId, detail));
    const source = { blockId: context.blockId, rows, columns: context.columns };
    const encoding = block.encoding ?? {};
    const x = demandedColumn("network", encoding, "x", source);
    if (x.isErr()) return err(x.error);
    const y = demandedColumn("network", encoding, "y", source);
    if (y.isErr()) return err(y.error);
    const value = plainColumn("network", encoding, "value", source);
    if (value.isErr()) return err(value.error);
    const size = plainColumn("network", encoding, "size", source);
    if (size.isErr()) return err(size.error);
    const group = plainColumn("network", encoding, "group", source);
    if (group.isErr()) return err(group.error);
    const color = plainColumn("network", encoding, "color", source);
    if (color.isErr()) return err(color.error);
    if (group.value !== undefined && color.value !== undefined) return refuse(COLOR_BESIDE_GROUP);
    if (rows.length === 0) return refuse("The network has no rows. It needs one row for each edge.");

    const graph = readGraph(rows, x.value, y.value, value.value);
    if (graph.isErr()) return refuse(graph.error);
    const { nodes, edges } = graph.value;
    if (nodes.length > NETWORK_NODES_MAX || edges.length > NETWORK_EDGES_MAX) {
        return refuse(
            `The network has ${String(nodes.length)} nodes and ${String(edges.length)} edges, and it draws ${String(NETWORK_NODES_MAX)} nodes and ${String(NETWORK_EDGES_MAX)} edges at most. Keep the strongest edges.`,
        );
    }
    const look = size.value ?? group.value ?? color.value;
    if (look !== undefined && !nodes.some(({ row }) => row !== undefined)) {
        return refuse(`The column "${look}" gives the look of a node, and no row is a node. Give each node one row with an empty "${y.value}" cell.`);
    }

    const numbersOf = (column: string | undefined): (number | undefined)[] =>
        nodes.map(({ row }) => (column === undefined ? undefined : (toNumber(row?.[column]) ?? undefined)));
    const sizes = numbersOf(size.value);
    const known = sizes.filter((entry) => entry !== undefined);
    const colors = numbersOf(color.value);
    const numbers = colors.filter((entry) => entry !== undefined);
    if (color.value !== undefined && numbers.length === 0) return err(noNumberFault(context.blockId, color.value));
    const groupOf = ({ row }: Node): string | undefined => (group.value === undefined ? undefined : cellName(row?.[group.value]));
    const groups = firstAppearance(nodes.flatMap((node) => groupOf(node) ?? []));
    const tooMany = group.value === undefined ? undefined : classFault(context.blockId, group.value, groups);
    if (tooMany !== undefined) return err(tooMany);
    const colorOf = groupColors(groups);
    const groupPlaces = new Map(groups.map((name, at) => [name, at]));
    const places = networkPlaces(nodes.length, edges);
    const sizeExtent = extentOf(known);
    const weights = extentOf(edges.flatMap(({ weight }) => weight ?? []));
    const hasKeys = known.length > 0 || numbers.length > 0;
    const longestName = largest(nodes.map((node) => textWidthPx(node.name, CHART_PAGE_TEXT_PX))) ?? 0;
    const sidePct = Math.min(NAMES_MAX_PCT, Math.max(5, Math.ceil((100 * longestName) / 2 / CHART_PAGE_WIDTH_PX)));
    const hasLooks = group.value !== undefined || color.value !== undefined;

    const series: EchartOption = {
        type: "graph",
        layout: "none",
        preserveAspect: true,
        name: declaredForColumn(context.labels, x.value) ?? x.value,
        left: `${String(sidePct)}%`,
        right: `${String(sidePct + (hasKeys ? KEY_BAND_PCT : 0))}%`,
        top: "6%",
        bottom: groups.length > 0 ? "20%" : "12%",
        label: { show: true, position: "bottom", distance: 3, color: CHART_INK },
        labelLayout: { hideOverlap: true },
        lineStyle: { color: GUIDE_LINE_COLOR, opacity: EDGE_OPACITY },
        emphasis: { focus: "adjacency" },
        // `group` is no member of the runtime. The live chart reads the value of the column there.
        categories: groups.map((name) => ({ name: categoryName(name), group: name, itemStyle: { color: colorOf(name) } })),
        data: nodes.map((node, at) => {
            const [across, down] = places[at] ?? [0, 0];
            const held = sizes[at];
            const own = groupOf(node);
            const isMuted = hasLooks && own === undefined && colors[at] === undefined;
            return {
                name: node.name,
                x: across,
                y: down,
                value: colors[at],
                symbolSize: held === undefined ? NODE_PX : rounded(scaled(held, sizeExtent, SIZE_CHANNEL_RANGE_PX)),
                category: own === undefined ? undefined : groupPlaces.get(own),
                itemStyle: hasLooks ? (isMuted ? { color: MUTED_CHART_COLOR } : undefined) : { color: CHART_PALETTE[0] },
                // A number of no value has no color on the scale, and it keeps its own gray.
                visualMap: isMuted ? false : undefined,
                tooltip: colors[at] === undefined ? NAME_TOOLTIP : undefined,
            };
        }),
        // A number names a node by its place, thus no name of a node can break an edge.
        links: edges.map(({ from, to, weight }) => ({
            source: from,
            target: to,
            name: weight === undefined ? `${nodes[from]?.name ?? ""} > ${nodes[to]?.name ?? ""}` : undefined,
            value: weight,
            lineStyle: { width: weight === undefined ? 1 : rounded(scaled(weight, weights, EDGE_WIDTH_PX)) },
            tooltip: weight === undefined ? NAME_TOOLTIP : undefined,
        })),
        [SERIES_ROWS_MEMBER]: nodes.map((node) => Uint32Array.from(node.rows)),
        [SERIES_LINKS_MEMBER]: edges.map((edge) => Uint32Array.from(edge.rows)),
    };

    const option: EchartOption = {
        tooltip: { trigger: "item" },
        series: [series],
        legend:
            groups.length === 0
                ? { show: false }
                : { bottom: 0, data: firstAppearance(groups.map(categoryName)).map((name) => ({ name, icon: POINT_LEGEND_ICON })) },
    };
    if (color.value !== undefined) {
        const title = declaredForColumn(context.labels, color.value) ?? color.value;
        const meaning = declaredForColumn(context.meanings, color.value);
        option.visualMap = [{ type: "continuous", ...colorScale(continuousScale(numbers), title, color.value, meaning), top: "6%", itemHeight: 90 }];
    }
    if (size.value !== undefined && known.length > 0) {
        const title = declaredForColumn(context.labels, size.value) ?? size.value;
        const range = { min: sizeExtent[0], max: sizeExtent[1] };
        option.graphic = [
            sizeLegend(
                range,
                title,
                size.value,
                { right: 8, [color.value === undefined ? "top" : "bottom"]: "8%" },
                declaredForColumn(context.meanings, size.value),
            ),
        ];
    }
    return ok(option);
}
