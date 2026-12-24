# chart-look Specification

## MODIFIED Requirements

### Requirement: The chat agent draws a canonical figure from a file

The `figure` of `draw_chart` MUST name its type, the path of one CSV file, and the columns of the type. The types MUST be the heatmap, the UpSet plot, the Kaplan-Meier curve, the violin, the forest plot, the dot plot, the volcano plot, the MA plot, the Manhattan plot, the QQ plot, the PCA plot, the ROC curve, the GSEA plot, and the Sankey diagram. A volcano plot MUST take both of its thresholds or none, and an MA plot MUST take the threshold of significance alone. The figure MUST be the one that a report draws from the same rows and columns. Annotation strips and a tree for each axis are optional on a heatmap, and each tree has a CSV file of its own. A file that the read refuses, a column that the file does not have, a table with no row, and a table of more than 20,000 rows MUST each give a reason and no `chartId`.

#### Scenario: A survival curve with its risk table

- **GIVEN** a CSV file with the time, the survival, the arm, and the number at risk
- **WHEN** the agent draws the figure `km` with these columns
- **THEN** the picture shows one curve for each arm and the numbers at risk under the plot

#### Scenario: A wrong column

- **WHEN** a figure names a column that the file does not have
- **THEN** the result holds a reason that names the column, and no `chartId`

#### Scenario: A table with too many rows

- **WHEN** a figure names a file of 20,001 rows
- **THEN** the result holds the reason, and the figure is not drawn from a part of the rows

#### Scenario: A volcano plot of a whole transcriptome

- **GIVEN** a CSV file of 15,000 genes with the effect, the adjusted p value, and the name
- **WHEN** the agent draws the figure `volcano` with these columns
- **THEN** the picture shows the genes past the two thresholds in color, with the names of the most significant ones

#### Scenario: One threshold of a volcano plot

- **WHEN** a figure `volcano` gives the threshold of the effect and not the one of significance
- **THEN** the check of the input refuses the call

## ADDED Requirements

### Requirement: Each figure of a field names its columns

Each of these types of `draw_chart` MUST take the columns of its row, and no other column:

| Type | Necessary | Optional |
| --- | --- | --- |
| `volcano` | `x` the effect, `y` the p value | `label`, `thresholds` |
| `ma` | `x` the mean, `y` the effect | `p`, `label`, `thresholds` |
| `manhattan` | `x` the cumulative position, `y` the p value, `group` the chromosome | `label` |
| `qq` | `x` the expected `-log10(p)`, `y` the observed one | `low` and `high` together |
| `pca` | `x` and `y`, the two components | `group`, `shape`, `label` |
| `roc` | `x` the false positive rate, `y` the true positive rate | `group` |
| `gsea` | `x` the rank, `y` the running score, `hit` as 1 or 0, `metric` | `group` |
| `sankey` | `x` the source, `y` the target, `value` | `group` |

#### Scenario: A column that a figure does not read

- **WHEN** a figure `roc` gives a `label`
- **THEN** the check of the input refuses the call

### Requirement: A figure refuses a value that is no p value

A volcano plot, an MA plot, a Manhattan plot, a regional association plot, and a QQ plot that takes the logarithm itself MUST refuse a p column that holds a number under 0, a number over 1, or an infinite number, in the chat and in a report. The reason MUST name the column and the value, and it MUST say that the figure takes the p value itself and not its logarithm. A row with no number in the p column is not refused, because an analysis gives no p value to a gene that it filtered.

#### Scenario: A column of logarithms

- **WHEN** a figure `ma` names a column of `-log10(p)` values as its p value
- **THEN** the result holds the reason, and nothing is drawn

### Requirement: A figure refuses more categories than its legend shows

A GSEA plot of more than 8 gene sets, and a Sankey diagram of more than 12 categories of flows, MUST give a reason with the count and the limit, in the chat and in a report. A Sankey diagram whose names of the categories leave less than 30 percent of the height for the flows MUST give a reason too. The refusal of a cycle in a Sankey diagram MUST name at most 10 nodes and the count of the others.

#### Scenario: Too many gene sets

- **WHEN** a figure `gsea` names a file with 9 gene sets
- **THEN** the result holds the reason, and nothing is drawn

#### Scenario: Long names in the legend of a Sankey diagram

- **GIVEN** 12 categories of flows with names of 30 characters
- **WHEN** the figure is derived
- **THEN** the result holds the reason, and nothing is drawn
