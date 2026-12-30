import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { createProvDocumentModel, defaultProvDigest } from "../document.js";
import { applyProvEventDelta, type ProvEvent } from "../events.js";
import { keepAllTexts } from "../phi_filter.js";
import { createFoldV1 } from "../fold.js";
import { type JsonObject, jsonObject } from "../predicates.js";
import type { ProvCommandRef, ProvFileIdentity, ProvFileKey, ProvFileVersion, ProvReadFacts, ProvScriptRunRef } from "../types.js";
import { parseProvJson, type ParsedProvJson, relationRecords } from "./prov-json.js";

/** The fields that only the recorder of a log gives. Each test reads the document that the fold makes from the deltas of its events. */

const analysisId = "a1";
const by = { analysisId, actor: { kind: "system", label: "host", version: "1.0.0" } } as const;
const person = { analysisId, actor: { kind: "user", id: "u-42" } } as const;
const model = "vendor/model";
const step = { runId: "r1", stepId: "s1" };
const recorder = createProvDocumentModel({ mintActionId: () => "action", now: () => new Date(0) });

function documentOf(events: readonly ProvEvent[]): ParsedProvJson {
    const fold = createFoldV1();
    for (const [order, event] of events.entries()) {
        fold.add({ eventId: String(order), scope: "s", order, delta: applyProvEventDelta(recorder, event, keepAllTexts)._unsafeUnwrap() });
    }
    const { document, amended } = fold.result()._unsafeUnwrap();
    expect(amended).toEqual([]);
    return parseProvJson(document);
}

const idsOf = (doc: ParsedProvJson, section: string, prefix: string): string[] => Object.keys(doc[section] ?? {}).filter((id) => id.startsWith(prefix));

const output = "runs/r1/s1/output/x.csv";
const outputQn = `inflexa:file-id-${defaultProvDigest('["a1","runs/r1/s1/output/x.csv",null]')}`;
const made: ProvFileIdentity = { analysisId, runId: "r1" };
const project = (version: ProvFileVersion): ProvFileIdentity => ({ version });
/** A hash with its real length. */
const sha = (byte: string): `sha256:${string}` => `sha256:${byte.repeat(32)}`;
const key = (turn: string): string => new Bun.CryptoHasher("sha256").update(turn).digest("hex");

const written = (identity: ProvFileIdentity | undefined): ProvEvent => ({
    type: "file_written",
    ...by,
    model,
    generation: "step",
    step,
    file: { path: output, hash: sha("0a"), identity, size: 3, producer: "command" },
});
const stepRead = (path: string, identity: ProvFileIdentity, read?: ProvReadFacts): ProvEvent => ({
    type: "input_used",
    ...by,
    step: { runId: "r2", stepId: "s9" },
    input: { path, identity, read, source: "artifact" },
});
/** The id of a `used` relation: the version, the ranges, the digest, and the reason of the read are in its last part. */
const usedId = (prefix: string, fileQn: string, facts: readonly (string | null)[]): string =>
    `inflexa:${prefix}-${fileQn.slice("inflexa:file-".length)}-${defaultProvDigest(JSON.stringify(facts))}`;
const usedOf = (events: readonly ProvEvent[]): unknown[] => Object.values(documentOf(events).used ?? {});

describe("the identity of a file", () => {
    test("the maker and a reader that does not know the hash give one entity", () => {
        const doc = documentOf([written(made), stepRead(output, made)]);

        expect(idsOf(doc, "entity", "inflexa:file-")).toEqual([outputQn]);
        expect(doc.entity?.[outputQn]).toEqual({
            "prov:type": "inflexa:File",
            "inflexa:path": output,
            "inflexa:hash": sha("0a"),
            "inflexa:size": { $: "3", type: "xsd:int" },
            "inflexa:producer": "command",
            "inflexa:source": "artifact",
            "inflexa:analysisId": analysisId,
            "inflexa:runId": "r1",
        });
    });

    test("the hash and the run are not in the name, and each other member is", () => {
        const nameOf = (identity: ProvFileIdentity, path = output, hash?: string): string => recorder.fileQName({ path, hash, identity });

        expect(nameOf({ analysisId, runId: "r2" }, output, sha("0b"))).toBe(outputQn);
        for (const other of [nameOf({}), nameOf({ analysisId: "a2" }), nameOf({ analysisId, version: sha("0a") }), nameOf({ analysisId }, "y.csv")]) {
            expect(other).not.toBe(outputQn);
        }
    });

    test("two reads that nobody can identify are two files, and each read says why", () => {
        const read = (stepId: string): ProvEvent => ({
            type: "input_used",
            ...by,
            step: { runId: "r1", stepId },
            input: {
                path: "/project/p1/x.csv",
                identity: project(`unknown:r1/${stepId}`),
                read: { unidentified: "version-changed" },
                source: "project",
            },
        });
        const doc = documentOf([read("s1"), read("s2")]);

        expect(idsOf(doc, "entity", "inflexa:file-")).toHaveLength(2);
        for (const used of Object.values(doc.used ?? {})) expect(used).toMatchObject({ "inflexa:unidentified": "version-changed", "inflexa:digest": "none" });
    });

    test.each([
        ["a file with no hash and no identity", "x.csv", undefined, "a file has no hash and no identity"],
        ["a path that is not well-formed Unicode", "\ud800.csv", {}, "the event has no canonical text"],
    ])("the kernel refuses %s", (_name, path, identity, message) => {
        // A JavaScript caller can leave both out, and the type of the key refuses it.
        // @ts-expect-error -- the test gives a key with no hash and no identity.
        const event: ProvEvent = { type: "input_used", ...by, step, input: { path, identity, source: "project" } };
        expect(applyProvEventDelta(recorder, event, keepAllTexts)._unsafeUnwrapErr()).toEqual({ type: "prov_apply_failed", cause: new Error(message) });
    });
});

