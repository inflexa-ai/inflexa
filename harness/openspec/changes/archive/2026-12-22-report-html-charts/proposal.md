# Proposal

## Why

A block of a report holds data. The app of a host draws a live chart from it, and the PDF and the Word file get a figure. The exported HTML file has only pictures, and the terminal user reads the report in that file. Thus a terminal user has no live chart. The maintainer decided on 2026-12-22 that the HTML file draws live charts and that its tables sort. This is a follow-up of inflexa#1123.

## What Changes

- **Each chart of the HTML file is live.** The file draws the option of the view with the chart runtime: the hover, and the zoom and the restore of a dense chart, which the page before the report view had.
- **Each table of the HTML file sorts.** A click on a header sorts the shown rows.
- **The file stays one file that works offline.** The scripts are inside it. Its policy permits these scripts by their hash, and it permits no connection.
- **The picture of each chart stays in the file**, for a reader with no script and for the print.

The Word file and the print of the file as it opens do not change. No block kind and no field of the view changes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `report-export`: the scripts, the policy, the live charts, and the sort of the HTML file.
- `report-render`: the file that stands alone, and the zoom of a chart in the file.
- `report-design-system`: the table card and the chart card, which still name the controls of the old page.

## Impact

- Code: `harness/src/report-render/` and the build script of the harness.
- The file grows by the size of the chart runtime (1.1 MB) and of the options of its charts. A report with no chart holds no chart runtime.
- Hosts: `REPORT_ASSETS` has two more entries. A host that ships the assets of the manifest needs no change. A host that shows the file under `Content-Security-Policy: sandbox` shows the pictures, and `sandbox allow-scripts` shows the live charts.
- The `cli` help text of `--format` says that the page has no script, thus it changes.
