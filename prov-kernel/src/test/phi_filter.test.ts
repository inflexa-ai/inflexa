import { describe, expect, test } from "bun:test";

import { createProvDocumentModel, PROV_UNIFY_OPTIONS } from "../document.js";
import { applyProvEvent, applyProvEventDelta, type ProvEvent } from "../events.js";
import { type Attributes, holdsOf, type IdAttributes, type Marks, PROV_KEYS, type RecordAttributes } from "../keys.js";
import { keepAllTexts, type PhiFilter } from "../phi_filter.js";
import { type JsonObject, jsonObject } from "../predicates.js";
import type { ProvDownloadSource, ProvTemplateRender, ProvText, Unmarked } from "../types.js";
import { goldenLogEvents, keepNoText, logEvents, otherEvents } from "./golden_history.js";

const model = createProvDocumentModel({ mintActionId: () => "action", now: () => new Date(0) });
const by = { analysisId: "a1", actor: { kind: "system", label: "host", version: "1.0.0" }, model: "vendor/model" } as const;
const listSetting: ProvEvent = {
    type: "file_written",
    ...by,
    generation: "call",
    call: {
        invocationId: "c1",
        tool: "run_template",
        template: { template: "x", label: "x", settings: [{ name: "covariates", value: ["age", "sex"], source: "caller" }], overrides: [] },
    },
    file: { path: "a.R", hash: "sha256:01", size: 1, producer: "file_tool" },
};
const events = [...goldenLogEvents, ...otherEvents, ...logEvents, listSetting];
const step = { runId: "r1", stepId: "s1" };

const leaveOut = (): "leave-out" => "leave-out";
const keepAllBut = (decide: Partial<PhiFilter["decide"]>): PhiFilter => ({ ...keepAllTexts, decide: { ...keepAllTexts.decide, ...decide } });

type Entry = readonly [section: string, id: string, record: JsonObject];

/** Each record of a delta. */
const recordsOf = (delta: JsonObject): Entry[] =>
    Object.entries(delta).flatMap(([section, records]) =>
        section === "prefix" ? [] : Object.entries(jsonObject.parse(records)).map(([id, record]): Entry => [section, id, jsonObject.parse(record)]),
    );
const deltaOf = (event: ProvEvent, filter: PhiFilter): JsonObject => applyProvEventDelta(model, event, filter)._unsafeUnwrap();
function recordOf(event: ProvEvent, filter: PhiFilter, prefix: string): JsonObject {
    const found = recordsOf(deltaOf(event, filter)).filter(([, id]) => id.startsWith(prefix));
    expect(found).toHaveLength(1);
    return found[0][2];
}

const TEXT_FIELDS = new Set(["planSummary", "command", "url", "title", "reason", "value"]);

/** The event with `mark` and a number in place of each of its texts. */
function withTexts(event: ProvEvent, mark: string): ProvEvent {
    let count = 0;
    const next = (): string => `${mark} ${String(count++)}`;
    const text = JSON.stringify(event, (name, value: unknown) => {
        if ((name === "args" || name === "value") && Array.isArray(value)) return value.map(next);
        // The label of an agent is a name, thus the field alone does not say that a label is a text.
        const render = jsonObject.safeParse(name === "template" ? value : undefined);
        if (render.success) return { ...render.data, label: next() };
        return TEXT_FIELDS.has(name) && typeof value === "string" ? next() : value;
    });
    // SAFETY: only texts changed, and a text of an event can have each value.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no schema of the events exists (see SAFETY)
    return JSON.parse(text) as ProvEvent;
}
const markedDelta = (event: ProvEvent, mark: string, filter: PhiFilter): JsonObject =>
    applyProvEventDelta(model, withTexts(event, mark), filter, { name: `${mark} name`, slug: `${mark} slug` })._unsafeUnwrap();

const isText = ([key]: [string, unknown], record: JsonObject): boolean => holdsOf(key, [record["prov:type"]].flat()) === "text";

/** Each text of a delta, with its place. */
const textsOf = (delta: JsonObject): unknown[] =>
    recordsOf(delta).flatMap(([section, id, record]) =>
        Object.entries(record)
            .filter((field) => isText(field, record))
            .map((field) => [section, id, ...field]),
    );

/** The document of an event, which passed no filter. */
function unfiltered(event: ProvEvent, mark: string): JsonObject {
    const doc = model.freshDocument({ analysisId: event.analysisId, name: `${mark} name`, slug: `${mark} slug` });
    applyProvEvent(model, doc, withTexts(event, mark));
    return jsonObject.parse(JSON.parse(doc.unified(PROV_UNIFY_OPTIONS).serialize("json")));
}

