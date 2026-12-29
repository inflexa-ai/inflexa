## MODIFIED Requirements

### Requirement: The oncoprint figure
An `oncoprint` chart MUST draw the alteration matrix of cBioPortal, ComplexHeatmap, and maftools. The figure reads the `x` channel for the sample and the `y` channel for the gene. It also reads the `value` channel for the alteration class, and the optional `tracks` channel.

- Each cell of one gene and one sample draws a gray ground through the `cell-glyph` renderer. An altered cell adds one glyph in the color of its class. The glyph has the width of the ground and a part of its height.
- Each common class of the MAF standard takes a fixed color. Seven classes take the Okabe-Ito colors, and `Multi_Hit` takes black. A class that the fixed map does not hold takes the next color of the wide palette that the map does not use.
- A bar over the matrix draws the alteration count of each sample, stacked by class. The bar shares the sample axis of the matrix.
- A bar at the right of the matrix draws the altered share of each gene, with its percent text at the end of the bar. The bar shares the gene axis of the matrix.
- The first gene sits at the top. The genes and the samples obey the `orderBy` of their channels, and otherwise the first appearance in the rows.
- The sample names hide, and the axis title states the sample count, for example `sample (n = 193)`.
- A row with an empty class names a sample with no alteration. That sample draws the ground alone, and it counts in the share of each gene.
- Each column of `tracks` draws one strip of cells under the matrix. Each cell takes the color of the value of its sample. The legend names each class, then each track value.
- Each gene name and each percent text prints on the page and in the double-column export. The default body holds a gene row of 16 px for a few genes alone. A figure of more genes states a taller chart body, and the grids keep their parts of it. The band under the matrix holds the legend lines of the single column.
- On a single journal column, a gene name that covers its neighbor hides, and the percent text of its row hides with it.

A matrix has one cell for each gene and each sample. When the cells pass the slot bound of the design source, the figure MUST keep the genes with the most altered samples that fit, in their order. The title of the sample axis MUST then say how many genes show, for example `sample (n = 193), the 518 most altered of 1611 genes`. The bars over the matrix keep the count of each gene of the table.

The figure computes these summaries from the rows of the bound table:

- The alteration count of a sample: the count of its rows with a class, for each class.
- The altered share of a gene: the count of samples with a class in that gene, divided by the count of all samples of the table.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x`, `y`, or `value` channel
- a transform on a channel, or an order on the `value` channel
- two rows with a class for one gene and one sample. One cell draws one class, and the MAF standard states `Multi_Hit` for such a cell.
- a track column that holds two values for one sample
- more samples than the slot bound of the design source, and the problem names the count

#### Scenario: Each cell draws a glyph for its class
- **WHEN** the caller derives an `oncoprint` over three genes and four samples
- **THEN** the option holds one custom series that names the `cell-glyph` renderer, with twelve cells
- **AND** a cell with the class `Missense_Mutation` carries the place of its fixed color, and a cell with no class carries no glyph

#### Scenario: An unknown class takes a palette color
- **WHEN** a row holds the class `Silent`
- **THEN** the class takes a color of the wide palette that no common class uses

#### Scenario: The count bar stacks the classes of each sample
- **WHEN** a sample holds three altered genes, and a second sample holds none
- **THEN** the bar over the matrix stacks three alterations for the first sample and none for the second

#### Scenario: The share bar prints the percent over every sample
- **WHEN** two of four samples hold an alteration of `FLT3`, and one of the four samples holds no alteration
- **THEN** the bar of `FLT3` measures 0.5, and its text reads `50%`

#### Scenario: The orders sort the matrix
- **WHEN** the `y` channel carries `orderBy` on the gene rank, and the `x` channel carries `orderBy` on the sample rank
- **THEN** the genes read from the top down in rank order, and the samples read in rank order

#### Scenario: The sample names hide
- **WHEN** the caller derives an `oncoprint` over 193 samples
- **THEN** the sample axis shows no names, and its title reads `sample (n = 193)`

#### Scenario: A track draws a strip under the matrix
- **WHEN** the block names one track column that holds one value for each sample
- **THEN** a strip of cells in the value colors draws under the matrix, and the sample title moves under the strip
- **AND** the legend names each value

#### Scenario: Twenty genes take a taller body
- **WHEN** the caller derives an `oncoprint` of 20 genes
- **THEN** the render states a chart body taller than 400 px, and each gene row takes 16 px of it at least

#### Scenario: A whole MAF
- **WHEN** the table names 1,611 genes and 193 samples
- **THEN** the matrix draws the 518 genes with the most altered samples, and the title of the sample axis says so

#### Scenario: A matrix past the slot bound refuses
- **WHEN** the table names one gene and 100,001 samples
- **THEN** the render returns a `RenderProblem` that states 100001 samples

#### Scenario: Two classes in one cell refuse
- **WHEN** two rows name the gene `FLT3` and one sample with two classes
- **THEN** the render returns a `RenderProblem` that names the gene, the sample, and `Multi_Hit`
