# Immune Cell Composition Reference

Methods that estimate the immune cell composition of a sample from bulk
expression data. Each method is an R package, called through rpy2.

## The Methods

| Method | Package | Species | Input scale | Output |
|--------|---------|---------|-------------|--------|
| MCP-counter | `MCPcounter` | Human | log2 | Score: mean log2 expression of the markers |
| mMCP-counter | `mMCPcounter` | Mouse | log2 | Score: median log2 expression of the markers |
| xCell | `xCell` | Human | Linear or log (it uses ranks) | Enrichment score, relative to the other samples of the run |

What each number permits:

| Method | Compare samples for one cell type | Compare cell types in one sample | Is it a fraction |
|--------|-----------------------------------|----------------------------------|------------------|
| MCP-counter, mMCP-counter | Yes | No | No |
| xCell | Yes, inside one run | No | No, although many values are between 0 and 1 |

## Core Imports

```python
import numpy as np
import pandas as pd
import matplotlib.pyplot as plt
import rpy2.robjects as ro
from rpy2.robjects import pandas2ri
from rpy2.robjects.packages import importr

base = importr("base")
```

## Conversion Helpers

```python
def to_r_matrix(df):
    """Genes x Samples DataFrame to an R matrix with its row and column names."""
    with (ro.default_converter + pandas2ri.converter).context():
        r_df = ro.conversion.get_conversion().py2rpy(df)
    return base.as_matrix(r_df)


def to_pandas(r_obj):
    """R matrix or data frame to a DataFrame with its row and column names."""
    with (ro.default_converter + pandas2ri.converter).context():
        return ro.conversion.get_conversion().rpy2py(base.as_data_frame(r_obj))
```

## Input Check

Each `run_*` function below takes the same input: a TPM matrix on the linear
scale, genes in rows (gene symbols) and samples in columns. The function
changes the scale when its method needs log2.

```python
def check_tpm(expression_df):
    """Stop on an input that gives a wrong result without an error."""
    if expression_df.index.has_duplicates:
        raise ValueError(
            "Duplicate gene symbols. Sum the TPM of each symbol first: "
            "df.groupby(level=0).sum()"
        )
    if expression_df.isna().any().any() or (expression_df < 0).any().any():
        raise ValueError("Missing or negative values: this is not a TPM matrix.")
    if expression_df.max().max() < 50:
        raise ValueError(
            "The maximum is below 50, thus the data is probably log2. "
            "Convert it to linear TPM first: 2**df - 1."
        )
    totals = expression_df.sum()
    if not totals.between(5e5, 1.5e6).all():
        print(
            "Warning: the columns do not sum to about 1e6. Make sure that the "
            "values are TPM and not raw counts, and that no large set of genes "
            "was removed."
        )
```

Normalized microarray data is log2. Give `2**df` to the functions. Then the
warning about the column sums does not apply.

## MCP-counter (human)

`MCPcounter.estimate` downloads its marker table when `genes` is not given,
and the package holds no copy. Always pass the table. This is the table of the
MCP-counter authors (CC0).

