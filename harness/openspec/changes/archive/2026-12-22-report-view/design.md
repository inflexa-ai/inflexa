# Design

## Context

See proposal.md for the reason. The facts that shape the approach:

- `renderReportPage` (`src/report-render/render.ts`) walks the blocks, and it needs the values of `bridgeValues`. The page then builds each grid and each chart with script text (`src/report-render/page.ts`, 2,063 lines) from staged data assets.
- `deriveChartRender` gives an option that is plain JSON: a custom series names its renderer, and a genome axis names its formatter. The page twin of each renderer is a string in `chart-renderers.ts`.
- `renderChartSvg` draws an option to SVG in the process, with no browser.
- `examine_page` opens the staged page in a browser. The record compares one hash of the whole draft (`seen_document_hash`).
- A version row holds the document, the snapshot of the pins, and the anchor. It holds no resolved value.

Measured on this code: a volcano of 330,000 points gives an option of 19.3 MB, and one point for each pixel of the page box gives 1.85 MB (0.55 MB with gzip). A table of 20,000 rows and 7 columns gives 1.8 MB (0.7 MB). A chart SVG draws to a PNG in 37 ms, and one with 60,000 marks in 240 ms.

## Goals / Non-Goals

**Goals:** one value that each surface renders, a report session with no browser from its start to its record, and exports that cannot be old.

**Non-Goals:** the React renderer of an app (each app owns it), new kinds of blocks, a share link, and a PDF writer.

## Decisions

### The view holds the drawn option of a chart, not its rows
The build runs the chart derivation one time, and each surface draws the option. The alternative is a view with rows and a derivation in each client. It ships 10,000 lines of figure code to a browser, it sends each row that a histogram or a violin sums, and a new chart rule changes a recorded report. With the option, the data-source descriptors, the page-side series builder, and the payload registry have no reader, thus they go.

A chart past 10,000 points keeps one point for each pixel of the page box, and the extreme points of each axis. A zoom into such a chart shows the kept points only.

### The view resolves what a client can get wrong
The printed text of a metric, the label and the number kind of each column, the markers, and the order of the reference list are in the view. A table cell stays raw, because a client sorts and filters it, and `formatTableCell` prints it. A derived table carries its script and its sources in its reference entry.

### Figures ride as data URLs
The view is one value, thus a figure is inside it. A recorded report then shows its figure after the file changes. The alternative is a store of blobs with a route for each one: a second read path and a second lifetime. The limit of the view bounds the cost.

### Limits
A table keeps its first 20,000 rows in the order of its binding, and `total` states the rows of the artifact. The whole view has a limit of 32 MiB of JSON. A view past the limit is a refusal that names the largest blocks with their sizes, thus the agent sets a row bound or removes a figure. A figure is measured before it is read, and its size counts as base64 text, four thirds of the bytes.

### One build for the preview, the look, the record, and a host
`buildReportView(document, evidence)` is the one step from a finished document to a view. The preview, the look, the record, and the draft read of a host each call it over the resolver of the call. The record saves the view that its own gate built.

The preview saves its view on the session row with the hash of its draft. The draft read of a host gives that view and whether the draft is still the same, thus a reload during an edit shows the last finished report. A draft with no saved view gets a build, when it finishes. A recorded version from before this change has no saved view. The read then builds the view from the pins of the version, and it saves nothing.

### The look
`look_at_block` takes the id of a chart or a figure. A chart draws at the page box to SVG, and `@resvg/resvg-wasm` makes the PNG with the Arimo font, which has the metrics of the Arial that the charts name. A figure that is a PNG, a JPEG, a GIF, or a WebP goes as it is, and an SVG figure goes through the same library. The library draws a WebP as a blank picture with no error, thus no raster figure goes through it. Each draw runs in the decode worker, because the text of an SVG figure is untrusted. The page box is 900 pixels wide, thus the picture is what the HTML file shows.

The session state keeps the hash of each chart value that a look showed, keyed by block id. The look and the record hash the same chart value of the view. The record refuses with the ids of the charts whose hash is absent or different. An edit of prose needs no new look. A figure needs no look, because its bytes are pinned.

`@resvg/resvg-js`, `sharp`, and `@napi-rs/canvas` were the alternatives. Each needs a native addon for each platform inside the CLI binary. The WASM file is one file for each platform, the same as `quickjs.wasm`.

### The preview gives the numbers
`preview_report` builds the view and gives, for each block that has a value, the text that a reader sees: the printed metric, the columns and the first rows of a table in printed form with its counts, and the type, the series, and the point count of a chart. It writes no file. It saves the view with the hash of its draft, and it keeps the title of the thread, and the `data-report-rendered` part, because the thread list and each client read them.

### The HTML file
The file is the page of today with no script: the hero, the bands, the cards, and the references, with the style sheet inside. The fonts ride as data URLs. A table shows up to 1,000 rows, the print bound of today, and it states its counts. A chart is an SVG at the page box. A chart whose option in the view holds more than 10,000 points is a PNG, because its SVG is several MB. The print rules of the style sheet give the PDF.

### The Word file
The OOXML writer of the first attempt at this work reads the view. The pictures come from the same library at two times the size of the double column. It stays small, thus no DOCX library comes. Word shows no WebP. A WebP figure shows its caption and a sentence that the HTML file holds the picture.

### What a host calls
`CoreRuntime.reports` holds `draftView`, `versionView`, `html`, and `docx`. The fonts of the HTML file, the WASM file, and the fonts of the picture library are one list, `REPORT_ASSETS`. They resolve from the installation of the harness. A compiled host packs the files of the list and binds its lookup in `CoreRuntimeDeps.resolveReportAsset`.

### The draw module for a client
`report-render/chart-draw.ts` imports no Node module. It registers the themes and the named renderers with a chart runtime that the client gives, and it binds the named formatter of a genome axis. The SVG of the harness uses the same module, thus one function draws each surface. A test bundles each module that a client needs for a browser, and draws a chart from the bundle.

## Risks / Trade-offs

- [A person loses the page tools in the HTML file: sort, filter, zoom, hover, chart and table downloads, and the lineage panel] → an app gives them from the view. The HTML file is the static form, as the user decided. The view names the path and the hash of each source, thus an app reads the chain from its provenance route.
- [A draft in edit shows its last finished form] → the read says that the draft changed, and a client reads again on `data-report-rendered`.
- [The Arimo font has no Chinese, Japanese, or Korean glyphs] → the picture of the agent and of the Word file shows boxes for such a label. The SVG of the HTML file uses the fonts of the reader.
- [A view of 32 MiB in one row] → the read of a version for the listing does not select the view column.

## Migration Plan

One migration adds the view column to the version row, and the last view and the seen map to the session state. It drops the seen hash of the page. A view is `json` with lz4: `jsonb` refuses `\u0000` in a cell, and nothing queries inside a view. Each host removes its browser and its page server with the release, because the harness no longer reads them. The CLI release comes after the harness publish.
