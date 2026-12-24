# Design

## Context

`draw_chart` builds a chart block from a figure type and its columns, and a decode worker draws it. Each of the eight new types has a builder in `report-render/figures`, and the worker takes each type of the block. A probe of the real worker drew all eight from plain rows in 1 to 3 seconds, with a volcano plot and an MA plot of 15,000 rows, and a Manhattan plot and a QQ plot of 20,000 rows.

Each agent of the sandbox has the skill `omics-general`. It asks for a PNG at 300 DPI and a PDF, and it names no size, font, or font setting. A trial of the package store drew all ten charts of the recipes with no network.

## Goals / Non-Goals

**Goals:**

- The common figures of a paper in the chat, from the code of the report.
- A figure of a script that a journal takes with no redraw.

**Non-Goals:**

- The other builders of the report (UMAP, oncoprint, lollipop, locus zoom), and a new builder.
- A printed statistic, for example an AUC. In a report it is one cell of a pinned file. In the chat, the name of a curve can hold it.
- A download of a chart as SVG or PDF. The user decides it apart.

## Decisions

**The new types are members of the present union.** Each one names only the columns that its figure reads. The alternative, a free type name with free channels, would let the model name a channel that the figure refuses.

**The thresholds are plain numbers on the two types that read them.** A volcano takes both cuts or none, and an MA takes the cut of significance. The defaults stay the ones of the report.

**The limit of 20,000 rows stays, and the text of the type says how to obey it.** A genome-wide association study has millions of rows, and most of them are one dark band. The text of `manhattan` and `qq` says to keep each small p value and a sample of the others. A larger limit does not help: the memory of the worker ends the draw.

**A large figure can be a picture with no option.** The option of a volcano plot of 15,000 rows is near the limit of a card: with rounded numbers it fits, and with all the digits it does not. The present rule holds: the person then gets the picture.

**One reference holds the style and the recipes.** Each agent reads `omics-general`, but only some agents have the skill of single cells or of clinical trials. A recipe in a skill of one field would not reach a different agent that needs it. The skill names the reference and its charts in some lines, thus an agent that draws no such chart does not read it.

**The style is a short block of settings, not a package.** Matplotlib and R write editable text with two settings each. The widths are 89 mm for one column and 183 mm for two, with text of 5 to 7 points. A plot of more than 10,000 marks keeps its text and axes as vectors and makes the marks a raster of 300 DPI, or an SVG has some tens of MiB. It is the rule of the print form of a report.

**A PDF and an SVG, and no PNG.** The app, a report, and the look of an agent each take an SVG. A PNG would be a third copy of one result.

## Risks / Trade-offs

- The tool text grows, and each request of the chat carries it. → Measure it before and after, and keep the text of a channel to what the model cannot infer from the name.
- A model can give `-log10(p)` where a figure takes the p value, or the reverse. → The text of the channel states the scale. The volcano, MA, and Manhattan builders draw such a column with no word, and an MA plot then colors the wrong genes. Thus the builders refuse a p value outside of 0 to 1. The check is in the builders and not in the tool, because a report has the same defect.
- A recipe can go out of date with a new version of a package. → Each recipe runs in the present image and store before the merge, and it stays short.
