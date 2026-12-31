/** The files that an agent outside a step read, and the scripts of a chat, for the provenance log. */

import { posix } from "node:path";

import type { Result } from "neverthrow";

import { analysisScopeOf } from "../auth/types.js";
import { unwrapOrThrow } from "../lib/result.js";
import { callKeyOf } from "../provenance/event-id.js";
import type { ProvFact, TurnCall } from "../provenance/event-map.js";
import { fileOf, type FileRead, type WrittenFile } from "../provenance/file-name.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import { type CallOfTool, turnCallOf } from "../provenance/turn-call.js";
import { type ReadOfCall, wholeDigestOf } from "../provenance/workspace-reads.js";
import { queryReadStart } from "../state/read-evidence.js";
import type { ToolContext } from "../tools/define-tool.js";
import { readsOfCall } from "../tools/lib/call-reads.js";
import type { ScratchFile } from "../tools/script/scratch.js";
import { createReadNames, decide, joined, keyOf, type Part, type ReadNamesDeps, unidentified } from "./read-names.js";

/** The context of a call, with the signal that stops it. */
export type RunningCall = CallOfTool & Pick<ToolContext, "signal">;

/** What one nested call of a script did to files. */
export type NestedCall = {
    readonly ctx: CallOfTool;
    readonly tool: string;
    readonly reads: readonly ReadOfCall[];
    /** The derived files. A file of `write_file` has its own entry. */
    readonly writes: readonly ScratchFile[];
};

/** What a script did, at its end. */
export type EndedScript = {
    /** The saved script. Absent: the script is not saved, thus each read is one of its nested call. */
    readonly script: ScratchFile | undefined;
    /** Each call that ended, also one that the script did not wait for. */
    readonly calls: readonly NestedCall[];
    readonly tools: readonly string[];
    readonly ok: boolean;
};

export type TurnFiles = {
    /** Runs one call, and keeps each file that it read before its result goes on. After a stop, the call does not start. */
    ofCall<T, E>(ctx: RunningCall, tool: string, execute: () => Promise<Result<T, E>>): Promise<Result<T, E>>;
    /**
     * The start of a script. The function that it gives keeps the files of the script at its end. A stop does not throw here, because
     * a saved script needs its entry.
     */
    ofScript(ctx: RunningCall): Promise<(ended: EndedScript) => Promise<void>>;
};

export type TurnFilesDeps = ReadNamesDeps & { readonly provRecorder: Pick<ProvFactKeeper, "record"> };

type FilesOfCall = (call: TurnCall, reads: readonly ReadOfCall[]) => FileRead[];

export function createTurnFiles(deps: TurnFilesDeps): TurnFiles {
    const { provRecorder, pool } = deps;
    const logger = deps.logger.named("turn-files");

    /**
     * Asks for the start of a reader: a step that ends after this moment can still write what the reader reads. The function that it gives asks
     * about all reads one time. A stop does not end these later questions, because the reader got the files.
     */
    async function startOf({ session, signal }: RunningCall): Promise<(reads: readonly ReadOfCall[]) => Promise<FilesOfCall>> {
        const { analysisId } = analysisScopeOf(session.scope);
        const names = createReadNames({ ...deps, logger }, { analysisId, session });
        const startedAt = await names.answerOf("readStart", () => queryReadStart(pool), signal);
        return async (all) => {
            const pathOf = ({ path }: ReadOfCall): string => posix.resolve("/", analysisId, path);
            const paths = [...new Set(all.map(pathOf))];
            const placeAt = await names.placesIn(new Set(paths));
            const start = startedAt && { startedAt };
            const wholeReads = all.flatMap((one) => {
                const digest = wholeDigestOf(one.read?.part);
                return one.read === undefined || digest === undefined ? [] : [{ path: pathOf(one), version: one.read.version, digest }];
            });
            const evidenceOf = await names.evidenceAbout({ start, placeAt, isNeeded: () => true, absent: [], received: paths, wholeReads });
            return (call, reads) => {
                const byName = new Map<string, { readonly file: FileRead; readonly parts: Part[] }>();
                for (const one of reads) {
                    const { read } = one;
                    const place = placeAt.get(pathOf(one));
                    const answer = read === undefined ? unidentified("no-version") : ({ kind: "version", version: read.version, size: read.size } as const);
                    const file = place && decide(place, "tool", answer, evidenceOf(place), callKeyOf(call));
                    if (file === undefined) continue;
                    // A name can hide the version, and the parts of two versions are parts of two contents.
                    const name = keyOf(file.identity.analysisId, file.path, file.identity.version, read?.version);
                    const kept = byName.get(name) ?? { file, parts: [] };
                    kept.parts.push(read?.part ?? {});
                    byName.set(name, kept);
                }
                return [...byName.values()].map(({ file, parts }) => ({ ...file, read: { ...file.read, ...joined(parts) } }));
            };
        };
    }

    return {
        async ofCall(ctx, tool, execute) {
            // A call that can have no fact throws here, before its tool acts.
            const call = turnCallOf(ctx);
            const askAbout = await startOf(ctx);
            ctx.signal.throwIfAborted();
            const result = await execute();
            const reads = readsOfCall(result.isOk() ? result.value : result.error);
            if (reads.length === 0) return result;
            const filesOf = await askAbout(reads);
            unwrapOrThrow(await provRecorder.record(readsOf(call, tool, filesOf(call, reads))));
            return result;
        },

        async ofScript(ctx) {
            // A call that can have no fact throws here, before its script runs.
            const call = turnCallOf(ctx);
            const askAbout = await startOf(ctx);
            return async (ended) => {
                const filesOf = await askAbout(ended.calls.flatMap(({ reads }) => reads));
                const facts =
                    ended.script === undefined
                        ? ended.calls.flatMap(({ ctx: nested, tool, reads }) => readsOf(turnCallOf(nested), tool, filesOf(turnCallOf(nested), reads)))
                        : [runOf(call, ended.script, ended, filesOf)];
                if (facts.length > 0) unwrapOrThrow(await provRecorder.record(facts));
            };
        },
    };
}

/** The one fact of a saved script. */
function runOf(call: TurnCall, script: ScratchFile, { calls, tools, ok }: EndedScript, filesOf: FilesOfCall): ProvFact {
    const nameOf = ({ path, hash, size }: ScratchFile): WrittenFile =>
        fileOf({ analysisId: call.analysisId, path }, { kind: "written", hash, size, isLast: true });
    const reads = filesOf(
        call,
        calls.flatMap((nested) => nested.reads),
    );
    const writes = new Map(calls.flatMap((nested) => nested.writes).map((file) => [keyOf(file.path, file.hash), nameOf(file)]));
    return { type: "script_run", ...call, script: nameOf(script), reads, writes: [...writes.values()], tools, ok };
}

/** One fact for each file. A file that changed during the call has one for each version, and the position tells them apart. */
function readsOf(call: TurnCall, tool: string, files: readonly FileRead[]): ProvFact[] {
    const versions = new Map<string, number>();
    return files.map((file) => {
        const key = keyOf(file.identity.analysisId, file.path);
        const position = versions.get(key) ?? 0;
        versions.set(key, position + 1);
        return { type: "turn_file_read", ...call, tool, file, position };
    });
}