describe("what a read received", () => {
    test.each<[string, ProvReadFacts | undefined, Record<string, string>]>([
        ["nothing that the host knows", undefined, { "inflexa:digest": "none" }],
        [
            "two parts, with a digest and the version",
            {
                version: "version:7",
                ranges: {
                    unit: "bytes",
                    spans: [
                        [0, 9],
                        [20, 29],
                    ],
                },
                digest: sha("0c"),
            },
            { "inflexa:version": "version:7", "inflexa:ranges": "bytes=0-9,20-29", "inflexa:digest": sha("0c") },
        ],
        ["pages, with no digest", { ranges: { unit: "pages", spans: [[2, 4]] } }, { "inflexa:ranges": "pages=2-4", "inflexa:digest": "none" }],
        ["no byte", { ranges: { unit: "bytes", spans: [] }, digest: sha("0d") }, { "inflexa:ranges": "bytes=", "inflexa:digest": sha("0d") }],
    ])("%s", (_name, read, attributes) => {
        const doc = documentOf([stepRead(output, made, read)]);

        // The facts are on the relation. Thus they change no name of a file.
        const facts = ["version", "ranges", "digest", "unidentified"].map((name) => attributes[`inflexa:${name}`] ?? null);
        expect(doc.used).toEqual({
            [usedId("used-input-r2-s9", outputQn, facts)]: {
                "prov:activity": "inflexa:step-r2-s9",
                "prov:entity": outputQn,
                ...attributes,
            },
        });
        expect(doc.entity?.[outputQn]).not.toHaveProperty(["inflexa:digest"]);
    });

    test("two reads of one file by one script are two relations, and each one keeps its own digest", () => {
        const part = (first: number, last: number, digest: string) =>
            ({ path: output, identity: made, read: { ranges: { unit: "bytes", spans: [[first, last]] }, digest } }) as const;
        const reads = [part(0, 9, sha("02")), part(20, 29, sha("01")), part(0, 9, sha("02"))];
        const used = usedOf([{ type: "script_run", ...person, model, script: { invocationId: "c1", reads, writes: [], tools: [], ok: true } }]);

        expect(used).toHaveLength(2);
        expect(used).toContainEqual(expect.objectContaining({ "inflexa:ranges": "bytes=0-9", "inflexa:digest": sha("02") }));
        expect(used).toContainEqual(expect.objectContaining({ "inflexa:ranges": "bytes=20-29", "inflexa:digest": sha("01") }));
    });

    test("the version of a read is the one of the file when the read gives none", () => {
        const used = usedOf([{ type: "input_used", ...by, step, input: { path: "/project/p1/x.csv", identity: project("version:5"), source: "project" } }]);
        expect(used).toEqual([expect.objectContaining({ "inflexa:version": "version:5" })]);
    });

    const secret = { path: "/project/p1/in.csv", identity: project("version:5"), read: { digest: sha("0e") } };
    const secretEntity = { "inflexa:path": "/project/p1/in.csv", "inflexa:version": "version:5", "inflexa:source": "project" };
    const command: Omit<ProvCommandRef, "inputs"> = { kind: "command", callKey: key("c1"), command: "Rscript a.R", exitCode: 0, outputs: [] };
    test.each<[string, ProvEvent]>([
        ["a command", { type: "command_executed", ...by, model, step, command: { ...command, inputs: [{ ...secret, source: "project" }] } }],
        [
            "a script",
            {
                type: "script_run",
                ...person,
                model,
                script: { invocationId: "c1", callKey: key("c1"), reads: [{ ...secret, source: "project" }], writes: [], tools: [], ok: true },
            },
        ],
    ])("the delta of %s names each file that it read", (_name, event) => {
        const doc = documentOf([event]);
        const [fileQn] = idsOf(doc, "entity", "inflexa:file-");

        expect(doc.entity?.[fileQn]).toEqual(secretEntity);
        expect(Object.values(doc.used ?? {})).toEqual([expect.objectContaining({ "prov:entity": fileQn, "inflexa:digest": sha("0e") })]);
    });

    test("a command names each file that it wrote", () => {
        const doc = documentOf([
            {
                type: "command_executed",
                ...by,
                model,
                step,
                command: { ...command, outputs: [{ path: output, hash: sha("0a"), identity: made }], inputs: [] },
            },
        ]);
        expect(doc.entity?.[outputQn]).toEqual({
            "inflexa:path": output,
            "inflexa:hash": sha("0a"),
            "inflexa:analysisId": analysisId,
            "inflexa:runId": "r1",
        });
    });

    test("a command that wrote its script again read the earlier version only", () => {
        const path = "runs/r1/s1/scripts/a.R";
        const doc = documentOf([
            {
                type: "command_executed",
                ...by,
                model,
                step,
                command: {
                    ...command,
                    scriptPath: path,
                    outputs: [{ path, hash: sha("02"), identity: made }],
                    inputs: [{ path, hash: sha("01"), identity: { ...made, version: sha("01") }, source: "own" }],
                },
            },
        ]);
        expect(Object.values(doc.used ?? {})).toEqual([expect.objectContaining({ "inflexa:version": sha("01") })]);
        expect(Object.values(doc.activity ?? {})[0]).not.toHaveProperty(["inflexa:unresolvedScript"]);
    });

    test("a script that only an input names is a file of the document, and no path without a file", () => {
        const input = { path: "data/a.py", identity: { analysisId: "a2" }, source: "artifact" } as const;
        const doc = documentOf([{ type: "command_executed", ...by, model, step, command: { ...command, scriptPath: input.path, inputs: [input] } }]);
        expect(Object.values(doc.used ?? {})).toEqual([expect.objectContaining({ "prov:entity": recorder.fileQName(input) })]);
        expect(Object.values(doc.activity ?? {})[0]).not.toHaveProperty(["inflexa:unresolvedScript"]);
    });

    test("an input of another analysis with the path of the script is not the script", () => {
        const script = { path: "data/a.py", hash: sha("01"), identity: made };
        const other = { path: "data/a.py", identity: { analysisId: "a2" }, source: "artifact" } as const;
        const event: ProvEvent = {
            type: "command_executed",
            ...by,
            model,
            step,
            command: { ...command, scriptPath: script.path, outputs: [script], inputs: [other] },
        };
        expect(
            relationRecords(documentOf([event]), "used")
                .map((record) => record["prov:entity"])
                .sort(),
        ).toEqual([script, other].map(recorder.fileQName).sort());
    });

    test("a command that wrote its script again keeps the two edges of a stored document when no identity names the files", () => {
        const [first, second] = [sha("01"), sha("02")].map((hash) => ({ path: "a.R", hash }));
        const doc = documentOf([
            {
                type: "command_executed",
                ...by,
                model,
                step,
                command: { ...command, scriptPath: "a.R", outputs: [second], inputs: [{ ...first, source: "own" }] },
            },
        ]);
        expect(
            relationRecords(doc, "used")
                .map((record) => record["prov:entity"])
                .sort(),
        ).toEqual([first, second].map(recorder.fileQName).sort());
    });

    test("a command that read an output of its own step gives the file no source", () => {
        const doc = documentOf([
            { type: "command_executed", ...by, model, step, command: { ...command, inputs: [{ path: output, identity: made, source: "own" }] } },
        ]);
        expect(doc.entity?.[outputQn]).toEqual({ "inflexa:path": output, "inflexa:analysisId": analysisId, "inflexa:runId": "r1" });
    });

    const scriptFile = { path: "runs/r1/s1/scripts/a.R", hash: sha("0f"), identity: made };
    test.each([
        ["says the digest of the input one time", [{ ...scriptFile, source: "own" as const, read: { digest: sha("0f") } }], sha("0f")],
        ["says that no digest exists when no input names it", [], "none"],
    ])("a command that wrote and ran its script %s", (_name, inputs, digest) => {
        const used = usedOf([
            { type: "command_executed", ...by, model, step, command: { ...command, scriptPath: scriptFile.path, outputs: [scriptFile], inputs } },
        ]);
        expect(used).toEqual([expect.objectContaining({ "inflexa:digest": digest, "prov:role": "script" })]);
    });

    /** The path of each file that the activity of an event used, and its role. */
    function rolesOf(event: ProvEvent): string[] {
        const doc = documentOf([event]);
        const paths = new Map(Object.entries(doc.entity ?? {}).map(([id, file]) => [id, z.looseObject({ "inflexa:path": z.string().optional() }).parse(file)]));
        return relationRecords(doc, "used")
            .map(
                (record) =>
                    `${paths.get(z.string().parse(record["prov:entity"]))?.["inflexa:path"] ?? ""} ${z.string().default("-").parse(record["prov:role"])}`,
            )
            .sort();
    }
    const ran = (fields: Pick<ProvCommandRef, "scriptPath" | "programs"> & Partial<Pick<ProvCommandRef, "inputs" | "outputs">>): ProvEvent => ({
        type: "command_executed",
        ...by,
        model,
        step,
        command: { ...command, inputs: [], ...fields },
    });
    const data = { path: "/project/p1/genes.csv", identity: project("version:1"), source: "project" } as const;

    test("only the script of a command has a role, for each read of it", () => {
        const { path } = scriptFile;
        const own = { ...scriptFile, source: "own" } as const;
        const other = { path, identity: { analysisId: "a2" }, source: "artifact" } as const;
        const part = (first: number): ProvReadFacts => ({ ranges: { unit: "bytes", spans: [[first, first + 9]] } });

        const [asData, asScript] = [`${data.path} -`, `${path} script`];
        expect(rolesOf(ran({ scriptPath: path, inputs: [data, own] }))).toEqual([asData, asScript]);
        expect(rolesOf(ran({ scriptPath: path, inputs: [0, 20].map((first) => ({ ...own, read: part(first) })) }))).toEqual([asScript, asScript]);
        expect(rolesOf(ran({ scriptPath: path, outputs: [scriptFile], inputs: [other] }))).toEqual([`${path} -`, asScript]);
        expect(rolesOf(ran({ scriptPath: "gone.R", inputs: [data] }))).toEqual([asData]);
        // Two versions of the script of one other analysis, and of the project.
        const versionsOf = (identity: ProvFileIdentity) =>
            (["version:1", "version:2"] as const).map((version) => ({ path, identity: { ...identity, version }, source: "artifact" }) as const);
        expect(rolesOf(ran({ scriptPath: path, inputs: versionsOf({ analysisId: "a2" }) }))).toEqual([asScript, asScript]);
        expect(rolesOf(ran({ scriptPath: path, inputs: versionsOf({}) }))).toEqual([asScript, asScript]);
    });

    test("the script is one path of one analysis, in each combination of two outputs and two inputs with the path", () => {
        const { path } = scriptFile;
        const file = (maker: string, identity?: ProvFileIdentity): { maker: string; key: ProvFileKey } => ({
            maker,
            key: identity === undefined ? { path, hash: sha("0f") } : { path, identity },
        });
        const files = [
            file("no identity"),
            file("own", { analysisId }),
            file("own", { analysisId, version: "version:2" }),
            file("a2", { analysisId: "a2" }),
            file("a3", { analysisId: "a3" }),
            file("project", project("version:1")),
        ];
        const groups = [[], ...files.map((one) => [one]), ...files.flatMap((one) => files.map((other) => [one, other]))];
        for (const outputs of groups) {
            for (const inputs of groups) {
                const makers = new Set([...outputs, ...inputs].map(({ maker }) => maker));
                makers.delete("no identity");
                const script = makers.has("own") ? "own" : makers.size === 1 ? [...makers][0] : undefined;
                const isScript = ({ maker }: { maker: string }): boolean => maker === "no identity" || maker === script;
                const written = outputs.find(isScript);
                // A command reads the script that it wrote. When an input is the script, that is the file it read. A stored document has the two.
                const reads = written !== undefined && (written.maker === "no identity" || !inputs.some(isScript)) ? [...inputs, written] : inputs;

                const event = ran({
                    scriptPath: path,
                    outputs: outputs.map(({ key }) => key),
                    inputs: inputs.map(({ key }) => ({ ...key, source: "artifact" }) as const),
                });
                const delta = applyProvEventDelta(recorder, event, keepAllTexts)._unsafeUnwrap();
                const recordsOf = (section: string): JsonObject[] =>
                    Object.values(jsonObject.parse(delta[section] ?? {})).map((record) => jsonObject.parse(record));
                const given = recordsOf("used").map((relation) => JSON.stringify([relation["prov:entity"], relation["prov:role"] ?? null]));
                const expected = reads.map((read) => JSON.stringify([recorder.fileQName(read.key), read.maker === script ? "script" : null]));
                const name = JSON.stringify({ outputs: outputs.map(({ maker }) => maker), inputs: inputs.map(({ maker }) => maker) });
                expect([name, given.sort()]).toEqual([name, [...new Set(expected)].sort()]);
                const [activity] = recordsOf("activity");
                expect([name, activity["inflexa:unresolvedScript"]]).toEqual([name, [...outputs, ...inputs].some(isScript) ? undefined : path]);
            }
        }
    });

    test("only the script of a script run has a role", () => {
        const script = { path: "scripts/a.js", hash: sha("0e"), identity: made, size: 1 };
        const run = { invocationId: "c1", script, reads: [data], writes: [], tools: [], ok: true };
        const rolesOfRun = (reads: ProvScriptRunRef["reads"]): string[] => rolesOf({ type: "script_run", ...person, model, script: { ...run, reads } });
        expect(rolesOfRun([data])).toEqual([`${data.path} -`, `${script.path} script`]);
        const part = { ranges: { unit: "bytes", spans: [[0, 9]] } } as const;
        expect(rolesOfRun([{ path: script.path, identity: made, read: part }])).toEqual([`${script.path} script`, `${script.path} script`]);
    });

    test.each<[string, ProvCommandRef["programs"], unknown]>([
        ["a pipe", ["sh", "samtools", "samtools"], ["sh", "samtools"]],
        ["one program", ["Rscript"], "Rscript"],
        ["no program", [], "none"],
        ["a host that did not see them", "unknown", "unknown"],
        ["a recorder that does not ask", undefined, undefined],
    ])("the programs of a command: %s", (_name, programs, expected) => {
        const [activity] = Object.values(documentOf([ran({ programs })]).activity ?? {});
        expect(jsonObject.parse(activity)["inflexa:program"]).toEqual(expected);
    });
});