```python
# The published table names the gene with Entrez ID 8436 "C". Its symbol is CAVIN2.
# VNN3P is the new symbol of VNN3, thus data has one of the two.
MCP_MARKERS = {
    "T cells": [
        "CD28", "CD3D", "CD3G", "CD5", "CD6", "CHRM3-AS2", "CTLA4",
        "FLT3LG", "ICOS", "MAL", "MGC40069", "PBX4", "SIRPG", "THEMIS",
        "TNFRSF25", "TRAT1",
    ],
    "CD8 T cells": [
        "CD8B",
    ],
    "Cytotoxic lymphocytes": [
        "CD8A", "EOMES", "FGFBP2", "GNLY", "KLRC3", "KLRC4", "KLRD1",
    ],
    "B lineage": [
        "BANK1", "CD19", "CD22", "CD79A", "CR2", "FCRL2", "IGKC", "MS4A1",
        "PAX5",
    ],
    "NK cells": [
        "CD160", "KIR2DL1", "KIR2DL3", "KIR2DL4", "KIR3DL1", "KIR3DS1",
        "NCR1", "PTGDR", "SH2D1B",
    ],
    "Monocytic lineage": [
        "ADAP2", "CSF1R", "FPR3", "KYNU", "PLA2G7", "RASSF4", "TFEC",
    ],
    "Myeloid dendritic cells": [
        "CD1A", "CD1B", "CD1E", "CLEC10A", "CLIC2", "WFDC21P",
    ],
    "Neutrophils": [
        "CA4", "CEACAM3", "CXCR1", "CXCR2", "CYP4F3", "FCGR3B", "HAL",
        "KCNJ15", "MEGF9", "SLC25A37", "STEAP4", "TECPR2", "TLE3",
        "TNFRSF10C", "VNN3", "VNN3P",
    ],
    "Endothelial cells": [
        "ACVRL1", "APLN", "BCL6B", "BMP6", "BMX", "CDH5", "CLEC14A",
        "DIPK2B", "EDN1", "ADGRL4", "EMCN", "ESAM", "ESM1", "FAM124B",
        "HECW2", "HHIP", "KDR", "MMRN1", "MMRN2", "MYCT1", "PALMD", "PEAR1",
        "PGF", "PLXNA2", "PTPRB", "ROBO4", "CAVIN2", "SHANK3", "SHE", "TEK",
        "TIE1", "VEPH1", "VWF",
    ],
    "Fibroblasts": [
        "COL1A1", "COL3A1", "COL6A1", "COL6A2", "DCN", "GREM1", "PAMR1",
        "TAGLN",
    ],
}
```

```python
def run_mcp_counter(tpm):
    """MCP-counter scores, populations x samples."""
    check_tpm(tpm)
    mcp = importr("MCPcounter")
    pairs = [(gene, pop) for pop, genes in MCP_MARKERS.items() for gene in genes]
    markers = ro.DataFrame({
        "HUGO symbols": ro.StrVector([gene for gene, _ in pairs]),
        "Cell population": ro.StrVector([pop for _, pop in pairs]),
    })

    for pop, genes in MCP_MARKERS.items():
        found = sum(gene in tpm.index for gene in genes)
        if found < len(genes) / 2:
            print(f"Warning: {pop}: {found} of {len(genes)} markers found")

    result = mcp.MCPcounter_estimate(
        to_r_matrix(np.log2(tpm + 1)),
        featuresType="HUGO_symbols",
        genes=markers,
    )
    return to_pandas(result)
```

`CD8 T cells` has one marker, CD8B. CD8A is a marker of `Cytotoxic lymphocytes`.
Do a check of the CD8 result against the expression of both genes.

## mMCP-counter (mouse)

The signatures are mouse genes, thus do not convert the symbols to human.

```python
def run_mmcp_counter(tpm, genome="GCRm39"):
    """mMCP-counter scores, populations x samples. genome: "GCRm38" or "GCRm39"."""
    check_tpm(tpm)
    if tpm.shape[1] < 2:
        raise ValueError("mMCP-counter needs two or more samples.")
    mmcp = importr("mMCPcounter")
    result = mmcp.mMCPcounter_estimate(
        to_r_matrix(np.log2(tpm + 1)),
        features="Gene.Symbol",
        genomeVersion=genome,
    )
    return to_pandas(result)
```

The spelling `GCRm` is the spelling of the package. Some populations have one
marker (for example `CD8 T cells`, `Neutrophils`, and `Monocytes`), thus their
scores are the expression of one gene.

## xCell (human)

