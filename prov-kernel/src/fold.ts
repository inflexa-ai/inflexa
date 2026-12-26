import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { err, ok, type Result } from "neverthrow";

import { canonicalText, parseCanonical } from "./canonical.js";
import { MAX_ENTRY_PAYLOAD } from "./dsse.js";
import { type JsonObject, jsonObject } from "./predicates.js";

/**
 * The document of an analysis from the entries of its log. The rules are in `vectors/README.md`, "The fold".
 *
 * Each rule of this file is frozen: a signed snapshot names {@link FOLD_V1}, and a reader must get its bytes again in later
 * years. A change of the bytes is a new fold version in a new file. Thus this file does not import tsprov, and it does not
 * share its constants with `document.ts`.
 */

/** The value of the field `fold` of a snapshot. */
export const FOLD_V1 = "inflexa.ai/prov/fold/v1";

const PREFIXES: ReadonlyMap<string, string> = new Map([["inflexa", "https://inflexa.ai/prov#"]]);

const FORMAL: ReadonlySet<string> = new Set([
    "prov:activity",
    "prov:agent",
    "prov:alternate1",
    "prov:alternate2",
    "prov:bundle",
    "prov:collection",
    "prov:delegate",
    "prov:endTime",
    "prov:ender",
    "prov:entity",
    "prov:generalEntity",
    "prov:generatedEntity",
    "prov:generation",
    "prov:influencee",
    "prov:influencer",
    "prov:informant",
    "prov:informed",
    "prov:plan",
    "prov:responsible",
    "prov:specificEntity",
    "prov:startTime",
    "prov:starter",
    "prov:time",
    "prov:trigger",
    "prov:usage",
    "prov:usedEntity",
]);
const SINGLE: ReadonlySet<string> = new Set([...FORMAL, "inflexa:status", "inflexa:durationMs"]);
const ELEMENTS: ReadonlySet<string> = new Set(["activity", "agent", "entity"]);

/** A name of a relation that is only valid in its own delta. */
const isBlank = (value: unknown): boolean => typeof value === "string" && value.startsWith("_:");

/** The predicate of an `entry` fits here as it is. */
export type FoldEntry = { eventId: string; scope: string; order: number; delta: JsonObject };

/** An attribute with one value in the document, for which the entries gave more than one. */
export type AmendedAttribute = { section: string; id: string; attribute: string };

export type Folded = {
    /** The exact text of the document. A snapshot signs the SHA-256 of its UTF-8 bytes. */
    document: string;
    /** Sorted. A fold that starts from a snapshot names only the attributes that its own entries amended. */
    amended: AmendedAttribute[];
};

export type FoldError =
    /** An entry has a delta that {@link divideDelta} refuses also. `path` is for example `activity.inflexa:run-1`, or empty. */
    | { type: "delta"; eventId: string; path: string }
    /** The snapshot is not a document of this fold version. */
    | { type: "snapshot" }
    /** An entry changes a value of the snapshot, and the snapshot does not hold the key of that value. Fold the full history. */
    | { type: "history" };

export type Fold = {
    /** The entries can come in each order and one page at a time. After an error, an entry has no effect. */
    add(entry: FoldEntry): void;
    result(): Result<Folded, FoldError>;
    /** The SHA-256 of the UTF-8 bytes of the document, with no copy of its full text in memory. */
    digest(): Result<{ sha256: string; amended: AmendedAttribute[] }, FoldError>;
    /** An estimate of the bytes that the fold keeps, and not less than the real ones in Node and Bun. */
    kept(): number;
};

type Key = Omit<FoldEntry, "delta">;
/** `key` is `null` for a value of the snapshot. */
type Register = { text: string; key: Key | null; amended: boolean };
/** Each value is its canonical text. */
type ValueList = readonly string[] | Set<string>;
type FoldRecord = { single: Map<string, Register>; sets: Map<string, ValueList> };
/** A record that one statement gave, as its text. Most records have one statement, and the two maps need about five times this memory. */
type PackedRecord = { text: string; key: Key | null };
type Statement = { section: string; id: string; single: [name: string, text: string][]; sets: [name: string, texts: string[]][] };

/** The bytes of each part of the fold in memory, without its text: the higher number of Node and Bun. */
const COST = { entry: 160, section: 400, packed: 230, record: 480, value: 180, set: 360 };
const DIGEST_PIECE = 2 ** 16;
/** The two engines keep a text with one byte for each character, if each character is below U+0100. */
export const textCost = (text: string): number => (/[\u0100-\uffff]/.test(text) ? 2 : 1) * text.length;

