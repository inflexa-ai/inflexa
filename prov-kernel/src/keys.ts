import type { ProvText, Unmarked } from "./types.js";

/**
 * The keys of a document, and what each one holds. The filter of a host, the types of the statement builders, and the PHI audit
 * read this table, and no other list of keys exists. A log entry is permanent, thus the class of a new key needs a decision.
 */

/**
 * A `text` is free, thus it can hold the name of a person, and the host decides if its log keeps it. A `name` is in each log: a
 * file, a script, a step, a program. A `fact` is an id, a hash, a number, a time, or a word of a closed set.
 */
type Holds = "fact" | "name" | "text";

/** How the PHI audit reads the value of a key. A key with no form holds one plain text. */
export type KeyForm =
    /** A fixed syntax with no free text. */
    | "syntax"
    /** The name of another record. */
    | "pointer"
    | "path"
    /** A path, or a word that a run gives in place of its folders. */
    | "folder"
    /** `path|hash` on a derivation of a report. On a file that somebody read, it is a word. */
    | "path|hash"
    | "hash"
    | "ranges"
    | "shell"
    | "json";

type KeyRule = { readonly holds: Holds | Readonly<Record<string, Holds>>; readonly form?: KeyForm };

export const PROV_KEYS = {
    "inflexa:args": { holds: "text", form: "shell" },
    "inflexa:command": { holds: "text" },
    "inflexa:name": { holds: "text" },
    "inflexa:planSummary": { holds: "text" },
    "inflexa:slug": { holds: "text" },
    "inflexa:templateLabel": { holds: "text" },
    "inflexa:templateOverrides": { holds: "text", form: "json" },
    "inflexa:templateSettings": { holds: "text", form: "json" },
    "inflexa:title": { holds: "text" },
    "inflexa:url": { holds: "text" },
    /** For each `prov:type` that can have a label. */
    "prov:label": {
        holds: {
            "inflexa:DownloadSource": "text",
            "inflexa:Model": "name",
            "inflexa:RepositoryCommit": "name",
            "prov:Person": "fact",
            "prov:SoftwareAgent": "name",
        },
    },

    "inflexa:accession": { holds: "name" },
    "inflexa:blockId": { holds: "name" },
    "inflexa:blockKind": { holds: "name" },
    "inflexa:dataset": { holds: "name" },
    "inflexa:host": { holds: "name" },
    "inflexa:method": { holds: "name" },
    "inflexa:methodLabel": { holds: "name" },
    "inflexa:outputPath": { holds: "name", form: "path" },
    /** Only a document of an older kernel has it. */
    "inflexa:pagePath": { holds: "name", form: "path" },
    "inflexa:path": { holds: "name", form: "path" },
    "inflexa:program": { holds: "name" },
    "inflexa:repository": { holds: "name" },
    "inflexa:repositoryPath": { holds: "name" },
    "inflexa:source": { holds: "name", form: "path|hash" },
    "inflexa:stepId": { holds: "name" },
    "inflexa:template": { holds: "name" },
    "inflexa:tool": { holds: "name" },
    "inflexa:unresolvedScript": { holds: "name", form: "path" },

    "inflexa:analysisId": { holds: "fact" },
    "inflexa:askedModel": { holds: "fact" },
    "inflexa:commit": { holds: "fact", form: "hash" },
    "inflexa:digest": { holds: "fact", form: "hash" },
    "inflexa:documentHash": { holds: "fact", form: "hash" },
    "inflexa:durationMs": { holds: "fact" },
    "inflexa:environmentMatch": { holds: "fact" },
    "inflexa:exitCode": { holds: "fact" },
    "inflexa:fileId": { holds: "fact" },
    "inflexa:folder": { holds: "fact", form: "folder" },
    "inflexa:hash": { holds: "fact", form: "hash" },
    "inflexa:invocationId": { holds: "fact" },
    "inflexa:leftOut": { holds: "fact" },
    "inflexa:model": { holds: "fact" },
    "inflexa:modelRecorded": { holds: "fact" },
    "inflexa:ok": { holds: "fact" },
    "inflexa:outputHash": { holds: "fact", form: "hash" },
    "inflexa:parentThreadId": { holds: "fact" },
    "inflexa:phiFilter": { holds: "fact" },
    "inflexa:planId": { holds: "fact" },
    "inflexa:producer": { holds: "fact" },
    "inflexa:ranges": { holds: "fact", form: "ranges" },
    "inflexa:reads": { holds: "fact" },
    "inflexa:replaced": { holds: "fact" },
    "inflexa:runId": { holds: "fact" },
    "inflexa:scriptHash": { holds: "fact", form: "hash" },
    "inflexa:sessionKind": { holds: "fact" },
    "inflexa:size": { holds: "fact" },
    "inflexa:snapshot": { holds: "fact" },
    "inflexa:status": { holds: "fact" },
    "inflexa:threadId": { holds: "fact" },
    "inflexa:unidentified": { holds: "fact" },
    "inflexa:version": { holds: "fact", form: "hash" },
    "inflexa:versionId": { holds: "fact" },

    "prov:activity": { holds: "fact", form: "pointer" },
    "prov:agent": { holds: "fact", form: "pointer" },
    "prov:delegate": { holds: "fact", form: "pointer" },
    "prov:endTime": { holds: "fact", form: "syntax" },
    "prov:entity": { holds: "fact", form: "pointer" },
    "prov:generalEntity": { holds: "fact", form: "pointer" },
    "prov:generatedEntity": { holds: "fact", form: "pointer" },
    "prov:informant": { holds: "fact", form: "pointer" },
    "prov:informed": { holds: "fact", form: "pointer" },
    "prov:responsible": { holds: "fact", form: "pointer" },
    "prov:role": { holds: "fact" },
    "prov:specificEntity": { holds: "fact", form: "pointer" },
    "prov:startTime": { holds: "fact", form: "syntax" },
    "prov:time": { holds: "fact", form: "syntax" },
    "prov:type": { holds: "fact", form: "syntax" },
    "prov:usedEntity": { holds: "fact", form: "pointer" },
} as const satisfies Readonly<Record<string, KeyRule>>;

