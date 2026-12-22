# Proposal

## Why

The app shows a report in the reference design: one sheet, the font of the app, plain cards, small numbers. The HTML file and the Word file still have the older look with bands, corner marks, and mono labels. Thus one report has two looks. Each chart also draws with near-black ink and white fills that are constants in the code, thus no chart can stand on a dark ground. This is a follow-up of inflexa#1123, and the maintainer asked for it on 2026-12-22.

## What Changes

- **A chart takes its ink, its ground, its lines, its font, and its series colors from a chart style.** The harness gives a light style, a dark style, and the journal style of the figures that a script exports. The option of the view does not change.
- **The HTML file has the look of the reference design.** It follows the light or dark setting of the reader. A print is always light.
- **The Word file has the same type, headings, captions, and references**, as far as Word can.
- **A chart body on the page is 600 px wide**, because the sheet is 740 px wide. The derivation measured its labels for 900 px.
- **Each source says more.** A derived table carries the name of its script. A file of a run carries the name of the step that made it.
- **BREAKING** for a client that draws the option of a view: `drawableOption` and `chartTheme` take a chart style. No published release holds `drawableOption`.
- **BREAKING** for a host that reads the assets by name: `REPORT_ASSETS` holds Inter and JetBrains Mono in place of Space Grotesk and IBM Plex Mono.

No block kind changes, and no prompt changes. No chart and no table has a download menu.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `report-design-system`: the look of the page, the chart styles, the component of each block, and the print.
- `report-render`: the width of the chart body, the place of the reference numbers of a chart, and the least width of the zoom.
- `report-export`: the dark look, the references that open, and the look of the Word file.
- `report-view`: the name of a script, the step of a source, and the chart style of the draw module.
- `report-snapshot`: the names of the steps.

## Impact

- Code: `harness/src/report-render/`, the pin of a report snapshot, and the derivation record of a session.
- Dependencies: `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono` replace the two fonts of the older look. `@expo-google-fonts/inter` gives the TTF files, because the picture library reads no WOFF2 and no variable font.
- The HTML file grows by the font inside each still picture of a chart (64 KB for each one), because a picture in an `<img>` reads no font of the page.
