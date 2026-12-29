/**
 * The drawing of the chart runtime as the text of a still SVG.
 *
 * The runtime escapes the texts of a drawing and nothing else. Thus only the names that the runtime itself draws become
 * text here, each value is escaped, and a font is checked before the runtime writes it into a style.
 */

import type * as Echarts from "echarts";

import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { textOf } from "../lib/unknown-text.js";

/** One element, before the runtime makes a text of it. */
type DrawnNode = { readonly tag: string; readonly attrs: Record<string, unknown>; readonly children?: readonly DrawnNode[]; readonly text?: string };

type VectorPainter = { renderToVNode: (options: object) => DrawnNode };

const isVectorPainter = (painter: object): painter is VectorPainter => "renderToVNode" in painter && typeof painter.renderToVNode === "function";

// The names come from the SVG painter of zrender. A name that a later version adds stays out of the file until it is here.
const TILE_ELEMENTS: ReadonlySet<string> = new Set("circle g image path polygon polyline rect".split(" "));
const ELEMENTS: ReadonlySet<string> = new Set([
    ...TILE_ELEMENTS,
    ..."clipPath defs feDropShadow filter linearGradient pattern radialGradient stop text".split(" "),
]);
const ATTRIBUTES: ReadonlySet<string> = new Set(
    [
        "id transform x y width height cx cy r d points x1 y1 x2 y2 dx dy offset",
        "fill fill-opacity opacity paint-order pointer-events clip-path filter",
        "stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit",
        "stop-color stop-opacity flood-color flood-opacity stdDeviation gradientUnits patternUnits patternTransform",
        "dominant-baseline text-anchor xml:space",
        "ecmeta_series_index ecmeta_data_index ecmeta_ssr_type ecmeta_silent",
    ].flatMap((names) => names.split(" ")),
);
/** The attributes that only one element has. */
const OWN_ATTRIBUTES: Readonly<Record<string, string>> = { href: "image", style: "text" };

/** A chart as a still SVG: no animation, and no rule for a pointer. */
export function drawnSvg(chart: Echarts.ECharts): string {
    const { painter, storage } = chart.getZr();
    if (!isVectorPainter(painter)) throw new Error("the chart runtime has no drawing to write");
    // A series can start an animation that the option turns off. The end of one can make new texts, thus the fonts come after.
    for (const element of storage.getDisplayList(true)) element.stopAnimation(undefined, true);
    for (const element of storage.getDisplayList(true)) plainFont(element.style);
    const draw = painter.renderToVNode.bind(painter);
    painter.renderToVNode = (options) => {
        const drawing = draw({ ...options, animation: false, emphasis: false });
        const definitions = drawing.children?.find(({ tag }) => tag === "defs")?.children ?? [];
        const ids = new Map(definitions.map(({ attrs }, place) => [textOf(attrs.id), `part-${String(place)}`]));
        return { ...drawing, children: drawnNodes(drawing.children, { elements: ELEMENTS, ids }) };
    };
    return chart.renderToSVGString();
}

/** The members of a text that the runtime writes into its style. */
const FONT_MEMBERS = ["font", "fontSize", "fontFamily", "fontStyle", "fontWeight"];

/** A value that ends where it seems to end: each quote closes, and no other character has a meaning in CSS. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- no CSS parser is a dependency, and the pattern refuses each text that is not plain.
const FONT_VALUE = /^(?:[^"'()[\]{}\\<>;:@!*\n\r\f]|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*')*$/;

/** Take each member away that is no plain font. The runtime then writes its default. */
function plainFont(style: Record<string, unknown> | undefined): void {
    if (style === undefined) return;
    for (const member of FONT_MEMBERS) {
        const value = style[member];
        if (value !== undefined && value !== null && !FONT_VALUE.test(textOf(value))) style[member] = undefined;
    }
}

/** `ids` holds the new id of each definition of the runtime, by the id that has the number of the instance in it. */
type Walk = { readonly elements: ReadonlySet<string>; readonly ids: ReadonlyMap<string, string> };

function drawnNodes(nodes: unknown, walk: Walk): DrawnNode[] | undefined {
    if (!isUnknownArray(nodes)) return undefined;
    return nodes.flatMap((node) => {
        const { tag, attrs, children, text } = parseUnknownRecord(node) ?? {};
        if (typeof tag !== "string" || !walk.elements.has(tag)) return [];
        const below = tag === "pattern" ? { ...walk, elements: TILE_ELEMENTS } : walk;
        const drawn = { tag, attrs: drawnAttributes(tag, attrs, walk), children: drawnNodes(children, below) };
        return [tag === "text" && typeof text === "string" ? { ...drawn, text: xmlText(text) } : drawn];
    });
}

const REFERENCE = "url(#";

function drawnAttributes(tag: string, attrs: unknown, { elements, ids }: Walk): Record<string, string> {
    const drawn: Record<string, string> = {};
    for (const [name, value] of Object.entries(parseUnknownRecord(attrs) ?? {})) {
        if (value === undefined || value === null || value === false || (!ATTRIBUTES.has(name) && OWN_ATTRIBUTES[name] !== tag)) continue;
        const text = isUnknownArray(value) ? value.map(textOf).join() : textOf(value);
        if (name === "id") {
            const id = elements === TILE_ELEMENTS ? undefined : ids.get(text);
            if (id !== undefined) drawn[name] = id;
        } else if (text.startsWith(REFERENCE)) {
            const id = ids.get(text.slice(REFERENCE.length, -1));
            drawn[name] = id === undefined ? "none" : `${REFERENCE}${id})`;
        } else drawn[name] = escapeXml(text);
    }
    return drawn;
}

/** Each character that XML 1.0 does not have, for example a control character of a sample name. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the ranges are the `Char` rule of XML 1.0, and no builtin knows it.
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

const xmlText = (text: string): string => text.replaceAll(NOT_XML, "\uFFFD");

const escapeXml = (text: string): string => xmlText(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
