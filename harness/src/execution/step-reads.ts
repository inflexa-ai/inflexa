/** What a step read outside its own folder, for the provenance log: the questions to the host and to the tables, and the name of each file. */

import { posix } from "node:path";

import type { ProvReadRanges } from "@inflexa-ai/prov-kernel";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import { within } from "../lib/async-utils.js";
import { passGate } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { presentAt } from "../lib/present.js";
import { describeZodIssueShapes } from "../lib/zod-issue-shape.js";
import type { StepAct } from "../provenance/collector.js";
import { type FilePlace, fileOf, type FileRead, placesOf, possibleOutputFolders } from "../provenance/file-name.js";
import type { SandboxLeases } from "../sandbox/leases.js";
import type { Querier } from "../state/db.js";
import { type DownloadedFile, type ProjectFile, readDownloadSources } from "../state/downloads.js";
import { queryListedFilePaths } from "../state/listed-files.js";
import { queryReadEvidence, type ReadEvidence } from "../state/read-evidence.js";
import { RUNS_ROOT, runStepDir } from "../workspace/paths.js";
import type { OutputFolder, ProjectView } from "../workspace/project-view.js";
import { parseReadPath, PROJECT_ROOT, type ReadAccess } from "../workspace/read-access.js";
import type { ArtifactRegistry, StepQuestion, VersionOfFile, VersionRead } from "./artifact-registry.js";

const QUESTION_LIMIT_MS = 30_000;
/** A program in the sandbox can report paths in any number of folders, and each page of them is a request to the host. */
const FOLDER_LIMIT = 1_000;
/** The ranges of a read are one text of an entry, and an entry holds 1 MiB. */
const SPAN_LIMIT = 10_000;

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

/** What somebody says about one path that a reader opened. */
type Answer =
    | { readonly kind: "version"; readonly version: string; readonly size: number | null }
    | Exclude<VersionRead, { kind: "version" }>
    | { readonly kind: "unidentified"; readonly reason: string };
/** The machine of the step has the view of its start. A read tool got its version from the host, with its own view. */
type Reader = "machine" | "tool";
/** What one part of the record of a host says of the received bytes. With no value, it does not say the parts. */
type Part = { readonly ranges?: ProvReadRanges; readonly digest?: string };
type Recorded = { readonly answer: Answer; readonly parts: readonly Part[] };

/** Where a path leads. Each path has one, from before the first decision, and `key` is the only key of a lookup of its file. */
type Place = {
    readonly file: FilePlace;
    readonly key: string;
    /** `folder-unknown`: the file can be in the output folder of an analysis that nobody could name, thus `file` can be wrong. */
    readonly kind: "own" | "of-a-step" | "of-an-analysis" | "of-the-project" | "folder-unknown";
    /** Whether the view of the start of the step holds the path. */
    readonly isInView: boolean;
    /** The file of an index root that the path names. */
    readonly projectFile: ProjectFile | undefined;
};

/** What the tables and the other readers say about the file of a place. `undefined`: a table that can say it gave no answer. */
type Evidence = {
    readonly hasFile: boolean | undefined;
    readonly output: ReadEvidence["output"] | undefined;
    readonly download: DownloadedFile | null | undefined;
};

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the published form of the word of the reads of a step in the kernel. The kernel refuses each other word, and then the log has a gap.
const REASON = /^[a-z](?:[a-z_-]{0,62}[a-z])?$/;
const ReasonSchema = z
    .string()
    .regex(REASON)
    .refine((word) => word !== "complete");

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the published form of the digest of a read in the kernel. The kernel refuses each other text, and then the log has a gap in the place of the read.
const DigestSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*:[0-9a-f]{64,128}$/);

/** Whether the kernel can sign the text. An unpaired surrogate has no bytes in UTF-8. */
const isWellFormed = (text: string): boolean => Buffer.from(text).toString() === text;
const unidentified = (reason: string): Answer => ({ kind: "unidentified", reason });
const keyOf = (...parts: readonly (string | undefined)[]): string => JSON.stringify(parts);
const showsFile = (answer: Answer | undefined): boolean => answer?.kind === "version" || (answer?.kind === "unknown" && answer.now !== undefined);
const folderKey = ({ indexRootId, folder }: OutputFolder): string => keyOf(indexRootId, folder);
const placeKey = ({ analysisId, path }: FilePlace): string => keyOf(analysisId, path);

/** The canonical path of a file of an index root. The name of a file can start or end with a blank, thus each character of it stays. */
const pathOf = ({ indexRootId, path }: ProjectFile): string => posix.join(PROJECT_ROOT, indexRootId, path);