/** One event of each kind that names its activity by a call. */
const callEvents: [string, string, (call: { invocationId: string; callKey?: string; startedAtMs?: number }) => ProvEvent][] = [
    [
        "a file tool that writes",
        "inflexa:call-",
        (call) => ({
            type: "file_written",
            ...person,
            model,
            generation: "call",
            call: { ...call, tool: "write_file", threadId: "t1" },
            file: { path: "notes.md", hash: sha("01"), identity: { analysisId, version: sha("01") }, size: 1, producer: "file_tool" },
        }),
    ],
    [
        "a file tool that reads",
        "inflexa:call-",
        (call) => ({
            type: "file_read",
            ...person,
            model,
            call: { ...call, tool: "read_file", threadId: "t1" },
            input: { path: output, identity: made, source: "artifact" },
        }),
    ],
    [
        "a script",
        "inflexa:script-",
        (call) => ({ type: "script_run", ...person, model, script: { ...call, threadId: "t1", reads: [], writes: [], tools: [], ok: true } }),
    ],
    [
        "a download",
        "inflexa:download-",
        (call) => ({
            type: "files_downloaded",
            ...person,
            model,
            download: {
                ...call,
                threadId: "t1",
                files: [{ path: "/project/p1/a.csv", identity: project("version:1"), size: 1, source: { kind: "url", url: "https://example.org/a.csv" } }],
            },
        }),
    ],
];