/** The order of the UTF-16 code units, as in RFC 8785. */
const compare = <T extends string | number>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);
const compareKeys = (a: Key, b: Key): number => compare(a.scope, b.scope) || compare(a.order, b.order) || compare(a.eventId, b.eventId);

/** The text of a record in pieces, because a list can have the values of very many entries. */
function* recordPieces(single: Iterable<[string, string]>, sets: Iterable<[string, ValueList]>): Generator<string> {
    const fields: [name: string, values: ValueList][] = [...[...single].map(([name, text]): [string, string[]] => [name, [text]]), ...sets];
    let before = "{";
    for (const [name, values] of fields.sort(([a], [b]) => compare(a, b))) {
        yield `${before}${JSON.stringify(name)}:`;
        before = ",";
        const texts = values instanceof Set ? [...values].sort(compare) : values;
        if (texts.length !== 1) yield "[";
        for (const [index, text] of texts.entries()) yield index === 0 ? text : `,${text}`;
        if (texts.length !== 1) yield "]";
    }
    yield before === "{" ? "{}" : "}";
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);
const objectOf = (value: unknown): JsonObject | undefined => jsonObject.safeParse(value).data;

/**
 * The statements of a delta, or the path of the first thing that no fold accepts. It is the one function that refuses, and
 * it sees one delta only. An entry is permanent, thus each refusal must show before the signature.
 */
function readDelta(delta: JsonObject): Result<Statement[], string> {
    // A delta starts at level 3 of its payload, thus two levels are around it here.
    return canonicalText([[delta]]) === null ? err("") : readStatements(delta);
}

/** The caller makes sure that `content` has a canonical text. A document can be one level deeper than each of its deltas. */
function readStatements(content: JsonObject): Result<Statement[], string> {
    const textOf = (value: unknown): string => canonicalText(value) ?? "";
    const statements: Statement[] = [];
    for (const [section, value] of Object.entries(content)) {
        const records = objectOf(value);
        if (section === "bundle" || records === undefined) return err(section);
        for (const [id, given] of Object.entries(records)) {
            const path = `${section}.${id}`;
            if (section === "prefix") {
                if (given !== PREFIXES.get(id)) return err(path);
                continue;
            }
            if (ELEMENTS.has(section) && isBlank(id)) return err(path);
            for (const item of listOf(given)) {
                const record = objectOf(item);
                if (record === undefined) return err(path);
                const statement: Statement = { section, id, single: [], sets: [] };
                for (const [name, value] of Object.entries(record)) {
                    const values = listOf(value);
                    // A list of one is written as its value. Thus `[["a","b"]]` has the text of the two values "a" and "b".
                    if (values.some(Array.isArray) || (FORMAL.has(name) && values.some(isBlank))) return err(`${path}.${name}`);
                    if (SINGLE.has(name)) statement.single.push([name, textOf(value)]);
                    else if (values.length > 0) statement.sets.push([name, values.map(textOf)]);
                }
                statements.push(statement);
            }
        }
    }
    return ok(statements);
}

/** The register of an attribute after a second value, in each order of the two. */
function settle(name: string, held: Register & { key: Key }, next: Register & { key: Key }): Register {
    const order = compareKeys(next.key, held.key) || compare(next.text, held.text);
    // A run keeps its first start. Each other attribute takes the last value.
    const { text, key } = (name === "prov:startTime" ? order < 0 : order > 0) ? next : held;
    return { text, key, amended: held.amended || next.text !== held.text };
}

/**
 * A list that each entry gives as it is keeps its order, and the values of two different lists are sorted. This rule is associative,
 * thus the arrival has no effect. A `Set` holds the values of different lists: an entry must not copy the values of all entries before it.
 */
function unite(held: ValueList, next: readonly string[]): ValueList {
    if (held instanceof Set) {
        for (const text of next) held.add(text);
        return held;
    }
    return held.length === next.length && held.every((text, index) => text === next[index]) ? held : new Set([...held, ...next]);
}

const newTexts = (held: ReadonlySet<string>, next: readonly string[]): ReadonlySet<string> => new Set(next.filter((text) => !held.has(text)));

function valuesCost(texts: Iterable<string>): number {
    let cost = 0;
    for (const text of texts) cost += COST.value + textCost(text);
    return cost;
}

function getOrAdd<K, V>(map: Map<K, V>, key: K, make: () => V): V {
    const known = map.get(key);
    if (known !== undefined) return known;
    const made = make();
    map.set(key, made);
    return made;
}

/**
 * The fold `inflexa.ai/prov/fold/v1`. Its result depends on the set of the added entries only. The caller adds the entries of
 * one analysis, and it does each check of the log. A `snapshot` is the document of an earlier fold of the same log.
 */
