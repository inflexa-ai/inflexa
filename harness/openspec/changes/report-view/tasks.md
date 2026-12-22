# Tasks

## 1. The view
- [x] 1.1 `contracts/report-view.ts`, with its export and a test of the browser import.
- [x] 1.2 `buildReportView`: values, markers, sources, citations, thinning, and the limits, with tests.
- [x] 1.3 `report-render/chart-draw.ts`: the themes, the renderers, and the genome formatter as functions. The text twins go.
- [x] 1.4 The payload descriptors of `deriveChartRender` and the table data asset go.
- [x] 1.5 The size of a large report, measured.

## 2. Storage
- [x] 2.1 The migration, the view on the version store, and the seen charts on the session state (database delegate).

## 3. The look and the tools
- [x] 3.1 The picture of an SVG through the WASM library, with the injected asset paths.
- [x] 3.2 `preview_report` gives the printed blocks and writes no file.
- [x] 3.3 `look_at_block` and its stamp.
- [x] 3.4 The record builds and saves the view, and refuses each chart with no current look.
- [x] 3.5 `export_pdf` goes.

## 4. The exports
- [x] 4.1 The HTML file with no script.
- [x] 4.2 The Word file from the view.
- [x] 4.3 `CoreRuntime.reports`.

## 5. Removal in the harness
- [x] 5.1 The page scripts, the staged assets, the relay, the page URL contract, the publisher, the eyes, `lib/chrome.ts`, `lib/page-capture.ts`, and the packages.
- [x] 5.2 The browser gate of the spawn.

## 6. The CLI
- [x] 6.1 The routes of the view and of the export, and the removal of the page routes and grants (change `report-files` of the CLI).
- [x] 6.2 The export command, and the TUI opens the HTML file.
- [x] 6.3 The browser container goes, and the binary embeds the picture assets.

## 7. The prompt and the evals
- [x] 7.1 The report prompt and the conversation prompt.
- [x] 7.2 The eval cases, and a run before and after.

## 8. Proof
- [x] 8.1 A report session from its start to its record with no browser.
- [x] 8.2 A picture of each export of the fixture.