describe("the key of a call", () => {
    test.each(callEvents)("%s: one call id in two turns gives two activities, and one call gives one", (_name, prefix, eventOf) => {
        const [first, second] = ["turn 1", "turn 2"].map((turn) => eventOf({ invocationId: "c1", callKey: key(turn) }));

        expect(idsOf(documentOf([first, second]), "activity", prefix)).toHaveLength(2);
        expect(idsOf(documentOf([first, first]), "activity", prefix)).toEqual([`${prefix}${defaultProvDigest(key("turn 1"))}`]);
        // With no key, the thread and the call id are the name, as in a stored document.
        expect(idsOf(documentOf([eventOf({ invocationId: "c1" })]), "activity", prefix)).toEqual([`${prefix}${defaultProvDigest("t1|c1")}`]);
    });

    test("two calls that wrote the same bytes to one path both generated the file", () => {
        const [, , eventOf] = callEvents[0];
        const doc = documentOf(["turn 1", "turn 2"].map((turn) => eventOf({ invocationId: "c1", callKey: key(turn) })));

        const calls = ["turn 1", "turn 2"].map((turn) => `inflexa:call-${defaultProvDigest(key(turn))}`);
        expect(new Set(relationRecords(doc, "wasGeneratedBy").map((record) => record["prov:activity"]))).toEqual(new Set(calls));
        expect(idsOf(doc, "entity", "inflexa:file-")).toHaveLength(1);
    });

    test("a call and a command with one key both generated the script that the call wrote", () => {
        const [, , eventOf] = callEvents[0];
        const script = { path: "notes.md", hash: sha("01"), identity: { analysisId, version: sha("01") } } as const;
        const doc = documentOf([
            eventOf({ invocationId: "c1", callKey: key("turn 1") }),
            {
                type: "command_executed",
                ...by,
                model,
                step,
                command: { kind: "command", callKey: key("turn 1"), command: "x", exitCode: 0, outputs: [script], inputs: [] },
            },
        ]);
        expect(new Set(relationRecords(doc, "wasGeneratedBy").map((record) => record["prov:activity"]))).toEqual(
            new Set([`inflexa:call-${defaultProvDigest(key("turn 1"))}`, recorder.commandQName(step, [], key("turn 1"))]),
        );
    });

    test("two downloads of two steps with one call id and no key are two activities", () => {
        const downloadIn = (stepId: string): ProvEvent => ({
            type: "files_downloaded",
            ...by,
            model,
            download: { invocationId: "c1", step: { runId: "r1", stepId }, files: [] },
        });
        const doc = documentOf([downloadIn("s1"), downloadIn("s2")]);
        expect(
            relationRecords(doc, "wasInformedBy")
                .map((record) => record["prov:informant"])
                .sort(),
        ).toEqual(["inflexa:step-r1-s1", "inflexa:step-r1-s2"]);
    });

    test("two commands of one step with no output are two activities with their own text", () => {
        const commandOf = (call: string, text: string): ProvEvent => ({
            type: "command_executed",
            ...by,
            model,
            step,
            command: { kind: "command", callKey: key(call), command: text, exitCode: 0, outputs: [], inputs: [] },
        });
        const doc = documentOf([commandOf("c1", "ls"), commandOf("c2", "pwd")]);

        const textOf = (call: string): unknown => doc.activity?.[recorder.commandQName(step, [], key(call))];
        expect(recorder.commandQName(step, [], key("c1"))).toBe(`inflexa:cmd-r1-s1-${defaultProvDigest(key("c1"))}`);
        expect(textOf("c1")).toMatchObject({ "inflexa:command": "ls" });
        expect(textOf("c2")).toMatchObject({ "inflexa:command": "pwd" });
        expect(Object.keys(doc.wasInformedBy ?? {})).toHaveLength(2);
    });
});