export function createFoldV1(snapshot?: string): Fold {
    const sections = new Map<string, Map<string, FoldRecord | PackedRecord>>();
    const relations = new Map<string, Set<string>>();
    let error: FoldError | null = null;
    let kept = 0;

    const contentsOf = <T>(all: Map<string, T>, section: string, make: () => T): T =>
        getOrAdd(all, section, () => {
            kept += COST.section + textCost(section);
            return make();
        });

    /** The text of a record gives its one statement again, as the text of a snapshot does. */
    function unpack(section: string, id: string, { text, key }: PackedRecord): FoldRecord {
        const content: unknown = JSON.parse(text);
        const [{ single, sets }] = readStatements({ [section]: { [id]: content } }).unwrapOr([{ section, id, single: [], sets: [] }]);
        kept += COST.record + (single.length + sets.reduce((count, [, texts]) => count + texts.length, 0)) * COST.value + textCost(text);
        return { single: new Map(single.map(([name, value]) => [name, { text: value, key, amended: false }])), sets: new Map(sets) };
    }

    /** Returns `false` when a value of the snapshot changes. */
    function place({ section, id, single, sets }: Statement, key: Key | null): boolean {
        if (isBlank(id)) {
            const contents = contentsOf(relations, section, () => new Set<string>());
            const text = [...recordPieces(single, sets)].join("");
            if (!contents.has(text)) kept += COST.packed + textCost(text);
            contents.add(text);
            return true;
        }
        const records = contentsOf(sections, section, () => new Map<string, FoldRecord | PackedRecord>());
        const known = records.get(id);
        if (known === undefined) {
            const text = [...recordPieces(single, sets)].join("");
            kept += COST.packed + textCost(id) + textCost(text);
            records.set(id, { text, key });
            return true;
        }
        const record = "text" in known ? unpack(section, id, known) : known;
        records.set(id, record);
        for (const [name, texts] of sets) {
            const held = record.sets.get(name);
            if (held === undefined) {
                kept += textCost(name) + valuesCost(texts);
                record.sets.set(name, texts);
            } else if (held instanceof Set) {
                kept += valuesCost(newTexts(held, texts));
                unite(held, texts);
            } else {
                const next = unite(held, texts);
                if (next === held) continue;
                kept += COST.set + valuesCost(newTexts(new Set(held), texts));
                record.sets.set(name, next);
            }
        }
        for (const [name, text] of single) {
            const held = record.single.get(name);
            if (held === undefined) {
                kept += COST.value + textCost(name) + textCost(text);
                record.single.set(name, { text, key, amended: false });
            } else if (held.key !== null && key !== null) {
                const settled = settle(name, { ...held, key: held.key }, { text, key, amended: false });
                kept += textCost(settled.text) - textCost(held.text);
                record.single.set(name, settled);
            } else if (held.text !== text) return false;
        }
        return true;
    }

    /** The text of the document in pieces. It gives one value at a time, because all of them together are a second copy of the document. */
    function* pieces(amended: AmendedAttribute[]): Generator<string> {
        const fields = new Map<string, [id: string, held: string | FoldRecord | PackedRecord][]>([
            ["prefix", [...PREFIXES].map(([name, iri]): [string, string] => [name, JSON.stringify(iri)])],
        ]);
        for (const [section, records] of sections) fields.set(section, [...(fields.get(section) ?? []), ...records]);
        let count = 0;
        for (const [section, contents] of [...relations].sort(([a], [b]) => compare(a, b))) {
            const held = getOrAdd(fields, section, (): [string, string][] => []);
            for (const text of [...contents].sort(compare)) held.push([`_:id${String(++count)}`, text]);
        }
        let before = "{";
        for (const [section, contents] of [...fields].sort(([a], [b]) => compare(a, b))) {
            yield `${before}${JSON.stringify(section)}:`;
            before = "{";
            for (const [id, held] of contents.sort(([a], [b]) => compare(a, b))) {
                yield `${before}${JSON.stringify(id)}:`;
                before = ",";
                if (typeof held === "string") yield held;
                else yield* heldPieces(section, id, held, amended);
            }
            yield before === "{" ? "{}" : "}";
            before = ",";
        }
        yield "}";
        amended.sort((a, b) => compare(a.section, b.section) || compare(a.id, b.id) || compare(a.attribute, b.attribute));
    }

    function* heldPieces(section: string, id: string, held: FoldRecord | PackedRecord, amended: AmendedAttribute[]): Generator<string> {
        if ("text" in held) {
            yield held.text;
            return;
        }
        for (const [attribute, register] of held.single) if (register.amended) amended.push({ section, id, attribute });
        yield* recordPieces(
            [...held.single].map(([name, { text }]): [string, string] => [name, text]),
            held.sets,
        );
    }

    function fold(): Folded {
        const amended: AmendedAttribute[] = [];
        return { document: [...pieces(amended)].join(""), amended };
    }

    function digest(): { sha256: string; amended: AmendedAttribute[] } {
        const amended: AmendedAttribute[] = [];
        const hash = sha256.create();
        const utf8 = new TextEncoder();
        let text = "";
        for (const piece of pieces(amended)) {
            text += piece;
            if (text.length < DIGEST_PIECE) continue;
            hash.update(utf8.encode(text));
            text = "";
        }
        return { sha256: bytesToHex(hash.update(utf8.encode(text)).digest()), amended };
    }

    if (snapshot !== undefined) {
        const value = objectOf(parseCanonical(snapshot));
        const statements = value === undefined ? [] : readStatements(value).unwrapOr([]);
        for (const statement of statements) place(statement, null);
        if (fold().document !== snapshot) error = { type: "snapshot" };
    }

    return {
        add({ eventId, scope, order, delta }) {
            if (error !== null) return;
            const statements = readDelta(delta);
            kept += COST.entry + textCost(eventId) + textCost(scope);
            if (statements.isErr()) error = { type: "delta", eventId, path: statements.error };
            else if (!statements.value.every((statement) => place(statement, { eventId, scope, order }))) error = { type: "history" };
        },
        result: () => (error === null ? ok(fold()) : err(error)),
        digest: () => (error === null ? ok(digest()) : err(error)),
        kept: () => kept,
    };
}

