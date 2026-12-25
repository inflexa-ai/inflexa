# Design

## Decisions

**Only a crowded box draws over its points.** A box with at most 200 samples in each category stays the box of a report. A report never draws more samples than that, thus no report changes.

**A crowded box has no fill.** The fill of a box is the ground of the page, and over the points it would cut a hole into the cloud.

**The derivation of a view decides the paint.** The chart runtime draws a large layer as one path, which fills each pixel one time. Single points add up where they lie together, thus they look darker. The app set this by itself, and the picture did not have it. Now one place decides it for both. The alternative is single points in the app, and a million of them stop the page.

**A stored p value of 0 is a bound.** The test could not resolve it, thus the label gives the least positive p value of the table of tests, as a forest plot does. A table of one test with 0 has no such value, and the label is `p ≈ 0`.
