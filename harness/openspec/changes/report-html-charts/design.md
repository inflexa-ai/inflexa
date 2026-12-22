# Design

## Context

See proposal.md, "Why". The facts that shape the design:

- `chart-draw.ts` and `chart-renderers.ts` import no Node module, and a test already bundles them for a browser. Thus the file can draw with the same functions as the harness and as each app.
- The harness runs from `dist/`, which `tsc` writes as one module for each source file. A page needs one classic script.
- `echarts/dist/echarts.min.js` is in the installation of the harness, at the pinned version, with its license banner. It holds no `</script` and no `<!--`.
- The chart runtime writes a tooltip as HTML. It escapes the names and the values that it puts into a template. Each template of the derivation is a fixed text.

## Goals / Non-Goals

**Goals:** the reader of the file hovers, zooms, and sorts, with no network and with no new way for a text to become markup or script.

**Non-Goals:** the download menu, the data view, the filter, the lineage panel of the old page, and a change of the Word file or of the print.

## Decisions

1. **The page script is TypeScript, and the build bundles it.** `bun build` writes `dist/report-render/page-bundle.js` from `page-script.ts`, beside the output of `tsc`. The old page held its script as text in template strings, with a second copy of each renderer. The bundle has one copy. The harness already needs Bun for its tests and its scripts, thus the build gets no new dependency.
2. **The chart runtime goes in as the published file**, not in the bundle. The license banner stays, and the package holds no second copy of the runtime. A bundle of only the used parts is smaller, but a chart form whose part is absent draws nothing, and no compiler finds that.
3. **The policy permits a script by its SHA-256 hash.** The two scripts are fixed bytes, thus the hash needs no random value and the export stays a pure function. No `unsafe-inline`, no `unsafe-eval`. An injected script, an event attribute, and a `javascript:` link do not run.
4. **The option of a chart is a JSON data block** next to the picture. Each `<` is written as `\u003c`, thus no text closes the element. The page script reads it with `JSON.parse`.
5. **The picture stays, and the script replaces it only after the chart drew.** The card shows the picture until the live chart stands. A fault of one chart keeps its picture. The print rule shows the picture and hides the live chart, thus the print has the same bytes of picture as before, also after a zoom.
6. **The zoom goes by the chart type** of the block, with the list of the old page. The controls are the zoom, the undo, and the restore of the chart runtime, in the band that each figure keeps free.
7. **A sorted column compares the raw number.** The text of a cell is a short form, thus a cell whose text differs from its number carries the number in a `data-value` attribute. A cell with no number goes to the end in each direction. The third click gives back the order of the view. The print has the order on the screen.

8. **Only the charts near the window are live.** A canvas takes some megabytes, and a report has no bound on its count of charts. A chart that goes two window heights away gives its canvas back and shows its picture. Its zoom is then gone.
9. **A chart of lines gets a tooltip of its own.** The axis tooltip of the runtime gives the marks at the exact place, thus it omits a curve with no step there and it names the silent censor marks. The page script reads the step value of each curve.
10. **The tests open the file in an installed Chrome** over its debug protocol, with no new dependency. The runner of the CI has Chrome. A machine with no Chrome skips these tests, and the product needs no browser.

## Risks / Trade-offs

- [The file grows by 1.1 MB] → The maintainer asked for one offline file. A report with no chart does not get the runtime.
- [The option of a dense chart is large] → The view has a bound of 32 MiB, and the option is a part of the view.
- [A stale `dist/` gives an old page script to a run from `src/`] → The tests bundle the script from the source.
- [A new version of the chart runtime holds `</script`] → A test reads the two scripts and refuses the two sequences.