/** The file of an index root that a canonical path names. */
function projectFileOf(path: string): ProjectFile | undefined {
    const parsed = parseReadPath(path);
    return parsed.kind === "index_root" ? { indexRootId: parsed.indexRootId, path: parsed.rest } : undefined;
}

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
 * A read tool and the record of the host prove their own read only. Thus a file has two names when the host does not know the version
 * that a command got.
 *
 * A file of the own step can also have a path in an index root. It is no file of another place, thus only the input of a command names
 * it, with no version.
 */
export async function nameReads(deps: StepReadsDeps, { step, session, view, acts, leaseKey }: StepReadsArgs): Promise<StepReads> {
    const { registry, readAccess, leases, pool, limitMs = QUESTION_LIMIT_MS } = deps;
    const { resourceId: analysisId, runId, stepId } = step;
    const logger = deps.logger.named("step-reads").with({ runId, stepId });
    let hasFailure = false;

    async function answerOf<T, E>(question: string, ask: (signal: AbortSignal) => ResultAsync<T, E>): Promise<T | undefined> {
        const limit = new AbortController();
        // A port of the host can throw before it gives a promise.
        const asked = Promise.resolve()
            .then(() => ask(limit.signal))
            .then((answer): { readonly value: T } | { readonly cause: unknown } => (answer.isOk() ? { value: answer.value } : { cause: answer.error }))
            .catch((cause: unknown) => ({ cause }));
        const answer = (await within(limitMs, asked)) ?? { cause: new Error(`no answer in ${String(limitMs)} ms`) };
        limit.abort();
        if ("value" in answer) return answer.value;
        hasFailure = true;
        logger.warn("a question about the reads of a step has no answer, thus their files are not known", { question, ...logger.errorFields(answer.cause) });
        return undefined;
    }

    const byCommands = new Map<string, string>();
    const byTools: { readonly path: string; readonly answer: Answer }[] = [];
    const canonicalOf = (path: string): string => posix.resolve("/", analysisId, path);
    for (const act of acts) {
        if (act.kind === "command" && typeof act.files !== "string") {
            for (const { path } of act.files.reads) byCommands.set(path, canonicalOf(path));
        } else if (act.kind === "tool_read") {
            const { version, size } = act;
            byTools.push({ path: canonicalOf(act.path), answer: version === null ? unidentified("no-version") : { kind: "version", version, size } });
        }
    }

    // Before the question for the record: a machine that is gone now read nothing after it.
    const hasMachine = await answerOf("hasLiveSandbox", () => ResultAsync.fromPromise(leases.hasLiveSandbox({ analysisId, leaseKey }), (cause) => cause));
    const askedRecord = registry.readsOf?.bind(registry);
    const record =
        askedRecord &&
        (await answerOf("readsOf", () =>
            passGate("ArtifactRegistry.readsOf", askedRecord(step, session)).andThen((given) => inForm(ReadsRecordSchema, given)),
        ));
    const recorded = recordedIn(record?.kind === "known" ? record.files : []);

    const placeAt = await placesIn(new Set([...byCommands.values(), ...byTools.map(({ path }) => path), ...recorded.keys()]));
    const placed = [...placeAt.values()];

    const toAsk = [...new Set(byCommands.values())].filter((path) => placeAt.get(path)?.isInView === true && !recorded.has(path));
    const versions =
        toAsk.length === 0
            ? []
            : await answerOf("versionsRead", () =>
                  passGate("ArtifactRegistry.versionsRead", registry.versionsRead(step, toAsk, session)).andThen((given) =>
                      inForm(VersionsReadSchema.length(toAsk.length), given),
                  ),
              );
    const answerAt = new Map<string, Answer>(versions?.map((answer, index) => [presentAt(toAsk, index, "the path of the version"), answer]));

    const evidenceOf = await evidenceAbout();
    const reader = `${runId}/${stepId}`;
    const byName = new Map<string, { readonly file: FileRead; readonly parts: Part[]; readonly versions: Set<string | undefined> }>();
    /** The read of a path, which is a fact of the step unless the file is its own one. */
    const read = (path: string, answer: Answer, by: Reader, parts?: readonly Part[]): FileRead | undefined => {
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

    /** The place of each path outside the folder of the own step. A path with no place has no entry. */
    async function placesIn(paths: ReadonlySet<string>): Promise<ReadonlyMap<string, Place>> {
        const listed = [{ analysisId, output: view.output }, ...view.siblings];
        const known = new Set(listed.flatMap(({ output }) => (output === null ? [] : [folderKey(output)])));
        const foldersOf = (file: ProjectFile | undefined): OutputFolder[] =>
            file === undefined
                ? []
                : possibleOutputFolders(file.path)
                      .map((folder) => ({ indexRootId: file.indexRootId, folder }))
                      .filter((folder) => !known.has(folderKey(folder)));
        const folders = new Map<string, OutputFolder>();
        for (const path of paths) {
            for (const folder of foldersOf(projectFileOf(path))) folders.set(folderKey(folder), folder);
            if (folders.size > FOLDER_LIMIT) break;
        }
        const outputs =
            folders.size === 0
                ? []
                : await answerOf("outputsIn", (signal) => {
                      if (folders.size > FOLDER_LIMIT) throw new Error(`the files are in more than ${String(FOLDER_LIMIT)} folders that can be of an analysis`);
                      return readAccess.outputsIn(session, [...folders.values()], signal);
                  });

        const placeOf = placesOf(analysisId, [...listed, ...(outputs ?? [])]);
        const indexRoots = new Set(view.project.indexRoots.map(({ indexRootId }) => indexRootId));
        const analyses = new Set(listed.map((one) => one.analysisId));
        const stepDir = runStepDir(runId, stepId);
        const isInStep = (path: string): boolean => path === stepDir || path.startsWith(`${stepDir}/`);
        const kindOf = (file: FilePlace, projectFile: ProjectFile | undefined): Place["kind"] => {
            if (outputs === undefined && foldersOf(projectFile).length > 0) return "folder-unknown";
            if (file.analysisId === undefined) return "of-the-project";
            if (file.analysisId === analysisId && isInStep(file.path)) return "own";
            return file.path.startsWith(`${RUNS_ROOT}/`) ? "of-a-step" : "of-an-analysis";
        };
        const places = new Map<string, Place>();
        for (const path of paths) {
            const file = placeOf(path);
            if (file === null) continue;
            const projectFile = projectFileOf(path);
            const kind = kindOf(file, projectFile);
            if (kind === "own" && projectFile === undefined) continue;
            const isRootInView =
                projectFile === undefined ? file.analysisId !== undefined && analyses.has(file.analysisId) : indexRoots.has(projectFile.indexRootId);
            places.set(path, { file, key: placeKey(file), kind, isInView: isRootInView && file.isRecord !== true, projectFile });
        }
        return places;
    }

    /** Asks the tables about each place whose name needs them, and gives what they and the other readers say of one. */
    async function evidenceAbout(): Promise<(place: Place) => Evidence> {
        const readByTool = new Set(byTools.map(({ path }) => path));
        // Two paths of one file share a key, and each one can have the row that the name of the other one needs.
        const needed = new Set([...placeAt].flatMap(([path, { key, isInView }]) => (isInView || readByTool.has(path) ? [key] : [])));
        const absent = new Set(toAsk.flatMap((path) => (answerAt.get(path)?.kind === "absent" ? [placeAt.get(path)?.key] : [])));
        const asked = placed.filter(({ key }) => needed.has(key));
        const ofAnalyses = asked.flatMap(({ file: { analysisId: maker, path } }) => (maker === undefined ? [] : [{ analysisId: maker, path }]));
        const ofProject = asked.flatMap(({ projectFile }) => projectFile ?? []);
        const ofListing = asked.flatMap(({ key, projectFile }) => (projectFile !== undefined && absent.has(key) ? [projectFile] : []));
        const [outputs, downloads, listed] = await Promise.all([
            ofAnalyses.length === 0 ? [] : answerOf("readEvidence", (signal) => queryReadEvidence(pool, { runId, stepId }, ofAnalyses, signal)),
            ofProject.length === 0 ? [] : answerOf("downloads", (signal) => readDownloadSources(pool, ofProject, signal)),
            ofListing.length === 0 ? [] : answerOf("listedFiles", (signal) => queryListedFilePaths(pool, ofListing, signal)),
        ]);
        const keyOfPath = (path: string): string | undefined => placeAt.get(path)?.key;
        const keyAt = (file: ProjectFile): string | undefined => keyOfPath(pathOf(file));
        const outputAt = new Map(outputs?.map(({ output, ...file }) => [placeKey(file), output]));
        const downloadAt = new Map(downloads?.map((row) => [keyAt(row), row]));
        const received = [...recorded.keys(), ...byTools.map(({ path }) => path), ...toAsk.filter((path) => showsFile(answerAt.get(path)))];
        const shown = new Set([...(listed ?? []).map(keyAt), ...received.map(keyOfPath)]);
        const inProject = new Set(placed.flatMap(({ key, projectFile }) => (projectFile === undefined ? [] : [key])));
        return ({ key, file }) => {
            const output = file.analysisId === undefined ? null : outputs && (outputAt.get(key) ?? null);
            const download = downloadAt.get(key) ?? (inProject.has(key) && downloads === undefined ? undefined : null);
            const isShown = shown.has(key) || output?.isFile === true || download != null;
            const isAnswered = output !== undefined && download !== undefined && (!inProject.has(key) || listed !== undefined);
            return { hasFile: isShown || (isAnswered ? false : undefined), output, download };
        };
    }

    /** The first word that is true. A signed `complete` is for ever, thus only a complete record of the host gives it. */
    function wordOf(): string {
        if (record?.kind === "refused") return ReasonSchema.safeParse(record.reason).data ?? "refused";
        if (hasFailure) return "no-answer";
        if (record?.isEndMissing === true || hasMachine === true) return "end-missing";
        const words = new Set(acts.map((act) => (act.kind === "command" && typeof act.files === "string" ? act.files : undefined)));
        for (const word of ["disabled", "truncated", "no-frame"] as const) if (words.has(word)) return word;
        return record === undefined ? "no-host-record" : "complete";
    }
}

/**
 * The name of one read, or `undefined` for a path with no file. The first row that is true gives it.
 *
 * | Read | Name |
 * | --- | --- |
 * | The machine read it outside the view of the start of the step, or it is a record of the harness | unknown, `not-in-view` |
 * | In a folder that can be the output folder of an analysis, and nobody says if it is one | unknown, `no-answer` |
 * | A reason is all that somebody knows | unknown, with the reason |
 * | The host says `absent`, and a row or another reader shows a file there | unknown, `absent` |
 * | The host says `absent`, and a table that can show a file there gave no answer | unknown, `no-answer` |
 * | The host says `absent` | no read: the capture also reports an open that failed, and the listing of a folder |
 * | The host cannot say the version, it knows the version of now, and the downloads gave no answer | unknown, `no-answer` |
 * | The host cannot say the version, and a download placed the version of now | the version of now, because a download replaces no file |
 * | The host cannot say the version | unknown, `version-changed` when it knows the version of now, else `no-version` |
 * | A version that no entry can hold, or a file of the own step | unknown, `no-version` |
 * | A version of a file of an analysis, and nobody says if an output speaks for it | unknown, `no-answer` |
 * | A version | the output when one speaks for this version of the file, else the version |
 */
function decide({ file, kind, isInView }: Place, by: Reader, answer: Answer, { hasFile, output, download }: Evidence, reader: string): FileRead | undefined {
    const nameless = (reason: string): FileRead => fileOf(file, { kind: "unidentified", reason, received: { version: null }, reader });
    const versioned = (version: string, size: number | null): FileRead => {
        if (kind === "own" || version === "" || !isWellFormed(version)) return nameless("no-version");
        if (output === undefined) return nameless("no-answer");
        const speaks = output !== null && (kind === "of-a-step" ? output.isLast : output.storedVersion === version);
        const item = speaks ? { item: output.path, hash: output.hash, sizeBytes: output.sizeBytes } : null;
        const received = { version, download: download?.version === version ? download.source : undefined };
        return fileOf(file, { kind: "read", item, size, received, reader });
    };
    if (by === "machine" && !isInView) return nameless("not-in-view");
    if (kind === "folder-unknown") return nameless("no-answer");
    switch (answer.kind) {
        case "unidentified":
            return nameless(answer.reason);
        case "absent":
            return hasFile === false ? undefined : nameless(hasFile === true ? "absent" : "no-answer");
        case "unknown":
            if (answer.now === undefined) return nameless("no-version");
            if (download === undefined) return nameless("no-answer");
            return download?.version === answer.now.version ? versioned(answer.now.version, answer.now.size) : nameless("version-changed");
        case "version":
            return versioned(answer.version, answer.size);
        default: {
            const exhaustive: never = answer;
            return exhaustive;
        }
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

/** All parts of one file. A whole read with a digest wins over a part, the digest of two parts is not known, and nobody can add pages to bytes. */
function joined(parts: readonly Part[]): Part {
    const [one = {}, ...others] = parts;
    if (others.length === 0) return one;
    const whole = parts.find(({ ranges, digest }) => ranges === undefined && digest !== undefined);
    if (whole !== undefined) return whole;
    const unit = one.ranges?.unit;
    if (unit === undefined || others.some(({ ranges }) => ranges?.unit !== unit)) return {};
    const spans: [number, number][] = [];
    for (const [first, last] of parts.flatMap(({ ranges }) => ranges?.spans ?? []).sort(([x], [y]) => x - y)) {
        const end = spans.at(-1);
        if (end !== undefined && first <= end[1] + 1) end[1] = Math.max(end[1], last);
        else spans.push([first, last]);
    }
    return spans.length <= SPAN_LIMIT ? { ranges: { unit, spans } } : {};
}
