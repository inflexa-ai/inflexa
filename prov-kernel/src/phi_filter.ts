import { formed } from "./document.js";
import { holdsOf, type Marks, type TextKey } from "./keys.js";
import { type JsonObject, jsonObject } from "./predicates.js";

type PhiRule = (text: string) => "keep" | "leave-out";

/**
 * Which texts the provenance log of a host keeps. The host gives it, because only the host knows if a text can hold the name of a
 * person. A text that is left out is in no part of the entry.
 */
export type PhiFilter = {
    /**
     * Names the rules in each entry that had a text, thus it changes when a rule changes. It has 1 to 100 characters of
     * `A-Za-z0-9._+-`, for example `my-host-2.13.0`. With a space or another character, the log gets no entry.
     */
    readonly version: string;
    /**
     * One rule for each key that can hold a text. A rule runs in the transaction of the act that it records, thus it must be fast
     * and must use no network. A rule that throws leaves the text out. The rule of `prov:label` gets only the address of a download,
     * because each other `prov:label` is a name or a fact, and each log keeps it.
     */
    readonly decide: { readonly [K in TextKey]: PhiRule };
};

const keep: PhiRule = () => "keep";

/**
 * The filter of a host whose log can hold each text, for example the machine of one person. Another filter must not spread its rules:
 * then it keeps each text that a later kernel adds, and the compiler does not ask the host.
 */
export const keepAllTexts: PhiFilter = {
    version: "keep-all",
    decide: {
        "inflexa:args": keep,
        "inflexa:command": keep,
        "inflexa:name": keep,
        "inflexa:planSummary": keep,
        "inflexa:slug": keep,
        "inflexa:templateLabel": keep,
        "inflexa:templateOverrides": keep,
        "inflexa:templateSettings": keep,
        "inflexa:title": keep,
        "inflexa:url": keep,
        "prov:label": keep,
    },
};

const valuesOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/** Only the exact answer `keep` keeps a value. The error of a rule goes nowhere, because its message can hold the text. */
function isKept(value: unknown, decide: Readonly<Record<string, PhiRule | undefined>>, key: string): boolean {
    try {
        return valuesOf(value).every((text) => typeof text === "string" && decide[key]?.(text) === "keep");
    } catch {
        return false;
    }
}

function filterRecord(id: string, record: JsonObject, { version, decide }: PhiFilter): JsonObject {
    const types = valuesOf(record["prov:type"]);
    const texts = Object.keys(record).filter((key) => {
        const holds = holdsOf(key, types);
        // The key is not in the message, because a key that no builder wrote can be a text.
        if (holds === undefined) throw new Error("a record of the delta has a key that the table of the keys does not have");
        return holds === "text";
    });
    if (texts.length === 0) return record;
    // Without the marker of an identity, the name of a source has the digest of its address.
    if (types.includes("inflexa:DownloadSource") && !id.startsWith("inflexa:source-id-")) {
        throw new Error("a file with no identity has an address as its source");
    }
    const leftOut = texts.filter((key) => !isKept(record[key], decide, key)).sort();
    const marks: Marks = { "inflexa:phiFilter": version };
    if (leftOut.length > 0) marks["inflexa:leftOut"] = leftOut.length === 1 ? leftOut[0] : leftOut;
    return { ...Object.fromEntries(Object.entries(record).filter(([key]) => !leftOut.includes(key))), ...marks };
}

/** The delta with only the texts that the filter keeps. Each record that had a text says which filter it passed, and which keys are absent. */
export function filterTexts(delta: JsonObject, { version, decide }: PhiFilter): JsonObject {
    // A host can take the version from its build. A build that does not set it must not give an entry that names no filter.
    formed("the version of a filter", typeof version === "string" ? version : "");
    return Object.fromEntries(
        Object.entries(delta).map(([section, records]) => {
            if (section === "prefix") return [section, records];
            const filtered = Object.entries(jsonObject.parse(records)).map(([id, record]) => [
                id,
                filterRecord(id, jsonObject.parse(record), { version, decide }),
            ]);
            return [section, Object.fromEntries(filtered)];
        }),
    );
}
