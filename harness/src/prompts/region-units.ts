import type { RegionPlace } from "../contracts/file-regions.js";

/** What the numbers of a region are, for an agent that takes them into a script. */
export const REGION_UNITS: Readonly<Record<RegionPlace["kind"], string>> = {
    image: "The corners are x and y in pixels of the full image.",
    volume:
        "The corners are x, y, and z in mm of the patient in RAS: x to the right, y to the front, z to the head. DICOM has LPS, thus x and y change their sign there. " +
        "All corners are on one slice, which can be at an angle to the patient. `through` is a point on the last slice of the region, and with none the region is one slice.",
    cells: "The corners are x and y in the coordinates of the map.",
};
