/** What a step read outside its own folder, for the provenance log: the questions to the host and to the tables, and the name of each file. */

import { posix } from "node:path";

import { err, ok, type Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import { passGate } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { presentAt } from "../lib/present.js";
import { describeZodIssueShapes } from "../lib/zod-issue-shape.js";
import type { StepAct } from "../provenance/collector.js";
import type { FileRead } from "../provenance/file-name.js";
import type { SandboxLeases } from "../sandbox/leases.js";
import type { Querier } from "../state/db.js";
import { runStepDir } from "../workspace/paths.js";
import type { ProjectView } from "../workspace/project-view.js";
import type { ReadAccess } from "../workspace/read-access.js";
import type { ArtifactRegistry, StepQuestion, VersionOfFile, VersionRead } from "./artifact-registry.js";
import {
    type Answer,
    type By,
    createReadNames,
    decide,
    isWellFormed,
    joined,
    keyOf,
    type Part,
    pathOf,
    projectFileOf,
    SPAN_LIMIT,
    unidentified,
    type WholeRead,
} from "./read-names.js";

export type StepReads = {
    /** The input of a command, by the path that the capture gave. A path with no entry is no read of a file. */
    readonly inputs: ReadonlyMap<string, FileRead>;
    /** Each file one time, with what the step received of it. */
    readonly files: readonly FileRead[];
    /** The word of `step_reads`: `complete`, or why the list of the files is not. */
    readonly record: string;
};

export type StepReadsDeps = {
    readonly registry: Pick<ArtifactRegistry, "versionsRead" | "readsOf">;
    readonly readAccess: Pick<ReadAccess, "outputsIn">;
    readonly leases: Pick<SandboxLeases, "hasLiveSandbox">;
    readonly pool: Querier;
    readonly logger: Logger;
    readonly limitMs?: number;
};

export type StepReadsArgs = {
    readonly step: StepQuestion;
    readonly session: AgentSession;
    /** The view of the start of the step, which made the mounts of its machine. */
    readonly view: ProjectView;
    readonly acts: readonly StepAct[];
    /** The lease of the step, which is released. A program in a machine that stays can read more. */
    readonly leaseKey: string;
};

type Recorded = { readonly answer: Answer; readonly parts: readonly Part[] };

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the published form of the word of the reads of a step in the kernel. The kernel refuses each other word, and then the log has a gap.
const REASON = /^[a-z](?:[a-z_-]{0,62}[a-z])?$/;
const ReasonSchema = z
    .string()
    .regex(REASON)
    .refine((word) => word !== "complete");

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the published form of the digest of a read in the kernel. The kernel refuses each other text, and then the log has a gap in the place of the read.
const DigestSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*:[0-9a-f]{64,128}$/);

const showsFile = (answer: Answer | undefined): boolean => answer?.kind === "version" || (answer?.kind === "unknown" && answer.now !== undefined);
/**
 * The record of a host. It is a text of the host, thus its form is examined one time, here. A record of another form is no answer. A
 * digest or a range that no entry can hold costs only itself, and the digest of ranges that no entry can hold says nothing.
 */
const ReceivedFileSchema = z
    .object({
        indexRootId: z.string(),
        path: z.string(),
        version: z.string(),
        size: z.number(),
        ranges: z.object({ unit: z.enum(["bytes", "pages"]), spans: z.array(z.tuple([z.number(), z.number()])) }).optional(),
        digest: z.string().optional(),
    })
    .refine((file) => {
        const named = projectFileOf(pathOf(file));
        return named?.indexRootId === file.indexRootId && named.path !== "" && isWellFormed(file.path);
    }, "the path is no file of the index root")
    .transform(({ ranges, digest, ...file }): VersionOfFile & { readonly path: string; readonly part: Part } => {
        const first = ranges?.unit === "pages" ? 1 : 0;
        const isSpan = ([from, to]: readonly [number, number]): boolean =>
            Number.isSafeInteger(from) && Number.isSafeInteger(to) && first <= from && from <= to;
        const isKept = ranges === undefined || (ranges.spans.length <= SPAN_LIMIT && ranges.spans.every(isSpan));
        const part = isKept ? { ranges, digest: DigestSchema.safeParse(digest).data } : {};
        return { path: pathOf(file), version: file.version, size: file.size, part };
    });
const ReadsRecordSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("known"), files: z.array(ReceivedFileSchema), isEndMissing: z.boolean() }),
    z.object({ kind: z.literal("refused"), reason: z.string() }),
]);
type RecordedFile = z.infer<typeof ReceivedFileSchema>;

const VersionOfFileSchema = z.object({ version: z.string(), size: z.number() });
const VersionsReadSchema = z.array(
    z.discriminatedUnion("kind", [
        VersionOfFileSchema.extend({ kind: z.literal("version") }),
        z.object({ kind: z.literal("absent") }),
        z.object({ kind: z.literal("unknown"), now: VersionOfFileSchema.optional() }),
    ]) satisfies z.ZodType<VersionRead>,
);

/** An answer of the host in its form. The text of a Zod error holds each wrong field and can quote the host, thus the log gets the first fields only. */
function inForm<T>(schema: z.ZodType<T>, answer: unknown): Result<T, Error> {
    const checked = schema.safeParse(answer);
    return checked.success ? ok(checked.data) : err(new Error(`the answer has another form: ${describeZodIssueShapes(checked.error, schema).join("; ")}`));
}

/**
 * Name each file that a step read outside its own folder. No answer, a late one, and a refusal give the reads of the question the
 * reason `no-answer`, and never an error, because the work of the step is done.
 *
 * The place of each path comes first, then the questions about the places, and then {@link decide} for each read. A path of no analysis
 * and of no source folder, for example `/usr/lib/x.py`, has no place and is no read.
 *
 * A read tool and the record of the host prove their own version only. Thus a file has two names when the host does not know the version
 * that a command got.
 *
 * A file of the own step can also have a path in an index root. It is no file of another place, thus only the input of a command names
 * it, with no version.
 */
