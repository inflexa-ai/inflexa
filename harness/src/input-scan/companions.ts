/**
 * Companion attachment — an index, a checksum, or a dictionary is not data.
 *
 * A companion carries no meaning apart from the file it serves, so it is not a member
 * and it is not a set: it attaches, and the member becomes the logical unit of a data
 * file plus its helpers. That is what turns "N variant files, M of them indexed" from
 * a claim into an arithmetic fact, and it keeps a directory of indexes from mining
 * into a second set that mirrors the first.
 */

import type { CompanionFile, MemberFile, SetCompleteness, SetMember } from "./set-types.js";
import type { ScannedFile } from "./types.js";
import { basenameOf } from "./tokens.js";
import { EXPECTED_COMPANION_SHARE, MAX_INCOMPLETE_SAMPLE } from "./tuning.js";

/**
 * Suffixes that name an index of a data file. The list is a floor; growth is additive. An `.imzML` file is the metadata
 * and the `.ibd` file holds its spectra, thus neither one reads alone.
 */
const INDEX_SUFFIXES: readonly string[] = [".bai", ".crai", ".tbi", ".csi", ".idx", ".fai", ".gzi", ".dict", ".ibd"];

/** Suffixes that name a helper file. */
const COMPANION_SUFFIXES: readonly string[] = [...INDEX_SUFFIXES, ".md5", ".sha1", ".sha256"];

/**
 * Companions whose data file conventionally replaces the extension rather than
 * extending it: `sample.bai` serves `sample.bam`, where `sample.bam.bai` serves the
 * same file by extension.
 */
const REPLACED_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
    ".bai": ["bam"],
    ".crai": ["cram"],
    ".fai": ["fa", "fasta", "fna"],
    ".ibd": ["imzML"],
};

function companionSuffixOf(path: string, known: readonly string[]): string | undefined {
    const name = basenameOf(path).toLowerCase();
    for (const suffix of known) {
        // A file that is nothing but the suffix is a name, not a companion.
        if (name.length > suffix.length && name.endsWith(suffix)) return suffix;
    }
    return undefined;
}

/** The paths that the data file of a helper can have. */
function dataPathsOf(path: string, suffix: string): string[] {
    const stripped = path.slice(0, path.length - suffix.length);
    // Genetics uses `.ibd` for segments of identity by descent, thus `hap.vcf.ibd` is no part of `hap.vcf`.
    const extensions = (REPLACED_EXTENSIONS[suffix] ?? []).flatMap((extension) => [extension, extension.toLowerCase(), extension.toUpperCase()]);
    return [...(suffix === ".ibd" ? [] : [stripped]), ...[...new Set(extensions)].map((extension) => `${stripped}.${extension}`)];
}

/** The paths that the data file of an index can have, and none for a path that names no index. */
export function indexedPathsOf(path: string): string[] {
    const suffix = companionSuffixOf(path, INDEX_SUFFIXES);
    return suffix === undefined ? [] : dataPathsOf(path, suffix);
}

type Attachment = { readonly suffix: string; /** The path of the data file. */ readonly root: string };

/** The data file of each helper whose suffix is in `known` and whose data file is present, by the path of the helper. */
function attachmentsOf(files: readonly { readonly path: string }[], known: readonly string[]): Map<string, Attachment> {
    const present = new Set(files.map((file) => file.path));
    const suffixes = new Map<string, string>();
    const targets = new Map<string, string>();
    for (const file of files) {
        const suffix = companionSuffixOf(file.path, known);
        if (!suffix) continue;
        const target = dataPathsOf(file.path, suffix).find((candidate) => present.has(candidate));
        if (target === undefined) continue;
        suffixes.set(file.path, suffix);
        targets.set(file.path, target);
    }

    // `data.csv.md5` may itself be indexed; follow the chain to the file that is data.
    const attachments = new Map<string, Attachment>();
    for (const [path, suffix] of suffixes) {
        let current = path;
        for (let hops = 0; hops < targets.size + 1; hops++) {
            const next = targets.get(current);
            if (next === undefined) break;
            current = next;
        }
        if (current !== path) attachments.set(path, { suffix, root: current });
    }
    return attachments;
}

/** The index files of each data file that has one, by the path of the data file. A checksum is no index. */
export function indexFilesOf<F extends { readonly path: string }>(files: readonly F[]): Map<string, F[]> {
    const attachments = attachmentsOf(files, INDEX_SUFFIXES);
    const indexes = new Map<string, F[]>();
    for (const file of files) {
        const root = attachments.get(file.path)?.root;
        if (root === undefined) continue;
        const held = indexes.get(root);
        if (held === undefined) indexes.set(root, [file]);
        else held.push(file);
    }
    return indexes;
}

/**
 * Fold companion files into the data files they serve.
 *
 * A companion whose data file is absent stays a member of its own: the attachment is
 * evidence, and without the data file there is nothing to attach to.
 */
export function attachCompanions(files: readonly ScannedFile[]): MemberFile[] {
    const attachments = attachmentsOf(files, COMPANION_SUFFIXES);

    const attached = new Map<string, CompanionFile[]>();
    for (const file of files) {
        const attachment = attachments.get(file.path);
        if (attachment === undefined) continue;
        const { root, suffix } = attachment;
        const bucket = attached.get(root);
        const companion: CompanionFile = { path: file.path, suffix, size: file.size };
        if (bucket) bucket.push(companion);
        else attached.set(root, [companion]);
    }

    const members: MemberFile[] = [];
    for (const file of files) {
        if (attachments.has(file.path)) continue;
        const companions = (attached.get(file.path) ?? []).sort((a, b) => a.path.localeCompare(b.path, "en"));
        members.push({
            path: file.path,
            dataset: file.dataset,
            name: basenameOf(file.path),
            size: file.size,
            format: file.format,
            wrapper: file.wrapper,
            companions,
        });
    }
    return members;
}

/** The files on the disk that the members stand for: their companions, and each file of a dataset. */
export function fileCountOf(members: readonly MemberFile[]): number {
    return members.reduce((total, { dataset, companions }) => total + (dataset?.members ?? 1) + companions.length, 0);
}

/**
 * Per-member companion coverage.
 *
 * A suffix most of the set carries is expected, and a member without it is incomplete
 * — named individually, because averaging the difference away hides the one member a
 * downstream step will fail on. A suffix only some members carry is variation, and
 * expects nothing.
 */
export function assessCompleteness(members: readonly MemberFile[]): { members: SetMember[]; completeness: SetCompleteness } {
    const counts = new Map<string, number>();
    for (const member of members) {
        for (const suffix of new Set(member.companions.map((companion) => companion.suffix))) {
            counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
        }
    }

    const expectedCompanions = [...counts.entries()]
        .filter(([, count]) => count > members.length * EXPECTED_COMPANION_SHARE)
        .map(([suffix]) => suffix)
        .sort((a, b) => a.localeCompare(b, "en"));

    const assessed: SetMember[] = members.map((member) => {
        const carried = new Set(member.companions.map((companion) => companion.suffix));
        return { ...member, missingCompanions: expectedCompanions.filter((suffix) => !carried.has(suffix)) };
    });

    const incomplete = assessed.filter((member) => member.missingCompanions.length > 0);
    return {
        members: assessed,
        completeness: {
            expectedCompanions,
            completeMembers: assessed.length - incomplete.length,
            incompleteMembers: incomplete.length,
            incompleteSample: incomplete.slice(0, MAX_INCOMPLETE_SAMPLE).map((member) => ({ path: member.path, missingCompanions: member.missingCompanions })),
        },
    };
}
