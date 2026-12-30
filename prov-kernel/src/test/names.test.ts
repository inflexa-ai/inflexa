import { describe, expect, test } from "bun:test";
import { createProvDocumentModel, PROV_UNIFY_OPTIONS } from "../document.js";
import { applyProvEvent, type ProvEvent } from "../events.js";
import type { ProvCommandRef, ProvDownloadSource, ProvFileIdentity, ProvFileKey, ProvStepRef } from "../types.js";
import { goldenEvents, logEvents, otherEvents } from "./golden_history.js";
import { parseProvJson, type ParsedProvJson, relationRecords } from "./prov-json.js";

/**
 * A search for two facts with one name, over each combination of some short texts. The digest is injective, thus each shared
 * name is a defect of the text that the digest gets. A new name of the kernel gets a family here.
 */

const digest = (s: string): string => `x${Buffer.from(s).toString("hex")}`;
const model = createProvDocumentModel({ digest, mintActionId: () => "action", now: () => new Date(0) });

const texts = ["a", "b", "c", "a-b", "b-c", "a.b", "a_b", "a|b", "b|c", "a\\", ""];
const pairs = texts.flatMap((first) => texts.map((second) => [first, second] as const));
const triples = pairs.flatMap(([first, second]) => texts.map((third) => [first, second, third] as const));

const base = { analysisId: "a1", actor: { kind: "system", label: "host", version: "1" } } as const;
const llm = "vendor/model";
const file = { path: "p", hash: "sha256:0a", size: 1 };

