import { describe, expect, test } from "bun:test";
import { createProvDocumentModel } from "../document.js";
import { applyProvEventDelta, type ProvEvent } from "../events.js";
import type { ProvDownloadSource } from "../types.js";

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

/** The names with `prefix` that the delta of an event declares, or `null` when the kernel refuses the event. */
function namesOf(event: ProvEvent, prefix: RegExp): string[] | null {
    const delta = applyProvEventDelta(model, event);
    if (delta.isErr()) return null;
    return Object.values(delta.value).flatMap((section) => Object.keys(section ?? {}).filter((id) => prefix.test(id)));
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

    test("a call of a file tool, with ids that have no separator", () => {
        const ids = texts.filter((id) => id !== "" && !id.includes("|"));
        const calls = [
            ...ids.flatMap((threadId) => texts.map((invocationId) => ({ call: { threadId, invocationId, tool: "write_file" } }))),
            ...runs.flatMap((runId) =>
                ids.flatMap((stepId) => texts.map((invocationId) => ({ step: { runId, stepId }, call: { invocationId, tool: "write_file" } }))),
            ),
        ];
        const all = named(
            calls,
            (call) => ({ ...base, ...call, type: "file_written", model: llm, generation: "call", file: { ...file, producer: "file_tool" } }),
            /^inflexa:call-/,
        );

        expect(all).toHaveLength(calls.length);
        expect(sharedNames(all)).toEqual([]);
    });
});
