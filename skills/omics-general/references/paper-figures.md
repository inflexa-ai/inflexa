# Figures for a paper

Save each figure as one PDF, with text that an editor can change. Save an SVG
in its place when the task asks for one.

- **Width:** 89 mm for one column, 183 mm for two columns. The height obeys the content, up to 170 mm.
- **Text:** 5 to 7 points at the final size. Do not scale a figure after you draw it.
- **Many marks:** draw more than 10,000 marks as a raster of 300 DPI. The axes and the text stay vectors.
- **Color:** use the colors below. A person with a color vision deficiency can tell them apart. After the last color, the first one comes again. Thus join the small groups into `Other` when a figure has more groups than colors.
- **Labels:** give each axis its quantity and its unit, and give the number of samples.
- **Statistics:** take a p value from the results of the analysis, corrected for its family. A plot function must not make a test of its own.

## Contents

- [Style in Python](#style-in-python)
- [Style in R](#style-in-r)
- [Spatial tissue map](#spatial-tissue-map)
- [Cell communication chord](#cell-communication-chord)
- [Waterfall of the best response](#waterfall-of-the-best-response)
- [Swimmer plot](#swimmer-plot)
- [Significance marks on a box plot](#significance-marks-on-a-box-plot)
- [Alluvial plot](#alluvial-plot)
- [Differential-abundance beeswarm](#differential-abundance-beeswarm)
- [Network of enriched sets](#network-of-enriched-sets)
- [Tree with annotation rings](#tree-with-annotation-rings)
- [SHAP beeswarm](#shap-beeswarm)

Each recipe starts from a table, and the text above it names the columns.
Run the style block of the language first.

## Style in Python

`save_figure` does not use `bbox_inches="tight"`, because it changes the width of the page.

```python
from itertools import cycle

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

MM = 1 / 25.4
COLORS = ["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9"]
GRAY = "#999999"
plt.rcParams.update({
    "pdf.fonttype": 42, "svg.fonttype": "none",
    "font.family": "sans-serif", "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "font.size": 6, "axes.titlesize": 7, "axes.labelsize": 6,
    "xtick.labelsize": 5, "ytick.labelsize": 5, "legend.fontsize": 5, "legend.title_fontsize": 5,
    "axes.linewidth": 0.5, "xtick.major.width": 0.5, "ytick.major.width": 0.5, "lines.linewidth": 0.75,
    "axes.spines.top": False, "axes.spines.right": False, "legend.frameon": False,
    "savefig.dpi": 300, "figure.constrained_layout.use": True,
})

def save_figure(fig, name, extension="pdf"):
    fig.savefig(f"{name}.{extension}")
    plt.close(fig)
```

## Style in R

The SVG device of base R draws each letter as a shape. `dsvg` of `ggiraph` writes text.

```r
library(ggplot2)

COLORS <- c("#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9")
theme_set(theme_classic(base_size = 6, base_line_size = 0.25) +
  theme(axis.text = element_text(size = 5), legend.text = element_text(size = 5)))

save_figure <- function(name, draw, width_mm = 89, height_mm = 60, extension = "pdf") {
  width <- width_mm / 25.4
  height <- height_mm / 25.4
  draw_on <- function(open_device) {
    open_device()
    on.exit(dev.off())
    draw()
  }
  if (extension == "pdf") {
    draw_on(function() cairo_pdf(paste0(name, ".pdf"), width, height, pointsize = 6))
    return(invisible())
  }
  svg <- paste0(name, ".svg")
  draw_on(function() ggiraph::dsvg(svg, width, height, pointsize = 6, standalone = TRUE))
  # The device writes no unit for the size, and an editor then reads pixels.
  lines <- readLines(svg)
  pixels <- "^(<svg .*)width='[0-9.]+' height='[0-9.]+'>"
  root <- grep(pixels, lines)
  stopifnot(length(root) == 1)
  lines[root] <- sub(pixels, sprintf("\\1width='%smm' height='%smm'>", width_mm, height_mm), lines[root])
  writeLines(lines, svg)
}
```

For a ggplot `p`, call `save_figure(name, function() print(p))`.

## Spatial tissue map

`spots` has one row for each spot or cell: `x`, `y`, `domain`, and `value`, for example the expression of a gene.
`y` of an image goes down, thus the axis is inverted. Set the length of the scale bar in the unit of `x`.

```python
fig, axes = plt.subplots(1, 2, figsize=(183 * MM, 75 * MM))
raster = len(spots) > 10_000
size = 0.5 * 72 * 60 * MM / np.sqrt(len(spots))
for color, (domain, part) in zip(cycle(COLORS), spots.groupby("domain", observed=True)):
    axes[0].scatter(part.x, part.y, s=size**2, color=color, linewidths=0, label=domain, rasterized=raster)
legend = axes[0].legend(loc="center left", bbox_to_anchor=(1, 0.5))
for handle in legend.legend_handles:
    handle.set_sizes([10])
points = axes[1].scatter(spots.x, spots.y, s=size**2, c=spots.value, cmap="viridis", linewidths=0, rasterized=raster)
fig.colorbar(points, ax=axes[1], shrink=0.5, label=value_label)
for ax in axes:
    ax.set_aspect("equal")
    ax.invert_yaxis()
    ax.set_axis_off()
left, bottom = spots.x.min(), spots.y.max() + 0.06 * np.ptp(spots.y)
axes[0].plot([left, left + bar_length], [bottom, bottom], color="black", linewidth=1.5)
axes[0].text(left + bar_length / 2, bottom + 0.02 * np.ptp(spots.y), bar_label, ha="center", va="top")
save_figure(fig, "spatial-map")
```

## Cell communication chord

`links` has one row for each pair of cell types: `sender`, `receiver`, and `count`, the number of significant ligand-receptor pairs.
Filter the pairs by their corrected p value first. The arrow goes from the sender to the receiver.

```r
library(circlize)

cell_types <- union(links$sender, links$receiver)
save_figure("communication-chord", function() {
  circos.clear()
  par(cex = 1.1)
  chordDiagram(
    links[, c("sender", "receiver", "count")],
    grid.col = setNames(rep_len(COLORS, length(cell_types)), cell_types),
    directional = 1, direction.type = c("diffHeight", "arrows"), link.arr.type = "big.arrow",
    annotationTrack = c("name", "grid"), annotationTrackHeight = c(0.03, 0.04)
  )
  circos.clear()
}, height_mm = 89)
```

## Waterfall of the best response

`patients` has one row for each patient: `change`, the best change of the target lesions in percent, and `response`.
The lines at 20 and -30 percent are the limits of RECIST 1.1. The response comes from the assessment, not from the bar.

```python
ordered = patients.sort_values("change", ascending=False).reset_index(drop=True)
classes = {"Progressive disease": COLORS[1], "Stable disease": GRAY, "Partial response": COLORS[5], "Complete response": COLORS[0]}
fig, ax = plt.subplots(figsize=(89 * MM, 55 * MM))
for response, color in classes.items():
    part = ordered[ordered.response == response]
    if len(part):
        ax.bar(part.index, part.change, color=color, width=0.8, label=response)
ax.axhline(0, color="black", linewidth=0.5)
for limit in (20, -30):
    ax.axhline(limit, color="black", linewidth=0.5, linestyle="--")
ax.set_xticks([])
ax.spines["bottom"].set_visible(False)
ax.set(xlabel=f"Patients (n = {len(ordered)})", ylabel="Best change of target lesions (%)")
ax.legend(loc="lower left")
save_figure(fig, "waterfall")
```

## Swimmer plot

`patients` has one row for each patient: `patient`, `months` on treatment, `arm`, and `ongoing` as true or false.
`events` has one row for each event: `patient`, `month`, and `event`.

```python
ordered = patients.sort_values("months").reset_index(drop=True)
row_of = {patient: row for row, patient in enumerate(ordered.patient)}
fig, ax = plt.subplots(figsize=(89 * MM, (15 + 3 * len(ordered)) * MM))
for color, (arm, part) in zip(cycle(COLORS[::-1]), ordered.groupby("arm")):
    ax.barh(part.index, part.months, color=color, height=0.7, label=arm)
for marker, (event, part) in zip(cycle("^oDsvP*X"), events.groupby("event")):
    ax.scatter(part.month, part.patient.map(row_of), marker=marker, s=8, color="black", linewidths=0, label=event, zorder=3)
ongoing = ordered[ordered.ongoing]
ax.scatter(ongoing.months + 0.02 * ordered.months.max(), ongoing.index, marker=">", s=8, color=COLORS[2], linewidths=0, label="Ongoing")
ax.set_yticks(ordered.index, ordered.patient)
ax.set(xlabel="Months on treatment", xlim=(0, 1.08 * ordered.months.max()))
ax.legend(loc="lower right")
save_figure(fig, "swimmer")
```

## Significance marks on a box plot

`samples` has one row for each sample: `group` and `value`.
`tests` has one row for each comparison of the results: `group1`, `group2`, and `padj`, the p value corrected with Benjamini-Hochberg over all the comparisons.

```python
order = list(pd.unique(samples.group))
values = [samples.value[samples.group == group] for group in order]
fig, ax = plt.subplots(figsize=(89 * MM, 70 * MM))
boxes = ax.boxplot(values, positions=range(len(order)), widths=0.55, showfliers=False, patch_artist=True, medianprops={"color": "black"})
for box, color in zip(boxes["boxes"], cycle(COLORS)):
    box.set(facecolor=color, alpha=0.5, linewidth=0.5)
jitter = np.random.default_rng(0)
for position, group in enumerate(values):
    ax.scatter(position + jitter.uniform(-0.12, 0.12, len(group)), group, s=4, color="black", linewidths=0, zorder=3)
step = 0.09 * np.ptp(samples.value)
for level, test in enumerate(tests.itertuples(), start=1):
    ends = sorted((order.index(test.group1), order.index(test.group2)))
    height = samples.value.max() + level * step
    ax.plot([ends[0], ends[0], ends[1], ends[1]], [height - step / 5, height, height, height - step / 5], color="black", linewidth=0.5)
    ax.text(sum(ends) / 2, height, f"P = {test.padj:.2g}" if test.padj >= 0.0001 else "P < 0.0001", ha="center", va="bottom")
ax.set_xticks(range(len(order)), [f"{group}\n(n = {len(part)})" for group, part in zip(order, values)])
ax.set_ylabel(value_label)
save_figure(fig, "significance-marks")
```

## Alluvial plot

`paths` has one row for each path of patients or cells: one column for each stage in the order of time, and `count`.
The color shows the first stage. Give each stage at most six categories, with short names.

```r
library(alluvial)

stages <- setdiff(names(paths), "count")
start <- factor(paths[[stages[1]]])
save_figure("alluvial", function() {
  alluvial(paths[, stages], freq = paths$count, axis_labels = stages, col = COLORS[as.integer(start)], border = NA, alpha = 0.6, cex = 0.85, cex.axis = 1, cw = 0.25, blocks = TRUE)
}, height_mm = 65)
```

## Differential-abundance beeswarm

`neighborhoods` has one row for each neighborhood of the Milo result: `logFC`, `SpatialFDR`, and `cell_type`, its most common label.
`SpatialFDR` is already the corrected p value.

```python
order = neighborhoods.groupby("cell_type", observed=True).logFC.median().sort_values().index
significant = neighborhoods.SpatialFDR < 0.1
limit = neighborhoods.logFC.abs().max()
limit = limit if limit > 0 else 1
raster = len(neighborhoods) > 10_000
fig, ax = plt.subplots(figsize=(89 * MM, (20 + 8 * len(order)) * MM))
for row, cell_type in enumerate(order):
    part = neighborhoods[neighborhoods.cell_type == cell_type].sort_values("logFC")
    # The points of one narrow band of the effect spread around the row, thus they show the density.
    band = (part.logFC / (limit / 25)).round()
    place = part.groupby(band).cumcount() - (part.groupby(band).logFC.transform("size") - 1) / 2
    offset = row + place * min(0.09, 0.4 / max(place.abs().max(), 1))
    chosen = significant[part.index]
    ax.scatter(part.logFC[~chosen], offset[~chosen], s=4, color="#CCCCCC", linewidths=0, rasterized=raster)
    points = ax.scatter(part.logFC[chosen], offset[chosen], s=4, c=part.logFC[chosen], cmap="RdBu_r", vmin=-limit, vmax=limit, linewidths=0, rasterized=raster)
ax.axvline(0, color="black", linewidth=0.5, linestyle="--")
ax.set_yticks(range(len(order)), order)
ax.set(xlabel="log2 fold change of abundance", xlim=(-1.05 * limit, 1.05 * limit))
fig.colorbar(points, ax=ax, shrink=0.6, label="log2 fold change\n(gray: spatial FDR ≥ 0.1)")
save_figure(fig, "abundance-beeswarm")
```

## Network of enriched sets

`terms` has one row for each significant set: `term`, `genes` as its number of genes, and `module`, the name of its group.
`overlaps` has one row for each pair: `term1`, `term2`, and `jaccard`.

```python
import networkx as nx

graph = nx.Graph()
graph.add_nodes_from(terms.term)
graph.add_weighted_edges_from(overlaps[overlaps.jaccard > 0.15][["term1", "term2", "jaccard"]].itertuples(index=False))
places = nx.spring_layout(graph, seed=1, k=2.5 / np.sqrt(len(terms)))
fig, ax = plt.subplots(figsize=(89 * MM, 80 * MM))
nx.draw_networkx_edges(graph, places, ax=ax, edge_color="#BBBBBB", width=[2 * weight for _, _, weight in graph.edges(data="weight")])
for color, (module, part) in zip(cycle(COLORS), terms.groupby("module")):
    spots = np.array([places[term] for term in part.term])
    ax.scatter(*spots.T, s=0.8 * part.genes, color=color, linewidths=0, label=module, zorder=2)
for term, (x, y) in places.items():
    ax.annotate(term, (x, y), xytext=(0, 4), textcoords="offset points", ha="center", fontsize=5)
ax.set_axis_off()
ax.legend(loc="upper center", bbox_to_anchor=(0.5, 0), ncols=3, markerscale=0.6)
save_figure(fig, "enrichment-network")
```

## Tree with annotation rings

`tree` is a `phylo` object. `tips` has one row for each tip: `label`, `group`, and `abundance`.

```r
library(ggtree)

rings <- data.frame(Abundance = tips$abundance, row.names = tips$label)
p <- ggtree(tree, layout = "circular", linewidth = 0.2) %<+% tips +
  geom_tippoint(aes(color = group), size = 0.6) +
  scale_color_manual(values = COLORS, name = NULL)
p <- gheatmap(p, rings, width = 0.12, offset = 0.02 * max(p$data$x), colnames = FALSE, color = NA) +
  scale_fill_viridis_c(name = "Abundance") +
  theme(legend.title = element_text(size = 6), legend.text = element_text(size = 5), legend.key.size = unit(2.5, "mm"))
save_figure("tree-rings", function() print(p), height_mm = 75)
```

## SHAP beeswarm

`values` is the `shap.Explanation` of the samples that the model did not train on.
The function of `shap` sets its own text size, thus the recipe sets it again.

```python
import shap

shap.plots.beeswarm(values, max_display=12, show=False, plot_size=(89 * MM, 70 * MM), s=5)
fig = plt.gcf()
for ax in fig.axes:
    ax.tick_params(labelsize=5)
    ax.xaxis.label.set_size(6)
    ax.yaxis.label.set_size(6)
save_figure(fig, "shap-beeswarm")
```
