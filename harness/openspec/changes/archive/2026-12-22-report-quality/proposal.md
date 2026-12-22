# Proposal

## Why

The block experiment and the live report session found defects that make a report weaker than its evidence. The report agent never sees the text that tells which data each chart can show, thus a survival curve has no number at risk and a forest plot has no p-values. A claim can end before its number, and a legend can call significant genes "Not significant". This change corrects each one at its cause. It is the second follow-up of inflexa#1123, after the report view, and the maintainer accepted its four points on 2026-12-22 with the result of the block experiment.

## What Changes

- **The chart guide is in the report prompt**, from the text of the block contract.
- **A claim holds its number.** The contract and the report prompt say that the page prints the sentence of a claim as written, and that a binding prints only its marker. The live session ended a claim at "rises with a log2 fold change of", because nothing said that the value does not print.
- **`describe` never gives `unknown` for a large tool.** It gives the fields with their short meaning, and it gives one field in full on request.
- **The third category of a volcano plot is `Below a threshold`**, not `Not significant`.
- **A bar whose value column holds no number refuses** with a message that names the column. Exchanged axes no longer draw an empty chart.
- **`write_derived` takes a name with no extension** and writes a `.csv` file.
- **A small number in a chart prints as a plain decimal from 0.0001 up**, and as `4.3e-5` under it. The superscript exponent goes, because its minus is not readable at the print size.

- **The read of a draft refuses when a finished draft cannot show.** `CoreRuntime.reports.draftView` gives `report_unavailable`, the same as `versionView`, and the log names the blocks. Before, it gave `null`, and a host said that no finished draft exists.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `report-session-agent`: the chart guide and the claim rule in the prompt, and the name of a derived table.
- `report-block-model`: the description of the prose of a claim.
- `script-tools`: `describe` of a large tool, and the name of a derived file.
- `report-view`: the read of a finished draft that cannot show.
- `report-render`: the numbers of a chart, the category of a volcano plot, and the refusal of an empty bar.

## Impact

- Code: `harness/src/prompts/report-session.ts`, `harness/src/contracts/report-blocks.ts`, `harness/src/tools/script/`, `harness/src/tools/report-session/script-tools.ts`, `harness/src/report-render/`.
- Evals: the report cases run again, and a pair of cases tests the number of a claim.
- Hosts: no interface changes. A saved version keeps its view, thus the charts of an old version keep their text. A stored draft with an empty bar gets a problem at its next preview.
