## ADDED Requirements

### Requirement: The print form
The style sheet MUST hold a print block that hides each texture and the navigation, turns the footer light, repeats the header row of a table, and keeps a chart and a figure with its caption on one page. The style sheet MUST hold no animation, because the file is static.

#### Scenario: The print block is present
- **WHEN** the caller renders any valid document
- **THEN** the style sheet holds a `@media print` block that hides the textures and the navigation

## MODIFIED Requirements

### Requirement: The chart theme is a publication figure
The chart theme MUST render each chart as a journal figure on the page and in the export. The left axis line and the bottom axis line are strong and dark. There is no top axis line, no right axis line, and no grid line. The legend carries no frame. The chart text renders in the journal sans stack (Helvetica, Arial, then a generic sans-serif), in a near-black color. The palette is colorblind-safe, and no two hues differ by a red-green difference alone. The first hue is the focus color. The muted color serves the null category and each category outside a focus.

Each bar item MUST carry a value label when the chart holds twelve items or fewer, as the `report-render` rule states. A bar that carries an interval carries no value label, because the whisker stands where the label would stand. The label text is the shown form of the number helper, as a static per-item string. Thus the label reads as the card beside it reads, and the plotted value stays the cell.

The theme MUST take no code, no text, no palette value, and no image from figures4papers. It follows the principles alone.

#### Scenario: The axes read as a figure
- **WHEN** the caller renders any chart block
- **THEN** the theme shows the left and the bottom axis lines, hides the split lines, and frames no legend

#### Scenario: The palette is colorblind-safe
- **WHEN** a reviewer reads the theme palette
- **THEN** each hue comes from a colorblind-safe set, and no two hues differ by a red-green difference alone

#### Scenario: A small bar chart labels its values
- **WHEN** the caller derives a bar over six categories
- **THEN** each item carries a static label with the shown form of its value

#### Scenario: A busy bar chart carries no labels
- **WHEN** the caller derives a bar over thirty categories
- **THEN** no item carries a value label

## REMOVED Requirements

### Requirement: The lineage popover is a component of the design system
**Reason**: The file holds no script.
**Migration**: None.

### Requirement: The print form and the reduced motion
**Reason**: A part of it no longer holds. The requirement "The print form" takes its place.
**Migration**: Refer to the new requirement.