describe("the time of an act", () => {
    test.each(callEvents)("%s starts at the time of its call, and an act with no time has none", (_name, prefix, eventOf) => {
        const activityOf = (event: ProvEvent): unknown => {
            const doc = documentOf([event]);
            return doc.activity?.[idsOf(doc, "activity", prefix)[0]];
        };
        const time = "2023-11-14T22:13:20.500000+00:00";
        const timed = activityOf(eventOf({ invocationId: "c1", startedAtMs: 1_700_000_000_500 }));
        const untimed = activityOf(eventOf({ invocationId: "c1" }));

        expect(timed).toEqual({ ...Object(untimed), "prov:startTime": time });
        expect(untimed).not.toHaveProperty(["prov:startTime"]);
    });
});

describe("the read of an agent outside a step", () => {
    const call = { invocationId: "c1", callKey: key("turn 1"), threadId: "t1" };
    const read: ProvEvent = {
        type: "file_read",
        ...person,
        model,
        call: { ...call, tool: "read_file", startedAtMs: 1_700_000_000_000 },
        input: {
            path: "/project/p1/in.csv",
            identity: project("version:5"),
            read: { ranges: { unit: "bytes", spans: [[0, 99]] }, digest: sha("0e") },
            source: "project",
            download: { kind: "url", url: "https://example.org/in.csv" },
        },
    };
    const callQn = `inflexa:call-${defaultProvDigest(call.callKey)}`;

    test("the call uses the file, and the person and the model are its agents", () => {
        const doc = documentOf([read]);
        const [fileQn] = idsOf(doc, "entity", "inflexa:file-");

        expect(doc.activity).toEqual({
            [callQn]: {
                "prov:type": "inflexa:FileToolRead",
                "prov:startTime": "2023-11-14T22:13:20+00:00",
                "inflexa:tool": "read_file",
                "inflexa:invocationId": "c1",
                "inflexa:threadId": "t1",
            },
        });
        expect(Object.values(doc.used ?? {})).toEqual([
            {
                "prov:activity": callQn,
                "prov:entity": fileQn,
                "inflexa:version": "version:5",
                "inflexa:ranges": "bytes=0-99",
                "inflexa:digest": sha("0e"),
            },
        ]);
        const associations = relationRecords(doc, "wasAssociatedWith");
        expect(associations.map((record) => record["prov:agent"]).sort()).toEqual([recorder.modelAgentQName(model), "inflexa:agent-user-u-42"]);
        expect(Object.values(doc.wasDerivedFrom ?? {})).toEqual([
            { "prov:generatedEntity": fileQn, "prov:usedEntity": idsOf(doc, "entity", "inflexa:source-")[0] },
        ]);
        expect(doc.wasGeneratedBy).toBeUndefined();
    });
});

