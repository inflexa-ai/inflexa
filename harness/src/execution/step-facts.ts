/** The facts of what a step made, for the provenance log: each version that a file tool wrote, each command, and each result. */

import { posix } from "node:path";

import { ResultAsync } from "neverthrow";

import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { CommandAct, FileUse, StepAct, ToolWriteAct } from "../provenance/collector.js";
import { callKeyOf } from "../provenance/event-id.js";
import type { ProvFact } from "../provenance/event-map.js";
import { fileOf, type FileRead, type NamedFile, type Received, type Sha256, Sha256Schema, type WrittenFile } from "../provenance/file-name.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import type { FileLook, FileLooks, LookAtFiles } from "../workspace/file-looks.js";
import { runStepDir } from "../workspace/paths.js";
import { nameReads, type StepReads, type StepReadsArgs, type StepReadsDeps } from "./step-reads.js";

type StepPlace = { readonly analysisId: string; readonly runId: string; readonly stepId: string };

/** The host gives no version of a file of the running step. */
const NO_VERSION: Received = { version: null };

/** The layers that see the open of a file for a read. `inotify` also reports the open of a write, and R opens a file for the two through `file()`. */
const READ_LAYERS: ReadonlySet<string> = new Set(["preload", "python"]);

const NO_FILES = { reads: [], writes: [] } as const;

const keyOf = (path: string, what: string): string => `${path}\0${what}`;
const isFile = (look: FileLook | undefined): look is `file:${string}` => look !== undefined && look !== "folder" && look !== "gone";
const isReadByHook = ({ layers }: FileUse): boolean => layers.some((layer) => READ_LAYERS.has(layer));
const hasAppeared = (writeLayers: readonly string[] | undefined): boolean => writeLayers?.includes("inotify") === true;
/** Only a layer inside the processes of a command names the command. */
const isOfCommand = (layers: readonly string[]): boolean => layers.some((layer) => layer !== "inotify");

/**
 * The facts of what a step made, in the order of its acts. `results` are the files that have an item, each with the hash of its bytes,
 * and their paths are relative to the folder of the step. `lastLooks` is what was at them after the hashes. `outside` has the names of
 * the files that are not in the folder of the step. A file of the own step that a read tool read is no input of the step.
 *
 * Each claim needs a proof: that a command read no file, which bytes it read, and that it made a file. Two equal looks at one path show
 * that nobody changed the file between them. The silence of a capture shows nothing, because it misses changes, and a program of an
 * earlier command can write at each time. With no proof, the fact says that nobody knows.
 */
