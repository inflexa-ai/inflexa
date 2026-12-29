/** Places of a genome as a person and the open view write them, for example `chr17:7,661,779-7,687,550`. */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { GenomePlace } from "../../workspace/data-reader.js";
import { namesText, quoted, refusal, type Refusal } from "./data-reader-tool.js";

export const locusSchema = z.string().min(1).max(200);

export type Sequence = { readonly name: string; readonly length: number | null };

export function locusText({ sequence, from, to }: GenomePlace): string {
    return `${sequence}:${from.toLocaleString("en-US")}-${to.toLocaleString("en-US")}`;
}

/** The names that one chromosome has in different files. */
function sameNames(name: string): string[] {
    const bare = name.toLowerCase().startsWith("chr") ? name.slice(3) : name;
    const names = ["m", "mt"].includes(bare.toLowerCase()) ? ["M", "MT"] : [bare];
    return [name, ...names, ...names.map((one) => `chr${one}`)];
}

/** The base that a text names, for example `7,661,779`, or `undefined`. */
function baseOf(text: string): number | undefined {
    const base = Number(text.replaceAll(",", ""));
    return Number.isSafeInteger(base) && base > 0 ? base : undefined;
}

/** The name and the bases of a place. A name can have a colon too, as the ones of the HLA genes. */
function partsOf(locus: string): { readonly name: string; readonly from?: number; readonly to?: number } {
    const colon = locus.lastIndexOf(":");
    const [first = "", last = first, ...others] = locus.slice(colon + 1).split("-");
    const [from, to] = [baseOf(first), baseOf(last)];
    return colon < 1 || others.length > 0 || from === undefined || to === undefined ? { name: locus } : { name: locus.slice(0, colon), from, to };
}

/**
 * The place with the name that the file gives to its sequence. A place with no bases is the whole sequence. A file can name none of
 * its sequences, and the name then stays as it is.
 */
export function placeOf(locus: string, sequences: readonly Sequence[]): Result<GenomePlace, Refusal> {
    const heldAs = (name: string): Sequence | undefined =>
        sameNames(name)
            .map((one) => sequences.find((sequence) => sequence.name === one))
            .find((one) => one !== undefined);
    const whole = heldAs(locus);
    const { name, from, to } = whole === undefined ? partsOf(locus) : { name: locus };
    const held = whole ?? heldAs(name);
    if (held === undefined && sequences.length > 0)
        return err(refusal(`the file has no sequence ${quoted(name)}; its sequences are ${namesText(sequences.map((sequence) => sequence.name))}`));
    const length = held?.length ?? null;
    const last = to ?? length;
    if (last === null)
        return err(refusal(`the file does not say how long ${quoted(name)} is; give the place with its bases, as \`chr17:7,661,779-7,687,550\``));
    if (from !== undefined && last < from) return err(refusal(`the place ${quoted(locus)} goes from its first base to its last one`));
    if (length !== null && last > length)
        return err(
            refusal(
                `${quoted(locus)} ends after the end of the sequence, which has ${length.toLocaleString("en-US")} bases; the place can be of another assembly`,
            ),
        );
    return ok({ sequence: held?.name ?? name, from: from ?? 1, to: last });
}

export function placesOf(loci: readonly string[], sequences: readonly Sequence[]): Result<GenomePlace[], Refusal> {
    const places: GenomePlace[] = [];
    for (const locus of loci) {
        const place = placeOf(locus, sequences);
        if (place.isErr()) return err(place.error);
        places.push(place.value);
    }
    return ok(places);
}

/** The assemblies by the length of their chromosome 1. */
const ASSEMBLIES: ReadonlyMap<number, string> = new Map([
    [249_250_621, "GRCh37 (hg19)"],
    [248_956_422, "GRCh38 (hg38)"],
    [248_387_328, "T2T-CHM13"],
    [197_195_432, "NCBI37 (mm9)"],
    [195_471_971, "GRCm38 (mm10)"],
    [195_154_279, "GRCm39 (mm39)"],
]);

/** The assembly of a file, or null when chromosome 1 is not there or has another length. */
export function assemblyOf(sequences: readonly Sequence[]): string | null {
    const length = sequences.find(({ name }) => name === "1" || name === "chr1")?.length ?? null;
    return length === null ? null : (ASSEMBLIES.get(length) ?? null);
}