/** The delta with no text and no mark of a filter. */
const bareOf = (delta: JsonObject): Entry[] =>
    recordsOf(delta).map(([section, id, record]) => {
        const { "inflexa:phiFilter": _, "inflexa:leftOut": __, ...rest } = record;
        return [section, id, Object.fromEntries(Object.entries(rest).filter((field) => !isText(field, record)))];
    });

describe("the table of the keys", () => {
    const keys: string[] = Object.keys(PROV_KEYS);

    test("each key of the table is in a delta, but for the key of an older kernel", () => {
        const used = new Set(
            events
                .flatMap((event) => [keepAllTexts, keepNoText].flatMap((filter) => recordsOf(markedDelta(event, "x", filter))))
                .flatMap(([, , record]) => Object.keys(record)),
        );
        expect(keys.filter((key) => !used.has(key))).toEqual(["inflexa:pagePath"]);
    });

    test("each key that holds a text gets one from an event", () => {
        const marked = events
            .flatMap((event) => recordsOf(markedDelta(event, "Maria", keepAllTexts)))
            .flatMap(([, , record]) => Object.entries(record).filter(([, value]) => JSON.stringify(value).includes("Maria")))
            .map(([key]) => key);
        expect([...new Set(marked)].sort()).toEqual(Object.keys(keepAllTexts.decide).sort());
    });

    test("the label of a record with two types is a text when one of them says so", () => {
        for (const types of [
            ["inflexa:DownloadSource", "prov:SoftwareAgent"],
            ["prov:SoftwareAgent", "inflexa:DownloadSource"],
        ])
            expect(holdsOf("prov:label", types)).toBe("text");
        expect(holdsOf("prov:label", ["prov:SoftwareAgent", "inflexa:Model"])).toBe("name");
    });

    test("a key, a label, and a text with no permission do not compile", () => {
        const url: ProvText = "https://example.org/Maria";
        const source: ProvDownloadSource = { kind: "url", url };
        const render: ProvTemplateRender = { template: "custom/my-de@1", label: "Maria", settings: [], overrides: [] };
        // @ts-expect-error -- the table has no line for the key
        const unknownKey: Attributes = { "inflexa:patient": "x" };
        // @ts-expect-error -- the table has no line for the label of this type
        const unknownLabel: RecordAttributes = { "prov:type": "inflexa:File", "prov:label": "x" };
        // @ts-expect-error -- the label of a model is a name
        const textInLabel: RecordAttributes = { "prov:type": "inflexa:Model", "prov:label": url };
        // @ts-expect-error -- the label of a person is a constant
        const nameOfPerson: RecordAttributes = { "prov:type": "prov:Person", "prov:label": "x" };
        // @ts-expect-error -- a path is a name
        const textInName: Attributes = { "inflexa:path": source.url };
        // @ts-expect-error -- the id of a template is a name, and its label is not
        const labelInName: Attributes = { "inflexa:template": render.label };
        // @ts-expect-error -- the parts of a digest have this type
        const textInDigest: Unmarked = source.url;
        // @ts-expect-error -- the table has no line for the key of a read
        const unknownIdKey: IdAttributes<"inflexa:patient"> = { "inflexa:patient": "x" };
        // @ts-expect-error -- the key holds a text, and these values are parts of an id
        const textInId: IdAttributes<"inflexa:url"> = { "inflexa:url": "x" };
        // @ts-expect-error -- the filter writes only its own marks
        const unknownMark: Marks = { "inflexa:patient": "x" };
        // @ts-expect-error -- a mark holds no text
        const textInMark: Marks = { "inflexa:phiFilter": url };
        const permitted: RecordAttributes = { "prov:type": "inflexa:DownloadSource", "prov:label": url, "inflexa:url": url };
        const refused = [
            unknownKey,
            unknownLabel,
            textInLabel,
            nameOfPerson,
            textInName,
            labelInName,
            textInDigest,
            unknownIdKey,
            textInId,
            unknownMark,
            textInMark,
        ];
        expect([...refused, permitted]).toHaveLength(12);
    });

    test.each<[string, (doc: ReturnType<typeof model.freshDocument>) => unknown]>([
        ["a key with no line", (doc) => doc.entity("inflexa:x", { "inflexa:Maria": "x" })],
        ["such a key on an agent", (doc) => doc.agent("inflexa:x", { "inflexa:Maria": "x" })],
        ["such a key on an activity", (doc) => doc.activity("inflexa:x", undefined, undefined, { "inflexa:Maria": "x" })],
        ["such a key on a relation", (doc) => doc.used("inflexa:x", "inflexa:y", undefined, "inflexa:z", { "inflexa:Maria": "x" })],
        ["a label on a record with no type", (doc) => doc.entity("inflexa:x", { "prov:label": "Maria" })],
        [
            "a label when one of two types has no line",
            (doc) => doc.agent("inflexa:x", { "prov:type": ["prov:SoftwareAgent", "inflexa:File"], "prov:label": "Maria" }),
        ],
        ["a label on a type with no line", (doc) => doc.entity("inflexa:x", { "prov:type": "inflexa:File", "prov:label": "Maria" })],
    ])("a delta with %s is refused, and the error does not have it", (_name, append) => {
        const wrong: typeof model = {
            ...model,
            freshDocument: (subject) => {
                const doc = model.freshDocument(subject);
                append(doc);
                return doc;
            },
        };
        const error = applyProvEventDelta(wrong, { type: "analysis_created", ...by }, keepAllTexts)._unsafeUnwrapErr();
        expect(error).toEqual({ type: "prov_apply_failed", cause: new Error("a record of the delta has a key that the table of the keys does not have") });
    });
});

