/**
 * The style sheet of the HTML file of a report: one sheet in the look of the app, light or dark after the setting of the
 * reader, and always light on paper. Each class rule matches a class that `report-page.tsx` or `page-script.ts` emits.
 */

import { MONO_FONT_ASSET, SANS_FONT_ASSET, type ReportAsset } from "./assets.js";
import { DARK_CHART_STYLE, LIGHT_CHART_STYLE } from "./design.js";

/** One font of the page. Each one ships as one variable file. */
export type PageFont = { readonly asset: ReportAsset; readonly family: string; readonly weight: string };

/** The font of the text and of the charts. The chart styles name the same family. */
export const PAGE_FONT: PageFont = { asset: SANS_FONT_ASSET, family: "Inter", weight: "100 900" };
export const PAGE_FONTS: readonly PageFont[] = [PAGE_FONT, { asset: MONO_FONT_ASSET, family: "JetBrains Mono", weight: "100 800" }];

/** The rule of one face, with the bytes of its WOFF2 file inside it. */
export function fontFace({ family, weight }: PageFont, woff2: Uint8Array): string {
    const source = `data:font/woff2;base64,${Buffer.from(woff2).toString("base64")}`;
    return `@font-face { font-family: "${family}"; src: url("${source}") format("woff2"); font-weight: ${weight}; font-style: normal; }`;
}

/**
 * Inter draws a parenthesis or an equals sign beside a digit as a contextual form, and that form has no character in a PDF.
 * Thus a copy of the text would lose it.
 */
export const NO_CONTEXTUAL_FORMS = "font-variant-ligatures: no-contextual;";