/** The document of one event. A delta has the same names, but it refuses a source whose name has its address. */
function documentOf(event: ProvEvent): ParsedProvJson {
    const doc = model.freshDocument({ analysisId: event.analysisId });
    applyProvEvent(model, doc, event);
    return parseProvJson(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"));
}

/** The names with `prefix` that an event declares, or `null` when the kernel refuses the event. */
function namesOf(event: ProvEvent, prefix: RegExp): string[] | null {
    try {
        return Object.values(documentOf(event)).flatMap((section) => Object.keys(section ?? {}).filter((id) => prefix.test(id)));
    } catch {
        return null;
    }
}

type Named<Fact> = { fact: Fact; name: string };

/** Each fact with its name. Each accepted event declares exactly one name of its family. */
function named<Fact>(facts: readonly Fact[], eventOf: (fact: Fact) => ProvEvent, prefix: RegExp): Named<Fact>[] {
    return facts.flatMap((fact) => {
        const names = namesOf(eventOf(fact), prefix);
        if (names === null) return [];
        expect(names).toHaveLength(1);
        return names.map((name) => ({ fact, name }));
    });
}

function sharedNames<Fact>(all: readonly Named<Fact>[]): Fact[][] {
    const byName = new Map<string, Fact[]>();
    for (const { fact, name } of all) byName.set(name, [...(byName.get(name) ?? []), fact]);
    return [...byName.values()].filter((facts) => facts.length > 1);
}

describe("two facts never have one name", () => {
    test("a person, with each text as the id", () => {
        const safe = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, "_");
        // An id can be equal to the name that the kernel makes for another id.
        const ids = [...new Set(texts.flatMap((id) => [id, ...["-", "_", "."].map((separator) => `${safe(id)}${separator}${digest(id)}`)]))];
        const people = named(ids, (id) => ({ ...base, type: "analysis_created", actor: { kind: "user", id } }), /^inflexa:agent-user-/);

        expect(people).toHaveLength(ids.length);
        expect(sharedNames(people)).toEqual([]);
    });

    test("a source of a download, with each text in each field", () => {
        const sources: ProvDownloadSource[] = [
            ...texts.map((url) => ({ kind: "url", url }) as const),
            ...pairs.map(([accession, url]) => ({ kind: "geo", accession, url }) as const),
            ...triples.map(([name, version, url]) => ({ kind: "dataset", name, version, url }) as const),
            ...triples.map(([host, repository, commit]) => ({ kind: "repository", host, repository, commit, path: "p" }) as const),
        ];
        const all = named(
            sources,
            (source) => ({ ...base, type: "files_downloaded", model: llm, download: { invocationId: "i", threadId: "t", files: [{ ...file, source }] } }),
            /^inflexa:(source|commit)-/,
        );

        expect(sharedNames(all)).toEqual([]);
        const fieldsBeforeTheLast = (source: ProvDownloadSource): string[] => {
            switch (source.kind) {
                case "url":
                    return [];
                case "geo":
                    return [source.accession];
                case "dataset":
                    return [source.name, source.version];
                case "repository":
                    return [source.host, source.repository];
            }
        };
        // The digest gets each field as it is, thus a stored source keeps its name.
        expect(all.find(({ fact }) => fact.kind === "geo" && fact.accession === "a\\" && fact.url === "b")?.name).toBe(`inflexa:source-${digest("a\\|||b")}`);
        expect(all.map(({ fact }) => fact)).toEqual(
            sources.filter((source) => fieldsBeforeTheLast(source).every((field) => field !== "" && !field.includes("|"))),
        );
    });

    // The names below join fields that a host gives, and the condition of each one is in SPEC.md.
    const runs = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];

    test("a file, with each path and the hash of a digest", () => {
        const files = texts.flatMap((path) => ["sha256:0a", "sha256:0b"].map((hash) => ({ path, hash })));
        const all = named(
            files,
            (input) => ({ ...base, type: "input_used", step: { runId: "r", stepId: "s" }, input: { ...input, source: "project" } }),
            /^inflexa:file-/,
        );

        expect(all).toHaveLength(files.length);
        expect(sharedNames(all)).toEqual([]);
    });

    test("a step, with a UUID as the id of the run", () => {
        const steps = runs.flatMap((runId) => texts.map((stepId) => ({ runId, stepId })));
        const all = named(
            steps,
            (step) => ({ ...base, type: "step_completed", model: llm, outcome: { ...step, status: "completed", completedAtMs: 0 } }),
            /^inflexa:step-/,
        );

        expect(all).toHaveLength(steps.length);
        expect(sharedNames(all)).toEqual([]);
    });

    // The analysis, the path, and the version of a file have each text, also the text of `(path, hash)`.
    test("a file with an identity, with each text in each member, beside the files with a hash", () => {
        const optional = [undefined, ...texts];
        const identities = optional.flatMap((analysisId) =>
            ["p|version:v7", ...texts].flatMap((path) =>
                optional.map((text) => ({
                    path,
                    identity: { analysisId, version: text === undefined ? undefined : (`version:v${text}` as const) } satisfies ProvFileIdentity,
                })),
            ),
        );
        // The last pair is the text of the identity `[null,"p|version:v7",null]`, and the host gives the text after `version:`.
        const hashed = [
            ...texts.flatMap((path) => ["sha256:0a", "version:v7"].map((hash) => ({ path, hash }))),
            { path: '[null,"p', hash: 'version:v7",null]' },
        ];
        const files = [...identities, ...hashed];
        const all = named(
            files,
            (input) => ({ ...base, type: "input_used", step: { runId: "r", stepId: "s" }, input: { ...input, source: "project" } }),
            /^inflexa:file-/,
        );

        expect(all).toHaveLength(files.length);
        expect(sharedNames(all)).toEqual([]);
    });

    const ids = texts.filter((id) => id !== "" && !id.includes("|"));
    const inThread = ids.flatMap((threadId) => texts.map((invocationId) => ({ threadId, invocationId })));
    // A key is a SHA-256 in hex, thus it has no separator, and it is longer than each digest of a file.
    const keys = texts.map((text) => new Bun.CryptoHasher("sha256").update(text).digest("hex"));
    const keyed = keys.map((callKey) => ({ callKey, threadId: "a", invocationId: "a" }));

    test("a call of a file tool, with ids that have no separator, and with a key", () => {
        const inStep = runs.flatMap((runId) => ids.flatMap((stepId) => texts.map((invocationId) => ({ step: { runId, stepId }, call: { invocationId } }))));
        const calls = [...[...inThread, ...keyed].map((call) => ({ call })), ...inStep];
        const all = named(
            calls,
            ({ call, ...event }) => ({
                ...base,
                ...event,
                type: "file_written",
                model: llm,
                generation: "call",
                call: { ...call, tool: "write_file" },
                file: { ...file, producer: "file_tool" },
            }),
            /^inflexa:call-/,
        );

        expect(all).toHaveLength(calls.length);
        expect(sharedNames(all)).toEqual([]);
    });

    test("a script, with ids that have no separator, and with a key", () => {
        const all = named(
            [...inThread, ...keyed],
            (call) => ({ ...base, type: "script_run", model: llm, script: { ...call, reads: [], writes: [], tools: [], ok: true } }),
            /^inflexa:script-/,
        );
        expect(all).toHaveLength(inThread.length + keyed.length);
        expect(sharedNames(all)).toEqual([]);
    });

    test("a download, with ids that have no separator, and with a key", () => {
        const all = named(
            [...inThread, ...keyed],
            (call) => ({ ...base, type: "files_downloaded", model: llm, download: { ...call, files: [] } }),
            /^inflexa:download-/,
        );
        expect(all).toHaveLength(inThread.length + keyed.length);
        expect(sharedNames(all)).toEqual([]);
    });

    test("a command, by its set of outputs or by its key", () => {
        const outputs = texts.map((path) => ({ path, hash: "sha256:0a" }));
        const sets = [
            [],
            ...outputs.map((output) => [output]),
            ...outputs.flatMap((first, index) => outputs.slice(index + 1).map((second) => [first, second])),
        ];
        const facts = runs.flatMap((runId) =>
            texts.flatMap((stepId) => [
                ...sets.map((set) => ({ step: { runId, stepId }, outputs: set })),
                ...keys.map((callKey) => ({ step: { runId, stepId }, outputs: [], callKey })),
            ]),
        );
        const all = named(
            facts,
            ({ step, ...command }) => ({
                ...base,
                type: "command_executed",
                model: llm,
                step,
                command: { ...command, kind: "command", command: "x", exitCode: 0, inputs: [] },
            }),
            /^inflexa:cmd-/,
        );
        expect(all).toHaveLength(facts.length);
        expect(sharedNames(all)).toEqual([]);
    });

    test("a relation, over each event of the corpus and one call of each kind with one key: one id has one pair of ends", () => {
        const step = { runId: runs[0], stepId: "s1" };
        const call = { callKey: keys[0], invocationId: "c1" };
        const oneKey: ProvEvent[] = [
            { ...base, type: "file_written", model: llm, generation: "call", call: { ...call, tool: "x" }, file: { ...file, producer: "file_tool" } },
            { ...base, type: "script_run", model: llm, script: { ...call, reads: [file], writes: [file], tools: [], ok: true } },
            { ...base, type: "files_downloaded", model: llm, download: { ...call, files: [{ ...file, source: { kind: "url", url: "u" } }] } },
            {
                ...base,
                type: "command_executed",
                model: llm,
                step,
                command: { kind: "command", callKey: keys[0], command: "x", exitCode: 0, outputs: [file], inputs: [] },
            },
        ];
        // With no key, a call id is unique in one step only.
        const inSteps = ["s1", "s2"].map((stepId): ProvEvent => ({
            ...base,
            type: "files_downloaded",
            model: llm,
            download: { invocationId: "c1", step: { ...step, stepId }, files: [] },
        }));
        const different = endsOf([...goldenEvents, ...otherEvents, ...logEvents, ...oneKey, ...inSteps]);

        expect(different.length).toBeGreaterThan(100);
        expect(sharedNames(different)).toEqual([]);
    });

    test("a relation, over each mixture of a hash or an identity, and a key or none: only the generation of a stored document has two activities", () => {
        const steps = ["s1", "s2"].map((stepId) => ({ runId: runs[0], stepId }));
        const eventsOf = (key: ProvFileKey & { hash: string }): ProvEvent[] => {
            const written = { ...key, size: 1 };
            const inStep = (step: ProvStepRef): ProvEvent => ({
                ...base,
                type: "file_written",
                model: llm,
                generation: "step",
                step,
                file: { ...written, producer: "command" },
            });
            const byCall = (callKey: string | undefined, step: ProvStepRef | undefined, scope: string): ProvEvent[] => {
                // The key and the call id are of one step, or of one thread.
                const call = { callKey: callKey && new Bun.CryptoHasher("sha256").update(callKey + scope).digest("hex"), invocationId: "c1" };
                const command: ProvCommandRef = {
                    kind: "command",
                    callKey: call.callKey,
                    command: "x",
                    exitCode: 0,
                    outputs: [key],
                    inputs: [{ ...key, source: "own" }],
                };
                return [
                    {
                        ...base,
                        type: "file_written",
                        model: llm,
                        generation: "call",
                        step,
                        call: { ...call, tool: "x" },
                        file: { ...written, producer: "file_tool" },
                    },
                    { ...base, type: "files_downloaded", model: llm, download: { ...call, step, files: [{ ...written, source: { kind: "url", url: "u" } }] } },
                    ...(step === undefined
                        ? [{ ...base, type: "script_run", model: llm, script: { ...call, reads: [key], writes: [written], tools: [], ok: true } } as const]
                        : [{ ...base, type: "command_executed", model: llm, step, command } as const]),
                ];
            };
            return [
                ...steps.map(inStep),
                ...[undefined, "k1", "k2"].flatMap((callKey) => [undefined, ...steps].flatMap((step) => byCall(callKey, step, step?.stepId ?? ""))),
            ];
        };
        const { size: _, ...hashed } = file;
        const mixed = [hashed, { ...hashed, identity: {} }, { ...hashed, identity: { analysisId: "a2" } }].map(eventsOf);

        // With a hash and no key, each act writes the one generation that a stored document has.
        const stored = sharedNames(endsOf(mixed[0]));
        expect(stored).toHaveLength(1);
        for (const fact of stored[0]) expect(fact).toStartWith('["wasGeneratedBy"');
        expect(sharedNames(endsOf(mixed.flat())).map((facts) => facts.sort())).toEqual([stored[0].sort()]);
    });

    /** The pairs of ends of each relation of the events, each one time. */
    function endsOf(events: readonly ProvEvent[]): Named<string>[] {
        const ends = events.flatMap((event) => {
            const document = documentOf(event);
            const { prefix: _, entity: __, activity: ___, agent: ____, ...relations } = document;
            return Object.keys(relations).flatMap((section) => {
                const names = Object.keys(relations[section] ?? {});
                return relationRecords(document, section).flatMap((record, index) => {
                    if (names[index].startsWith("_:")) return [];
                    const formal = Object.entries(record).filter(([name]) => name.startsWith("prov:"));
                    return [{ fact: JSON.stringify([section, formal]), name: names[index] }];
                });
            });
        });
        return [...new Map(ends.map((item) => [`${item.name} ${item.fact}`, item])).values()];
    }
});
