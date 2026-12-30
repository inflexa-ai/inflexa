import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { keepAllTexts } from "@inflexa-ai/prov-kernel";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";
import { z } from "zod";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { asKept, keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { presentAt } from "../../lib/present.js";
import { ProvenanceCollector, type StepAct } from "../../provenance/collector.js";
import { callKeyOf } from "../../provenance/event-id.js";
import { entryOf, type ProvActors, type ProvFact } from "../../provenance/event-map.js";
import { feedExecFrame } from "../../provenance/exec-frame.js";
import { type FileRead, type Sha256, Sha256Schema } from "../../provenance/file-name.js";
import type { ProvFactKeeper } from "../../provenance/recorder.js";
import type { TemplateRender } from "../../provenance/types.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { ProvenanceFrameSchema, type ProvenanceFrame } from "../../sandbox/types.js";
import type { ArtifactManifestEntry } from "../../schemas/artifact-manifest.js";
import type { FileLook, FileLooks, LookAtFiles } from "../../workspace/file-looks.js";
import type { ProjectView } from "../../workspace/project-view.js";
import type { ArtifactRegistry } from "../artifact-registry.js";
import { keepStepFacts, stepFacts } from "../step-facts.js";
import type { StepReads } from "../step-reads.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const R = "11111111-0000-4000-8000-000000000001";
const S = "de";
const place = { analysisId: A, runId: R, stepId: S };
const dir = `runs/${R}/${S}/`;
const by = { model: "test-model" };
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const shaOf = (content: string): Sha256 => Sha256Schema.parse(computeSha256(Buffer.from(content)));

const ACTORS: ProvActors = {
    program: () => ({ kind: "system", label: "host", version: "1.0.0" }),
    person: (id) => ({ kind: "user", id }),
    starterOf: (id) => ({ kind: "user", id }),
    providerOf: () => undefined,
};

const NO_READS: StepReads = { inputs: new Map(), files: [], record: "complete" };
const madeFacts = (step: typeof place, acts: readonly StepAct[], results: readonly ArtifactManifestEntry[], lastLooks: FileLooks): ProvFact[] =>
    stepFacts(step, acts, results, lastLooks, NO_READS);

const TEMPLATE: TemplateRender = { template: "tpl@1", label: "DE", settings: [], overrides: [] };

type Paths = readonly string[];
type Contents = Readonly<Record<string, string>>;
/** What a command does. `moves`: the folders that change places. `hidden`: the changes of other processes, which no frame reports. `looks: "none"`: the disk gave no answer. `readBy`: the layers that report the reads. */
type Command = {
    readonly reads?: Paths;
    readonly writes?: Contents;
    readonly removes?: Paths;
    readonly moves?: Paths;
    readonly hidden?: Contents;
    readonly looks?: "none";
    readonly readBy?: Paths;
};

const HOOK = ["preload"];
const BOTH = ["inotify", "preload"];
const entry = (path: string, layers: readonly string[]) => ({ path: path.startsWith("/") ? path : `/${A}/${dir}${path}`, layers: [...layers] });

/** A step on a model of the disk. Its tools feed the collector as the ones of the agent do, and each act has the looks of the harness. The calls are `c0`, `c1`, and so on. */
function newStep() {
    const collector = new ProvenanceCollector({ stepId: S, runId: R });
    const disk = new Map<string, { readonly content: string; readonly look: FileLook }>();
    let calls = 0;
    let versions = 0;
    const newCall = (): string => `c${String(calls++)}`;
    const put = (contents: Contents = {}): void => {
        for (const [path, content] of Object.entries(contents)) disk.set(path, { content, look: `file:${String(versions++)}` });
    };
    const looksAt = (paths: Paths): FileLooks => Object.fromEntries(paths.map((path) => [`${dir}${path}`, disk.get(path)?.look ?? "gone"]));
    const write = (callId: string, toolName: string, path: string, content: string, template?: TemplateRender): void => {
        put({ [path]: content });
        const artifact = { path: `${dir}${path}`, hash: shaOf(content), size: content.length, toolName, invocationId: callId, template };
        collector.recordFileToolWrite(artifact, by, looksAt([path]));
    };
    const exec = (callId: string, exitCode: number | null, provenance: ProvenanceFrame | undefined, looks?: FileLooks, scriptPath?: string): void =>
        feedExecFrame({ collector, mountRoot: `/${A}`, command: ["Rscript", "de.R"], callId, by, scriptPath, exitCode, durationMs: 7, provenance, looks });
    /** The capture reports the open of each write as a read of `inotify`, and a file that appears as a write of it. */
    const run = (
        callId: string,
        { reads = [], writes = {}, removes = [], moves = [], hidden, looks, readBy = BOTH }: Command,
        exitCode: number | null = 0,
        placed: Paths = [],
    ): void => {
        const frame = {
            disabled: false,
            reads: [...reads.map((path) => entry(path, readBy)), ...Object.keys(writes).map((path) => entry(path, ["inotify"]))],
            writes: [
                ...Object.keys(writes).map((path) => entry(path, disk.has(path) ? HOOK : BOTH)),
                ...[...placed, ...moves].map((path) => entry(path, ["inotify"])),
            ],
            deletes: removes.map((path) => entry(path, BOTH)),
        };
        put(writes);
        for (const path of removes) disk.delete(path);
        put(hidden);
        exec(callId, exitCode, frame, looks === "none" ? {} : looksAt([...reads, ...Object.keys(writes), ...removes, ...placed]));
    };
    const step = {
        writes: (path: string, content: string) => {
            write(newCall(), "write_file", path, content);
            return step;
        },
        runs: (command: Command, exitCode: number | null = 0) => {
            run(newCall(), command, exitCode);
            return step;
        },
        /** Nobody knows the files of the command. */
        runsUnlisted: (frame: ProvenanceFrame | undefined, writes: Contents = {}) => {
            put(writes);
            exec(newCall(), null, frame);
            return step;
        },
        /** One call puts the files in place, and then it runs the first one. The capture reports the files as writes of the command too. */
        runsTemplate: (placed: Contents, { reads = [], ...command }: Command) => {
            const callId = newCall();
            for (const [path, content] of Object.entries(placed)) write(callId, "run_template", path, content, TEMPLATE);
            run(callId, { reads: [...Object.keys(placed), ...reads], ...command }, 0, Object.keys(placed));
            return step;
        },
        /** `hosts` are files that the host writes at the end. Each file of the disk is a result, but a path of `ignored` is none. */
        facts: ({ hosts, ignored = [], looks }: { readonly hosts?: Contents; readonly ignored?: Paths; readonly looks?: "none" } = {}) => {
            put(hosts);
            const results = [...disk].flatMap(([path, { content }]): [string, string][] => (ignored.includes(path) ? [] : [[path, content]]));
            return madeFacts(place, collector.getActs(), resultsOf(Object.fromEntries(results)), looks === "none" ? {} : looksAt([...disk.keys()]));
        },
    };
    return step;
}

const resultsOf = (results: Contents): ArtifactManifestEntry[] =>
    Object.entries(results).map(([path, content]) => ({ stepId: S, runId: R, path, size: content.length, type: "output", hash: shaOf(content) }));

/** `output` is the name of the last bytes. Each other version is in the name. */
const nameOf = ({ path, identity }: { path: string; identity: { version?: string } }): string => `${path.slice(dir.length)}@${identity.version ?? "output"}`;
const at = (path: string, content: string): string => `${path}@${shaOf(content)}`;
const unknownTo = (path: string, callId: string): string => `${path}@unknown:${callKeyOf({ runId: R, stepId: S, callId })}`;

const commandsOf = (facts: readonly ProvFact[]) =>
    facts.flatMap((fact) =>
        fact.type === "command_executed"
            ? [
                  {
                      call: fact.callId,
                      reads: fact.inputs.map(nameOf),
                      made: fact.outputs.map(nameOf),
                      why: fact.inputs.flatMap(({ read }) => read.unidentified ?? []),
                  },
              ]
            : [],
    );
const filesOf = (facts: readonly ProvFact[]) =>
    facts.flatMap((fact) => (fact.type === "step_file_written" ? [[nameOf(fact.file), typeof fact.by === "string" ? fact.by : fact.by.callId]] : []));

/**
 * Real frames of the sandbox. The tracker and its hooks (`images/sandbox-base`) ran each history in a container, and
 * `createFileLooks` looked at the folder of the step on the host after each act. `line` is what the act did.
 */
const LooksSchema = z.record(z.string(), z.union([z.enum(["folder", "gone"]), z.templateLiteral(["file:", z.string()])]));
const RecordedSchema = z.record(
    z.string(),
    z.object({
        acts: z.array(
            z.union([
                z.object({ path: z.string(), content: z.string(), looks: LooksSchema }),
                z.object({ line: z.string(), exitCode: z.number(), frame: ProvenanceFrameSchema, looks: LooksSchema }),
            ]),
        ),
        results: z.record(z.string(), z.string()),
        looks: LooksSchema,
    }),
);
const RECORDED = parseJsonAs(
    readFileSync(new URL("../__fixtures__/sandbox-frames.json", import.meta.url), "utf8")
        .replaceAll("{analysis}", A)
        .replaceAll("{run}/s", `${R}/${S}`),
    RecordedSchema,
);

/** The facts of a recorded history, and the text of each hash in them. `script`: the path that the harness takes as the script of each command. */
function recordedFacts(name: string, script?: string): { readonly facts: ProvFact[]; readonly textOf: ReadonlyMap<string, string> } {
    const { acts, results, looks } = RECORDED[name] ?? { acts: [], results: {}, looks: {} };
    const collector = new ProvenanceCollector({ stepId: S, runId: R });
    const textOf = new Map<string, string>(Object.values(results).map((content) => [shaOf(content), content.trim()]));
    const scriptPath = script && `${dir}${script}`;
    for (const [index, act] of acts.entries()) {
        const callId = `c${String(index)}`;
        if ("content" in act) {
            const hash = shaOf(act.content);
            textOf.set(hash, act.content.trim());
            collector.recordFileToolWrite({ path: `${dir}${act.path}`, hash, size: act.content.length, invocationId: callId }, by, act.looks);
        } else {
            const { line, exitCode, frame: provenance } = act;
            feedExecFrame({ collector, mountRoot: `/${A}`, command: [line], callId, by, scriptPath, exitCode, durationMs: 1, provenance, looks: act.looks });
        }
    }
    return { facts: madeFacts(place, collector.getActs(), resultsOf(results), looks), textOf };
}

/** The facts of a recorded history in short lines. A read with no known bytes has its reason. */
function linesOf(name: string): string[] {
    const { facts, textOf } = recordedFacts(name);
    const file = ({ path, hash = "" }: { path: string; hash?: string }): string => `${path.slice(dir.length)}=${textOf.get(hash) ?? "?"}`;
    return facts.flatMap((fact) => {
        if (fact.type === "step_file_written") return fact.by === "command" ? [] : [`${fact.by === "step" ? "step" : fact.by.callId} wrote ${file(fact.file)}`];
        if (fact.type !== "command_executed") return [];
        const reads = fact.inputs.map((input) =>
            input.hash === undefined ? `${input.path.slice(dir.length)}?${String(input.read.unidentified)}` : file(input),
        );
        return [...reads.map((read) => `${fact.callId} read ${read}`), ...fact.outputs.map((output) => `${fact.callId} made ${file(output)}`)];
    });
}

const UsedSchema = z.record(z.string(), z.object({ "inflexa:unidentified": z.string().default("known") })).default({});

describe("the real frames of the sandbox (scenario: A capture that misses a change)", () => {
    test.each<[string, string, string[]]>([
        ["scriptOnlyWritten", "gen.py", []],
        ["scriptHeredocPy", "a.py", ["no-version", "known"]],
        // The command wrote the script again after it ran, thus the last bytes are not the ones that it read.
        ["writeRunWrite", "a.py", ["no-version"]],
    ])(
        "%s: a command read its script only when a program opened it, and its own script has no known bytes (scenario: A script that its command writes again)",
        (name, script, expected) => {
            const reads = recordedFacts(name, script).facts.flatMap((fact) => {
                const entry = entryOf(fact, ACTORS, keepAllTexts);
                if (entry.kind === "gap") throw new Error(entry.reason);
                return Object.entries(UsedSchema.parse(entry.delta["used"])).filter(([id]) => id.startsWith("inflexa:used-cmd-"));
            });
            expect(reads.map(([, read]) => read["inflexa:unidentified"])).toEqual(expected);
        },
    );

    test.each<[string, string[]]>([
        // A folder is no file, also when the capture reports its open in each later command.
        ["mkdir", ["c0 made output/x.csv=1"]],
        ["removeFolder", ["c1 read t/a?no-version", "c5 read a/b?no-version"]],
        // Only the folder is in the frame of the command that moved it.
        ["folderMoveWriter", ["c3 read out/x.csv?replaced", "step wrote out/x.csv=new", "step wrote old/x.csv=old"]],
        ["folderMoveRead", ["c0 wrote cfg/a.yaml=A", "c3 read cfg/a.yaml?replaced", "step wrote cfg/a.yaml=B", "step wrote cfg.old/a.yaml=A"]],
        ["newFolderMove", ["c1 read fresh/final.csv?replaced", "c2 read fresh/final.csv?open-of-write", "c2 made fresh/final.csv=six"]],
        // The capture gives the file of a program in the background to the command that runs at that time.
        ["background", ["c1 read bg.csv?no-version", "c2 read bg.csv=from-c0", "step wrote bg.csv=from-c0"]],
        ["backgroundBetween", ["c2 read x.csv?replaced", "step wrote x.csv=late"]],
        ["link", ["c1 read a.csv?replaced", "c2 read a.csv?open-of-write", "c2 made a.csv=two", "c3 read a.csv=two", "step wrote link.csv=two"]],
        ["linkWrite", ["c1 read a.csv?open-of-write", "c1 made a.csv=two", "c2 read a.csv=two", "step wrote link.csv=two"]],
        // Above 1,000 folders the capture watches no more, and its frame does not say so.
        [
            "manyFolders",
            ["c0 wrote z/de.R=A", "c1 read z/de.R?replaced", "c2 read z/de.R=B", "c4 read z/x.csv?replaced", "step wrote z/de.R=B", "step wrote z/x.csv=two"],
        ],
        [
            "overwrite",
            [
                "c0 wrote s.sh=echo 1 > out.csv",
                "c1 read s.sh=echo 1 > out.csv",
                "c2 read out.csv?open-of-write",
                "c2 read s.sh=echo 1 > out.csv",
                "c2 made out.csv=1",
            ],
        ],
        [
            "edited",
            [
                "c0 wrote s.sh=cat in.txt > out.csv",
                "c1 made in.txt=in",
                "c2 read in.txt=in",
                "c2 read s.sh=cat in.txt > out.csv",
                "c3 wrote s.sh=cat in.txt in.txt > out.csv",
                "c4 read in.txt=in",
                "c4 read out.csv?open-of-write",
                "c4 read s.sh=cat in.txt in.txt > out.csv",
                "c4 made out.csv=in\nin",
            ],
        ],
        [
            "chmod",
            [
                "c0 wrote s.sh=echo hi > out.csv",
                "c1 read s.sh?replaced",
                "c2 read out.csv?open-of-write",
                "c2 read s.sh=echo hi > out.csv",
                "c2 made out.csv=hi",
            ],
        ],
        ["sedInPlace", ["c0 wrote de.R=A", "c1 read de.R?replaced", "c2 read de.R=B", "step wrote de.R=B"]],
        ["movedOver", ["c0 wrote x.csv=A", "c1 read x.csv?replaced", "c2 read x.csv=B", "step wrote x.csv=B"]],
        ["restore", ["c0 wrote x=A", "c1 wrote x=B", "c2 read x?open-of-write", "c3 read x=A"]],
        // An open for a write and an open for a read and a write look the same.
        [
            "append",
            ["c0 wrote log.txt=A", "c1 read log.txt?open-of-write", "c1 made log.txt=A\nB", "c2 read log.txt?open-of-write", "c3 read log.txt?no-version"],
        ],
        // The first folder comes back, thus the file has its version again, and the command read the one of the other folder. A program in the
        // background can do the same during each later command.
        [
            "folderSwap",
            ["c0 wrote cfg/a.yaml=A", "c1 made n/a.yaml=B", "c2 read cfg/a.yaml?no-version", "c2 read n/a.yaml?no-version", "c3 read cfg/a.yaml?no-version"],
        ],
        ["fileToFolder", ["c0 wrote x=A", "c1 read x?replaced"]],
        // No hook sees the reader, and then the command moves a file over the path.
        ["staticThenMove", ["c0 wrote x.csv=A", "c2 read x.csv?replaced", "step wrote x.csv=A\nmore"]],
        // SQLite opens its file for a read and a write, also for a SELECT, and the hook reports a write only.
        ["sqliteSelect", ["c0 made r.db=db", "c1 read r.db?open-of-write", "c1 made out.csv=[(7,)]", "c2 read r.db?no-version"]],
        ["sqliteInsert", ["c1 read r.db?open-of-write", "c1 made r.db=db"]],
        // The database came with its folder, thus nobody saw it before the SELECT that opens it for a write.
        ["moveSelect", ["c0 read t?no-version", "c1 read db/r.db?open-of-write", "c1 made out.csv=[(7,)]", "step wrote db/r.db=db"]],
        // No hook sees the reader, and then a program with a hook writes the file.
        ["staticThenCp", ["c0 wrote x.csv=A", "c2 read x.csv?open-of-write", "c2 made t.csv=A\nmore", "c2 made x.csv=A\nmore"]],
        ["moveThenStatic", ["c2 read x.csv?no-version", "c2 made out.csv=A", "step wrote x.csv=A"]],
        // Somebody looked at the path before the folder came, and a SELECT is no maker of the database in it.
        ["rmMvSelect", ["c2 read t?no-version", "c3 read db/r.db?open-of-write", "c3 made out.csv=[(7,)]", "step wrote db/r.db=db"]],
        // Above 1,000 folders no frame reports the move that brought the database, and no file there has a known writer.
        ["manySwap", ["c1 read far/t?no-version", "step wrote out.csv=[(7,)]", "step wrote far/db/r.db=db"]],
        // A program in the background moves another folder into place during the command, and then moves the first one back.
        ["lateSwap", ["c0 wrote cfg/a.yaml=A", "c1 made n/a.yaml=B", "c3 read cfg/a.yaml?no-version", "c3 made out.txt=B", "c4 read out.txt=B"]],
        ["tempFile", ["c0 made r.csv=t", "c1 read r.csv=t"]],
        ["python", ["c0 read out/t.csv?replaced", "c1 read out/t.csv?replaced", "c2 read out/t.csv?open-of-write", "c2 made out/t.csv=2"]],
        [
            "r",
            [
                "c1 read r.csv?replaced",
                "c2 read r.csv?open-of-write",
                'c2 made r.csv="","a"\n"1",2',
                'c3 read r.csv="","a"\n"1",2',
                'c3 made r2.csv="","X","a"\n"1",1,2',
            ],
        ],
    ])("%s", (name, expected) => {
        expect(linesOf(name)).toEqual(expected);
    });
});

describe("what a step made", () => {
    test("a script that the agent edited between two runs is two files, and each command reads the one of its time (scenario: An edited script)", () => {
        const facts = newStep()
            .writes("de.R", "one")
            .runs({ reads: ["de.R"], writes: { "out.csv": "1" } })
            .writes("de.R", "two")
            .runs({ reads: ["de.R"], writes: { "out.csv": "2" } })
            .facts();

        expect(commandsOf(facts)).toEqual([
            { call: "c1", reads: [at("de.R", "one")], made: [], why: [] },
            { call: "c3", reads: ["de.R@output", unknownTo("out.csv", "c3")], made: ["out.csv@output"], why: ["open-of-write"] },
        ]);
        expect(filesOf(facts)).toEqual([
            [at("de.R", "one"), "c0"],
            ["de.R@output", "c2"],
            ["out.csv@output", "command"],
        ]);
    });

    test("a file fact has the hash, the size, the tool, and the template of its write (scenario: A template runs its script)", () => {
        const facts = newStep()
            .runsTemplate({ "tpl.R": "script" }, { writes: { "de.csv": "1" } })
            .facts();

        expect(facts[0]).toEqual({
            type: "step_file_written",
            ...place,
            file: { path: `${dir}tpl.R`, hash: shaOf("script"), size: 6, identity: { analysisId: A, runId: R, version: undefined } },
            by: { ...by, callId: "c0", tool: "run_template", template: TEMPLATE },
        });
        expect(commandsOf(facts)).toEqual([{ call: "c0", reads: ["tpl.R@output"], made: ["de.csv@output"], why: [] }]);
    });

    test("a result that no act wrote is a file of the step (scenario: A result with no known writer)", () => {
        const facts = newStep()
            .runs({ writes: { "work/x.csv": "1" } })
            .facts({ hosts: { "summary.md": "text" } });

        expect(filesOf(facts)).toEqual([
            ["work/x.csv@output", "command"],
            ["summary.md@output", "step"],
        ]);
    });

    test("the first tool that wrote the bytes of a result is its writer, and no two facts have one name (scenario: A command that restores a file)", () => {
        const facts = newStep()
            .writes("x.csv", "A")
            .writes("x.csv", "B")
            .writes("x.csv", "A")
            .writes("x.csv", "B")
            .runs({ writes: { "x.csv": "A" } })
            .facts();

        expect(filesOf(facts)).toEqual([
            ["x.csv@output", "c0"],
            [at("x.csv", "B"), "c1"],
        ]);
        expect(commandsOf(facts)).toEqual([{ call: "c4", reads: [unknownTo("x.csv", "c4")], made: [], why: ["open-of-write"] }]);
    });

    test("a file with no item never has the name of the output (scenario: A file that is no result)", () => {
        const facts = newStep()
            .writes("x.csv", "A")
            .writes("x.csv", "B")
            .writes("x.csv", "C")
            .runs({ writes: { "node_modules/a.js": "a" }, removes: ["x.csv"] })
            .runs({ reads: ["node_modules/a.js"] })
            .facts({ ignored: ["node_modules/a.js"] });

        expect(filesOf(facts)).toEqual([
            [at("x.csv", "A"), "c0"],
            [at("x.csv", "B"), "c1"],
            [at("x.csv", "C"), "c2"],
        ]);
        expect(commandsOf(facts)[1]).toEqual({ call: "c4", reads: [unknownTo("node_modules/a.js", "c4")], made: [], why: ["no-version"] });
    });

    test("a command with no file is an entry, with its exit code (scenario: A command with no file)", () => {
        const command = { type: "command_executed", ...place, ...by, command: "Rscript", args: ["de.R"], durationMs: 7, outputs: [], inputs: [] } as const;

        // The machine died under the second one.
        const expected: ProvFact[] = [
            { ...command, callId: "c0", exitCode: 3, scriptPath: undefined },
            { ...command, callId: "c1", exitCode: -1, scriptPath: undefined },
        ];

        expect(newStep().runs({}, 3).runsUnlisted(undefined).facts()).toEqual(expected);
    });

    test.each<[string, ProvenanceFrame | undefined]>([
        ["a capture that did not start", { disabled: true, reads: [], writes: [], deletes: [] }],
        ["a list above the limit", { disabled: false, truncated: true, reads: [], writes: [], deletes: [] }],
        ["no list", undefined],
    ])(
        "a file that a command with %s changed has no known writer, and each other file keeps its own (scenario: A command with no list of its files)",
        (_name, frame) => {
            const facts = newStep()
                .writes("de.R", "script")
                .writes("notes.md", "one")
                .runs({ writes: { "a.csv": "1", "b.csv": "1" } })
                .runsUnlisted(frame, { "notes.md": "two", "b.csv": "2", "new.csv": "3" })
                .runs({ reads: ["de.R", "a.csv", "b.csv", "new.csv"], writes: { "c.csv": "4" } })
                .facts();

            expect(filesOf(facts)).toEqual([
                ["de.R@output", "c0"],
                [at("notes.md", "one"), "c1"],
                ["a.csv@output", "command"],
                ["c.csv@output", "command"],
                ["notes.md@output", "step"],
                ["b.csv@output", "step"],
                ["new.csv@output", "step"],
            ]);
            expect(commandsOf(facts).at(-1)).toEqual({
                call: "c4",
                reads: ["de.R@output", "a.csv@output", unknownTo("b.csv", "c4"), unknownTo("new.csv", "c4")],
                made: ["c.csv@output"],
                why: ["replaced", "no-version"],
            });
        },
    );
});

const DocumentSchema = z.object({
    used: z.record(z.string(), z.object({ "prov:entity": z.string(), "prov:role": z.string().optional() })),
    entity: z.record(z.string(), z.object({ "inflexa:analysisId": z.string().optional(), "inflexa:path": z.string().optional() })),
    activity: z.record(z.string(), z.object({ "inflexa:unresolvedScript": z.string().optional() })),
});
/** What the document of a command says of its script: the maker and the path of each read with the role, and the path that no file has. */
function scriptsIn(delta: unknown): { readonly roles: string[]; readonly unresolved: unknown } {
    const { used, entity, activity } = DocumentSchema.parse(delta);
    const roles = Object.values(used).flatMap((link) => {
        if (link["prov:role"] !== "script") return [];
        const file = entity[link["prov:entity"]];
        return [`${file?.["inflexa:analysisId"] ?? "project"} ${String(file?.["inflexa:path"])}`];
    });
    const [unresolved] = Object.values(activity).map((command) => command["inflexa:unresolvedScript"]);
    return { roles, unresolved };
}

describe("the script of a command", () => {
    const C = "cccccccc-0000-4000-8000-000000000003";
    const read = (path: string, analysisId?: string): FileRead => ({ path, identity: { analysisId, version: "version:7" }, read: {} });
    const own = `${dir}scripts/de.R`;
    const made = `runs/${R}/qc/scripts/de.R`;
    const data = "/project/root-1/genes.csv";
    /** The files outside the folder of the step, by the path that the capture gives. The log can name each one but the last. */
    const inputs = new Map<string, FileRead>([
        [made, read(made, A)],
        [`/${B}/${made}`, read(made, B)],
        [`/${B}/${own}`, read(own, B)],
        [`/${B}/data/de.R`, read("data/de.R", B)],
        [`/${C}/data/de.R`, read("data/de.R", C)],
        ["data/de.R", read("data/de.R", A)],
        ["/project/root-1/de.R", read("/project/root-1/de.R")],
        [`/project/root-1/out/${made}`, read(made, B)],
        [data, read(data)],
    ]);
    /** `writes` are paths in the folder of the step. */
    function scriptOf(scriptPath: string, reads: Paths, layers: Paths = HOOK, writes: Contents = {}): ReturnType<typeof scriptsIn> {
        const collector = new ProvenanceCollector({ stepId: S, runId: R });
        const provenance = {
            disabled: false,
            reads: reads.map((path) => ({ path: path.startsWith("/") ? path : `/${A}/${path}`, layers: [...layers] })),
            writes: Object.keys(writes).map((path) => entry(path, BOTH)),
            deletes: [],
        };
        const looks: FileLooks = Object.fromEntries(Object.keys(writes).map((path) => [`${dir}${path}`, "file:1"]));
        const call = { collector, mountRoot: `/${A}`, command: ["Rscript de.R"], callId: "c0", by, scriptPath, exitCode: 0, durationMs: 7 };
        feedExecFrame({ ...call, provenance, looks });
        const outside: StepReads = { inputs, files: [], record: "complete" };
        const fact = presentAt(stepFacts(place, collector.getActs(), resultsOf(writes), looks, outside), 0, "the command");
        const made = entryOf(fact, ACTORS, keepAllTexts);
        if (made.kind === "gap") throw new Error(made.reason);
        return scriptsIn(made.delta);
    }

    test.each<[string, string, string]>([
        ["of the own step", own, `${A} ${own}`],
        ["of another step", made, `${A} ${made}`],
        ["of another analysis", `/${B}/${made}`, `${B} ${made}`],
        ["of the project", "/project/root-1/de.R", "project /project/root-1/de.R"],
        ["of another analysis, at its path in the project", `/project/root-1/out/${made}`, `${B} ${made}`],
    ])("%s has the role, and its data has none", (_name, script, expected) => {
        expect(scriptOf(script, [script, data])).toEqual({ roles: [expected], unresolved: undefined });
    });

    test.each<[string, string, Paths, Paths]>([
        ["a file outside the project", "/usr/lib/x.py", ["/usr/lib/x.py", data], HOOK],
        ["a file that only the watch saw", "/project/root-1/de.R", ["/project/root-1/de.R", data], ["inotify"]],
        ["a file that nobody read", "/project/root-1/de.R", [data], HOOK],
    ])("%s is no script", (_name, script, reads, layers) => {
        expect(scriptOf(script, reads, layers)).toEqual({ roles: [], unresolved: undefined });
    });

    test.each([
        ["the own analysis", "data/de.R"],
        ["a third analysis", `/${C}/data/de.R`],
    ])(
        "a script of another analysis whose path %s also has gives no role, and the entry names its analysis (scenario: Two analyses with one path)",
        (_name, same) => {
            const script = `/${B}/data/de.R`;
            expect(scriptOf(script, [script, same])).toEqual({ roles: [], unresolved: script });
            expect(scriptOf(script, [same, script])).toEqual({ roles: [], unresolved: script });
        },
    );

    test("a script of another analysis whose path the command wrote gives no role to the own output (scenario: Two analyses with one path)", () => {
        const script = `/${B}/${own}`;
        expect(scriptOf(script, [script], HOOK, { "scripts/de.R": "own" })).toEqual({ roles: [], unresolved: script });
        expect(scriptOf(script, [script])).toEqual({ roles: [`${B} ${own}`], unresolved: undefined });
    });

    test("a script of the own analysis has the role, also when another analysis has its path", () => {
        expect(scriptOf("data/de.R", [`/${B}/data/de.R`, "data/de.R"])).toEqual({ roles: [`${A} data/de.R`], unresolved: undefined });
    });
});

describe("what a command read of its own step", () => {
    test("a version that a later act replaced before anybody saw its bytes is unknown (scenario: A version that nobody saw)", () => {
        const facts = newStep()
            .runs({ writes: { "x.csv": "1" } })
            .runs({ reads: ["x.csv"] })
            .runs({ reads: ["x.csv"], writes: { "x.csv": "3" } })
            .facts();

        expect(commandsOf(facts)).toEqual([
            { call: "c0", reads: [], made: [], why: [] },
            { call: "c1", reads: [unknownTo("x.csv", "c1")], made: [], why: ["replaced"] },
            { call: "c2", reads: [unknownTo("x.csv", "c2")], made: ["x.csv@output"], why: ["replaced"] },
        ]);
    });

    test("a file that the command made itself and a path outside the step are no inputs (scenario: A path that was no file)", () => {
        const facts = newStep()
            .writes("gone.csv", "1")
            .runs({ removes: ["gone.csv"] })
            .runs({ reads: ["x.csv", "gone.csv", "/usr/lib/x.py"], writes: { "x.csv": "1", "gone.csv": "2" } })
            .facts();

        expect(commandsOf(facts).flatMap(({ reads }) => reads)).toEqual([]);
    });

    test("a command that wrote a file can have read its own bytes (scenario: A command that reads and writes one file)", () => {
        const facts = newStep()
            .writes("table.csv", "A")
            .writes("de.R", "one")
            // A shell line that writes the script again, and then runs it.
            .runs({ reads: ["table.csv", "de.R"], writes: { "table.csv": "B", "de.R": "two" } })
            .facts();

        expect(commandsOf(facts)).toEqual([
            {
                call: "c2",
                reads: [unknownTo("table.csv", "c2"), unknownTo("de.R", "c2")],
                made: ["table.csv@output", "de.R@output"],
                why: ["replaced", "replaced"],
            },
        ]);
    });

    test("a template read the script and the files that its call put in place (scenario: A template and its own files)", () => {
        const facts = newStep().runsTemplate({ "tpl.R": "one", "lib.R": "lib" }, {}).writes("tpl.R", "two").facts();

        expect(commandsOf(facts)).toEqual([{ call: "c0", reads: [at("tpl.R", "one"), "lib.R@output"], made: [], why: [] }]);
    });

    test("a template that writes its own companion file again can have read each of the two versions", () => {
        const facts = newStep()
            .runsTemplate({ "tpl.R": "one", "lib.R": "lib" }, { writes: { "lib.R": "new" } })
            .facts();

        expect(commandsOf(facts)).toEqual([{ call: "c0", reads: ["tpl.R@output", unknownTo("lib.R", "c0")], made: ["lib.R@output"], why: ["replaced"] }]);
    });

    test("a file that changed with no trace is unknown, before a command and after it", () => {
        const facts = newStep()
            .writes("x.csv", "A")
            .runs({ reads: ["x.csv"], hidden: { "x.csv": "B" } })
            .runs({ reads: ["x.csv"] })
            .facts();

        expect(commandsOf(facts)).toEqual([
            { call: "c1", reads: [unknownTo("x.csv", "c1")], made: [], why: ["replaced"] },
            { call: "c2", reads: ["x.csv@output"], made: [], why: [] },
        ]);
        expect(filesOf(facts)).toEqual([
            [at("x.csv", "A"), "c0"],
            ["x.csv@output", "step"],
        ]);
    });

    test("a look with no answer proves nothing (scenario: A disk that does not answer)", () => {
        const facts = newStep()
            .writes("x.csv", "A")
            .runs({ reads: ["x.csv"], writes: { "y.csv": "1" }, looks: "none" })
            .runs({ reads: ["x.csv", "y.csv"] })
            .facts();

        expect(commandsOf(facts)).toEqual([
            { call: "c1", reads: [unknownTo("x.csv", "c1")], made: [], why: ["no-answer"] },
            { call: "c2", reads: [unknownTo("x.csv", "c2"), unknownTo("y.csv", "c2")], made: [], why: ["no-answer", "no-answer"] },
        ]);
        expect(filesOf(facts)).toEqual([
            ["x.csv@output", "c0"],
            ["y.csv@output", "step"],
        ]);
    });

    test("a command that wrote a file is not its writer when the look before gave no answer", () => {
        const facts = newStep()
            .runs({ writes: { "y.csv": "1" }, looks: "none" })
            .runs({ writes: { "y.csv": "2" } })
            .facts();

        expect(filesOf(facts)).toEqual([["y.csv@output", "step"]]);
    });

    test("an overwrite whose look before or after gave no answer keeps the read of the watch", () => {
        const facts = newStep()
            .writes("x.csv", "A")
            .runs({ writes: { "x.csv": "B" }, looks: "none" })
            .runs({ writes: { "x.csv": "C" } })
            .runs({ writes: { "x.csv": "D" } })
            .facts();

        expect(commandsOf(facts).map(({ why }) => why)).toEqual([["open-of-write"], ["open-of-write"], ["open-of-write"]]);
    });

    test("a file below a folder that moved is unknown, also deep below it, and each other file is known (scenario: Two folders that change places)", () => {
        const facts = newStep()
            .writes("a/b/x.csv", "A")
            .writes("c/y.csv", "B")
            .runs({ reads: ["a/b/x.csv", "c/y.csv"], moves: ["a", "c/new"] })
            .facts();

        expect(commandsOf(facts)).toEqual([{ call: "c2", reads: [unknownTo("a/b/x.csv", "c2"), "c/y.csv@output"], made: [], why: ["no-version"] }]);
    });

    test("a file that came after the move of its folder is known", () => {
        const facts = newStep()
            .runs({ moves: ["a"] })
            .writes("a/x.csv", "A")
            .runs({ reads: ["a/x.csv"] })
            .facts();

        expect(commandsOf(facts)[1]).toEqual({ call: "c2", reads: ["a/x.csv@output"], made: [], why: [] });
    });

    test("a look after the report of a written folder is new: the read of the file is known, and a later command can be its writer", () => {
        const made = newStep().runs({ writes: { "out/x.csv": "1" }, moves: ["out"] });
        const isRead = made.runs({ reads: ["out/x.csv"] }).facts();
        const isWritten = made.runs({ writes: { "out/x.csv": "2" } }).facts();
        const lookedAgain = newStep()
            .writes("a/x.csv", "A")
            .runs({ moves: ["a"] })
            .runs({ reads: ["a/x.csv"] })
            .runs({ writes: { "a/x.csv": "B" } })
            .facts();

        expect(commandsOf(isRead).map(({ reads }) => reads)).toEqual([[], ["out/x.csv@output"]]);
        expect(commandsOf(isWritten).at(-1)?.made).toEqual(["out/x.csv@output"]);
        expect(commandsOf(lookedAgain).at(-1)?.made).toEqual(["a/x.csv@output"]);
    });

    test("with no look at the end, no read of the last version is known, and no command is its writer", () => {
        const facts = newStep()
            .runs({ writes: { "x.csv": "1" } })
            .runs({ reads: ["x.csv"] })
            .facts({ looks: "none" });

        expect(commandsOf(facts)).toEqual([
            { call: "c0", reads: [], made: [], why: [] },
            { call: "c1", reads: [unknownTo("x.csv", "c1")], made: [], why: ["no-answer"] },
        ]);
        expect(filesOf(facts)).toEqual([["x.csv@output", "step"]]);
    });

    test.each<[string, boolean]>([
        ["preload", true],
        ["python", true],
        ["inotify", false],
        // R opens a file for a read and for a write through `file()`.
        ["r", false],
    ])("the reason of the read says if a layer saw the open of a read, or only the one of a write: %s, %p", (layer, isRead) => {
        const facts = newStep()
            .writes("x.csv", "A")
            .runs({ reads: ["x.csv"], writes: { "x.csv": "B" }, readBy: [layer] })
            .facts();

        expect(commandsOf(facts).map(({ why }) => why)).toEqual([[isRead ? "replaced" : "open-of-write"]]);
    });

    test("two spellings of one path are one file", () => {
        const facts = newStep()
            .runs({ writes: { "x.csv": "1" } })
            .runs({ reads: ["x.csv", "work/../x.csv"] })
            .facts();

        expect(commandsOf(facts)[1]).toEqual({ call: "c1", reads: ["x.csv@output"], made: [], why: [] });
    });
});

/**
 * Histories of two folders with one file each. A folder that moves brings a version to a path, and no frame names the file. The act that
 * a rule can get wrong is the last one, after somebody looked at the path and another folder came. With no watch, only the hooks report, and no frame has the move or the removal of a folder.
 */
test("no history of two folders gives a wrong maker or a wrong read, and no read is lost (scenario: A database that came with its folder)", () => {
    type Bytes = "A" | "B";
    type File = { readonly bytes: Bytes; readonly look: FileLook };
    type Folder = "d" | "t";
    /** `bring`: `mkdir n; echo > n/x; rm -rf <in>; mv n <in>`. `replace`: `rm -rf <in>; mv <other> <in>`. `select`: an open for the two that writes nothing. */
    type Act =
        | { readonly do: "tool" | "write" | "bring"; readonly in: Folder; readonly to: Bytes }
        | { readonly do: "read" | "select" | "readAndSelect" | "remove" | "removeFolder" | "move" | "replace"; readonly in: Folder };
    const folders: Folder[] = ["d", "t"];
    const ends = folders.flatMap((folder): Act[] => [
        { do: "read", in: folder },
        { do: "select", in: folder },
        { do: "readAndSelect", in: folder },
    ]);
    const acts = folders.flatMap((folder): Act[] => [
        ...(["A", "B"] as const).flatMap((to): Act[] => [
            { do: "tool", in: folder, to },
            { do: "write", in: folder, to },
            { do: "bring", in: folder, to },
        ]),
        ...(["read", "select", "remove", "removeFolder", "move", "replace"] as const).map((what): Act => ({ do: what, in: folder })),
    ]);
    const hashes = { A: shaOf("A"), B: shaOf("B") };
    const wrong: unknown[] = [];
    let count = 0;
    const examine = (history: readonly Act[], isWatched: boolean): void => {
        count++;
        const seenBy = (entries: readonly ReturnType<typeof entry>[]): ReturnType<typeof entry>[] =>
            isWatched ? [...entries] : entries.flatMap(({ path, layers }) => (layers.includes("preload") ? [entry(path, HOOK)] : []));
        const collector = new ProvenanceCollector({ stepId: S, runId: R });
        /** A folder that is there has an entry, also with no file. */
        const disk = new Map<string, File | undefined>();
        let versions = 0;
        const newFile = (bytes: Bytes): File => ({ bytes, look: `file:${String(versions++)}` });
        const lookAt = (path: string): FileLook => (path.endsWith("/x") ? disk.get(path.slice(0, -2))?.look : disk.has(path) ? "folder" : undefined) ?? "gone";
        const looksAt = (paths: Paths): FileLooks => Object.fromEntries(paths.map((path) => [`${dir}${path}`, lookAt(path)]));
        const read = new Map<string, string>();
        const made = new Map<string, string>();
        const nameIn = (folder: string): string => `${folder}/x=${String(disk.get(folder)?.bytes)}`;
        for (const [index, act] of history.entries()) {
            const callId = `c${String(index)}`;
            const path = `${act.in}/x`;
            if (act.do === "tool") {
                disk.set(act.in, newFile(act.to));
                collector.recordFileToolWrite({ path: `${dir}${path}`, hash: hashes[act.to], size: 1, invocationId: callId }, by, looksAt([path]));
                continue;
            }
            const other = act.in === "d" ? "t" : "d";
            const isThere = disk.has(act.in);
            const hasFile = disk.get(act.in) !== undefined;
            // The watch opens each folder that is there when the command starts.
            const reads = [...disk.keys()].map((folder) => entry(folder, ["inotify"]));
            const writes: ReturnType<typeof entry>[] = [];
            const deletes: ReturnType<typeof entry>[] = [];
            const removeFolder = (folder: string): void => {
                if (disk.get(folder) !== undefined) deletes.push(entry(`${folder}/x`, ["inotify"]));
                if (disk.delete(folder)) deletes.push(entry(folder, ["inotify"]));
            };
            if (act.do === "write") {
                if (!isThere) writes.push(entry(act.in, ["inotify"]));
                else reads.push(entry(path, ["inotify"]));
                writes.push(entry(path, isThere && !hasFile ? BOTH : HOOK));
                disk.set(act.in, newFile(act.to));
                made.set(callId, nameIn(act.in));
            } else if (act.do === "bring") {
                removeFolder(act.in);
                writes.push(entry("n", ["inotify"]), entry("n/x", HOOK), entry(act.in, ["inotify"]));
                deletes.push(entry("n", ["inotify"]));
                disk.set(act.in, newFile(act.to));
                made.set(callId, nameIn(act.in));
            } else if (act.do === "removeFolder") {
                removeFolder(act.in);
            } else if (act.do === "move" || act.do === "replace") {
                if (!disk.has(other) || (act.do === "move" && isThere)) return;
                removeFolder(act.in);
                disk.set(act.in, disk.get(other));
                disk.delete(other);
                deletes.push(entry(other, ["inotify"]));
                writes.push(entry(act.in, ["inotify"]));
                made.set(callId, nameIn(act.in));
            } else if (hasFile) {
                if (act.do === "remove") {
                    deletes.push(entry(path, BOTH));
                    disk.set(act.in, undefined);
                } else {
                    // The limit "a folder with no watch": the hook reports the open for the two as a write only.
                    if (isWatched || act.do !== "select") read.set(callId, nameIn(act.in));
                    reads.push(entry(path, act.do === "select" ? ["inotify"] : BOTH));
                    if (act.do !== "read") writes.push(entry(path, HOOK));
                }
            } else return;
            const provenance = { disabled: false, reads: seenBy(reads), writes: seenBy(writes), deletes: seenBy(deletes) };
            const named = [...provenance.reads, ...provenance.writes, ...provenance.deletes].map((one) => one.path.slice(`/${A}/${dir}`.length));
            feedExecFrame({ collector, mountRoot: `/${A}`, command: ["x"], callId, by, exitCode: 0, durationMs: 1, provenance, looks: looksAt(named) });
        }
        const results = Object.fromEntries([...disk].flatMap(([folder, file]) => (file === undefined ? [] : [[`${folder}/x`, file.bytes]])));
        const facts = madeFacts(place, collector.getActs(), resultsOf(results), looksAt(Object.keys(results)));
        const nameOfFile = ({ path, hash }: { path: string; hash?: string }): string =>
            `${path.slice(dir.length)}=${hash === hashes.A ? "A" : hash === hashes.B ? "B" : "?"}`;
        const say = (what: string): number => wrong.push({ what, isWatched, history: history.map((act) => Object.values(act).join(" ")).join("; ") });
        for (const fact of facts) {
            if (fact.type !== "command_executed") continue;
            if (!fact.outputs.every((output) => nameOfFile(output) === made.get(fact.callId))) say(`${fact.callId} did not make the file`);
            const expected = read.get(fact.callId);
            const inputs = fact.inputs.map(nameOfFile);
            if (!fact.inputs.every((input) => input.hash === undefined || nameOfFile(input) === expected)) say(`${fact.callId} did not read the bytes`);
            if (expected !== undefined && !inputs.some((input) => input === expected || input === `${expected.slice(0, -1)}?`))
                say(`${fact.callId} lost its read`);
        }
    };
    for (const isWatched of [true, false])
        for (const first of acts)
            for (const second of acts)
                for (const third of acts) for (const end of ends) examine([{ do: "write", in: "d", to: "A" }, first, second, third, end], isWatched);

    expect(count).toBe(2 * acts.length ** 3 * ends.length);
    expect(wrong.slice(0, 5)).toEqual([]);
}, 60_000);

/**
 * Histories of one path against a model of the disk, with changes that no frame reports and frames that miss a layer. An entry is
 * permanent, thus a fact can say that nobody knows, and it must never say a wrong thing. A read that occurred must not disappear.
 * Each limit of the design has a name here, with the exact case that it excuses.
 */
test("no history of a file gives a wrong fact, whatever the capture leaves out", () => {
    type Bytes = "A" | "B" | undefined;
    /**
     * One thing that occurs during a command. `other`: another process does it. `touch`: an open for a write that writes nothing. `update`: an
     * open for a read and a write, which reads the file and can write it. `move`: a rename over the path, which only `inotify` sees. `swap`: the
     * folder makes place for another one, the command reads the file there, and the first folder comes back. `isStatic`: a program that no
     * hook sees.
     */
    type Op =
        | { readonly do: "read"; readonly isStatic?: true }
        | { readonly do: "touch" }
        | { readonly do: "swap" }
        | { readonly do: "update"; readonly to?: "A" | "B" }
        | { readonly do: "write" | "move" | "other"; readonly to: Bytes; readonly isStatic?: true };
    type Capture = "whole" | "hooks" | "inotify" | "none";
    /** `isOwn`: the command made these bytes itself. */
    type Read = { readonly bytes: "A" | "B"; readonly isOwn: boolean; readonly isOnlyWatched?: boolean };
    type Act =
        | { readonly kind: "tool"; readonly to: "A" | "B" }
        | { readonly kind: "hidden"; readonly to: Bytes }
        | { readonly kind: "command"; readonly ops: readonly Op[]; readonly capture: Capture };
    const ops: Op[] = [{ do: "read" }, { do: "touch" }, { do: "write", to: "A" }, { do: "write", to: "B" }, { do: "write", to: undefined }];
    ops.push({ do: "move", to: "A" }, { do: "move", to: "B" }, { do: "other", to: "A" }, { do: "other", to: "B" }, { do: "other", to: undefined });
    ops.push({ do: "read", isStatic: true }, { do: "write", to: "A", isStatic: true }, { do: "write", to: "B", isStatic: true });
    ops.push({ do: "swap" }, { do: "update" }, { do: "update", to: "A" }, { do: "update", to: "B" });
    const lists: (readonly Op[])[] = [[], ...ops.map((op) => [op]), ...ops.flatMap((first) => ops.map((second) => [first, second]))];
    const commandsWith = (capture: Capture, of: readonly (readonly Op[])[]): Act[] => of.map((ops) => ({ kind: "command", ops, capture }));
    // With no list of its files, only the last change of a command shows.
    const commands = [
        ...commandsWith("whole", lists),
        ...commandsWith("hooks", lists),
        ...commandsWith("inotify", lists),
        ...commandsWith("none", lists.slice(0, ops.length + 1)),
    ];
    const small: Act[] = [
        { kind: "tool", to: "A" },
        { kind: "tool", to: "B" },
        { kind: "hidden", to: "A" },
        { kind: "hidden", to: undefined },
        { kind: "command", ops: [{ do: "read" }], capture: "whole" },
        { kind: "command", ops: [{ do: "write", to: "A" }], capture: "whole" },
        { kind: "command", ops: [{ do: "write", to: undefined }], capture: "whole" },
        { kind: "command", ops: [{ do: "write", to: "B" }], capture: "none" },
    ];
    const starts: Act[][] = [[], ...small.map((act) => [act]), ...small.flatMap((first) => small.map((second) => [first, second]))];
    const ends: Act[][] = [
        [],
        [{ kind: "tool", to: "A" }],
        [{ kind: "hidden", to: "B" }],
        [{ kind: "command", ops: [{ do: "write", to: "B" }], capture: "whole" }],
    ];

    const path = `${dir}f/x`;
    const hashes = { A: shaOf("A"), B: shaOf("B") };
    const wrong: unknown[] = [];
    let count = 0;
    const examine = (history: readonly Act[]): void => {
        count++;
        const collector = new ProvenanceCollector({ stepId: S, runId: R });
        let disk: Bytes;
        let version = 0;
        const change = (to: Bytes): void => {
            disk = to;
            version++;
        };
        const looks = (): FileLooks => ({ [path]: disk === undefined ? "gone" : `file:${String(version)}` });
        /** The bytes that each command read, and the ones that it wrote. */
        const read = new Map<string, Read[]>();
        const wrote = new Map<string, Bytes[]>();
        const canHaveWrongWriter = new Set<string>();
        const canHaveWrongRead = new Set<string>();
        const canLose = new Map<string, (read: Read) => boolean>();
        /** The version of the path at the last look, and whether it was a file. */
        let seen: { readonly version: number; readonly isFile: boolean } | undefined;
        const look = (): void => {
            seen = { version, isFile: disk !== undefined };
        };
        for (const [index, act] of history.entries()) {
            const callId = `c${String(index)}`;
            if (act.kind === "hidden") {
                change(act.to);
                continue;
            }
            if (act.kind === "tool") {
                change(act.to);
                look();
                wrote.set(callId, [act.to]);
                collector.recordFileToolWrite({ path, hash: hashes[act.to], size: 1, invocationId: callId }, by, looks());
                continue;
            }
            const layers = { reads: new Set<string>(), writes: new Set<string>(), deletes: new Set<string>() };
            const report = (list: Set<string>, ...seenBy: string[]): void => {
                for (const layer of seenBy)
                    if ((!isStatic || layer === "inotify") && (act.capture === "whole" || (layer === "inotify") === (act.capture === "inotify")))
                        list.add(layer);
            };
            const reads: Read[] = [];
            const writes: Bytes[] = [];
            const before = seen;
            let isOwn = false;
            let isFolderWritten = false;
            let isStatic = false;
            for (const op of act.ops) {
                isStatic = "isStatic" in op;
                const isOpenForWrite = op.do === "write" || op.do === "touch" || op.do === "update";
                // The limits "a program of an earlier command changes a file that this command opens for a write", and "a folder that makes
                // place for another one during the command". With no look before and no such folder, the command is not the writer.
                const isLimit = before !== undefined || act.ops.some((one) => one.do === "swap");
                if (isLimit && isOpenForWrite && disk !== undefined && !isOwn && version !== before?.version) canHaveWrongWriter.add(callId);
                if (op.do === "read") {
                    if (disk === undefined) continue;
                    reads.push({ bytes: disk, isOwn, isOnlyWatched: isStatic });
                    report(layers.reads, "inotify", "preload");
                } else if (op.do === "swap") {
                    if (disk === undefined) continue;
                    reads.push({ bytes: disk === "A" ? "B" : "A", isOwn: false });
                    report(layers.reads, "inotify", "preload");
                    // The limit "a folder with no watch makes place for another one".
                    if (act.capture === "hooks") canHaveWrongRead.add(callId);
                    else isFolderWritten = true;
                } else if (op.do === "update") {
                    if (disk === undefined) continue;
                    reads.push({ bytes: disk, isOwn, isOnlyWatched: true });
                    report(layers.writes, "preload");
                    report(layers.reads, "inotify");
                    if (op.to === undefined) continue;
                    change(op.to);
                    isOwn = true;
                    writes.push(op.to);
                } else if (op.do === "touch") {
                    report(layers.writes, "preload", ...(disk === undefined ? ["inotify"] : []));
                    report(layers.reads, "inotify");
                    if (disk !== undefined) continue;
                    change("A");
                    isOwn = true;
                    writes.push("A");
                } else if (op.to === undefined) {
                    if (disk === undefined) continue;
                    report(layers.deletes, "inotify");
                    change(undefined);
                } else {
                    if (disk === undefined || op.do === "move") report(layers.writes, "inotify");
                    if (op.do === "write") report(layers.writes, "preload");
                    if (op.do !== "move") report(layers.reads, "inotify");
                    change(op.to);
                    isOwn = op.do !== "other";
                    if (isOwn) writes.push(op.to);
                }
            }
            if (act.ops.some((op) => op.do === "other") && layers.writes.has("preload")) canHaveWrongWriter.add(callId);
            const isUnseen = before?.isFile !== true;
            canLose.set(
                callId,
                ({ isOnlyWatched = false }) =>
                    // The limit "a folder with no watch": only the hooks see it, and they see no static program and no read of an open for the two.
                    (isOnlyWatched && act.capture === "hooks") ||
                    // The limit "nobody looked at the file before, and the command also makes it".
                    (isUnseen && layers.writes.has("inotify") && layers.writes.has("preload")),
            );
            read.set(callId, reads);
            wrote.set(callId, writes);
            const listOf = (list: Set<string>) => (list.size === 0 ? [] : [entry("f/x", [...list])]);
            const folders = isFolderWritten ? [entry("f", ["inotify"])] : [];
            const frame = { disabled: false, reads: listOf(layers.reads), writes: [...folders, ...listOf(layers.writes)], deletes: listOf(layers.deletes) };
            const isNamed = act.capture !== "none" && layers.reads.size + layers.writes.size + layers.deletes.size > 0;
            if (isNamed) look();
            const provenance = act.capture === "none" ? undefined : frame;
            feedExecFrame({ collector, mountRoot: `/${A}`, command: ["x"], callId, by, exitCode: 0, durationMs: 1, provenance, looks: isNamed ? looks() : {} });
        }

        const last = disk;
        const facts = madeFacts(place, collector.getActs(), resultsOf(last === undefined ? {} : { "f/x": last }), looks());
        const say = (what: string): number => wrong.push({ what, history: JSON.stringify(history) });
        const isNamed = ({ hash, identity }: { hash?: string; identity: { version?: string } }): boolean =>
            identity.version === (last !== undefined && hash === hashes[last] ? undefined : hash);
        const files = facts.flatMap((fact) => (fact.type === "step_file_written" ? [fact] : []));
        if (files.some(({ file }) => !isNamed(file))) say("a file has the wrong name");
        if (new Set(files.map(({ file }) => file.identity.version)).size !== files.length) say("two files have one name");
        if (files.some(({ file }) => file.identity.version === undefined) !== (last !== undefined)) say("the output has no file");
        for (const fact of facts) {
            if (fact.type !== "command_executed") continue;
            const { callId } = fact;
            const isMaker = (hash: string | undefined): boolean => wrote.get(callId)?.some((bytes) => bytes !== undefined && hashes[bytes] === hash) === true;
            if (!canHaveWrongWriter.has(callId) && !fact.outputs.every(({ hash }) => isMaker(hash))) say("a command did not write the bytes");
            const reads = read.get(callId) ?? [];
            const [input] = fact.inputs;
            if (input?.hash !== undefined && !canHaveWrongRead.has(callId) && !(isNamed(input) && reads.every(({ bytes }) => hashes[bytes] === input.hash)))
                say("a command did not read the bytes");
            const act = history[Number(callId.slice(1))];
            const isListed = act?.kind === "command" && act.capture !== "none";
            if (isListed && input === undefined && reads.some((one) => !one.isOwn && canLose.get(callId)?.(one) !== true)) say("a read is lost");
        }
    };
    for (const start of starts) for (const command of commands) for (const end of ends) examine([...start, command, ...end]);

    expect(count).toBe(starts.length * commands.length * ends.length);
    expect(wrong.slice(0, 5)).toEqual([]);
}, 60_000);

describe("keeping the facts of a step", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    beforeAll(async () => {
        ({ pool, drop } = await withSchema("step_facts_kept"));
    });
    afterEach(async () => {
        await pool.query("TRUNCATE cortex_prov_events");
    });
    afterAll(async () => {
        await drop();
    });

    const unused = (): never => {
        throw new Error("the step has no file outside its own folder");
    };
    const COUNTS = "/project/s1/counts.csv";

    async function keep(
        acts: readonly StepAct[],
        results: readonly ArtifactManifestEntry[],
        {
            lookAtFiles,
            versionsRead = unused,
            siblings = [],
            ...over
        }: {
            readonly lookAtFiles?: LookAtFiles;
            readonly versionsRead?: ArtifactRegistry["versionsRead"];
            readonly siblings?: ProjectView["siblings"];
        } & Partial<ProvFactKeeper> = {},
    ) {
        const logger = createCapturingLogger();
        await keepStepFacts(
            {
                recorder: { ...keepingRecorder(pool), ...over },
                lookAtFiles,
                logger,
                registry: { versionsRead },
                readAccess: { outputsIn: unused },
                leases: { hasLiveSandbox: () => Promise.resolve(false) },
                pool,
            },
            {
                step: { resourceId: A, runId: R, stepId: S, startedAtFsMs: 0 },
                session: makeSession({ scope: { kind: "analysis", analysisId: A, projectId: "p1" } }),
                view: {
                    project: { indexRoots: [{ indexRootId: "s1", name: "s1", root: { hostPath: "/s1" }, protected: false }] },
                    output: null,
                    outputsProtected: false,
                    siblings,
                },
                acts,
                leaseKey: "w1",
                results,
            },
        );
        return { kept: await keptFacts(pool, A), levels: logger.records.map(({ level }) => level) };
    }

    test("the step does not end when the harness stops before its facts are kept (scenario: The harness stops before the facts of a step are kept)", async () => {
        const error = { type: "connection_failed", op: "test", cause: new Error("the recorder stops") } as const;

        const kept = keep([], resultsOf({ "x.csv": "1" }), { recordOnce: () => errAsync(error) });

        await expect(kept).rejects.toMatchObject({ name: "ResultError", value: error });
    });

    test("the last look covers a file that a command only read, and the last fact says if the reads are complete", async () => {
        const collector = new ProvenanceCollector({ stepId: S, runId: R });
        const provenance = { disabled: false, reads: [entry("x.csv", BOTH)], writes: [], deletes: [] };
        const looks = { [`${dir}x.csv`]: "file:1" } as const;
        for (const callId of ["c0", "c1"])
            feedExecFrame({ collector, mountRoot: `/${A}`, command: ["ls"], callId, by, exitCode: 0, durationMs: 1, provenance, looks });
        const lookAtFiles: LookAtFiles = (paths) => Promise.resolve(Object.fromEntries(paths.map((path) => [path, "file:1" as const])));
        const [acts, results] = [collector.getActs(), resultsOf({ "x.csv": "1" })];

        const { kept } = await keep(acts, results, { lookAtFiles });

        const facts = madeFacts(place, acts, results, { [`${dir}x.csv`]: "file:1" });
        expect(commandsOf(facts).map(({ reads }) => reads)).toEqual([[unknownTo("x.csv", "c0")], ["x.csv@output"]]);
        expect(kept).toEqual(asKept([...facts, { type: "step_reads", ...place, reads: "no-host-record" }]));
    });

    test.each([
        ["of the project", "/project/s1/de.R", "project /project/s1/de.R"],
        ["of another analysis", `/project/s1/out/runs/${R}/qc/scripts/de.R`, `${B} runs/${R}/qc/scripts/de.R`],
    ])("the script of a command has its role at the name that the questions of the step give it: %s", async (_name, scriptPath, expected) => {
        const collector = new ProvenanceCollector({ stepId: S, runId: R });
        const provenance = { disabled: false, reads: [scriptPath, COUNTS].map((path) => ({ path, layers: HOOK })), writes: [], deletes: [] };
        feedExecFrame({ collector, mountRoot: `/${A}`, command: ["Rscript"], callId: "c0", by, scriptPath, exitCode: 0, durationMs: 1, provenance });
        const versionsRead: ArtifactRegistry["versionsRead"] = (_step, paths) => okAsync(paths.map(() => ({ kind: "version", version: "7", size: 5 })));

        const { kept } = await keep(collector.getActs(), [], {
            versionsRead,
            siblings: [{ analysisId: B, name: "B", output: { indexRootId: "s1", folder: "out" }, outputsProtected: false }],
        });

        expect(scriptsIn(presentAt(kept, 0, "the command").delta)).toEqual({ roles: [expected], unresolved: undefined });
    });

    test("a defect of the facts is one error, and the log says that it has no facts of the step (scenario: A defect of the facts)", async () => {
        const { kept, levels } = await keep(
            [],
            resultsOf({ "x.csv": "1" }).map((result) => ({ ...result, hash: "md5:0a" })),
        );

        expect(kept).toEqual(asKept([{ type: "step_reads", ...place, reads: "no-facts" }]));
        expect(levels).toEqual(["error"]);
    });

    test("a step whose reads are in the log keeps nothing again (scenario: A crash after the registration)", async () => {
        const cut: ProvFact = { type: "step_reads", ...place, reads: "cut" };
        (await keepingRecorder(pool).record([cut]))._unsafeUnwrap();

        expect((await keep([], resultsOf({ "x.csv": "1" }))).kept).toEqual(asKept([cut]));
    });

    test("two executions at one time leave the facts of one of them (scenario: Two executions of one step at one time)", async () => {
        const collector = new ProvenanceCollector({ stepId: S, runId: R });
        const provenance = { disabled: false, reads: [{ path: COUNTS, layers: HOOK }], writes: [], deletes: [] };
        feedExecFrame({ collector, mountRoot: `/${A}`, command: ["ls"], callId: "c0", by, exitCode: 0, durationMs: 1, provenance, looks: {} });
        const bothAsk = Promise.withResolvers<undefined>();
        let asked = 0;
        const versionsRead: ArtifactRegistry["versionsRead"] = (_step, paths) => {
            const version = `v${String(++asked)}`;
            if (asked === 2) bothAsk.resolve(undefined);
            return ResultAsync.fromSafePromise(bothAsk.promise).map(() => paths.map(() => ({ kind: "version", version, size: 5 })));
        };

        await Promise.all([1, 2].map(() => keep(collector.getActs(), [], { versionsRead })));

        const listOf = (version: string) => {
            const file: FileRead = { path: COUNTS, identity: { version: `version:${version}` }, read: { version: `version:${version}` } };
            const [command] = madeFacts(place, collector.getActs(), [], {});
            if (command?.type !== "command_executed") throw new Error("the first fact is the command");
            return asKept([
                { ...command, inputs: [file] },
                { type: "step_file_read", ...place, file },
                { type: "step_reads", ...place, reads: "no-host-record" },
            ]);
        };
        expect([listOf("v1"), listOf("v2")]).toContainEqual(await keptFacts(pool, A));
    });
});
