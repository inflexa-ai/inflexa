## MODIFIED Requirements

### Requirement: The file stands alone
The HTML file MUST hold everything that it shows. The style rules, the fonts, the figures, the chart pictures, and the scripts MUST be inside the file. It MUST reference no asset path and no CDN host. A navigation link to a paper and to the Inflexa site is the one permitted remote reference.

#### Scenario: The page loads no resource
- **WHEN** the caller renders any valid view
- **THEN** each `src` and each `url()` of the file is a data URL

#### Scenario: The file opens with no network
- **WHEN** a browser opens the file offline
- **THEN** no request leaves the file, and each chart near the window is live

## ADDED Requirements

### Requirement: The zoom of a chart in the file
A chart of a dense cartesian type MUST carry a zoom control, an undo control, and a restore control at the top right of its body: `scatter`, `embedding`, `volcano`, `ma`, `manhattan`, `qq`, and `locuszoom`. Each other chart MUST carry no control. A chart narrower than 640 px MUST show no control, because the legend of a figure can reach that place. The controls MUST lie in the free band of the chart body, and the still picture MUST hold no control.

A track under the plot, for example the genes of a `locuszoom`, MUST follow the x range of the plot through the zoom, the undo, and the restore.

#### Scenario: The genes follow the plot
- **WHEN** a reader zooms a `locuszoom` to 1.4 to 1.6 Mb
- **THEN** the gene track shows 1.4 to 1.6 Mb, and a gene from 1.1 to 1.5 Mb shows its part from 1.4 Mb
- **AND** the undo gives the two their full range

#### Scenario: A bar gets no zoom
- **WHEN** a reader opens a file with a bar chart
- **THEN** the chart shows no control

### Requirement: The labels of a zoomed chart
While the zoom narrows a value axis, the axis MUST NOT print the ends of the box as labels. At the full range, each label setting goes back to the option. While the x range of a `manhattan` chart is zoomed, the axis MUST print each position as `chrN: P Mb`, and the chromosome names hide.

#### Scenario: A zoomed Manhattan plot names the positions
- **WHEN** a reader zooms the x axis of a `manhattan` chart
- **THEN** the axis prints each position as the chromosome and the position on it, and the chromosome names hide

#### Scenario: The restore
- **WHEN** a reader zooms and then pushes the restore control
- **THEN** the chart shows its full range and its first labels
