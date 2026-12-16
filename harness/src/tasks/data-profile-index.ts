/**
 * The rows of a profile in the file index of the project, as a pure projection.
 *
 * The rows are a function of the persisted profile crossed with the scan it was taken
 * against. They have no durable representation of their own and nothing derives from them, so
 * they can be rebuilt at any time from those two things — no model call, no re-profile.
 *
 * Three tiers, because they answer three different queries. A query naming a KIND of data
 * ("variant calls") wants the group: its meaning, its count, its template. A query naming
 * what VARIES ("timepoint") wants the dimension and the evidence behind it. A query naming
 * a particular FILE wants that file — but only the members an agent wrote about
 * individually are worth an entry, because a member entry templated from its group's text
 * is a near-duplicate of the group entry, and thousands of them are recall noise rather
 * than recall.
 *
 * `type: "input"` keeps its existing meaning — one row addressing one file — so a search
 * filtered to it matches whichever era wrote the profile it reads.
 *
 * A file row names the path of its file relative to the root of its owner, and carries no
 * details. A pattern row (group, dimension, kind, entity) names the key of its pattern, carries
 * its facts as details, and embeds the text of the profile as its description.
 */

import type { ProfileDimensionView, ProfileGroupView } from "../app/data-profile-view.js";
import { presentFirst } from "../lib/present.js";
import { slugify } from "../lib/slug.js";
import { dimensionCardinalities, profileDimensions, profileFileRecords, profileGroups } from "../app/data-profile-view.js";
import type {
    DataProfileDimension,
    DataProfileGroup,
    DataProfileGroupSlot,
    DataProfileMemberAnnotation,
    DataProfileObservation,
    DataProfileResult,
} from "../contracts/data-profile.js";
import type { InputScan } from "../input-scan/types.js";
import type { DataProfileFile } from "../state/data-profile.js";
import { fileIndexTier, type FileIndexProfileFacts } from "../workspace/file-index-writes.js";

/** Entity entries built for a legacy profile. Past this the entity tier is a liability, not a search aid. */
export const MAX_ENTITY_ENTRIES = 20_000;

/** Group names named in one legacy entity entry's text. */
const MAX_GROUPS_IN_ENTITY_TEXT = 6;

export type BuildProfileIndexArgs = {
    /** The profile as persisted. Whichever era wrote it, the rows are derived from it alone. */
    readonly result: DataProfileResult;
    /** The scan the profile was taken against — the source of a legacy profile's entity value set. */
    readonly scan?: InputScan;
    /**
     * The root of the owner, which each path of the profile starts with: `""` for an analysis, whose paths are
     * relative to its root, and `/project/{sourceId}` for a source. The entry of a file row is its path below the root.
     */
    readonly root: string;
};

/** The path of a file below the root of its owner, or `undefined` for a path outside the root. */
function entryOf(root: string, path: string): string | undefined {
    if (root === "") return path;
    return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : undefined;
}

/** The profile entry slug: capped at 60 characters, and "unnamed" when the name holds no slug character. */
function slug(value: string): string {
    return slugify(value, { maxLength: 60, fallback: "unnamed" });
}

function slotSummary(slot: DataProfileGroupSlot): Record<string, unknown> {
    return { id: slot.id, location: slot.location, tokenClass: slot.tokenClass, distinctValues: slot.distinctValues };
}

function groupRow(group: DataProfileGroup): FileIndexProfileFacts {
    const category = group.categoryLabel ?? group.category;
    const facts = [`${group.count} members`, `${group.fileCount} files`, group.displayPattern].join(", ");
    return {
        type: "input-group",
        entry: `group/${group.id}`,
        description: `${group.name} — one member is ${group.memberRepresents}. ${group.description} ${category} held as ${group.role}. (${facts})`,
        details: {
            group: group.id,
            name: group.name,
            role: group.role,
            category: group.category,
            categoryLabel: group.categoryLabel ? group.categoryLabel : undefined,
            pathPattern: group.displayPattern,
            count: group.count,
            fileCount: group.fileCount,
            slots: group.slots && group.slots.length > 0 ? group.slots.map(slotSummary) : undefined,
            unclassified: group.unclassified ? true : undefined,
        },
    };
}

/** One observation as a searchable clause — where the dimension was seen, and what was seen there. */
function observationSummary(observation: DataProfileObservation): string {
    if (observation.kind === "slot") {
        const values = observation.sampleValues.length > 0 ? `, e.g. ${observation.sampleValues.join(", ")}` : "";
        return `slot ${observation.slotId} (${observation.tokenClass}, ${observation.cardinality} values${values})`;
    }
    if (observation.kind === "column") {
        const distinct = observation.distinctValues !== undefined ? `, ${observation.distinctValues} values` : "";
        return `column ${observation.column} of ${observation.path}${distinct}`;
    }
    return `document ${observation.path} (${observation.citation})`;
}

function dimensionRow(dimension: DataProfileDimension): FileIndexProfileFacts {
    const category = dimension.categoryLabel ?? dimension.category;
    const description = dimension.description ? ` ${dimension.description}` : "";
    const observations = dimension.observations.map(observationSummary).join("; ");
    return {
        type: "input-dimension",
        entry: `dimension/${slug(dimension.label)}`,
        description: `${dimension.label} — ${category}, a ${dimension.scope} dimension of this dataset.${description} Observed as: ${observations}.`,
        details: {
            dimension: dimension.label,
            category: dimension.category,
            categoryLabel: dimension.categoryLabel ? dimension.categoryLabel : undefined,
            scope: dimension.scope,
            cardinalities: dimensionCardinalities(dimension),
            groups: [...new Set(dimension.observations.flatMap((observation) => (observation.kind === "slot" ? observation.groupIds : [])))],
        },
    };
}

