/**
 * The data profile's durable-frame identity, on the Cortex wire vocabulary.
 *
 * This lives in `contracts/` — not beside the workflow that stamps it — for the same reason every
 * other name here does: it is a value a CONSUMER reads back, and `contracts/` is the one part of the
 * package a consumer can import without inheriting the harness's own dependencies. The workflow
 * module that uses it pulls in DBOS, the sandbox client, and the profiler agent graph; a host that
 * imported the literal from there would pay ~120ms of module loading to obtain a string, on every
 * command that touches its ledger.
 *
 * That is not a packaging detail to be worked around at the call site. A constant whose whole purpose
 * is to be compared against stored data belongs where the data's vocabulary is declared.
 */

import type { FileNote } from "./file-notes.js";

/**
 * The `runId` the harness stamps on every LLM call the data profile makes.
 *
 * A literal, not a minted id: the profile has no run row in any ledger, so this is the only thing
 * identifying its work as the profile's. A consumer needs it to READ BACK what the harness recorded —
 * usage accounting carries one run-id column, so a host reporting consumption "by run" finds profile
 * calls sitting among real runs and can separate them only by comparing against this value.
 *
 * Exported rather than merely documented so that comparison is a compile-time coupling. A host
 * holding its own copy of the string would keep compiling through a rename here, and quietly resume
 * reporting the profile as an unnamed run — a failure with no red test anywhere.
 */
export const DATA_PROFILE_RUN_LITERAL = "data-profile" as const;

// ── The stored profile ─────────────────────────────────────────────────────
//
// The profiler's scratch tree goes at the end of a profile, thus the stored result is the only
// record of it. The type is strict: a field is absent only when it can be absent in each release
// that writes it. A change of the shape clears the stored results in the same release, thus no
// reader meets a result of another shape.

/** Where an agent found the organism, the most direct source first. */
export type DataProfileSubjectSource = "metadata" | "document" | "filename" | "inferred";

export type DataProfileOrganism = {
    scientificName: string;
    /** NCBI Taxonomy ID as a string, e.g. `"9606"`. */
    taxonId: string;
    source: DataProfileSubjectSource;
    confidence: "high" | "medium" | "low";
    notes?: string;
};

/** The distinct values that the host found in one place, with a bounded sample. */
export type DataProfileValues = {
    distinct: number;
    sample: string[];
};

/** A varying position in the path pattern of a group, as the scan saw it. */
export type DataProfileSlot = DataProfileValues & {
    location: "directory" | "name";
    index: number;
    tokenClass: string;
};

/** The index and checksum files that most members of an item carry, and the members that lack one. */
export type DataProfileCompanions = {
    expected: string[];
    completeMembers: number;
    incompleteMembers: number;
    incompleteSample: { path: string; missing: string[] }[];
};

/** What the host read at the start of one file of an item, for example its columns. */
export type DataProfileHeader = {
    path: string;
    fields: Readonly<Record<string, string | number | boolean>>;
};

/** What the host knows about the files of an item. No agent writes a part of it. */
export type DataProfileFacts = {
    /** The path of a file, the folder of a dataset, or the pattern of a group. For display: nothing computes a membership from it. */
    pattern: string;
    /** Data files. A file and its companions count once. */
    members: number;
    /** Files, companions included. */
    files: number;
    bytes: number;
    formats: { format: string; count: number }[];
    slots: DataProfileSlot[];
    companions: DataProfileCompanions | null;
    header: DataProfileHeader | null;
};

/**
 * The members of a group in terms that a later scan can find again: the template of a set, some values of one of its
 * slots, or paths. An id of a set or a slot names another thing in the next scan.
 */
export type DataProfileMembers =
    | { kind: "template"; template: string }
    | { kind: "slot"; template: string; slotIndex: number; values: string[] }
    | { kind: "paths"; paths: string[] };

/** One file or one dataset, by its key and its path. `fileKey` is `null` for a file with no key, and for a folder that no metadata proves. */
export type DataProfileFileTarget = { kind: "file" | "dataset"; path: string; fileKey: string | null };

/** What an item is. `unclassified` is the rest: files that no note covers. */
export type DataProfileTarget =
    | DataProfileFileTarget
    | { kind: "group"; name: string; members: DataProfileMembers[] }
    /** At most a fixed count of paths. A file past it counts as new in the next profile. */
    | { kind: "unclassified"; paths: string[] };

export type DataProfileItem = {
    /** Unique in one profile: the path of a file or a dataset, else a key from the name of the group. */
    id: string;
    target: DataProfileTarget;
    facts: DataProfileFacts;
    /** The words of an agent, or `null` when no agent described the item. */
    note: FileNote | null;
    /** The item that holds this file as a member, or `null`. The files of such an item count there. */
    within: string | null;
};

/** One place where a variation shows. The host computed the values. */
export type DataProfileVariationPlace =
    | {
          kind: "column";
          path: string;
          column: string;
          /** `null` when the host cannot read the column. `wholeFile` is false when the values cover only the start of the file. */
          values: (DataProfileValues & { wholeFile: boolean }) | null;
      }
    | { kind: "name"; template: string; slotIndex: number; items: string[]; values: DataProfileValues };

/** Something that varies across the data, with each place where it shows. */
export type DataProfileVariation = {
    name: string;
    seenIn: DataProfileVariationPlace[];
};

/** What an agent wrote about the data as a whole. */
export type DataProfileOverview = {
    summary: string;
    /** `null`: the agent looked, and nothing in the data names the organism. */
    organism: DataProfileOrganism | null;
    varies: DataProfileVariation[];
};

/** Files the scan removed before structure was observed, with why. */
export type DataProfileQuarantine = {
    count: number;
    totalBytes: number;
    reasons: { reason: string; count: number }[];
    sample: string[];
};

/** The accounting of the files. `keptFiles` is the sum of the files of each item with `within: null`. */
export type DataProfilePartition = {
    scannedFiles: number;
    keptFiles: number;
    unclassifiedFiles: number;
    quarantine: DataProfileQuarantine;
    /** Files that two groups of the last submission held. Neither group kept them. */
    contested: { files: number; sample: string[] };
    /** True when the walk stopped at its limit of files, thus each count covers a part of the tree. */
    scanTruncated: boolean;
};

/**
 * The record of which files a profile covered and of the bytes behind them.
 *
 * `digest` is a stable hash over the staged inputs' identities, sizes, and mtimes in a
 * canonical order, so it depends on the set and not on enumeration order. It excludes
 * content hashes deliberately: a content hash means a full read of every input. Two
 * inputs with the same byte length and mtime therefore give the same digest.
 */
export type DataProfileInputSignature = {
    count: number;
    digest: string;
};

/** The stored result of a profile. */
export type DataProfileResult = {
    /** `null`: no agent wrote about the data yet, and the items hold the facts of the host. */
    overview: DataProfileOverview | null;
    items: DataProfileItem[];
    partition: DataProfilePartition;
    inputSignature: DataProfileInputSignature;
    /** ISO 8601. */
    profiledAt: string;
};

/**
 * Why a reader does not get words about files: a protected drive of its project holds one of them, or no drive of its
 * project that it reads lists the file any more. The second reason is for one file or dataset only.
 */
export type WithheldReason = "protected_files" | "not_listed";

/** What an agent reads in the place of the summary of a drive. */
export const WITHHELD_SUMMARY = "This drive holds protected files, thus its summary and what varies in it are not shown.";

/** The profile's lifecycle, as the ledger records it. */
export type DataProfileLifecycleStatus = "pending" | "running" | "completed" | "failed";