```python
def run_xcell(tpm, rnaseq=True):
    """
    xCell scores, cell types x samples.

    rnaseq : bool
        False for microarray data: xCell then uses its array calibration.
    """
    check_tpm(tpm)
    if tpm.shape[1] < 2:
        raise ValueError("xCell compares samples, thus it cannot score one sample.")
    xcell = importr("xCell")  # Attaches the package; xCell finds its data only then.
    scores = to_pandas(xcell.xCellAnalysis(to_r_matrix(tpm), rnaseq=rnaseq))
    # The solver writes a zero as a value near 1e-18. Without the rounding, that
    # noise has an order and a z-score.
    return scores.round(4)
```

- **Give all samples in one run.** xCell subtracts the lowest sample of each
  signature. The score of a sample thus changes with the other samples. Never
  run cases and controls apart.
- **A score of 0 does not show that a cell type is absent.** xCell subtracts
  the lowest sample, and then it corrects the spillover between related cell
  types. Each step can give a 0 to a sample that contains the cell type.
- **A row that is equal in all samples has no result.** Remove it before a
  group test and before the FDR correction: its p-value is `NaN`, and one `NaN`
  can remove the q-value of each other row. Report that xCell gives no result
  for that cell type, not that the cell type is absent.
- **xCell needs samples that differ.** Few or similar samples give no signal.
- **xCell needs a full expression matrix.** With fewer than 5000 of its genes,
  it stops with the error `non-numeric argument to binary operator`.

## Compare the Methods

Each method has its own cell type names and its own unit. Compare the methods
only through the order of the samples, one cell type at a time. Do not average,
subtract, or plot the values of two methods on one axis.

This table gives the row of each method that is the nearest match. `None` means
that the method has no equal population.

```python
COMMON_POPULATIONS = {
    #                      MCP-counter                mMCP-counter               xCell
    "T cells":            ("T cells",                 "T cells",                 None),
    "CD8 T cells":        ("CD8 T cells",             "CD8 T cells",             "CD8+ T-cells"),
    "B cells":            ("B lineage",               "B derived",               "B-cells"),
    "NK cells":           ("NK cells",                "NK cells",                "NK cells"),
    "Monocytic lineage":  ("Monocytic lineage",       "Monocytes / macrophages", None),
    "Dendritic cells":    ("Myeloid dendritic cells", None,                      "DC"),
    "Neutrophils":        ("Neutrophils",             "Neutrophils",             "Neutrophils"),
    "Endothelial cells":  ("Endothelial cells",       "Endothelial cells",       "Endothelial cells"),
    "Fibroblasts":        ("Fibroblasts",             "Fibroblasts",             "Fibroblasts"),
}
```

- The broad rows `T cells` and `Monocytic lineage` cover types that xCell
  splits. Do not add xCell scores to make one row: a sum of scores has no unit.

```python
def common_table(results):
    """
    {method: Populations x Samples} with the common names.

    results : dict with the keys "mcp_counter", "mmcp_counter", "xcell"
    """
    column = {"mcp_counter": 0, "mmcp_counter": 1, "xcell": 2}
    tables = {}
    for method, df in results.items():
        rows = {
            name: df.loc[names[column[method]]]
            for name, names in COMMON_POPULATIONS.items()
            if names[column[method]] in df.index
        }
        tables[method] = pd.DataFrame(rows).T.astype(float)
    return tables


def method_concordance(tables):
    """Spearman correlation across samples, for each population and method pair."""
    methods = list(tables)
    records = []
    for i, a in enumerate(methods):
        for b in methods[i + 1:]:
            samples = tables[a].columns.intersection(tables[b].columns)
            for pop in tables[a].index.intersection(tables[b].index):
                x, y = tables[a].loc[pop, samples], tables[b].loc[pop, samples]
                # A constant row has no order, thus it has no correlation.
                rho = (
                    x.corr(y, method="spearman")
                    if x.nunique() > 1 and y.nunique() > 1 else np.nan
                )
                records.append({
                    "population": pop, "method_a": a, "method_b": b,
                    "n_samples": len(samples), "spearman": rho,
                })
    return pd.DataFrame(records)
```

