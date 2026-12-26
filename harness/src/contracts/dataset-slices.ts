/** Which files of one folder are the slices of a series, by their names. */

export function isDcm(name: string): boolean {
    return name.toLowerCase().endsWith(".dcm");
}

/** The index of a disc, and the text beside a series. Only the sampled files of a series are read, thus the name keeps these two out. */
const NO_SLICES: ReadonlySet<string> = new Set(["dicomdir", "readme"]);

export function isSliceName(name: string): boolean {
    const lower = name.toLowerCase();
    return isDcm(name) || lower.endsWith(".ima") || (name !== "" && !name.includes(".") && !NO_SLICES.has(lower));
}

/** The slices among the files of one folder. Two `.dcm` files show how the folder names its slices, thus no other name is one. */
export function slicesOf<F extends { readonly path: string }>(files: readonly F[]): F[] {
    const named = files.filter((file) => isDcm(file.path));
    return named.length > 1 ? named : files.filter((file) => isSliceName(file.path.slice(file.path.lastIndexOf("/") + 1)));
}