describe("the reads of a step", () => {
    test.each(["complete", "too-long"])("the step says %s, and its end adds to the same activity", (reads) => {
        const doc = documentOf([
            { type: "step_reads", ...by, step, reads },
            { type: "step_completed", ...by, model, outcome: { ...step, status: "completed", completedAtMs: 1000 } },
        ]);
        expect(doc.activity).toEqual({
            "inflexa:step-r1-s1": {
                "prov:type": "inflexa:Step",
                "prov:endTime": "1970-01-01T00:00:01+00:00",
                "inflexa:runId": "r1",
                "inflexa:stepId": "s1",
                "inflexa:status": "completed",
                "inflexa:reads": reads,
            },
        });
    });
});

describe("the folders of a run", () => {
    test.each<[string, readonly `/project/${string}`[] | "unknown" | undefined, unknown]>([
        ["two folders", ["/project/p1", "/project/p2"], ["/project/p1", "/project/p2"]],
        ["no folder", [], "none"],
        ["folders that nobody knows", "unknown", "unknown"],
        ["a recorder that does not ask", undefined, undefined],
    ])("%s", (_name, folders, value) => {
        const doc = documentOf([{ type: "run_started", ...by, run: { runId: "r1", startedAtMs: 0, folders } }]);
        expect(parseProvJson(JSON.stringify({ run: doc.activity?.["inflexa:run-r1"] })).run?.["inflexa:folder"]).toEqual(value);
    });
});

