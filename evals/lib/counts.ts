/** The count matrices of the fixtures, over the genes of `genes.ts`. */

import { GENE_COUNT, geneOf, RESPONDING, UP, type Species } from "./genes.js";
import { seededRandom } from "./random.js";

/** The spread between biological replicates, about 20 % of the mean. With none, DESeq2 fits no dispersion and its shrinkage gives wrong values. */
const DISPERSION = 0.04;

/** A sample: its depth relative to the others, and the factor on the mean of each gene. */
export type CountedSample = { readonly name: string; readonly depth: number; readonly factorOf?: (gene: number) => number };

/** The response of the genes to a treatment: the first {@link UP} genes go up, and the next ones up to {@link RESPONDING} go down. */
export const treated = (gene: number): number => (gene < UP ? 4 : gene < RESPONDING ? 0.25 : 1);

export function countMatrix(samples: readonly CountedSample[], species: Species = "human"): string {
    const random = seededRandom(7);
    const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    const count = (mean: number): number => Math.max(0, Math.round(mean + normal() * Math.sqrt(mean + DISPERSION * mean * mean)));
    return [
        ["gene_id", "symbol", ...samples.map(({ name }) => name)].join("\t"),
        ...Array.from({ length: GENE_COUNT }, (_, i) => {
            const base = 50 + ((i * 37) % 900);
            const { id, symbol } = geneOf(i, species);
            return [id, symbol, ...samples.map(({ depth, factorOf }) => count(depth * base * (factorOf?.(i) ?? 1)))].join("\t");
        }),
    ].join("\n");
}