type Keys = typeof PROV_KEYS;
type Key = keyof Keys;
type Labels = Keys["prov:label"]["holds"];
type LabelType = keyof Labels;

/** What a key can hold, on a record of each type. */
type HoldsOf<Rule> = Rule extends string ? Rule : Rule[keyof Rule];

/** Each key that can hold a text. `prov:label` is one, because the label of the source of a download is its address. */
export type TextKey = { [K in Key]: "text" extends HoldsOf<Keys[K]["holds"]> ? K : never }[Key];

type Name = Unmarked | number | boolean | readonly Unmarked[];

/** The keys that only the filter writes. */
type MarkKey = Extract<Key, "inflexa:leftOut" | "inflexa:phiFilter">;

export type Marks = { [K in MarkKey]?: Unmarked | readonly Unmarked[] };

/** What a builder can give a record, without its type and its label. No builder writes the marks of the filter, or the key of an older kernel. */
export type Attributes = {
    readonly [K in Exclude<Extract<Key, `inflexa:${string}` | "prov:role">, MarkKey | "inflexa:pagePath">]?: (K extends TextKey ? ProvText : Name) | undefined;
};

/** Attributes whose values are also parts of the id of their relation, thus no text can be one. */
export type IdAttributes<K extends Exclude<keyof Attributes, TextKey>> = { readonly [Key in K]: Unmarked | undefined };

type LabelOf<T extends LabelType> = {
    readonly "prov:type": T | readonly [T, ...LabelType[]];
    readonly "prov:label": T extends "prov:Person" ? "Anonymous user" : Labels[T] extends "text" ? ProvText : Unmarked;
};

/** The attributes of a record. Only a record whose type has a line for its label can have one. */
export type RecordAttributes = Attributes &
    ({ readonly "prov:type"?: Unmarked; readonly "prov:label"?: undefined } | { [T in LabelType]: LabelOf<T> }[LabelType]);

/** The line of a key, also of a key that another writer gave. */
function ruleOf(key: string): KeyRule | undefined {
    const rules: Readonly<Record<string, KeyRule>> = PROV_KEYS;
    return Object.hasOwn(rules, key) ? rules[key] : undefined;
}

/** What a key holds on a record with these types. `undefined` when the table does not say it, also for a label when one of the types has no line. */
export function holdsOf(key: string, types: readonly unknown[]): Holds | undefined {
    const holds = ruleOf(key)?.holds;
    if (holds === undefined || typeof holds === "string") return holds;
    const each = types.map((type) => (typeof type === "string" && Object.hasOwn(holds, type) ? holds[type] : undefined));
    if (each.includes(undefined)) return undefined;
    return each.includes("text") ? "text" : each[0];
}

/** `undefined` for a key with no form, and for a key with no line. */
export function formOf(key: string): KeyForm | undefined {
    return ruleOf(key)?.form;
}