```python
results = {"mcp_counter": run_mcp_counter(tpm), "xcell": run_xcell(tpm)}
tables = common_table(results)
concordance = method_concordance(tables)
```

A low or negative correlation is a discordance. Report it with the population
and the methods. `NaN` is not a discordance: one method gives the same score to
all samples, thus it has no result for that population. Then test the group difference in each method apart, and call
a result robust only when the methods agree on its direction.

## Visualization

### Heatmap of One Method

The rows of a score method have different baselines, thus the heatmap shows the
z-score of each row.

```python
def plot_composition_heatmap(scores, method_name, group_labels=None):
    """Heatmap of one method: row z-scores, samples in the order of their group."""
    import seaborn as sns

    if group_labels:
        scores = scores[sorted(scores.columns, key=lambda s: group_labels.get(s, ""))]
    spread = scores.std(axis=1)
    varying = scores.loc[spread > 0]
    if varying.empty:
        raise ValueError(f"{method_name}: no population varies between the samples.")
    z = varying.sub(varying.mean(axis=1), axis=0).div(spread[spread > 0], axis=0)

    fig, ax = plt.subplots(
        figsize=(max(6, z.shape[1] * 0.4), max(4, z.shape[0] * 0.25)),
    )
    sns.heatmap(z, cmap="RdBu_r", center=0, ax=ax, xticklabels=True,
                yticklabels=True, cbar_kws={"label": "z-score of the row"})
    ax.tick_params(axis="x", rotation=90)
    ax.set_title(method_name)
    fig.tight_layout()
    return fig
```

### One Population in Each Method

```python
def plot_method_comparison(tables, population):
    """One panel for each method, each with its own axis and unit."""
    shown = {m: t for m, t in tables.items() if population in t.index}
    if not shown:
        raise ValueError(f"No method has the population {population!r}.")
    fig, axes = plt.subplots(
        1, len(shown), figsize=(5 * len(shown), 4), squeeze=False,
    )
    for ax, (method, table) in zip(axes[0], shown.items()):
        ax.bar(table.columns, table.loc[population])
        ax.set_title(method)
        ax.set_ylabel("Score of the method")
        ax.tick_params(axis="x", rotation=90)
    fig.suptitle(population)
    fig.tight_layout()
    return fig
```

## Storing Results in AnnData

```python
def store_deconvolution_in_adata(adata, deconv_df, method_name):
    """
    Store deconvolution results in AnnData .obs columns.

    Parameters
    ----------
    adata : AnnData
        Must have sample IDs matching deconv_df columns.
    deconv_df : DataFrame
        Cell types (rows) x Samples (columns).
    method_name : str
        Method name prefix for column names.

    Returns
    -------
    AnnData
        Updated with deconvolution scores in .obs.
    """
    for cell_type in deconv_df.index:
        col_name = f"{method_name}_{cell_type}".replace(" ", "_").replace(
            "/", "_",
        )
        adata.obs[col_name] = deconv_df.loc[cell_type].reindex(
            adata.obs_names,
        ).values
    return adata
```

## Gotchas

- **Gene ID format**: Each method expects gene symbols. If your
  data uses Ensembl IDs, map them first — offline. Resolve an
  ID-mapping dataset (NCBI gene info, UniProt ID mapping) from the
  reference data available to you and join on it, or use
  `org.Hs.eg.db` (human) or `org.Mm.eg.db` (mouse) via rpy2, which ship
  their mappings locally. Not
  `biomaRt` (network-only), and there is no `pymart` package.
- **Species**: Use mMCP-counter for mouse data. The signatures of the other
  methods are human. To use xCell on mouse data as the second method, convert
  the gene symbols to human orthologs first (babelgene), and report that xCell
  was not made for mouse.
- **Batch effects**: These methods are sensitive to batch effects.
  Apply batch correction BEFORE the estimate, or include batch as a
  covariate in downstream statistical models.
- **Small sample sizes**: With < 10 samples, the results
  are unreliable. Report this limitation.