/**
 * The longest other fields of a payload have less than 4 KiB. The limit does not depend on the real fields, because `writer` can
 * differ in a retry, and a retry must give the same parts.
 */
const MAX_DELTA = MAX_ENTRY_PAYLOAD - 4096;
const MAX_PARTS = 999;

export type DivideDeltaError =
    /** A fold refuses the delta. */
    | { type: "delta"; path: string }
    /** The record at `path` has no room in one entry, or the delta needs too many parts and `path` is empty. */
    | { type: "too-large"; path: string };

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/**
 * Divides a delta into the deltas of one or more entries, by whole records. `part` is the field of the entry, and it is absent
 * for one part. A recorder calls this function for each delta before it signs, because it refuses what a fold refuses.
 */
export function divideDelta(delta: JsonObject): Result<{ part?: string; delta: JsonObject }[], DivideDeltaError> {
    const read = readDelta(delta);
    if (read.isErr()) return err({ type: "delta", path: read.error });
    const sizeOf = (value: unknown): number => byteLength(canonicalText(value) ?? "");
    if (sizeOf(delta) <= MAX_DELTA) return ok([{ delta }]);

    const { prefix, ...sections } = delta;
    const frame: JsonObject = prefix === undefined ? {} : { prefix };
    const parts: { sections: Map<string, [id: string, content: unknown][]>; size: number }[] = [];
    for (const [section, records] of Object.entries(sections).sort(([a], [b]) => compare(a, b))) {
        const sectionSize = sizeOf({ [section]: {} }) - 2;
        for (const [id, content] of Object.entries(objectOf(records) ?? {}).sort(([a], [b]) => compare(a, b))) {
            const recordSize = sizeOf({ [id]: content }) - 2;
            // The size of a part with this record. A comma is before each member that is not the first one of its object.
            const sizeWith = ({ sections: held, size }: (typeof parts)[number]): number =>
                size + recordSize + (held.has(section) ? 1 : sectionSize + (held.size > 0 || prefix !== undefined ? 1 : 0));
            let part = parts.at(-1);
            if (part === undefined || sizeWith(part) > MAX_DELTA) {
                part = { sections: new Map(), size: sizeOf(frame) };
                parts.push(part);
                if (sizeWith(part) > MAX_DELTA) return err({ type: "too-large", path: `${section}.${id}` });
            }
            part.size = sizeWith(part);
            getOrAdd(part.sections, section, (): [string, unknown][] => []).push([id, content]);
        }
    }
    if (parts.length > MAX_PARTS) return err({ type: "too-large", path: "" });
    const deltas = parts.map(({ sections: held }): JsonObject => ({
        ...frame,
        ...Object.fromEntries([...held].map(([section, records]) => [section, Object.fromEntries(records)])),
    }));
    // An empty section is in no part, thus the records can have room in one entry.
    if (deltas.length < 2) return ok([{ delta: deltas[0] ?? frame }]);
    return ok(deltas.map((item, index) => ({ part: `${String(index + 1)}/${String(deltas.length)}`, delta: item })));
}
