/**
 * The genes of the fixtures: 2000 real human genes with their mouse and rat orthologs. An agent looks an id up in the
 * annotation, and it does not trust a table with invented names. The ids are from Ensembl, and the membership is from the
 * MSigDB hallmark collection 2024.1 (CC BY 4.0).
 *
 * The first {@link UP} genes are targets of interferon and TNF, and the next ones up to {@link RESPONDING} are genes of the
 * cell cycle. Thus a fixture that raises the first and lowers the second has a biology that holds.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const UP = 280;
export const RESPONDING = 412;

/** The naming of the genes: Ensembl ids and HGNC symbols for human, and the rodent forms for mouse and rat. */
export type Species = "human" | "mouse" | "rat";

type Hallmark = "interferon-alpha" | "interferon-gamma" | "tnfa";
const HALLMARK_CODES: Readonly<Record<Hallmark, string>> = { "interferon-alpha": "A", "interferon-gamma": "G", tnfa: "T" };

type Gene = Readonly<Record<Species, { readonly id: string; readonly symbol: string }>> & { readonly hallmarks: string };

const GENES: readonly Gene[] = readFileSync(join(import.meta.dir, "genes.tsv"), "utf8")
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((line) => {
        const [symbol = "", id = "", mouseId = "", mouse = "", ratId = "", rat = "", hallmarks = ""] = line.split("\t");
        return { human: { id, symbol }, mouse: { id: mouseId, symbol: mouse }, rat: { id: ratId, symbol: rat }, hallmarks };
    });

export const GENE_COUNT = GENES.length;

export function geneOf(i: number, species: Species = "human"): { readonly id: string; readonly symbol: string } {
    const gene = GENES[i];
    if (gene === undefined) throw new Error(`the fixtures hold ${GENE_COUNT} genes, and no gene ${i}`);
    return gene[species];
}

/** The symbols of the genes that a hallmark set holds. */
export function hallmarkGenes(hallmark: Hallmark, species: Species = "human"): string[] {
    return GENES.filter((gene) => gene.hallmarks.includes(HALLMARK_CODES[hallmark])).map((gene) => gene[species].symbol);
}
