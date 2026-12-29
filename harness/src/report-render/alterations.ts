/**
 * The altered samples of the genes of a cohort, as the data reader counts them in a table that is too large for the host
 * (`alterations` in the contract of the reader). Browser-safe.
 */

export type Alterations = {
    /** The rows of the file, and the ones that pass the filters. */
    readonly rows: number;
    readonly matching: number;
    readonly geneCount: number;
    /** The most altered genes first, or the asked ones in their order. */
    readonly genes: readonly { readonly name: string | null; readonly samples: number }[];
    readonly samples: readonly (string | null)[];
    readonly classes: readonly string[];
    /** The gene, the sample, and each class of an altered pair, as places in the lists. */
    readonly cells: readonly (readonly [number, number, number, ...number[]])[];
    /** The sample, the class, and the altered rows of ALL genes. */
    readonly counts: readonly (readonly [number, number, number])[];
    /** For each track, the value of each sample. */
    readonly tracks: readonly (readonly (string | null)[])[];
};
