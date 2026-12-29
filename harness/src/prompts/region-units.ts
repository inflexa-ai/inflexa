import type { RegionPlace } from "../contracts/file-regions.js";

const MORE_OUTLINES = "`moreOutlines` are the other outlines of the same shape: a point in one of them is in it, and one in two of them counts one time.";

/** What the numbers of a region are, for an agent that takes them into a script. */
export const REGION_UNITS: Readonly<Record<RegionPlace["kind"], string>> = {
    image: `The corners are x and y in pixels of the full image. ${MORE_OUTLINES}`,
    volume:
        "The corners are x, y, and z in mm of the patient in RAS: x to the right, y to the front, z to the head. DICOM has LPS, thus x and y change their sign there. " +
        "All corners are on one slice, which can be at an angle to the patient. `through` is a point on the last slice of the region, and with none the region is one slice. " +
        "The app has no control for the last slice, thus never tell the person to set it there. When a question needs more slices, take the last one from their words, or ask them which slice it is, and give a point on it as `through` yourself.",
    table:
        "The rule picks rows of the table by their values, and never by their place in the file. `box` is a range of each of two columns, with its ends. " +
        "`lasso` is an outline: its corners are values of the two columns, and with `log` its lines are straight on the logarithm of the values. `values` names the rows. " +
        "`group` keeps only the rows of one group.",
    cells: `The corners are x and y in the coordinates of the map. ${MORE_OUTLINES}`,
    cell_groups:
        "The region is each cell whose value in `column` is one of `values`, for example each cell of two clusters. It has no corners, and it is the same on each map.",
};
