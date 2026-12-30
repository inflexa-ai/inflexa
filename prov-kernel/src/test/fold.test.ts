import { heapStats } from "bun:jsc";
import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { z } from "zod";

import { canonicalText } from "../canonical.js";
import { createProvDocumentModel, PROV_UNIFY_OPTIONS } from "../document.js";
import { MAX_ENTRY_PAYLOAD } from "../dsse.js";
import { applyProvEvent, applyProvEventDelta, type ProvEvent } from "../events.js";
import { createFoldV1, divideDelta, type Fold, type Folded, type FoldEntry, type FoldError } from "../fold.js";
import { deriveLineageModel } from "../lineage.js";
import { keepAllTexts } from "../phi_filter.js";
import { type JsonObject, jsonObject, openStatement, signStatement } from "../predicates.js";
import { entryOf, filterEntries, GOLDEN_ANALYSIS, GOLDEN_NAMES, goldenEntries, goldenLogEvents, logEntries, otherEntries } from "./golden_history.js";
import { entry, makeAuthor, utf8 } from "./log_entries.js";
import type { ProvRunOutcome } from "../types.js";
import { parseProvJson } from "./prov-json.js";

// The rules are in vectors/README.md, "The fold".

const foldEntry = z.strictObject({ eventId: z.string(), scope: z.string(), order: z.number(), part: z.string().optional(), delta: jsonObject });
const vector = { name: z.string().min(1), rule: z.string().min(1) };
const corpus = z
    .strictObject({
        accept: z
            .array(
                z.strictObject({
                    ...vector,
                    entries: z.array(foldEntry),
                    document: z.string(),
                    sha256: z.string(),
                    amended: z.array(z.strictObject({ section: z.string(), id: z.string(), attribute: z.string() })),
                }),
            )
            .min(1),
        refuse: z.array(z.strictObject({ ...vector, delta: jsonObject, path: z.string() })).min(1),
        history: z.array(z.strictObject({ ...vector, snapshot: z.string(), entries: z.array(foldEntry) })).min(1),
    })
    .parse(JSON.parse(readFileSync(new URL("../../vectors/fold.json", import.meta.url), "utf8")));

type Outcome = Folded | FoldError;
function fold(entries: FoldEntry[], snapshot?: string): Outcome {
    const folding = createFoldV1(snapshot);
    for (const item of entries) folding.add(item);
    const outcome = folding.result().match<Outcome>(
        (folded) => folded,
        (error) => error,
    );
    const hashed = folding.digest().match<unknown>(
        (folded) => folded,
        (error) => error,
    );
    const expected = "type" in outcome ? outcome : { sha256: createHash("sha256").update(outcome.document).digest("hex"), amended: outcome.amended };
    expect(hashed).toEqual(expected);
    return outcome;
}
function foldAll(entries: FoldEntry[]): Folded {
    const outcome = fold(entries);
    if ("type" in outcome) throw new Error(JSON.stringify(outcome));
    return outcome;
}

let seed = 1105;
const random = (below: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
};
function shuffled<T>(items: readonly T[]): T[] {
    const left = [...items];
    return items.map(() => left.splice(random(left.length), 1)[0]);
}
const permutations = <T>(items: readonly T[]): T[][] =>
    items.length === 0
        ? [[]]
        : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));

const by = { analysisId: GOLDEN_ANALYSIS, actor: { kind: "system", label: "host", version: "1.0.0" } } as const;
const model = "anthropic/golden-model";
const start = (startedAtMs: number): ProvEvent => ({ type: "run_started", ...by, run: { runId: "r1", startedAtMs } });
const end = (status: ProvRunOutcome["status"], completedAtMs: number): ProvEvent => ({
    type: "run_completed",
    ...by,
    outcome: { runId: "r1", status, completedAtMs, durationMs: completedAtMs - 1000 },
});
const download = (threadId: string): ProvEvent => ({
    type: "files_downloaded",
    ...by,
    model,
    download: {
        invocationId: "call-1",
        threadId,
        files: [{ path: "/project/s1/a.csv", hash: "sha256:aaa", identity: {}, size: 1, source: { kind: "url", url: `https://example.org/${threadId}` } }],
    },
});
/** A failed comparison of a large text prints the whole text, thus the tests of the division compare digests. */
const digest = (value: unknown): string =>
    createHash("sha256")
        .update(canonicalText(value) ?? "")
        .digest("hex");
