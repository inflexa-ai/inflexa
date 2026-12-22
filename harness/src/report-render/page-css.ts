/**
 * The style sheet of the HTML file of a report. The identity source is the Inflexa design system.
 *
 * Each class rule matches a class that `report-page.tsx` emits. The token block is the exception: the token set is the
 * contract of the identity, thus it stays complete even where no current rule reads a token.
 */

import { MONO_FONT_400_ASSET, MONO_FONT_500_ASSET, MONO_FONT_600_ASSET, MONO_FONT_700_ASSET, SANS_FONT_ASSET, type ReportAsset } from "./assets.js";

/** One face of a font of the page. Space Grotesk ships as one variable file, and IBM Plex Mono as one file for each weight. */
export type PageFont = { readonly asset: ReportAsset; readonly family: string; readonly weight: string };

export const PAGE_FONTS: readonly PageFont[] = [
    { asset: SANS_FONT_ASSET, family: "Space Grotesk Variable", weight: "300 700" },
    { asset: MONO_FONT_400_ASSET, family: "IBM Plex Mono", weight: "400" },
    { asset: MONO_FONT_500_ASSET, family: "IBM Plex Mono", weight: "500" },
    { asset: MONO_FONT_600_ASSET, family: "IBM Plex Mono", weight: "600" },
    { asset: MONO_FONT_700_ASSET, family: "IBM Plex Mono", weight: "700" },
];

/** The rule of one face, with the bytes of its WOFF2 file inside it. */
export function fontFace({ family, weight }: PageFont, woff2: Uint8Array): string {
    const source = `data:font/woff2;base64,${Buffer.from(woff2).toString("base64")}`;
    return `@font-face { font-family: "${family}"; src: url("${source}") format("woff2"); font-weight: ${weight}; font-style: normal; }`;
}