describe("the filter of the texts", () => {
    test("with a filter that keeps no text, no part of a delta has or shows a text", () => {
        for (const event of events) {
            const delta = markedDelta(event, "Maria", keepNoText);
            expect(JSON.stringify(delta)).not.toContain("Maria");
            // A digest hides the marker, thus a second text shows a name that comes from a text.
            expect(delta).toEqual(markedDelta(event, "Joan", keepNoText));
        }
    });

    test("the filter changes no fact, no name, and no record, and one that keeps each text changes no text", () => {
        for (const event of events) {
            expect(textsOf(markedDelta(event, "Maria", keepAllTexts))).toEqual(textsOf(unfiltered(event, "Maria")));
            const kept = bareOf(markedDelta(event, "Maria", keepAllTexts));
            expect(kept).toEqual(bareOf(markedDelta(event, "Maria", keepNoText)));
            expect(kept).toEqual(bareOf(markedDelta(event, "Joan", keepAllTexts)));
        }
    });

    test.each(["inflexa:run-r1", "prov:Person", "https://example.org/a?b=c#d", "2026-01-01T00:00:00Z", "12345", "true", " ", "é\n\"'\\", "keep"])(
        "the text %j stays as it is",
        (title) => {
            const record = recordOf({ type: "report_title_set", ...by, title: { threadId: "t1", title } }, keepAllTexts, "inflexa:action-");
            expect(record).toMatchObject({ "inflexa:title": title, "inflexa:phiFilter": "keep-all" });
            expect(record).not.toHaveProperty("inflexa:leftOut");
        },
    );

    const command: ProvEvent = {
        type: "command_executed",
        ...by,
        step,
        command: { kind: "command", callKey: "1".repeat(64), command: "Rscript de.R", args: ["--patient", "Maria"], exitCode: 0, outputs: [], inputs: [] },
    };
    const commandWith = (filter: PhiFilter): JsonObject => recordOf(command, filter, "inflexa:cmd-");

    test("a record says which filter it passed and which keys are absent", () => {
        const facts = { "prov:type": "inflexa:Command", "inflexa:exitCode": { $: "0", type: "xsd:int" } };
        expect(commandWith(keepNoText)).toEqual({ ...facts, "inflexa:leftOut": ["inflexa:args", "inflexa:command"], "inflexa:phiFilter": "1.2.0" });
        expect(commandWith(keepAllBut({ "inflexa:args": leaveOut }))).toEqual({
            ...facts,
            "inflexa:command": "Rscript de.R",
            "inflexa:leftOut": "inflexa:args",
            "inflexa:phiFilter": "keep-all",
        });
    });

    test("a record with no text says nothing of the filter", () => {
        const start: ProvEvent = { type: "run_started", ...by, run: { runId: "r1", startedAtMs: 0 } };
        expect(JSON.stringify(deltaOf(start, keepNoText))).not.toMatch(/phiFilter|leftOut/);
    });

    test("a rule that fails leaves the text out", () => {
        const { "inflexa:command": _, ...others } = keepAllTexts.decide;
        // @ts-expect-error -- a host with its own rules must decide about each text
        const oneTooFew: PhiFilter = { ...keepAllTexts, decide: others };
        const wrongAnswer = Object.assign({}, keepAllTexts.decide, { "inflexa:command": () => true });
        const throws = keepAllBut({
            "inflexa:command": (text) => {
                throw new Error(text);
            },
        });
        for (const filter of [oneTooFew, { ...keepAllTexts, decide: wrongAnswer }, throws]) {
            const record = commandWith(filter);
            expect(record).toMatchObject({ "inflexa:leftOut": "inflexa:command", "inflexa:args": "--patient Maria" });
            expect(record).not.toHaveProperty("inflexa:command");
        }
    });

    test("a rule gets each text of its key, and the key goes with one of them", () => {
        const file = { path: "/project/s1/x.gz", identity: { version: "version:1" }, size: 1 } as const;
        const files = ["https://a.example.org/x", "https://b.example.org/Maria"].map((url) => ({ ...file, source: { kind: "url", url } as const }));
        const seen: string[] = [];
        const filter = keepAllBut({
            "inflexa:url": (text) => {
                seen.push(text);
                return text.includes("Maria") ? "leave-out" : "keep";
            },
        });
        const record = recordOf({ type: "files_downloaded", ...by, download: { invocationId: "c1", files } }, filter, "inflexa:source-");
        expect(seen).toEqual(files.map(({ source }) => source.url));
        expect(record["prov:label"]).toEqual(seen);
        expect(record["inflexa:leftOut"]).toBe("inflexa:url");
        expect(record).not.toHaveProperty("inflexa:url");
    });

    test("each event is refused when the version has not its form", () => {
        // A build that does not set the version gives a value of another type.
        const accepts = (event: ProvEvent, version: unknown): boolean => applyProvEventDelta(model, event, Object.assign({}, keepAllTexts, { version })).isOk();
        for (const event of [command, { type: "analysis_created", ...by } as const]) {
            for (const version of ["1", "my-host-2.13.0", "1.0.0+build_7", "a".repeat(100)]) expect(accepts(event, version)).toBe(true);
            for (const version of ["", "my host 2", "2.0\n", "é", "a".repeat(101)]) expect(accepts(event, version)).toBe(false);
            for (const version of [undefined, null, 5, true, ["1.0"]]) expect(accepts(event, version)).toBe(false);
        }
        const versions = ["1", "my host 2"];
        const changing: PhiFilter = {
            decide: keepNoText.decide,
            get version() {
                return versions.shift() ?? "";
            },
        };
        expect(commandWith(changing)).toMatchObject({ "inflexa:phiFilter": "1" });
    });
});