export async function nameReads(deps: StepReadsDeps, { step, session, view, acts, leaseKey }: StepReadsArgs): Promise<StepReads> {
    const { registry, readAccess, leases, pool, limitMs } = deps;
    const { resourceId: analysisId, runId, stepId } = step;
    const logger = deps.logger.named("step-reads").with({ runId, stepId });
    const names = createReadNames({ readAccess, pool, logger, limitMs }, { analysisId, session, step: { view, folder: runStepDir(runId, stepId) } });

    const byCommands = new Map<string, string>();
    const byTools: { readonly path: string; readonly answer: Answer }[] = [];
    // The host selects the scheme of its digest, thus only a tool proves the SHA-256 of a version.
    const wholeReads: WholeRead[] = [];
    const canonicalOf = (path: string): string => posix.resolve("/", analysisId, path);
    for (const act of acts) {
        if (act.kind === "command" && typeof act.files !== "string") {
            for (const { path } of act.files.reads) byCommands.set(path, canonicalOf(path));
        } else if (act.kind === "tool_read") {
            const { version, size, digest } = act;
            const path = canonicalOf(act.path);
            byTools.push({ path, answer: version === null ? unidentified("no-version") : { kind: "version", version, size } });
            if (version !== null && digest !== null) wholeReads.push({ path, version, digest });
        }
    }

    // Before the question for the record: a machine that is gone now read nothing after it.
    const hasMachine = await names.answerOf("hasLiveSandbox", () => ResultAsync.fromPromise(leases.hasLiveSandbox({ analysisId, leaseKey }), (cause) => cause));
    const askedRecord = registry.readsOf?.bind(registry);
    const record =
        askedRecord &&
        (await names.answerOf("readsOf", () =>
            passGate("ArtifactRegistry.readsOf", askedRecord(step, session)).andThen((given) => inForm(ReadsRecordSchema, given)),
        ));
    const recorded = recordedIn(record?.kind === "known" ? record.files : []);

    const placeAt = await names.placesIn(new Set([...byCommands.values(), ...byTools.map(({ path }) => path), ...recorded.keys()]));

    const toAsk = [...new Set(byCommands.values())].filter((path) => placeAt.get(path)?.isInView === true && !recorded.has(path));
    const versions =
        toAsk.length === 0
            ? []
            : await names.answerOf("versionsRead", () =>
                  passGate("ArtifactRegistry.versionsRead", registry.versionsRead(step, toAsk, session)).andThen((given) =>
                      inForm(VersionsReadSchema.length(toAsk.length), given),
                  ),
              );
    const answerAt = new Map<string, Answer>(versions?.map((answer, index) => [presentAt(toAsk, index, "the path of the version"), answer]));

    const toolPaths = byTools.map(({ path }) => path);
    const readByTool = new Set(toolPaths);
    const evidenceOf = await names.evidenceAbout({
        start: { runId, stepId },
        placeAt,
        isNeeded: (path, { isInView }) => isInView || readByTool.has(path),
        absent: toAsk.filter((path) => answerAt.get(path)?.kind === "absent"),
        received: [...recorded.keys(), ...toolPaths, ...toAsk.filter((path) => showsFile(answerAt.get(path)))],
        wholeReads,
    });
    const reader = `${runId}/${stepId}`;
    const byName = new Map<string, { readonly file: FileRead; readonly parts: Part[]; readonly versions: Set<string | undefined> }>();
    /** The read of a path, which is a fact of the step unless the file is its own one. */
    const read = (path: string, answer: Answer, by: By, parts?: readonly Part[]): FileRead | undefined => {
        const place = placeAt.get(path);
        const file = place && decide(place, by, answer, evidenceOf(place), reader);
        if (place === undefined || file === undefined || place.kind === "own") return file;
        const name = keyOf(file.identity.analysisId, file.path, file.identity.version);
        const kept = byName.get(name) ?? { file, parts: [], versions: new Set() };
        byName.set(name, kept);
        if (parts !== undefined) {
            for (const part of parts) kept.parts.push(part);
            // The version of the record, because a read with no name says none.
            kept.versions.add(answer.kind === "version" ? answer.version : undefined);
        }
        return file;
    };
    for (const [path, { answer, parts }] of recorded) read(path, answer, "machine", parts);
    for (const { path, answer } of byTools) read(path, answer, "tool");
    const inputs = new Map<string, FileRead>();
    let noFiles = 0;
    for (const [path, canonical] of byCommands) {
        if (!placeAt.has(canonical)) continue;
        const file = read(canonical, recorded.get(canonical)?.answer ?? answerAt.get(canonical) ?? unidentified("no-answer"), "machine");
        if (file === undefined) noFiles += 1;
        else inputs.set(path, file);
    }
    if (noFiles > 0) logger.debug("the commands of a step opened paths with no file", { noFiles });

    // The parts of two versions are the parts of two contents, thus nobody can add them.
    const files = [...byName.values()].map(({ file, parts, versions: received }) => ({
        ...file,
        read: { ...file.read, ...joined(received.size > 1 ? [] : parts) },
    }));
    return { inputs, files, record: wordOf() };

    /** The first word that is true. A signed `complete` is for ever, thus only a complete record of the host gives it. */
    function wordOf(): string {
        if (record?.kind === "refused") return ReasonSchema.safeParse(record.reason).data ?? "refused";
        if (names.hasFailure()) return "no-answer";
        if (record?.isEndMissing === true || hasMachine === true) return "end-missing";
        const words = new Set(acts.map((act) => (act.kind === "command" && typeof act.files === "string" ? act.files : undefined)));
        for (const word of ["disabled", "truncated", "no-frame"] as const) if (words.has(word)) return word;
        return record === undefined ? "no-host-record" : "complete";
    }
}

/** The record of a host by canonical path, because a name in the log is permanent. A path with two versions changed during the step. */
function recordedIn(files: readonly RecordedFile[]): ReadonlyMap<string, Recorded> {
    const byPath = new Map<string, { readonly answer: Answer; readonly parts: Part[] }>();
    for (const { path, version, size, part } of files) {
        const other = byPath.get(path);
        if (other === undefined) byPath.set(path, { answer: { kind: "version", version, size }, parts: [part] });
        else if (other.answer.kind === "version" && other.answer.version === version) other.parts.push(part);
        else byPath.set(path, { answer: unidentified("version-changed"), parts: [] });
    }
    return byPath;
}