export function stepFacts(
    step: StepPlace,
    acts: readonly StepAct[],
    results: readonly ArtifactManifestEntry[],
    lastLooks: FileLooks,
    outside: StepReads,
): ProvFact[] {
    const { analysisId, runId, stepId } = step;
    const stepDir = `${runStepDir(runId, stepId)}/`;
    const lastOf = new Map(
        results.map((result) => {
            const path = `${stepDir}${result.path}`;
            return [path, { hash: Sha256Schema.parse(result.hash), size: result.size, look: lastLooks[path] }];
        }),
    );
    /** The bytes of each version that somebody knows. */
    const hashOf = new Map<string, Sha256>();
    for (const [path, { hash, look }] of lastOf) if (isFile(look)) hashOf.set(keyOf(path, look), hash);
    /** The first call that wrote some bytes at a path is their writer, because a fact has the name of its file. */
    const toolOf = new Map<string, ToolWriteAct>();
    for (const act of acts) {
        if (act.kind !== "tool_write") continue;
        const hash = Sha256Schema.parse(act.hash);
        const look = act.looks?.[act.path];
        if (isFile(look)) hashOf.set(keyOf(act.path, look), hash);
        if (!toolOf.has(keyOf(act.path, hash))) toolOf.set(keyOf(act.path, hash), act);
    }

    const written = (path: string, hash: Sha256, size: number): WrittenFile =>
        fileOf({ analysisId, path }, { kind: "written", hash, size, isLast: hash === lastOf.get(path)?.hash });

    /** The newest look at a path, and its act. The look is `undefined` when an act named the path and its look gave no answer. */
    const lastSeen = new Map<string, { readonly look: FileLook | undefined; readonly index: number }>();
    /** The act whose look found a version first, and the last command that reported a path as written. */
    const foundAt = new Map<string, number>();
    const writtenAt = new Map<string, number>();
    const doubtful = new Set<string>();
    const see = (index: number, paths: readonly string[], looks: FileLooks = {}): void => {
        for (const path of new Set([...paths, ...Object.keys(looks)])) {
            const look = looks[path];
            lastSeen.set(path, { look, index });
            if (isFile(look) && !foundAt.has(look)) foundAt.set(look, index);
        }
    };
    /** The last command that reported a folder above the path as written, or -1. */
    const folderWrittenAt = (path: string): number => {
        let index = -1;
        for (let folder = posix.dirname(path); folder.length > stepDir.length; folder = posix.dirname(folder))
            index = Math.max(index, writtenAt.get(folder) ?? -1);
        return index;
    };
    /**
     * Whether a look of the act `index` says nothing about the path any more. A command that writes a folder can put another folder at
     * its place, also for a time only, and each file below it keeps its version.
     */
    const isStale = (path: string, index = -1): boolean => folderWrittenAt(path) > index;
    const bytesAt = (path: string, look: FileLook | undefined): Sha256 | undefined => {
        if (!isFile(look) || doubtful.has(keyOf(path, look)) || isStale(path, foundAt.get(look))) return undefined;
        return hashOf.get(keyOf(path, look));
    };

    /**
     * The file of the own step that a command read at a path. A reported read is no read only for a folder, and for a file that the
     * command made. The own script of a command stays a read: the kernel says for a script that is only an output that the command read
     * its last bytes, and the command can write it again after it ran.
     */
    const readOf = (read: FileUse, { callId, looks }: CommandAct, writes: ReadonlyMap<string, readonly string[]>, script?: string): FileRead[] => {
        const { path } = read;
        const writeLayers = writes.get(path);
        const before = lastSeen.get(path)?.look;
        const after = looks?.[path];
        const isFirst = !lastSeen.has(path);
        const isFolder = !isFile(before) && (after === "folder" || (after === "gone" && before === "folder"));
        // `inotify` saw the file appear, and a hook names this command as the one that made it.
        const isOwnFile = (isFirst || before === "gone") && hasAppeared(writeLayers) && isOfCommand(writeLayers ?? []);
        if (isFolder || (isOwnFile && path !== script)) return [];

        const place = { analysisId, path };
        const last = lastOf.get(path);
        const hash = before === after ? bytesAt(path, after) : undefined;
        if (hash !== undefined) {
            return [fileOf(place, { kind: "own", hash, isLast: hash === last?.hash, received: NO_VERSION })];
        }
        const isUnseen = after === undefined || (before === undefined && !isFirst) || (last !== undefined && last.look === undefined);
        const isReplaced = (isFile(before) && before !== after) || (last !== undefined && last.look !== after);
        // Only the watch saw the open, and the command wrote the file too: nobody can tell if it read the file first.
        const isOpenOfWrite = isOfCommand(writeLayers ?? []) && !isReadByHook(read);
        const reason = isOpenOfWrite ? "open-of-write" : isUnseen ? "no-answer" : isReplaced ? "replaced" : "no-version";
        return [fileOf(place, { kind: "unidentified", reason, received: NO_VERSION, reader: callKeyOf({ runId, stepId, callId }) })];
    };

    /**
     * The path of the name of a script outside the folder of the step, and `undefined` for a file that the log cannot name. The entry has
     * only the path of its script. When files of two analyses have the path, the kernel takes the one of the own analysis, else none.
     * Thus the path of the capture, which no file has, names a script of another analysis then.
     */
    const nameOfScript = (script: string, files: readonly NamedFile[]): string | undefined => {
        const named = outside.inputs.get(script);
        if (named === undefined || named.identity.analysisId === analysisId) return named?.path;
        const isShared = files.some(({ path, identity }) => path === named.path && identity.analysisId !== named.identity.analysisId);
        return isShared ? script : named.path;
    };

    const ofCommands = new Set<string>();
    const commandFacts = (act: CommandAct, index: number): ProvFact[] => {
        const { callId, by, command, args, exitCode, durationMs, files, looks } = act;
        const known = typeof files === "string" ? NO_FILES : files;
        const writes = new Map(known.writes.flatMap(({ path, layers }) => (path.startsWith(stepDir) ? [[path, layers]] : [])));
        const reads = known.reads.filter(({ path }) => path.startsWith(stepDir));
        const ownWrites = [...writes].flatMap(([path, layers]) => (isOfCommand(layers) ? [path] : []));
        for (const path of writes.keys()) writtenAt.set(path, index);
        for (const path of ownWrites) {
            // The command opened the file for a write, and its version stayed. On a network disk the program can still hold the file open,
            // and then the server does not have its bytes.
            const look = looks?.[path];
            if (isFile(look) && lastSeen.get(path)?.look === look) doubtful.add(keyOf(path, look));
        }
        // The path of the script is a word of the command line, thus a guess: `echo 1 > a.py` runs no script, and a URL can hold a password.
        const script = known.reads.some((read) => read.path === act.scriptPath && isReadByHook(read)) ? act.scriptPath : undefined;
        const inputs = known.reads.flatMap((read) =>
            read.path.startsWith(stepDir) ? readOf(read, act, writes, script) : (outside.inputs.get(read.path) ?? []),
        );
        const watched = new Set([...reads, ...known.writes].flatMap(({ path, layers }) => (layers.includes("inotify") ? [path] : [])));
        const outputs = ownWrites.flatMap((path) => {
            const last = lastOf.get(path);
            if (last === undefined || !isFile(last.look) || last.look !== looks?.[path]) return [];
            if (foundAt.has(last.look) || toolOf.has(keyOf(path, last.hash))) return [];
            const seen = lastSeen.get(path);
            // A file that nobody looked at can have come with its folder. Then the watch did not see it appear. In a folder with no watch,
            // no frame reports that another folder came, thus the look before proves nothing.
            const isKnownNew =
                seen === undefined || isStale(path, seen.index)
                    ? hasAppeared(writes.get(path)) || folderWrittenAt(path) === index
                    : seen.look !== undefined && watched.has(path);
            if (!isKnownNew) return [];
            return [written(path, last.hash, last.size)];
        });
        for (const { path } of outputs) ofCommands.add(path);
        see(index, [...reads.map(({ path }) => path), ...writes.keys()], looks);
        return [
            {
                type: "command_executed",
                ...step,
                ...by,
                callId,
                command,
                args,
                exitCode,
                durationMs,
                scriptPath: script === undefined || script.startsWith(stepDir) ? script : nameOfScript(script, [...inputs, ...outputs]),
                outputs: outputs.map(nameOf),
                inputs,
            },
            ...outputs.map((file): ProvFact => ({ type: "step_file_written", ...step, file, by: "command" })),
        ];
    };

    const facts = acts.flatMap((act, index): ProvFact[] => {
        if (act.kind === "command") return commandFacts(act, index);
        if (act.kind === "tool_read") return [];
        const { callId, by, tool, template, path, size, looks } = act;
        const hash = Sha256Schema.parse(act.hash);
        see(index, [path], looks);
        if (toolOf.get(keyOf(path, hash)) !== act) return [];
        return [{ type: "step_file_written", ...step, file: written(path, hash, size), by: { ...by, callId, tool, template } }];
    });
    const byNobody = [...lastOf].filter(([path, { hash }]) => !ofCommands.has(path) && !toolOf.has(keyOf(path, hash)));
    return [
        ...facts,
        ...byNobody.map(([path, { hash, size }]): ProvFact => ({ type: "step_file_written", ...step, file: written(path, hash, size), by: "step" })),
        ...outside.files.map((file): ProvFact => ({ type: "step_file_read", ...step, file })),
    ];
}

