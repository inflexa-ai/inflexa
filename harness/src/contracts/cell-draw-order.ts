/**
 * The order in which a map draws its cells. The app and the picture of the agent both take it, thus a person and the
 * agent see the same map.
 *
 * Browser-safe: imports nothing.
 */

/** The slices of a map, from 0 at the bottom to the last one at the top. */
export const DRAW_SLICES = 16;

// Each one is `floor(0.6 ** k * 2 ** 32)`, for k from 1. A logarithm can differ in its last bit between two engines, thus the numbers stand here.
const THRESHOLDS = [
    2_576_980_377, 1_546_188_226, 927_712_935, 556_627_761, 333_976_656, 200_385_994, 120_231_596, 72_138_957, 43_283_374, 25_970_024, 15_582_014, 9_349_208,
    5_609_525, 3_365_715, 2_019_429,
] as const;

/**
 * The draw slice of a cell. `index` is the place of the cell in its file, thus a color or a filter changes no slice.
 *
 * A slice holds 0.6 times the cells of the one below. Thus the top slice at a pixel holds one or two cells there, also in
 * a dense place, and no group of cells covers the others. In the slice `s`, the group at the place `g` of `G` groups
 * draws at the place `(g + s) % G`. The groups are all groups of the file, in the order in which the reader of the file
 * gives them: the categories of the column, or the first appearance in a column with no categories. Thus a filter changes no
 * turn.
 */
export function drawSliceOf(index: number): number {
    let hash = (index + 1) | 0;
    hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
    hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
    hash = (hash ^ (hash >>> 16)) >>> 0;
    const above = THRESHOLDS.findIndex((threshold) => hash >= threshold);
    return above === -1 ? THRESHOLDS.length : above;
}