describe("the name of the source of a download", () => {
    const url = "https://example.org/GSE1.gz";
    const sources: Exclude<ProvDownloadSource, { kind: "repository" }>[] = [
        { kind: "url", url },
        { kind: "geo", accession: "GSE1", url },
        { kind: "dataset", name: "hallmark", version: "1", url },
    ];
    const read = (file: { hash?: string; version?: "version:1" | "version:2" }, download: ProvDownloadSource): ProvEvent => {
        const { hash = "sha256:a", version } = file;
        const path = "/project/s1/GSE1.gz";
        const input = version === undefined ? { path, hash } : { path, identity: { version } };
        return { type: "input_used", ...by, step, input: { ...input, source: "project", download } };
    };
    const namesOf = (event: ProvEvent): string[] =>
        recordsOf(deltaOf(event, keepNoText)).flatMap(([, id]) => (/^inflexa:(?:deriv-)?source-/.test(id) ? id : []));

    test("the name comes from the file", () => {
        for (const source of sources) {
            const [name, derivation] = namesOf(read({ version: "version:1" }, source));
            expect(name).toMatch(/^inflexa:source-id-[0-9a-z]+$/);
            expect(derivation).toBe(name.replace("source-", "deriv-source-"));
            expect(namesOf(read({ version: "version:1" }, { ...source, url: "https://example.org/Maria" }))).toEqual([name, derivation]);
            expect(namesOf(read({ version: "version:2" }, source))).not.toContain(name);
        }
    });

    test("a file with no identity is refused, because the name of its source has the address, but not with a repository", () => {
        for (const source of sources) {
            for (const filter of [keepAllTexts, keepNoText]) {
                expect(applyProvEventDelta(model, read({}, source), filter)._unsafeUnwrapErr()).toEqual({
                    type: "prov_apply_failed",
                    cause: new Error("a file with no identity has an address as its source"),
                });
            }
        }
        const commit: ProvDownloadSource = { kind: "repository", host: "github.com", repository: "acme/x", commit: "0a1b2c", path: "de.R" };
        expect(applyProvEventDelta(model, read({}, commit), keepNoText).isOk()).toBe(true);
    });
});