/**
 * One annotated member: a file row, so a search hit resolves to a file that exists rather than to a synthetic key.
 * A member outside the root of the owner gives no row.
 */
function memberRow(root: string, group: DataProfileGroup, annotation: DataProfileMemberAnnotation): FileIndexProfileFacts | undefined {
    const entry = entryOf(root, annotation.path);
    if (entry === undefined) return undefined;
    const format = group.formats.length === 1 ? presentFirst(group.formats, "the single format").format : undefined;
    return {
        type: "input",
        entry,
        description: `${annotation.note} In ${group.name}, where one member is ${group.memberRepresents}.`,
        format,
        tier: fileIndexTier(entry),
    };
}

/**
 * The entity value set of a legacy profile: the largest distinct-value set any single
 * variable position carries.
 *
 * Entities are what a dataset is ABOUT, and the position that varies most widely across
 * one shape is what identifies them. Taking the widest position rather than the cross
 * product is deliberate: the cross product is the file set.
 */
function entityValues(scan: InputScan | undefined): { values: string[]; distinct: number } {
    if (!scan) return { values: [], distinct: 0 };
    let best: readonly string[] = [];
    for (const shape of scan.manifest.shapes) {
        const positions = scan.positionValues.get(shape.id);
        if (!positions) continue;
        for (const position of shape.variablePositions) {
            const values = positions[position.index];
            if (values && values.length > best.length) best = values;
        }
    }
    return { values: [...best].sort((a, b) => a.localeCompare(b, "en")), distinct: best.length };
}

/**
 * The dimension label for a legacy entity set. The agent labels dimensions; the scan
 * counts values, so the dimension whose cardinality matches the observed set is the one
 * the agent was naming.
 */
function entityDimensionLabel(dimensions: readonly ProfileDimensionView[], distinct: number): string {
    if (dimensions.length === 0) return "entity";
    const exact = dimensions.find((dimension) => dimension.cardinalities.includes(distinct));
    if (exact) return exact.label;
    const widest = [...dimensions].sort((a, b) => Math.max(0, ...b.cardinalities) - Math.max(0, ...a.cardinalities))[0];
    return widest?.label ?? "entity";
}

function kindRow(group: ProfileGroupView): FileIndexProfileFacts {
    const facts = [`${group.count} files`, group.format, group.pattern].flatMap((fact) => (fact ? [fact] : [])).join(", ");
    return {
        type: "input-kind",
        entry: `kind/${slug(group.name)}`,
        description: `${group.name} — ${group.description} One member is ${group.memberRepresents}. (${facts})`,
        format: group.format ? group.format : undefined,
        details: { kind: group.name, pathPattern: group.pattern, count: group.count },
    };
}

/** The key of an entity: its value percent-encoded, dots too, because the index refuses an entry with a `.` or `..` segment. */
function entityKey(value: string): string {
    return `entity/${encodeURIComponent(value).replaceAll(".", "%2E")}`;
}

function entityRow(label: string, value: string, groups: readonly ProfileGroupView[]): FileIndexProfileFacts {
    const named = groups.slice(0, MAX_GROUPS_IN_ENTITY_TEXT);
    const carried = named.map((group) => `${group.name} (${group.memberRepresents})`).join("; ");
    return {
        type: "input",
        entry: entityKey(value),
        description: `${label} ${value} — input data for this ${label}: ${carried}.`,
        details: { entity: value, axis: label, kinds: named.map((group) => group.name) },
    };
}

/** A file row, for a legacy profile that resolved to no structure at all. */
function fileRow(root: string, file: DataProfileFile): FileIndexProfileFacts | undefined {
    const entry = entryOf(root, file.path);
    if (entry === undefined) return undefined;
    return {
        type: "input",
        entry,
        description: file.description,
        dataType: file.dataType ? file.dataType : undefined,
        format: file.format ? file.format : undefined,
        tier: fileIndexTier(entry),
    };
}

/**
 * A snapshot of the kinds era, indexed as that era indexed it: one row per kind and one
 * per entity value. Its groups were never resolved to a membership, so there is no
 * annotated-member tier to write.
 */
function legacyRows(result: DataProfileResult, scan: InputScan | undefined, root: string): FileIndexProfileFacts[] {
    const groups = profileGroups(result);
    if (groups.length === 0) return profileFileRecords(result).flatMap((file) => fileRow(root, file) ?? []);

    const rows = groups.map(kindRow);
    const { values, distinct } = entityValues(scan);
    if (values.length > 1 && values.length <= MAX_ENTITY_ENTRIES) {
        const label = entityDimensionLabel(profileDimensions(result), distinct);
        for (const value of values) rows.push(entityRow(label, value, groups));
    }
    return rows;
}

/**
 * Build every row of a completed profile, with no embedding. Deterministic and model-free:
 * each row's text is templated from what the agent already wrote and what resolution already
 * computed, so indexing costs no LLM tokens whatever the dataset's size.
 */
export function buildProfileIndexRows(args: BuildProfileIndexArgs): FileIndexProfileFacts[] {
    const { result, scan, root } = args;
    // Presence, not truthiness: a tree the scan kept nothing of resolves to `groups: []`,
    // and that is a groups-era record with no groups, not a record from before groups.
    if (result.groups === undefined) return legacyRows(result, scan, root);

    const rows = result.groups.map(groupRow);
    for (const dimension of result.dimensions ?? []) rows.push(dimensionRow(dimension));
    for (const group of result.groups) {
        for (const annotation of group.memberAnnotations ?? []) {
            const row = memberRow(root, group, annotation);
            if (row !== undefined) rows.push(row);
        }
    }
    return rows;
}