describe("the models that worked", () => {
    const agentsOf = (event: ProvEvent): string[] => idsOf(documentOf([event]), "agent", "inflexa:agent-model-");
    const stepWith = (models: `${string}/${string}` | `${string}/${string}`[]): ProvEvent => ({
        type: "step_completed",
        ...by,
        model: models,
        outcome: { ...step, status: "canceled", completedAtMs: 1000 },
    });

    test("a step names each model, and none when no model replied", () => {
        expect(agentsOf(stepWith(["vendor/a", "vendor/b"])).sort()).toEqual(
            [recorder.modelAgentQName("vendor/a"), recorder.modelAgentQName("vendor/b")].sort(),
        );
        expect(agentsOf(stepWith([]))).toEqual([]);
        expect(documentOf([stepWith(["vendor/a"])])).toEqual(documentOf([stepWith("vendor/a")]));
    });

    test("a session that a person opened names no model", () => {
        const doc = documentOf([{ type: "session_created", ...person, session: { threadId: "t1", kind: "conversation" } }]);
        expect(Object.keys(doc.agent ?? {})).toEqual(["inflexa:agent-user-u-42"]);
        expect(Object.values(doc.wasAssociatedWith ?? {})).toEqual([{ "prov:activity": "inflexa:action-action", "prov:agent": "inflexa:agent-user-u-42" }]);
        expect(doc.actedOnBehalfOf).toBeUndefined();
    });
});

test("a download of a step is informed by the step", () => {
    const doc = documentOf([
        {
            type: "files_downloaded",
            ...by,
            model,
            download: {
                invocationId: "c1",
                callKey: key("c1"),
                step,
                files: [{ path: "/project/p1/a.csv", identity: project("version:1"), size: 1, source: { kind: "url", url: "https://example.org/a.csv" } }],
            },
        },
    ]);
    const digest = defaultProvDigest(key("c1"));
    expect(doc.wasInformedBy).toEqual({
        [`inflexa:informed-download-${digest}`]: { "prov:informed": `inflexa:download-${digest}`, "prov:informant": "inflexa:step-r1-s1" },
    });
});

describe("a read with a fact that no record keeps", () => {
    const hashed = { path: output, hash: sha("0a"), source: "project" } as const;
    test.each([
        ["a file with no identity has facts", { ...hashed, read: { digest: sha("0a") } }, "a read of a file with no identity has facts"],
        [
            "a file with an identity names a second analysis",
            { ...hashed, identity: made, analysisId: "a2" },
            "a read of a file with an identity names a second analysis",
        ],
    ])("the kernel refuses the event when %s", (_name, input, message) => {
        expect(applyProvEventDelta(recorder, { type: "input_used", ...by, step, input }, keepAllTexts)._unsafeUnwrapErr()).toEqual({
            type: "prov_apply_failed",
            cause: new Error(message),
        });
    });
});

