# Spec Delta

## MODIFIED Requirements

### Requirement: Each figure of a field names its columns

Each of these types of `draw_chart` MUST take the columns of its row, and no other column:

| Type | Necessary | Optional |
| --- | --- | --- |
| `volcano` | `x` the effect, `y` the p value | `label`, `thresholds`, and `group` or `color` |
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

## ADDED Requirements

### Requirement: A volcano plot takes its colors from a column

A volcano plot of a view MUST color its points by the values of `group`, or by the numbers of `color`. With neither, its colors MUST show the change. The two together MUST be refused. The cut-off lines and the named genes MUST be the same for each color. A gene with a p value of 0 MUST have the color that its row gives.

#### Scenario: Colors by a category

- **GIVEN** a table of genes with a column `process`
- **WHEN** a view gives a volcano plot the group `process`
- **THEN** each process has one color, and the names and the lines are the ones of the plot with no group

#### Scenario: Colors by a number

- **GIVEN** a gene with a p value of 0 and the largest mean of the table
- **WHEN** a view gives a volcano plot the color `mean`
- **THEN** the scale ends at this mean, and the triangle of the gene has its color

#### Scenario: A hidden category

- **WHEN** a view hides one value of the group column
- **THEN** no point and no triangle of this value draws, and the other values keep their colors

#### Scenario: A column with a value for each gene

- **WHEN** the group column of a volcano plot has more than 500 values
- **THEN** the result is a reason with the count and the limit, and nothing is drawn

### Requirement: A volcano plot shows the genes with no group

A gene with no value in the group column, and a gene with no number in the color column, MUST draw in gray under the others and MUST keep its name. A value `ns`, `n.s.`, or `not significant` of the group column, in any case, MUST draw in the same gray, as on a scatter plot. The facts MUST give the count of each value of the group column in the shown rows.

#### Scenario: A gene with no group and a gene with no number

- **GIVEN** a gene with an empty cell in the column `process` and in the column `mean`
- **WHEN** a volcano plot colors by `process`, and then by `mean`
- **THEN** the gene draws in gray in each of them

### Requirement: A color column holds numbers

A chart whose color column has no number in the rows that give a point MUST give a reason that names the column, in the chat and in a report.

#### Scenario: A color column of texts

- **WHEN** a scatter plot or a volcano plot takes its color from a column of texts
- **THEN** the result is a reason that names the column, and nothing is drawn

### Requirement: The cut-off of the effect can be 0

The cut-off of the effect of a volcano plot of a view MUST be 0 or more. At 0, the plot MUST draw one line at 0, and each significant gene with an effect that is not 0 MUST be up or down.

#### Scenario: No cut-off of the effect

- **WHEN** a view sets the cut-off of the effect to 0
- **THEN** a significant gene with the effect 0.1 is up, the plot has one line at 0, and a cut-off under 0 is refused