export const PAGE_CSS = `/* ── Design tokens ────────────────────────────────────── */
:root {
  /* Primary scale */
  --color-primary-50:  #f0f1fe;
  --color-primary-100: #dde0fc;
  --color-primary-200: #bcc2f9;
  --color-primary-300: #9ba5f5;
  --color-primary-400: #7987f0;
  --color-primary-500: #576dea;
  --color-primary-600: #4458d4;
  --color-primary-700: #3545b0;

  /* Text */
  --color-heading:        #0f172a;
  --color-text-strong:    #334155;
  --color-text:           #475569;
  --color-text-secondary: #64748b;
  --color-text-muted:     #94a3b8;

  /* Surface */
  --color-bg:             #ffffff;
  --color-bg-alt:         #f8fafc;
  --color-card:           #ffffff;
  --color-border-subtle:  #f1f5f9;
  --color-border:         #e2e8f0;
  --color-border-hover:   #cbd5e1;
  --color-surface-dark:   #0f172a;

  /* Data visualization */
  --color-up:   #ef4444;
  --color-down: #576dea;
  --color-ns:   #94a3b8;

  /* Semantic tags */
  --color-high-bg:     #f0fdf4;
  --color-high-border: #bbf7d0;
  --color-high-text:   #15803d;
  --color-medium-bg:   #fffbeb;
  --color-medium-text: #b45309;
  --color-low-bg:      #fef2f2;
  --color-low-text:    #b91c1c;

  /* Stat accents */
  --color-stat-primary: #576dea;
  --color-stat-green:   #22c55e;
  --color-stat-red:     #ef4444;
  --color-stat-purple:  #a78bfa;
  --color-stat-amber:   #f59e0b;

  /* Typography and layout */
  --font-sans: "Space Grotesk Variable", system-ui, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, monospace;
  --layout-max: 1600px;
  --content-max: 1100px;
  --nav-width: 15rem;
}

/* ── Base ─────────────────────────────────────────────── */
*,
*::before,
*::after {
  box-sizing: border-box;
}

body {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 16px;
  line-height: 1.6;
  color: var(--color-text);
  background: var(--color-bg);
}

h1,
h2,
h3,
h4,
p,
figure,
ol {
  margin: 0;
}

img {
  display: block;
  max-width: 100%;
  height: auto;
}

/* A heading uses the sans family. A label, a tag, a table header, and a data value use the mono family. */
.report-heading {
  color: var(--color-heading);
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.02em;
}
.report-heading-2 {
  font-size: 30px;
  margin-bottom: 16px;
}
.report-heading-3 {
  font-size: 24px;
  margin-bottom: 12px;
}
.report-heading-4 {
  font-size: 20px;
  margin-bottom: 8px;
}

/* ── Layout ───────────────────────────────────────────── */
.report-container {
  position: relative;
  margin: 0 auto;
  max-width: var(--layout-max);
  padding-left: 24px;
  padding-right: 24px;
}
/* The one content column of the page. The container gives the full-bleed gutter, and this column carries
   every block kind. Thus the prose, the metric grid, the tables, and the charts read at one measure. */
.report-content {
  margin-left: auto;
  margin-right: auto;
  max-width: var(--content-max);
}

.report-hero {
  position: relative;
  background: var(--color-bg);
  padding-top: 48px;
  padding-bottom: 40px;
}
.report-eyebrow {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.18em;
  text-transform: uppercase;
  color: var(--color-primary-500);
}
.report-display {
  margin-top: 12px;
  max-width: 56rem;
  font-size: 40px;
  font-weight: 700;
  line-height: 1.05;
  letter-spacing: -0.03em;
  color: var(--color-heading);
}

.report-band {
  position: relative;
  padding-top: 48px;
  padding-bottom: 48px;
}
.report-band-white {
  background: var(--color-bg);
}
.report-band-slate {
  background: var(--color-bg-alt);
}

.report-section {
  margin-bottom: 40px;
}
.report-section:last-child {
  margin-bottom: 0;
}

.report-footer {
  background: var(--color-surface-dark);
  padding-top: 32px;
  padding-bottom: 32px;
}
.report-footer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.report-footer-title {
  font-size: 14px;
  color: var(--color-text-muted);
}
.report-footer-note {
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--color-text-secondary);
}

/* ── Navigation ───────────────────────────────────────── */
.report-nav {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 40;
  display: none;
  width: var(--nav-width);
  height: 100vh;
  flex-direction: column;
  border-right: 1px solid var(--color-border);
  background: var(--color-card);
}
.report-nav-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 20px;
  border-bottom: 1px solid var(--color-border);
}
/* The brand is the one link of the page that leaves it. It reads as the brand, not as a link. */
.report-nav-brand-name {
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-decoration: none;
  color: var(--color-primary-500);
}
.report-nav-list {
  flex: 1 1 auto;
  overflow-y: auto;
  padding-top: 12px;
  padding-bottom: 12px;
}
.report-nav-link {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 20px;
  font-size: 14px;
  text-decoration: none;
  color: var(--color-text-secondary);
  border-left: 2px solid transparent;
  }
.report-nav-link:hover {
  color: var(--color-heading);
  background-color: var(--color-bg-alt);
  border-left-color: var(--color-primary-500);
}
.report-nav-index {
  flex-shrink: 0;
  width: 16px;
  text-align: right;
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--color-border-hover);
}
.report-nav-label {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* ── Prose and evidence markers ───────────────────────── */
/* The prose fills the content column. No inner measure caps it, thus a band carries no half-empty side. */
.report-prose {
  margin-bottom: 16px;
  line-height: 1.7;
  color: var(--color-text);
}
/* A list reads as prose that carries markers, thus it takes the type scale of the paragraph. The margin
   is explicit on each side, because the base rule zeroes an ordered list and a browser still spaces an
   unordered one. The left padding holds the markers, thus each item aligns inside the content column. */
.report-list {
  margin: 0 0 16px;
  padding-left: 24px;
  line-height: 1.7;
  color: var(--color-text);
}
.report-list-item {
  margin-bottom: 6px;
}
/* The bracket marker of the one reference ladder. It sits inline beside 16px prose, thus it reads at the
   size of a small inline word and never at the size of a superscript. */
.report-marker {
  font-family: var(--font-mono);
  font-size: 12px;
}
.report-marker a {
  color: var(--color-primary-500);
  text-decoration: none;
  padding-left: 2px;
}
.report-marker a:hover {
  text-decoration: underline;
}

/* ── Corner-accent card ───────────────────────────────── */
/* The data cards keep square corners. The L-shaped accents mark two corners. */
.corner-accents {
  position: relative;
  border: 1px solid var(--color-border);
  background: var(--color-card);
  }
.corner-accents::before,
.corner-accents::after {
  content: "";
  position: absolute;
  width: 20px;
  height: 20px;
  z-index: 1;
  pointer-events: none;
  }
.corner-accents::before {
  top: -1px;
  left: -1px;
  border-top: 2px solid var(--color-primary-200);
  border-left: 2px solid var(--color-primary-200);
}
.corner-accents::after {
  bottom: -1px;
  right: -1px;
  border-bottom: 2px solid var(--color-primary-200);
  border-right: 2px solid var(--color-primary-200);
}


/* ── Stat card ────────────────────────────────────────── */
.report-metric-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 24px;
  margin-bottom: 32px;
}
/* A lone card keeps a card-sized measure. A card inside the grid fills its cell. */
.stat-card {
  padding: 24px;
  margin-bottom: 24px;
  max-width: 360px;
}
.report-metric-grid > .stat-card {
  margin-bottom: 0;
  max-width: none;
}
.stat-card-value {
  font-family: var(--font-mono);
  font-size: 30px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--color-stat-primary);
  /* A value that the number format cannot shorten, for example a long identifier, breaks inside the card
     instead of past its edge. */
  overflow-wrap: anywhere;
}
.stat-card-label {
  margin-top: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--color-text-secondary);
}

/* ── Data table ───────────────────────────────────────── */
.report-table {
  margin-bottom: 32px;
}
/* The title line of a data card. A table and a chart carry the same line, thus one rule serves both. */
.report-table-title,
.report-chart-title {
  margin-bottom: 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--color-primary-500);
}
/* The status line of a table card, under the rows. */
.report-table-footer {
  padding: 8px 16px;
  border-top: 1px solid var(--color-border);
  background: var(--color-bg-alt);
}
/* The status of the table: the row count, and the row bound of the binding beside it. */
.report-table-status {
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.06em;
  color: var(--color-text-secondary);
}

/* A long table scrolls inside its card on a screen, under its header. */
.report-table-scroll {
  max-height: 480px;
  overflow: auto;
}
.report-table-rows {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
  color: var(--color-text-strong);
}
.report-table-rows th {
  position: sticky;
  top: 0;
  padding: 12px 16px;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  text-align: left;
  color: var(--color-text-secondary);
  background: var(--color-bg-alt);
  border-bottom: 1px solid var(--color-border);
}
.report-table-rows td {
  padding: 8px 16px;
  border-bottom: 1px solid var(--color-border-subtle);
}
.report-table-rows .report-number {
  font-family: var(--font-mono);
  text-align: right;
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
  color: var(--color-primary-500);
}
[aria-sort="ascending"] .report-sort::after {
  content: " ↑";
}
[aria-sort="descending"] .report-sort::after {
  content: " ↓";
}

/* ── Figure and citation cards ────────────────────────── */
.report-figure {
  padding: 16px;
  margin-bottom: 32px;
}
/* The image keeps its own size up to the card width. Thus a small figure does not stretch. */
.report-figure-image {
  border: 1px solid var(--color-border);
}
.report-citation {
  padding: 16px 20px;
  margin-bottom: 24px;
  font-size: 14px;
  color: var(--color-text-secondary);
}
/* The short citation is the name of the paper, thus it carries the weight of the card. */
.report-citation-source {
  font-weight: 600;
  color: var(--color-text);
}
a.report-citation-source {
  text-decoration: none;
}
a.report-citation-source:hover {
  text-decoration: underline;
}
.report-citation-note {
  color: var(--color-text);
}
.report-citation-key {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--color-text-muted);
}
.report-caption {
  margin-top: 8px;
  font-size: 13px;
  color: var(--color-text-muted);
}

/* ── Chart card ───────────────────────────────────────── */
/* The chart is a data card, thus it takes the square corner-accent form of the table and the figure. */
.report-chart {
  margin-bottom: 32px;
}
.report-chart-card {
  padding: 16px;
}

/* The chart keeps the size that it was drawn at, up to the card width. */
.report-chart-image {
  display: block;
  margin-inline: auto;
}
/* The live chart takes the place of the picture after it drew. A hidden tooltip keeps its last place, thus the clip
   keeps it from the width of the page after the window narrows. */
.report-chart-live {
  width: 100%;
  overflow: hidden;
  margin-inline: auto;
}
.report-chart-drawn .report-chart-image {
  display: none;
}

/* ── References appendix ──────────────────────────────── */
/* The appendix is a record of where each value came from. A reader consults it, and a reader does not read
   it through. Thus it stays smaller and quieter than the body of the report. One list holds both reference
   kinds, thus one set of rules styles an artifact entry and a paper entry alike. */
.report-ref-title {
  color: var(--color-text-secondary);
}
.report-references {
  padding-left: 24px;
  list-style: decimal;
  color: var(--color-text-muted);
}
.report-ref-item {
  margin-bottom: 6px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--color-text-secondary);
}
.report-ref-kind {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--color-text-muted);
}
.report-ref-path {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--color-primary-700);
}
.report-ref-detail {
  color: var(--color-text-muted);
}
/* The chain of a derived path reads under its entry, thus the entry line keeps the form of a pinned
   artifact and the sources sit on a line of their own. */
.report-ref-chain {
  margin-top: 2px;
  color: var(--color-text-muted);
}
/* The head of a content hash. It reads smaller than a path, because it identifies bytes and a reader
   compares it against a staged file name instead of reading it. */
.report-ref-hash {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-text-muted);
}
.report-cite-source {
  color: var(--color-text-secondary);
}
/* The description of the paper reads under its citation, thus it takes a line of its own. */
.report-cite-description {
  margin-top: 2px;
  color: var(--color-text-muted);
}

/* ── Section textures ─────────────────────────────────── */
/* A texture is felt, not seen: a low opacity and a faded edge. */
.texture-dots,
.texture-grid,
.texture-noise {
  position: relative;
}
.texture-dots > *,
.texture-grid > *,
.texture-noise > * {
  position: relative;
  z-index: 1;
}
.texture-dots::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background: rgba(148, 163, 184, 0.2);
  -webkit-mask-image: radial-gradient(ellipse 80% 60% at 50% 50%, black 0%, transparent 70%), radial-gradient(circle 0.75px at center, white 100%, transparent 100%);
  -webkit-mask-size: 100% 100%, 6px 6px;
  -webkit-mask-composite: source-in;
  mask-image: radial-gradient(ellipse 80% 60% at 50% 50%, black 0%, transparent 70%), radial-gradient(circle 0.75px at center, white 100%, transparent 100%);
  mask-size: 100% 100%, 6px 6px;
  mask-composite: intersect;
}
.texture-grid::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background-image: linear-gradient(to right, transparent calc(100% - 1px), rgba(148, 163, 184, 0.15) 100%), linear-gradient(to bottom, transparent calc(100% - 1px), rgba(148, 163, 184, 0.15) 100%);
  background-size: 32px 32px;
  -webkit-mask-image: radial-gradient(ellipse 80% 60% at 50% 50%, black 0%, transparent 70%);
  mask-image: radial-gradient(ellipse 80% 60% at 50% 50%, black 0%, transparent 70%);
}
.texture-noise::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.65' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.06'/%3E%3C/svg%3E");
  background-size: 200px 200px;
}

/* ── Responsive ───────────────────────────────────────── */
@media (min-width: 640px) {
  .report-metric-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (min-width: 768px) {
  .report-container {
    padding-left: 32px;
    padding-right: 32px;
  }
  .report-hero {
    padding-top: 80px;
    padding-bottom: 56px;
  }
  .report-display {
    font-size: 56px;
  }
  .report-band {
    padding-top: 64px;
    padding-bottom: 64px;
  }
}
@media (min-width: 1024px) {
  .report-container {
    padding-left: 48px;
    padding-right: 48px;
  }
  .report-metric-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .report-nav {
    display: flex;
  }
  /* The fixed navigation shifts the page body, thus the two never overlap. */
  body:has(#report-sidebar) {
    padding-left: var(--nav-width);
  }
}

/* ── Print ────────────────────────────────────────────── */
@media print {
  /* The print shows the picture, at the full range of the chart and with no control. */
  .report-chart-live {
    display: none;
  }
  .report-chart-drawn .report-chart-image {
    display: block;
  }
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
  .report-table-rows tr,
  .stat-card,
  .report-chart,
  .report-figure {
    break-inside: avoid;
  }
  .report-heading,
  .report-table-title {
    break-after: avoid;
  }
  .report-nav {
    display: none;
  }
  /* The printer gives the page margin. Thus the screen padding of the container drops out. */
  body:has(#report-sidebar) {
    padding-left: 0;
  }
  .report-container {
    padding-left: 0;
    padding-right: 0;
  }
  .report-band {
    padding-top: 24px;
    padding-bottom: 24px;
  }
  .texture-dots::before,
  .texture-grid::before,
  .texture-noise::after {
    display: none;
  }
  .report-footer {
    background: var(--color-bg);
  }
  .report-footer-title,
  .report-footer-note {
    color: var(--color-text-strong);
  }
}`;