function nameOf({ path, hash, identity }: WrittenFile): NamedFile {
    return { path, hash, identity };
}

/**
 * Keep the facts of a step whose registration succeeded, and then `step_reads`. A second execution can get other answers, thus it
 * keeps nothing when the log has this word. An error of the recorder says that the harness stops, thus the step must not end. A defect
 * of the facts must not cost the step its results: then the log says that it has no facts of the step.
 */
export async function keepStepFacts(
    deps: Omit<StepReadsDeps, "logger"> & { readonly recorder?: ProvFactKeeper; readonly lookAtFiles?: LookAtFiles; readonly logger: Logger },
    { results, ...args }: StepReadsArgs & { readonly results: readonly ArtifactManifestEntry[] },
): Promise<void> {
    const { recorder, lookAtFiles, logger } = deps;
    if (recorder === undefined) return;
    const { acts } = args;
    const { resourceId: analysisId, runId, stepId } = args.step;
    const step = { analysisId, runId, stepId };

    const named = new Set(
        acts.flatMap((act) => {
            if (act.kind !== "command") return [act.path];
            return typeof act.files === "string" ? [] : [...act.files.writes, ...act.files.reads].map(({ path }) => path);
        }),
    );
    const stepDir = runStepDir(runId, stepId);
    const lookedAt = results.map(({ path }) => `${stepDir}/${path}`).filter((path) => named.has(path));
    const make = async (): Promise<{ facts: ProvFact[]; reads: string }> => {
        const lastLooks = (await lookAtFiles?.(lookedAt)) ?? {};
        const outside = await nameReads(deps, args);
        return { facts: stepFacts(step, acts, results, lastLooks, outside), reads: outside.record };
    };
    const made = await ResultAsync.fromPromise(make(), (cause) => cause);
    if (made.isErr()) logger.error("the facts of a step cannot be made, thus the provenance log only says that it has none", logger.errorFields(made.error));
    const { facts, reads } = made.unwrapOr({ facts: [], reads: "no-facts" });
    unwrapOrThrow(await recorder.recordOnce(facts, { type: "step_reads", ...step, reads }));
}