const range = (count: number): number[] => Array.from({ length: count }, (_, at) => at);
const act = (attributes: JsonObject): JsonObject => ({ activity: { "inflexa:run-r1": attributes } });

/** The histories of T5. Each letter is a writer, thus each arrival is an order in which the writers win the race to the log. */
const histories: [name: string, entries: FoldEntry[]][] = [
    [
        "two writers in one scope",
        [
            entryOf(start(1000), "run:r1", 0),
            entryOf(start(2000), "run:r1", 1),
            entryOf(end("suspended_insufficient_funds", 9000), "run:r1", 2),
            entryOf(end("canceled", 4000), "run:r1", 3),
            entryOf(end("completed", 5000), "run:r1", 10),
        ],
    ],
    [
        "two writers in two scopes that write one file",
        [entryOf(download("t1"), "chat:t1", 0), entryOf(download("t2"), "chat:t2", 0), entryOf(start(1000), "run:r1", 0)],
    ],
    [
        "three writers in three scopes",
        [
            entryOf(download("t1"), "chat:t1", 4),
            entryOf(download("t2"), "chat:t2", 2),
            entryOf(end("suspended_insufficient_funds", 9000), "run:r1", 1),
            entryOf(end("completed", 5000), "run:r1", 2),
            entryOf({ type: "report_previewed", ...by, model, preview: { threadId: "t1", documentHash: "sha256:a" } }, "chat:t1", 5),
        ],
    ],
];

/** Puts each record of a delta into one of the parts. */
function scattered(item: FoldEntry): FoldEntry[] {
    const parts = Array.from({ length: 1 + random(3) }, (): Record<string, JsonObject> => ({}));
    for (const [section, records] of Object.entries(item.delta))
        for (const [id, content] of Object.entries(jsonObject.parse(records))) {
            const part = parts[random(parts.length)];
            part[section] = { ...part[section], [id]: content };
        }
    return parts.map((delta) => ({ ...item, delta }));
}