export const PAGE_CSS = `:root {
  color-scheme: light;
  --sheet: ${LIGHT_CHART_STYLE.ground};
  --sunk: #f8f9fb;
  --line: #e5e7eb;
  --line-soft: #eef0f3;
  --text: ${LIGHT_CHART_STYLE.ink};
  --text-soft: #374151;
  --text-quiet: ${LIGHT_CHART_STYLE.quiet};
  --accent: #4338ca;
  --shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
  --sans: Inter, system-ui, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, monospace;
}
@media screen and (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --sheet: ${DARK_CHART_STYLE.ground};
    --sunk: #0e0f12;
    --line: #25272e;
    --line-soft: #1c1e23;
    --text: ${DARK_CHART_STYLE.ink};
    --text-soft: #c2c6ce;
    --text-quiet: ${DARK_CHART_STYLE.quiet};
    --accent: #a5adff;
    --shadow: none;
  }
}

*,
*::before,
*::after {
  box-sizing: border-box;
}
body {
  margin: 0;
  padding: 28px 32px 44px;
  background: var(--sunk);
  color: var(--text-soft);
  font-family: var(--sans);
  font-size: 14.5px;
  line-height: 1.72;
  ${NO_CONTEXTUAL_FORMS}
}
h1,
h2,
h3,
h4,
p,
figure,
ul,
ol {
  margin: 0;
}
a {
  color: var(--accent);
  text-decoration: none;
}
a:hover {
  text-decoration: underline;
}

/* The sheet */
.report-sheet {
  max-width: 740px;
  margin: 0 auto;
  padding: 46px 54px;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 6px;
  box-shadow: var(--shadow);
  overflow-wrap: anywhere;
}
.report-title {
  font-size: 27px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.01em;
  color: var(--text);
}
.report-section {
  margin-top: 26px;
}
.report-section .report-section {
  margin-top: 22px;
}
.report-heading {
  margin-bottom: 8px;
  font-size: 14.5px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--text);
}
.report-heading-2 {
  font-size: 17px;
}
.report-heading-4 {
  font-weight: 500;
  color: var(--text-soft);
}

/* The navigation stands beside the sheet, thus it shows only where the window has the room. */
.report-nav {
  position: fixed;
  top: 28px;
  left: 24px;
  display: none;
  width: 200px;
  max-height: calc(100vh - 56px);
  overflow-y: auto;
}
.report-nav a {
  display: block;
  padding: 4px 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text-quiet);
}
.report-nav a:hover {
  color: var(--text);
  text-decoration: none;
}
@media screen and (min-width: 1240px) {
  .report-nav {
    display: block;
  }
}

/* The text */
.report-prose,
.report-list {
  margin-bottom: 12px;
}
.report-list {
  padding-left: 24px;
}
.report-list li {
  margin-bottom: 4px;
}
/* The number of a reference keeps the line height of its paragraph. */
.report-marker {
  font-size: 12px;
  font-weight: 400;
  line-height: 0;
}
.report-caption {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-quiet);
}

/* The cards */
.report-card {
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 8px;
}
.report-card-title {
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--text);
}
.report-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(144px, 1fr));
  gap: 12px;
  margin: 16px 0;
}
.report-metric {
  min-width: 0;
  padding: 12px 14px;
}
.report-metric-alone {
  width: fit-content;
  max-width: 100%;
  margin: 16px 0;
}
.report-metric-label {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-quiet);
}
.report-metric-value {
  margin-top: 2px;
  font-size: 20px;
  font-weight: 600;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  color: var(--text);
}
.report-citation {
  margin: 16px 0;
  padding: 10px 14px;
  font-size: 13px;
  line-height: 1.6;
}
.report-citation-source {
  font-weight: 500;
  color: var(--text);
}
.report-citation-id {
  color: var(--text-quiet);
}
.report-figure {
  margin: 16px 0;
}

/* The table */
.report-table {
  overflow: hidden;
}
.report-table > .report-card-title {
  padding: 10px 14px;
}
.report-table-scroll {
  max-height: 480px;
  overflow: auto;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
}
.report-table-rows {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: normal;
}
.report-table-rows th {
  position: sticky;
  top: 0;
  padding: 7px 14px;
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  color: var(--text-quiet);
  background: var(--sheet);
  box-shadow: 0 1px 0 var(--line);
}
.report-table-rows td {
  padding: 7px 14px;
  color: var(--text);
  border-bottom: 1px solid var(--line-soft);
}
.report-table-rows tr:last-child td {
  border-bottom: 0;
}
.report-table-rows .report-number {
  text-align: right;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.report-table-status {
  padding: 8px 14px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-quiet);
}
.report-sort {
  padding: 0;
  border: 0;
  font: inherit;
  text-align: inherit;
  color: inherit;
  background: none;
  cursor: pointer;
}
.report-sort:hover,
[aria-sort] .report-sort {
  color: var(--text);
}
[aria-sort="ascending"] .report-sort::after {
  content: " ↑";
}
[aria-sort="descending"] .report-sort::after {
  content: " ↓";
}

/* The charts and the images */
.report-chart,
.report-image {
  padding: 14px;
}
.report-chart > .report-card-title {
  margin-bottom: 8px;
}
/* The colors of a picture are fixed, thus it keeps a white ground in the dark look. */
.report-chart-image,
.report-image img {
  display: block;
  max-width: 100%;
  height: auto;
  margin-inline: auto;
  background: #ffffff;
}
/* A hidden tooltip keeps its last place, thus the clip keeps it from the width of the page after the window narrows. */
.report-chart-live {
  width: 100%;
  overflow: hidden;
  margin-inline: auto;
}
.report-chart-drawn .report-chart-image {
  display: none;
}

/* The references */
.report-source {
  padding: 4px 0;
  font-size: 13px;
  line-height: 1.6;
}
.report-source summary {
  list-style: none;
  cursor: pointer;
}
.report-source summary::-webkit-details-marker {
  display: none;
}
.report-source summary:hover {
  color: var(--text);
}
.report-source-number {
  color: var(--accent);
}
.report-chain {
  margin: 6px 0 4px 24px;
  padding: 9px 12px;
  background: var(--sunk);
  border: 1px solid var(--line);
  border-radius: 7px;
}
.report-chain div {
  display: flex;
  gap: 8px;
  padding: 2px 0;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.5;
}
.report-chain span:first-child {
  flex: none;
  width: 52px;
  color: var(--text-quiet);
}
.report-chain span:last-child {
  min-width: 0;
  color: var(--text);
}

@media (max-width: 640px) {
  body {
    padding: 16px 12px 32px;
  }
  .report-sheet {
    padding: 28px 20px;
  }
}

@media print {
  /* The printer gives the page margin. */
  body {
    padding: 0;
    background: none;
  }
  .report-sheet {
    max-width: none;
    padding: 0;
    border: 0;
    box-shadow: none;
  }
  .report-nav {
    display: none;
  }
  /* The print shows the picture, at the full range of the chart and with no control. */
  .report-chart-live {
    display: none;
  }
  .report-chart-drawn .report-chart-image {
    display: block;
  }
  .report-table,
  .report-table-scroll {
    max-height: none;
    overflow: visible;
  }
  /* The header prints again on each page, and no row, picture, or heading parts from what it belongs to. */
  .report-table-rows th {
    position: static;
  }
  .report-table-rows thead {
    display: table-header-group;
  }
  /* A browser draws no button in the header that it repeats, thus only the text of the button stays. */
  .report-sort {
    display: contents;
  }
  .report-table-rows tr,
  .report-metric,
  .report-figure-whole,
  .report-source {
    break-inside: avoid;
  }
  .report-heading,
  .report-card-title {
    break-after: avoid;
  }
  /* Paper has no press, thus each chain shows. */
  .report-source::details-content {
    content-visibility: visible;
    height: auto;
  }
}
`;
