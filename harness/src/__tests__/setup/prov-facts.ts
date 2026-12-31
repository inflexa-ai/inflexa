/** The facts of the provenance log that a unit of work keeps, with no log: the rows of a recorder that never sends. */

import { createKeypairSigner, keepAllTexts, type PhiFilter } from "@inflexa-ai/prov-kernel";
import { errAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { DownloadSource } from "../../downloads/source.js";
import type { Connectable } from "../../lib/db-result.js";
import type { Logger } from "../../lib/logger.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { entryOf, type ProvActors, type ProvFact } from "../../provenance/event-map.js";
import type { DownloadedFile, FileRead } from "../../provenance/file-name.js";
import { createProvRecorder, DEFAULT_PROV_RECORDER_TIMES, type ProvRecorder } from "../../provenance/recorder.js";
import type { TemplateRender } from "../../provenance/types.js";
import type { Querier } from "../../state/db.js";
import { silentLogger } from "./logger.js";

const actors: ProvActors = {
    program: () => ({ kind: "system", label: "host", version: "1.0.0" }),
    person: (id) => ({ kind: "user", id }),
    starterOf: (id) => ({ kind: "user", id }),
    providerOf: () => undefined,
};

const signer = createKeypairSigner(await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]));
const unused = (): ResultAsync<never, { type: "retry"; cause: Error }> => errAsync({ type: "retry", cause: new Error("the test has no log") });

const leaveOut = (): "leave-out" => "leave-out";

/** The filter of a host whose log keeps no text. */
export const keepNoText: PhiFilter = {
    version: "no-text-2",
    decide: {
        "inflexa:args": leaveOut,
        "inflexa:command": leaveOut,
        "inflexa:name": leaveOut,
        "inflexa:planSummary": leaveOut,
        "inflexa:slug": leaveOut,
        "inflexa:templateLabel": leaveOut,
        "inflexa:templateOverrides": leaveOut,
        "inflexa:templateSettings": leaveOut,
        "inflexa:title": leaveOut,
        "inflexa:url": leaveOut,
        "prov:label": leaveOut,
    },
};

/** One fact for each place that can hold a text, and `text` is a part of each text of the facts. */
export function factsWithTexts(analysisId: string, text: string): ProvFact[] {
    const runId = "11111111-0000-4000-8000-000000000001";
    const hash = `sha256:${"0a".repeat(32)}` as const;
    const step = { analysisId, runId, stepId: "qc" };
    const call = { callId: "c1", model: "m", atMs: 0 };
    const turn = { analysisId, threadId: "t-1", turnId: "turn-1", runId: null, userId: "u-42", ...call };
    const written = { path: `runs/${runId}/qc/scripts/de.R`, hash, size: 1, identity: { analysisId, runId } };
    const template: TemplateRender = {
        template: "tpl@1",
        label: `The DE of ${text}`,
        settings: [
            { name: "note", value: `for ${text}`, source: "agent" },
            { name: "groups", value: ["control", text], source: "agent" },
        ],
        overrides: [{ slot: "note", reason: `asked by ${text}` }],
    };
    const url = `https://example.org/${text}.csv`;
    const sources: DownloadSource[] = [
        { kind: "url", url },
        { kind: "geo", accession: "GSE1", url },
        { kind: "dataset", name: "cells", version: "2", url },
    ];
    const files = sources.map((source, index): DownloadedFile => ({
        path: `/project/root-1/${String(index)}.csv`,
        size: 1,
        identity: { version: "version:7" },
        source,
    }));
    const reads = files.map(({ source, size: _size, ...file }): FileRead => ({ ...file, read: {}, download: source }));
    return [
        { type: "run_started", analysisId, runId, userId: "u-42", planSummary: `The genes of ${text}`, indexRootIds: [], atMs: 0 },
        { type: "command_executed", ...step, ...call, command: `Rscript de.R --patient ${text}`, exitCode: 0, outputs: [], inputs: reads },
        {
            type: "command_executed",
            ...step,
            ...call,
            callId: "c2",
            command: "Rscript",
            args: ["de.R", "--patient", text],
            exitCode: 0,
            outputs: [],
            inputs: [],
        },
        { type: "step_file_written", ...step, file: written, by: { callId: "c3", model: "m", tool: "run_template", template } },
        ...reads.map((file): ProvFact => ({ type: "step_file_read", ...step, file })),
        { type: "turn_file_written", ...turn, tool: "write_file", file: { ...written, path: "conversation-sessions/t-1/de.R" }, template },
        ...reads.map((file): ProvFact => ({ type: "turn_file_read", ...turn, tool: "read_file", file })),
        { type: "script_run", ...turn, reads, writes: [], tools: [], ok: true },
        { type: "files_downloaded", ...turn, request: 0, files },
        { type: "files_downloaded", ...step, ...call, request: 0, files },
        { type: "report_title_set", ...turn, title: `The report of ${text}` },
    ];
}

/** A recorder that keeps facts and never sends one. Do not start it. `lockMs`: how long it waits for a lock of the table of the facts. */
export function keepingRecorder(pool: Querier & Connectable, logger: Logger = silentLogger, lockMs = DEFAULT_PROV_RECORDER_TIMES.lockMs): ProvRecorder {
    const store = { originOf: unused, append: unused, read: unused, writeDocument: unused };
    return createProvRecorder({ pool, logger, log: { store, signer, actors, phiFilter: keepAllTexts }, times: { ...DEFAULT_PROV_RECORDER_TIMES, lockMs } });
}

type KeptFact = { readonly eventId: string; readonly gap: string | null; readonly delta: unknown };

/** The kept facts of an analysis, in the order in which they came. */
export async function keptFacts(pool: Querier, analysisId: string): Promise<KeptFact[]> {
    const { rows } = await pool.query<{ event_id: string; gap: string | null; delta: string | null }>(
        "SELECT event_id, gap, delta FROM cortex_prov_events WHERE analysis_id = $1 ORDER BY seq",
        [analysisId],
    );
    return rows.map(({ event_id, gap, delta }) => ({ eventId: event_id, gap, delta: delta === null ? null : parseJsonAs(delta, z.json()) }));
}

/** What {@link keptFacts} gives for these facts. An expected fact that is a gap would equal each other gap, thus it is an error of the test. */
export function asKept(facts: readonly ProvFact[]): KeptFact[] {
    return facts.map((fact) => {
        const entry = entryOf(fact, actors, keepAllTexts);
        if (entry.kind === "gap") throw new Error(`the expected fact ${fact.type} is a gap`, { cause: entry });
        return { eventId: entry.eventId, gap: null, delta: parseJsonAs(JSON.stringify(entry.delta), z.json()) };
    });
}
