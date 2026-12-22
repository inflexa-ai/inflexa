# Proposal

## Why

A report is a web page that the harness writes to disk, a host serves in a frame, and a browser of ours must open before a version can record. Thus each host runs a browser, a page server, tokens, and a message relay, and no app can render a report with its own components. A recorded version keeps only the pins of its sources, thus a source that changes later breaks the report. This change makes a report one JSON value, the report view, which each surface renders (inflexa#1123).

## What Changes

- **The report view.** One pure build gives one JSON value from the block document and the resolved evidence: the document, the value of each block, the citations, the reference list, and the markers of each block. `contracts/report-view.ts` holds its schema, and a browser can import it. A chart in the view is the drawn option of the chart runtime, thus no client derives a chart.
- **A recorded version saves its view.** A draft gives its view on request.
- **The agent looks without a browser.** The preview gives each printed number as data. `look_at_block` gives a picture of one chart or one figure, from the SVG through a small WASM library. The record needs a look at each chart that changed after its last look.
- **Exports on request, from the view.** One HTML file with no script, and one Word file. Nothing stores an export. There is no PDF exporter and no preview of a format in the harness: an app shows the report from the view, and a PDF is the print of the app or of the HTML file.
- **BREAKING** These go: `CoreRuntimeDeps.eyes`, `makeSessionPagePublisher`, `resolveReportPageUrl`, `reportHostOrigin`, the `chrome` config, `resolveCompositionEyes`, `createStaticEyes`, `ProvenanceSeam.readExport`, the page path of the `preview` event, the selection message contract, the session-page URL contract, the `no_browser` refusal of a spawn, the tools `examine_page` and `export_pdf`, and the packages `puppeteer-core`, `pdfmake`, and `ag-grid-community`. `resolveReportPageAsset` with `PAGE_ASSETS` is now `resolveReportAsset` with `REPORT_ASSETS`.
- **The CLI** gets one route for the view, and one route and one command that write an export. The TUI opens the HTML file. The browser container goes. The specs of the CLI are in its own tree, thus the CLI has its own change, `report-files`.
- **The provenance kernel** records a preview with no page path.

## Capabilities

### New Capabilities
- `report-view`: the value, its build, its limits, its save with a version, and its read by a host.
- `report-export`: the HTML file and the Word file.

### Modified Capabilities
- `report-verification`: the look at one block and the record rule. The eyes seam and the page look go.
- `report-render`: the static file. The page scripts, the grid, the popover, and the served assets go.
- `report-design-system`: the page architecture with no left navigation script, and the lineage popover goes.
- `report-session-agent`: the preview, the roster, and the prompt. The page URL space and the publisher go.
- `report-session-spawn`: the browser gate goes.
- `report-versions`: the view on the row.
- `report-selection-relay`: goes.
- `script-tools`: `export_pdf` goes.

## Impact

- Code: `harness/src/contracts/`, `harness/src/report-render/`, `harness/src/tools/report-session/`, `harness/src/lib/` (`chrome.ts`, `eyes.ts`, `page-capture.ts`, and `markdown-pdf.ts` go), `harness/src/runtime/assemble.ts`, `harness/src/state/` (one migration), `cli/src/modules/harness/`, `cli/src/server/`, `cli/src/tui/`, `prov-kernel/src/` (the preview record).
- Hosts: each host drops its browser, its page server, and its page tokens, and serves the view and the exports.
- Dependencies: `@resvg/resvg-wasm` (MPL-2.0) and `@expo-google-fonts/arimo` (OFL-1.1) come.
- Evals: the report cases change with the prompt and the tools.