describe("a text of the host with a fixed form", () => {
    const read = (facts: ProvReadFacts): ProvEvent => stepRead(output, made, facts);
    const file = (version: string): ProvEvent[] => {
        // @ts-expect-error -- the host gives a text, and a JavaScript caller can give each one.
        const typed: ProvFileVersion = version;
        return [stepRead("/project/p1/x.csv", { version: typed }), read({ version: typed }), written({ version: typed })];
    };
    const span = (first: number, last: number, unit: "bytes" | "pages" = "bytes"): ProvEvent => read({ ranges: { unit, spans: [[first, last]] } });
    const run = (folder: `/project/${string}`): ProvEvent => ({ type: "run_started", ...by, run: { runId: "r1", startedAtMs: 0, folders: [folder] } });
    const reads = (word: string): ProvEvent => ({ type: "step_reads", ...by, step, reads: word });
    const keyed = callEvents.map(([name, , eventOf]): [string, ProvEvent, string] => [
        `${name} with a key that is no digest`,
        eventOf({ invocationId: "c1", callKey: "turn|c1" }),
        "the key of a call",
    ]);

    test.each<[string, ProvEvent, string]>([
        ...keyed,
        [
            "a command with an empty key",
            { type: "command_executed", ...by, model, step, command: { kind: "command", callKey: "", command: "x", exitCode: 0, outputs: [], inputs: [] } },
            "the key of a call",
        ],
        ["a digest with no scheme", read({ digest: "0a" }), "the digest of a read"],
        ["an empty digest", read({ digest: "" }), "the digest of a read"],
        ["ranges that go back", span(9, 0), "the ranges of a read"],
        ["ranges with a number that is not whole", span(0.5, 1), "the ranges of a read"],
        ["ranges with no number", span(0, Number.NaN), "the ranges of a read"],
        ["ranges with the page 0", span(0, 1, "pages"), "the ranges of a read"],
        ["the message of an error as the reason", read({ unidentified: "ENOENT: /home/jane/ward.csv" }), "the reason of a read that nobody can identify"],
        ["the message of an error as the word of the reads", reads("ENOENT: /home/jane/ward.csv"), "the word of the reads of a step"],
        ["a path below a folder", run("/project/p1/Jane"), "a folder of a run"],
        ["the name of a folder", run("/project/Jane Doe 1950-01-02"), "a folder of a run"],
        ["the folder above the folders", run("/project/.."), "a folder of a run"],
        ...["/home/jane/run.sh", "", "a\nb", "a".repeat(256)].map((program): [string, ProvEvent, string] => [
            `the program ${JSON.stringify(program.slice(0, 20))}`,
            {
                type: "command_executed",
                ...by,
                model,
                step,
                command: { kind: "command", command: "x", exitCode: 0, programs: [program], outputs: [], inputs: [] },
            },
            "a program of a command",
        ]),
        // A build with no types can give these, and each log keeps a program because it is a name.
        ...["sh -c Maria", ["sh", 123], ["sh", null], null, { 0: "sh" }].map((programs): [string, ProvEvent, string] => {
            const command: ProvCommandRef = { kind: "command", command: "x", exitCode: 0, outputs: [], inputs: [] };
            return [
                `the programs ${JSON.stringify(programs)}, which are no list of names`,
                { type: "command_executed", ...by, model, step, command: Object.assign<ProvCommandRef, { programs: unknown }>(command, { programs }) },
                "a program of a command",
            ];
        }),
        ["the number of a person as a digest", read({ digest: "phone:5551234567" }), "the digest of a read"],
        ...["7", "version:", "sha256:Jane Doe", "unknown:ENOENT: /home/jane"].flatMap((version) =>
            file(version).map((event, index): [string, ProvEvent, string] => [
                `the version ${version} of ${["a file that a step read", "a read", "a file that a step wrote"][index]}`,
                event,
                "the version of a file",
            ]),
        ),
    ])("the kernel refuses %s", (_name, event, name) => {
        expect(applyProvEventDelta(recorder, event, keepAllTexts)._unsafeUnwrapErr()).toEqual({
            type: "prov_apply_failed",
            cause: new Error(`${name} does not have its form`),
        });
    });

    const uuid = "01890f2a-7c3e-7abc-9def-000000000000";
    const hex = "0a".repeat(32);
    // The texts that the hosts of today give. A form that refuses one of them loses the event.
    test.each<[string, ProvEvent[]]>([
        ["a folder with a UUID", [run(`/project/${uuid}`)]],
        ["a folder with another safe id of the harness", [run("/project/ir-1"), run("/project/my_root.v2")]],
        ["the version of a file with a known hash", file(`sha256:${hex}`)],
        ["the version of a file on a disk", file("version:12345678:1024:1735000000000000000:1735000000000000001")],
        ["the version id of an object", file("version:3HL4kqtJvjVBH40Nrjfkd.L_x+/y=")],
        ["the entity tag of an object", file(`version:"d41d8cd98f00b204e9800998ecf8427e-38"`)],
        ["the generation of an object", file("version:1735000000000000")],
        ["the place of a read in a step and in a call", [...file(`unknown:${uuid}/T1.S1_a-b`), ...file(`unknown:${hex}`)]],
        ["a digest of the bytes, and one of blocks", [read({ digest: `sha256:${hex}` }), read({ digest: `blake3-blocks-256k:${hex}` })]],
        ["one byte, one page, and a large file", [span(0, 0), span(3, 3, "pages"), span(0, 2 ** 45)]],
        [
            "each reason of a read that nobody can identify",
            ["absent", "changed", "no-answer", "no-version", "not-in-view", "not-readable", "outside", "undeclared-step", "version-changed"].map(
                (unidentified) => read({ unidentified }),
            ),
        ],
        ["each word of the reads of a step", ["complete", "cut", "damaged", "too_long"].map(reads)],
    ])("the kernel takes %s", (_name, events) => {
        for (const event of events) expect(applyProvEventDelta(recorder, event, keepAllTexts).isOk()).toBe(true);
    });
});

test("two paths that are not well-formed Unicode never give one name, also when only a relation names the file", () => {
    const readOf = (path: string): ProvEvent => ({
        type: "command_executed",
        ...by,
        model,
        step,
        command: { kind: "command", command: "x", exitCode: 0, outputs: [], inputs: [{ path, hash: sha("0a"), source: "own" }] },
    });
    // The digest reads a lone surrogate as U+FFFD.
    expect(applyProvEventDelta(recorder, readOf("\ufffd"), keepAllTexts).isOk()).toBe(true);
    for (const path of ["\ud800", "\udfff"]) {
        expect(applyProvEventDelta(recorder, readOf(path), keepAllTexts)._unsafeUnwrapErr()).toEqual({
            type: "prov_apply_failed",
            cause: new Error("the event has no canonical text"),
        });
        expect(() => recorder.fileQName({ path, identity: {} })).toThrow("a text of a name is not well-formed Unicode");
    }
});