describe("the corpus", () => {
    test.each(corpus.accept)("$name", ({ entries, document, sha256, amended }) => {
        expect(fold(entries)).toEqual({ document, amended });
        expect(createHash("sha256").update(document).digest("hex")).toBe(sha256);
        expect(canonicalText(JSON.parse(document))).toBe(document);
        for (let round = 0; round < 20; round++) expect(fold(shuffled(entries))).toEqual({ document, amended });
    });

    test.each(corpus.refuse)("$name is refused before and after the signature", ({ delta, path }) => {
        expect(divideDelta(delta)._unsafeUnwrapErr()).toEqual({ type: "delta", path });
        const good = entryOf(start(1000), "run:r1", 0);
        expect(fold([good, { eventId: "bad", scope: "a", order: 0, delta }, good])).toEqual({ type: "delta", eventId: "bad", path });
    });

    test.each(corpus.history)("$name needs the history", ({ snapshot, entries }) => {
        expect(fold(entries, snapshot)).toEqual({ type: "history" });
    });

    test.each([
        ["the golden history with a filter that keeps each text", goldenEntries],
        ["the events that the golden history with a filter does not have", otherEntries],
        ["the events and the attributes that only a log with a filter has", logEntries],
        ["a host that changed its filter between two entries", filterEntries],
    ])("each event of %s gives its committed delta", (history, entries) => {
        const committed = corpus.accept.find(({ name }) => name === history)?.entries;
        expect(entries().map(({ delta }) => canonicalText(delta))).toEqual((committed ?? []).map(({ delta }) => canonicalText(delta)));
    });

    test("the fold does not import tsprov, also not through a module that it imports", () => {
        const seen = new Set<string>();
        const visit = (file: string): void => {
            if (seen.has(file)) return;
            seen.add(file);
            for (const [, name] of readFileSync(new URL(`../${file}`, import.meta.url), "utf8").matchAll(/\b(?:from|import|require)\s*\(?\s*["'`]([^"'`]+)/g)) {
                expect(name).not.toContain("tsprov");
                if (name.startsWith("./")) visit(name.slice(2).replace(/\.js$/, ".ts"));
            }
        };
        visit("fold.ts");
        expect([...seen]).toContain("canonical.ts");
    });
});

test("one version of one file from two addresses has one source with the two addresses, and one derivation", () => {
    const { document } = foldAll([entryOf(download("t1"), "chat:t1", 0), entryOf(download("t2"), "chat:t2", 0)]);
    const { entity = {}, wasDerivedFrom = {} } = parseProvJson(document);
    const sources = Object.entries(entity).filter(([id]) => id.startsWith("inflexa:source-"));
    const urls = ["https://example.org/t1", "https://example.org/t2"];
    expect(sources.map(([, source]) => source)).toEqual([
        { "prov:type": "inflexa:DownloadSource", "prov:label": urls, "inflexa:url": urls, "inflexa:phiFilter": "keep-all" },
    ]);
    const derivations = Object.values(wasDerivedFrom).filter((relation) => jsonObject.parse(relation)["prov:usedEntity"] === sources[0][0]);
    expect(derivations).toHaveLength(1);
});

describe("the arrival", () => {
    test.each(histories)("%s: each order, each cut, a duplicate, and a division give one document", (_name, entries) => {
        const whole = foldAll(entries);
        let resumed = 0;
        for (const arrival of permutations(entries)) {
            expect(fold(arrival)).toEqual(whole);
            expect(fold([...arrival, arrival[0]])).toEqual(whole);
            expect(fold(shuffled(arrival.flatMap(scattered)))).toEqual(whole);
            for (let cut = 0; cut <= arrival.length; cut++) {
                const outcome = fold(arrival.slice(cut), foldAll(arrival.slice(0, cut)).document);
                if ("type" in outcome) expect(outcome).toEqual({ type: "history" });
                else expect(outcome.document).toBe(whole.document);
                if (!("type" in outcome)) resumed++;
            }
        }
        expect(resumed).toBeGreaterThan(0);
    });

    // The time limit is the assertion: a copy of all values for each entry needs 15 s here.
    test("each entry adds one value to one attribute", () => {
        const values = Array.from({ length: 30_000 }, (_, index) => `v${String(index).padStart(5, "0")}`);
        const entries = values.map((value, order) => ({ eventId: value, scope: "run:1", order, delta: { entity: { "inflexa:a": { "prov:label": value } } } }));
        const { document } = foldAll(entries.reverse());
        expect(document).toBe(`{"entity":{"inflexa:a":{"prov:label":${JSON.stringify(values)}}},"prefix":{"inflexa":"https://inflexa.ai/prov#"}}`);
    }, 5_000);

    test("the digest makes no text of a full list", () => {
        const folding = createFoldV1();
        const values = (order: number): string[] => Array.from({ length: 1000 }, (_, index) => `${String(order)}-${String(index).padStart(100, "0")}`);
        for (let order = 0; order < 10; order++)
            folding.add({ eventId: String(order), scope: "s", order, delta: { entity: { e: { "inflexa:x": values(order) } } } });
        const encode = spyOn(TextEncoder.prototype, "encode");
        try {
            expect(folding.digest().isOk()).toBe(true);
            expect(Math.max(...encode.mock.calls.map(([text = ""]) => text.length))).toBeLessThan(2 ** 17);
        } finally {
            encode.mockRestore();
        }
    });

    test("the estimate counts a value of a list one time", () => {
        const keptWith = (count: number): number => {
            const folding = createFoldV1();
            for (const [order, value] of ["a", "b"].entries())
                folding.add({ eventId: String(order), scope: "s", order, delta: { entity: { e: { "inflexa:x": Array<string>(count).fill(value) } } } });
            return folding.kept();
        };
        // The first record is kept as its text, thus its own copies count until the second entry.
        expect(keptWith(1000) - keptWith(1)).toBeLessThan(1000 * 200);
    });

    test("the estimate counts a value of two different lists one time", () => {
        const folding = createFoldV1();
        const values = Array.from({ length: 1000 }, (_, at) => at);
        const add = (order: number, record: JsonObject): number => {
            const before = folding.kept();
            folding.add({ eventId: String(order), scope: "s", order, delta: { entity: { e: record } } });
            return folding.kept() - before;
        };
        // The first record is kept as its text, thus the first list comes in the second entry.
        add(0, {});
        const first = add(1, { "inflexa:x": values });
        // Each later list has the cost of its entry, and that of its new values.
        expect(add(2, { "inflexa:x": [...values].reverse() })).toBeLessThan(first / 100);
        expect(add(3, { "inflexa:x": [...values, 1000] })).toBeLessThan(first / 100);
    });

    // The two maps of a record grow by a factor, thus a count that is just above a power of two needs the most memory for each attribute.
    test.each<[name: string, first: number[], second: number[]]>([
        ["the same value two times", [0], [0, 0]],
        ["one more value", [0], [0, 1]],
        ["another value", [0], [1]],
        ["the other order of 17 values", range(17), range(17).reverse()],
    ])("the estimate is not less than the memory of a list that becomes a set: %s", (_, first, second) => {
        const [records, attributes] = [4, 4100];
        const live = (): number => {
            Bun.gc(true);
            // `heapSize` includes `extraMemorySize`.
            return heapStats().heapSize;
        };
        const add = (folding: Fold, record: number, list: number[] | null): void => {
            const valueOf = (at: number): string[] => (list ?? []).map((item) => `value ${String(record)} ${String(at)} ${String(item)}`);
            const content = Object.fromEntries(Array.from({ length: list === null ? 0 : attributes }, (__, at) => [`x${String(at)}`, valueOf(at)]));
            const delta = { entity: { [`e${String(record)}`]: content } };
            folding.add({ eventId: "e", scope: "s", order: 0, delta: jsonObject.parse(JSON.parse(JSON.stringify(delta))) });
        };
        const fill = (): Fold => {
            const folding = createFoldV1();
            for (let record = 0; record < records; record++) for (const list of [null, first, second]) add(folding, record, list);
            return folding;
        };
        // The first fold is for the memory that the code itself needs one time.
        fill();
        const before = live();
        const folding = fill();
        expect(live() - before).toBeLessThan(folding.kept());
        expect(folding.result().isOk()).toBe(true);
    });

    test.each<[name: string, recordOf: (order: number) => JsonObject]>([
        ["a new value in each entry", (order) => ({ "inflexa:x": `${String(order)} ${"x".repeat(1000)}` })],
        ["a new attribute in each entry", (order) => ({ [`inflexa:${String(order)}${"x".repeat(1000)}`]: 1 })],
    ])("the estimate is not less than the document: %s", (_, recordOf) => {
        const folding = createFoldV1();
        for (let order = 0; order < 200; order++) folding.add({ eventId: String(order), scope: "s", order, delta: { entity: { e: recordOf(order) } } });
        expect(folding.kept()).toBeGreaterThan(folding.result()._unsafeUnwrap().document.length);
    });

    test("a history with no amended attribute never needs the history", () => {
        const entries = goldenEntries();
        const whole = foldAll(entries);
        expect(whole.amended).toEqual([]);
        for (let round = 0; round < 4; round++) {
            const arrival = shuffled(entries);
            for (let cut = 0; cut <= arrival.length; cut++) expect(fold(arrival.slice(cut), foldAll(arrival.slice(0, cut)).document)).toEqual(whole);
        }
    });

    test("a document is a snapshot when a union puts the deepest value of a payload into a list", () => {
        const deepest = Array.from({ length: 59 }).reduce<unknown>((inner) => ({ x: inner }), 1);
        const entries = [deepest, "x"].map((value, order) => ({ eventId: String(order), scope: "a", order, delta: act({ "inflexa:x": value }) }));
        expect(divideDelta(entries[0].delta).isOk()).toBe(true);
        const { document } = foldAll(entries);
        expect(fold([entries[1]], document)).toEqual({ document, amended: [] });
    });

    test("the report after a snapshot names what the later entries amend, and not what the snapshot holds", () => {
        const run = (id: string): FoldEntry[] =>
            ["canceled", "completed"].map((status, order) => ({
                eventId: `${id}/${String(order)}`,
                scope: `run:${id}`,
                order,
                delta: { activity: { [`inflexa:run-${id}`]: { "inflexa:status": status } } },
            }));
        const amended = (id: string): Folded["amended"][number] => ({ section: "activity", id: `inflexa:run-${id}`, attribute: "inflexa:status" });
        const whole = foldAll([...run("r1"), ...run("r2")]);
        expect(whole.amended).toEqual([amended("r1"), amended("r2")]);
        expect(fold(run("r2"), foldAll(run("r1")).document)).toEqual({ document: whole.document, amended: [amended("r2")] });
    });

    test.each(["", "{}", "[]", '{"prefix":{"inflexa":"https://inflexa.ai/prov#"},"entity":{}}', '{"entity":{"_:id1":{}}}'])("%j is not a snapshot", (text) => {
        expect(fold([], text)).toEqual({ type: "snapshot" });
    });
});

/** The statements of a document, with no order and with no name for a relation that has none. */
function statementsOf(text: string): string[] {
    return Object.entries(parseProvJson(text))
        .flatMap(([section, records]) =>
            Object.entries(records ?? {}).map(([id, record]) => canonicalText([section, id.startsWith("_:") ? "_:" : id, record]) ?? ""),
        )
        .sort();
}

describe("the delta of one event", () => {
    test("the agent of a person has its type only, in the delta of each event", () => {
        const people = [...goldenEntries(), ...otherEntries(), ...logEntries()]
            .flatMap(({ delta }) => Object.entries(jsonObject.parse(delta.agent ?? {})))
            .filter(([id]) => id.startsWith("inflexa:agent-user-"));
        expect(people.length).toBeGreaterThan(10);
        for (const [id, agent] of people) expect([id, agent]).toEqual(["inflexa:agent-user-u-42", { "prov:type": "prov:Person" }]);
    });

    test("the fold of the golden history has the statements of one document that got each event", () => {
        let current = "";
        let order = 0;
        const recorder = createProvDocumentModel({ mintActionId: () => current, now: () => new Date(1_700_000_300_000 + order * 1000) });
        const doc = recorder.freshDocument({ analysisId: GOLDEN_ANALYSIS, ...GOLDEN_NAMES });
        const entries = goldenEntries();
        for (const [index, event] of goldenLogEvents.entries()) {
            order = index;
            current = entries[index].eventId.replace(/[^a-z0-9]+/g, "-");
            applyProvEvent(recorder, doc, event);
        }
        // Only a delta says which filter its texts passed.
        const { document } = foldAll(entries);
        const unmarked: unknown = JSON.parse(document, (key, value: unknown) => (key === "inflexa:phiFilter" ? undefined : value));
        expect(statementsOf(JSON.stringify(unmarked))).toEqual(statementsOf(doc.unified(PROV_UNIFY_OPTIONS).serialize("json")));
        expect(deriveLineageModel(document)._unsafeUnwrap().nodes.length).toBeGreaterThan(20);
    });

    test("two recorders with different earlier events give one delta", () => {
        const recorder = createProvDocumentModel({ mintActionId: () => "a", now: () => new Date(1000) });
        const report: ProvEvent = { type: "session_created", ...by, model, session: { threadId: "t1", kind: "report" } };
        const first = applyProvEventDelta(recorder, report, keepAllTexts)._unsafeUnwrap();
        applyProvEventDelta(recorder, start(1000), keepAllTexts)._unsafeUnwrap();
        expect(applyProvEventDelta(recorder, report, keepAllTexts)._unsafeUnwrap()).toEqual(first);
        expect(Object.keys(jsonObject.parse(first.entity))).toContain(`inflexa:analysis-${GOLDEN_ANALYSIS}`);
        expect(Object.keys(jsonObject.parse(first.wasGeneratedBy))).toHaveLength(1);
    });

    test("a replaced version adds no second generation", () => {
        const record = (replaced: boolean): ProvEvent => ({
            type: "report_version_recorded",
            ...by,
            model,
            version: { threadId: "t1", versionId: "v1", replaced },
        });
        const document = parseProvJson(foldAll([entryOf(record(false), "chat:t1", 0), entryOf(record(true), "chat:t1", 1)]).document);
        for (const section of ["wasGeneratedBy", "wasAttributedTo", "specializationOf"]) expect(Object.keys(document[section] ?? {})).toHaveLength(1);
        expect(Object.keys(document.used ?? {})).toHaveLength(2);
    });

    test("an event with no step gives an error value", () => {
        const file = { path: "a", hash: "sha256:a", size: 1, producer: "command" } as const;
        const result = applyProvEventDelta(createProvDocumentModel(), { type: "file_written", ...by, model, file, generation: "step" }, keepAllTexts);
        expect(result._unsafeUnwrapErr().type).toBe("prov_apply_failed");
    });
});

describe("the division", () => {
    const records = (count: number, size: number): JsonObject => ({
        prefix: { inflexa: "https://inflexa.ai/prov#" },
        entity: Object.fromEntries(Array.from({ length: count }, (_, index) => [`inflexa:file-${String(index)}`, { "inflexa:path": "é".repeat(size / 2) }])),
        used: { "_:id1": { "prov:activity": "inflexa:a" }, "_:id2": { "prov:activity": "inflexa:b" } },
    });
    const longest = "\\".repeat(256);
    const longestFields = { origin: "\\".repeat(255), eventId: longest, scope: longest, writer: longest, order: Number.MAX_SAFE_INTEGER };

    test("a delta of 4 MiB gives parts that each get a signature and fold to the whole delta", async () => {
        const delta = records(64, 65_536);
        const parts = divideDelta(delta)._unsafeUnwrap();
        expect(parts.length).toBeGreaterThan(4);
        expect(divideDelta(delta)._unsafeUnwrap()).toEqual(parts);
        const { signer, key } = await makeAuthor();
        const entries: FoldEntry[] = [];
        for (const part of parts) {
            const envelope = (await signStatement(signer, entry({ ...longestFields, ...part })))._unsafeUnwrap();
            const opened = (await openStatement(utf8(envelope), [key]))._unsafeUnwrap();
            if (opened.kind === "entry") entries.push(opened.predicate);
        }
        expect(fold(shuffled(entries))).toEqual(foldAll([{ ...longestFields, delta }]));
    }, 20_000);

    test("a delta at the limit is one entry with the longest fields, and one byte more divides it", async () => {
        const limit = MAX_ENTRY_PAYLOAD - 4096;
        const of = (size: number): JsonObject => {
            const frame = canonicalText({ entity: { a: { p: "" }, b: { p: "" } } })?.length ?? 0;
            return { entity: { a: { p: "" }, b: { p: "x".repeat(size - frame) } } };
        };
        expect(divideDelta(of(limit))._unsafeUnwrap()).toEqual([{ delta: of(limit) }]);
        const { signer } = await makeAuthor();
        expect((await signStatement(signer, entry({ ...longestFields, part: "999/999", delta: of(limit) }))).isOk()).toBe(true);
        expect(
            divideDelta(of(limit + 1))
                ._unsafeUnwrap()
                .map(({ part }) => part),
        ).toEqual(["1/2", "2/2"]);
        expect(divideDelta({ entity: { b: { p: "x".repeat(limit) } } })._unsafeUnwrapErr()).toEqual({ type: "too-large", path: "entity.b" });
    });

    test("the parts hold the records in their order, and each part is full, for each field order of the delta", () => {
        type Field = [name: string, value: JsonObject];
        const sections: [section: string, records: Field[]][] = [
            ["entity", ["f", "B", "a", "\u{10000}", "\uff5e"].map((id): Field => [id, { p: "é".repeat(100_000) }])],
            ["used", Array.from({ length: 12 }, (_, index): Field => [`u${String(index)}`, { p: "x".repeat(600_000) }])],
            ["activity", [700_000, 300_000].map((size): Field => [`a${String(size)}`, { p: "x".repeat(size) }])],
        ];
        const prefix = { inflexa: "https://inflexa.ai/prov#" };
        const of = (order: (fields: Field[]) => Field[]): JsonObject =>
            Object.fromEntries(order([["prefix", prefix], ...sections.map(([section, records]): Field => [section, Object.fromEntries(order(records))])]));
        const parts = divideDelta(of((items) => items))._unsafeUnwrap();
        expect(digest(divideDelta(of(shuffled))._unsafeUnwrap())).toBe(digest(parts));
        expect(parts.map(({ part }) => part)).toEqual(parts.map((_, index) => `${String(index + 1)}/${String(parts.length)}`));

        const recordsOf = (delta: JsonObject): [section: string, id: string, content: unknown][] =>
            Object.entries(delta)
                .filter(([section]) => section !== "prefix")
                .flatMap(([section, records]) =>
                    Object.entries(jsonObject.parse(records)).map(([id, content]): [string, string, unknown] => [section, id, content]),
                );
        const canonical = jsonObject.parse(JSON.parse(canonicalText(of(shuffled)) ?? ""));
        expect(parts.flatMap(({ delta }) => recordsOf(delta)).map(([section, id]) => [section, id])).toEqual(
            recordsOf(canonical).map(([section, id]) => [section, id]),
        );
        const size = (delta: JsonObject): number => utf8(canonicalText(delta) ?? "").length;
        for (const [index, { delta }] of parts.entries()) {
            expect(delta.prefix).toEqual(prefix);
            expect(size(delta)).toBeLessThanOrEqual(MAX_ENTRY_PAYLOAD - 4096);
            if (index + 1 === parts.length) continue;
            const [section, id, content] = recordsOf(parts[index + 1].delta)[0];
            // Thus the first record of the next part has no room.
            expect(size({ ...delta, [section]: { ...jsonObject.parse(delta[section] ?? {}), [id]: content } })).toBeGreaterThan(MAX_ENTRY_PAYLOAD - 4096);
        }
    });

    test.each([{}, { prefix: { inflexa: "https://inflexa.ai/prov#" } }])(
        "a record that fills a part has room also when the delta has a second record, with %j",
        (frame) => {
            const of = (size: number): JsonObject => ({ ...frame, entity: { b: { p: "x".repeat(size) } } });
            const full = MAX_ENTRY_PAYLOAD - 4096 - utf8(canonicalText(of(0)) ?? "").length;
            const small = { a: { p: "" } };
            const divided = divideDelta({ ...of(full), agent: small });
            expect(divided.isErr() ? divided.error : null).toBeNull();
            expect(digest(divided._unsafeUnwrap())).toBe(
                digest([
                    { part: "1/2", delta: { ...frame, agent: small } },
                    { part: "2/2", delta: of(full) },
                ]),
            );
            expect(divideDelta({ ...of(full + 1), agent: small })._unsafeUnwrapErr()).toEqual({ type: "too-large", path: "entity.b" });
        },
    );

    test("two records of one section fill a part to the last byte", () => {
        const small = { p: "" };
        const of = (size: number): JsonObject => ({ entity: { a: small, b: { p: "x".repeat(size) } } });
        const full = MAX_ENTRY_PAYLOAD - 4096 - utf8(canonicalText(of(0)) ?? "").length;
        const ids = (size: number): string[][] =>
            divideDelta({ ...of(size), used: { c: small } })
                ._unsafeUnwrap()
                .map(({ delta }) => Object.values(delta).flatMap((records) => Object.keys(jsonObject.parse(records))));
        expect(ids(full)).toEqual([["a", "b"], ["c"]]);
        expect(ids(full + 1)).toEqual([["a"], ["b"], ["c"]]);
    });

    test("a delta that is large because of its empty sections is one entry with no part", () => {
        const empty = Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`${"s".repeat(60)}${String(index)}`, {}]));
        const { delta } = entryOf(start(1000), "run:r1", 0);
        expect(divideDelta({ ...empty, ...delta })._unsafeUnwrap()).toEqual([{ delta }]);
        expect(divideDelta(empty)._unsafeUnwrap()).toEqual([{ delta: {} }]);
    });

    test("a value that is too deep for a payload is refused", () => {
        const nested = (levels: number): JsonObject => act({ "inflexa:x": Array.from({ length: levels }).reduce<unknown>((inner) => ({ x: inner }), 1) });
        expect(divideDelta(nested(59)).isOk()).toBe(true);
        expect(divideDelta(nested(60))._unsafeUnwrapErr()).toEqual({ type: "delta", path: "" });
        expect(divideDelta(act({ "inflexa:x": "\ud800" }))._unsafeUnwrapErr()).toEqual({ type: "delta", path: "" });
    });

    test("the fold never refuses deltas that the division accepts, in random pairs", () => {
        const values = ["x", "_:id1", 1, true, null, [], ["x", "_:id2"], ["_:id2", "x"], [["x", 1]], [[]], {}, { $: "1", type: "xsd:int" }];
        const pick = <T>(items: readonly T[]): T => items[random(items.length)];
        const record = (): unknown =>
            random(12) === 0
                ? pick(values)
                : Object.fromEntries(
                      Array.from({ length: random(4) }, () => [
                          pick(["prov:entity", "prov:startTime", "inflexa:status", "inflexa:a", "__proto__"]),
                          pick(values),
                      ]),
                  );
        const delta = (): JsonObject =>
            Object.fromEntries(
                Array.from({ length: 1 + random(3) }, (): [string, unknown] => {
                    if (random(4) === 0) return ["prefix", { [pick(["inflexa", "ex"])]: pick(["https://inflexa.ai/prov#", "https://example.com/#"]) }];
                    if (random(40) === 0) return ["bundle", {}];
                    return [
                        pick(["entity", "used", "__proto__"]),
                        Object.fromEntries(Array.from({ length: 1 + random(3) }, () => [pick(["inflexa:a", "_:id1", "__proto__", "1"]), record()])),
                    ];
                }),
            );
        let refused = 0;
        const accepted: JsonObject[] = [];
        while (accepted.length < 2000) {
            const next = delta();
            if (divideDelta(next).isOk()) accepted.push(next);
            else refused++;
        }
        expect(refused).toBeGreaterThan(100);
        for (let index = 0; index < accepted.length; index += 2) {
            const pair = accepted.slice(index, index + 2).map((item, order) => ({ eventId: String(order), scope: pick(["a", "b"]), order, delta: item }));
            const { document } = foldAll(pair);
            expect(canonicalText(JSON.parse(document))).toBe(document);
            expect(fold([...pair].reverse())).toEqual(foldAll(pair));
            const resumed = fold([pair[1]], foldAll([pair[0]]).document);
            if ("type" in resumed) expect(resumed).toEqual({ type: "history" });
            else expect(resumed.document).toBe(document);
        }
    });
});
