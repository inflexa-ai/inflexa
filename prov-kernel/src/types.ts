/**
 * The provenance domain model: the kinds of tracked actions, the agent responsible for one, and
 * the ref/value types the document builders (`document.ts`) accept. An analysis's provenance is a
 * W3C PROV document (serialized as PROV-JSON), built incrementally by a host-owned recorder from
 * these values. The event vocabulary a recorder consumes is deliberately NOT here — each host owns
 * its own event set; the kernel owns only the representation those events append.
 */

declare const isText: unique symbol;

/**
 * A free text of an event, which can hold the name of a person. A plain `string` is one, thus a caller needs no cast. The mark is
 * for the kernel: a marked text does not compile in the name of a record, or under a key that each log keeps.
 */
export type ProvText = string & { readonly [isText]?: true };

/** A string that no type marks as a {@link ProvText}. */
export type Unmarked = string & { readonly [isText]?: never };

/**
 * The resolved responsible agent for an action — a discriminated union so the call site states
 * *which* kind it is recording, and so the document builder reads the right fields per kind.
 * `user` is a logged-in person, `anonymous` an unauthenticated person, `system` the embedding
 * host acting autonomously — it carries the host's own identity (label, version, and the source
 * commit when the host has one), so a CLI records itself and a managed service records itself.
 */
export type ProvActor =
    | {
          kind: "user";
          /**
           * The opaque stable identifier of the person; the user-agent QName derives from it.
           * Documents are immutable and signed, thus the identity-bearing key must never be
           * personal data that can change or that a writer must withhold. An id with a character
           * outside `A-Za-z0-9_-` also gets a dot and its digest in the QName.
           */
          id: string;
      }
    | { kind: "anonymous" }
    | {
          kind: "system";
          /** The host software's human name (e.g. "inflexa cli", "cortex"). */
          label: string;
          /** The host's package/build version. */
          version: string;
          /** The exact source commit, when the host knows it. */
          commit?: string;
      };

/**
 * The LLM that reasoned about a model-driven activity — recorded as its own PROV `SoftwareAgent`
 * (typed `inflexa:Model`) that `actedOnBehalfOf` the responsible agent, so the document answers
 * *which intelligence entered the process*, not just that the host acted.
 *
 * The vendor-qualified `{provider}/{model}` name (e.g. `anthropic/claude-opus-4-8`). The model
 * part is always the RESOLVED id; the provider part is an OPEN vocabulary recorded verbatim.
 * NEVER carries API keys, credentialed URLs, or prompt content — the model's identity is the
 * whole record.
 */
export type ProvModelId = `${string}/${string}`;

/** The model of one act of an agent. */
export type ProvActModel = {
    /** The model that answered. `null` says that nobody recorded it, and the act then names no model. */
    model: ProvModelId | null;
    /** The model that the request asked for. The document holds it only when another model answered. */
    askedModel?: ProvModelId | undefined;
};

/**
 * The subject an analysis document is seeded from — the identity fields written onto the
 * analysis's PROV subject entity. `name`/`slug` are attributes when the host has them; the id
 * alone suffices.
 */
export type ProvSubject = {
    analysisId: string;
    name?: ProvText;
    slug?: ProvText;
};

/**
 * A workflow run at its start. Recorded as a PROV **activity**.
 */
export type ProvRunRef = {
    /** The run's identity; the deterministic run-activity QName derives from it. */
    runId: string;
    /** The plan summary for this run, when the host supplies one. */
    planSummary?: ProvText;
    /**
     * Epoch-ms the host observed the run start, read from a replay-stable clock (e.g. DBOS's
     * checkpointed `DBOS.now()`) — the same value across every durable replay, NOT a receipt
     * time. Builders convert it to the run activity's formal `prov:startTime`, so the recorded
     * start is the true workflow boundary even when the flush-surviving observation happens on a
     * later recovery boot.
     */
    startedAtMs: number;
    /**
     * The canonical path `/project/{sourceId}` of each source folder that the run can see, and no name of a folder.
     * `unknown` when the host did not say it. Absent when the recorder does not ask.
     */
    folders?: readonly `/project/${string}`[] | "unknown";
};

/**
 * The terminal outcome of a workflow run. Recorded as the run activity's end time and outcome
 * status.
 */
export type ProvRunOutcome = {
    /** Identifies the run whose activity this completion closes — matches the run-start `runId`. */
    runId: string;
    /** The host's terminal run status. A host suspension is `"suspended_insufficient_funds"`. */
    status: "completed" | "partial" | "failed" | "canceled" | "suspended_insufficient_funds";
    /** Epoch-ms the host observed the run terminate, from a replay-stable clock. */
    completedAtMs: number;
    /** Host-observed run duration (terminal minus start replay-stable clock reads). */
    durationMs?: number;
};

/**
 * The approval of a plan by a person, which starts the run of that plan. Recorded as a PROV
 * **activity** that the run activity `wasInformedBy`.
 */
export type ProvPlanApprovalRef = {
    /** The conversation thread on which the person approved the plan. */
    threadId: string;
    /** The approved plan, as an attribute of the approval activity. The kernel has no plan entity. */
    planId: string;
    /** The run that the approval started — the run activity the approval informs. */
    runId: string;
    /**
     * Epoch-ms of the approval. The host reads it before it starts the run, thus it is not later than
     * the `startedAtMs` of that run. Builders convert it to the formal start and end time of the
     * approval activity, in place of the model clock.
     */
    approvedAtMs: number;
};

/**
 * A pure reference to a workflow step within a run — the identity a file generation or an input
 * read edges to. Settlement facts (status, times, duration) live on {@link ProvStepOutcome}, not
 * here — this is deliberately just the `(runId, stepId)` key so a file/input edge never carries
 * stale lifecycle data.
 */
export type ProvStepRef = {
    /** The owning run — the step activity is `wasInformedBy` this run's activity. */
    runId: string;
    /** The step's identity within its run; the step-activity QName derives from `(runId, stepId)`. */
    stepId: string;
};

/**
 * The settlement outcome of a workflow step. Emitted at the host scheduler settlement (the only
 * site that observes every executed step — including zero-artifact and failed ones), never at
 * artifact registration.
 */
export type ProvStepOutcome = {
    /** The owning run — the step activity is `wasInformedBy` this run's activity. */
    runId: string;
    /** The step's identity within its run; the step-activity QName derives from `(runId, stepId)`. */
    stepId: string;
    /** The settlement outcome mapped to a terminal step status. */
    status: "completed" | "failed" | "canceled";
    /** Epoch-ms the host observed the step settle, from a replay-stable clock. */
    completedAtMs: number;
    /** The child's durable execution duration, when the settlement carried one. */
    durationMs?: number;
};

/** Tells apart the files that one path held. The host gives the text after `version:`, and `unknown:` names the place of a read. */
export type ProvFileVersion = `sha256:${string}` | `version:${string}` | `unknown:${string}`;

/**
 * What names a file in a provenance log. The `(path, hash)` name needs a hash that a reader does not always know, and the hash
 * of a project file is the version text of the host. With an identity, one file has one name for its maker and for each
 * reader, before and after a move of the file.
 */
export type ProvFileIdentity = {
    /** The analysis that made the file. Absent for a file of a project. */
    analysisId?: string;
    /** The run that made the file, when it is known. An attribute only, because not each reader knows it. */
    runId?: string;
    /** Absent only when the path holds one content for good: two contents with one identity are one file. */
    version?: ProvFileVersion;
};

/**
 * What names a file entity. With an `identity`, the name comes from the identity and the path, and the hash is an attribute.
 * Without one, the name is `(path, hash)`, as in each stored document.
 */
export type ProvFileKey = { path: string } & ({ hash: string; identity?: ProvFileIdentity } | { hash?: string; identity: ProvFileIdentity });

/** The parts of a file that a reader received. Each span has its first and its last unit: a byte from 0, or a page from 1. */
export type ProvReadRanges = { unit: "bytes" | "pages"; spans: readonly (readonly [first: number, last: number])[] };

/** What a reader received of a file, in one read. */
export type ProvReadFacts = {
    /** The version that the reader received, when it is not the one of the identity. */
    version?: ProvFileVersion;
    /** Absent with a `digest`: the reader received the whole file. Absent without one: the record does not say the parts. */
    ranges?: ProvReadRanges;
    /** `{scheme}:{hex}` over the received parts. Absent when nobody computed one, or when the parts are too many for one entry. The record then says `none`. */
    digest?: string;
    /** Why nobody can identify the file: a word of lowercase letters, hyphens, and underscores. Absent for each other read. */
    unidentified?: string;
};

/** The key of a file that was read. Only a file with an `identity` has the facts of the read. */
export type ProvReadKey = ProvFileKey & { read?: ProvReadFacts };

/**
 * A file that an activity read. A command and a script give the entity these facts only for a file with an `identity`: for each
 * other file, the `file_written` or the `input_used` event gives them.
 */
export type ProvReadRef = ProvReadKey & {
    /** The read-classification, minus the step's own `"own"` outputs. */
    source?: "input" | "project" | "artifact";
    /** The staged-input file id, when one was resolved. */
    fileId?: string;
    /** The analysis that produced an artifact of another analysis. Only for a key with no `identity`, which holds it itself. */
    analysisId?: string;
    /** The source of a downloaded file, when the host knows it. */
    download?: ProvDownloadSource;
};

/**
 * A file a step READ — an attested input consumed during execution. Recorded as a PROV **entity**
 * in the SAME QName space as {@link ProvFileRef} outputs, so a `source: "artifact"`
 * read of an earlier run's output resolves to the very entity that run's file write generated
 * (cross-run lineage merges for free under `unified()`).
 *
 * The path is analysis-relative (container mount prefix stripped). The path of a project input is its canonical
 * `/project/{sourceId}/{path in source}`, thus two analyses that read one project file record one entity. The path of an input
 * of another analysis is relative to that analysis, thus the read keys the entity that the producer recorded.
 */
export type ProvUsedInputRef = ProvReadRef & { source: "input" | "project" | "artifact" };

/**
 * A file produced under the analysis output tree — a sandbox command output or an agent file-tool
 * write. Recorded as a PROV **entity** generated by its step or producing command.
 */
export type ProvFileRef = {
    /** Analysis-scoped path (`runs/{runId}/{stepId}/…`); with the hash or the identity, seeds the file QName. */
    path: string;
    /** Content hash captured at write time — the other half of the deterministic file QName of a file with no identity. */
    hash: string;
    identity?: ProvFileIdentity;
    /** File size in bytes. */
    size: number;
    /** How the bytes came to exist, in the collector's bare `Producer.type` vocabulary. */
    producer: "command" | "file_tool";
};

/**
 * A file a COMMAND read — the command-scoped analogue of {@link ProvUsedInputRef}. It widens the
 * used-input source vocabulary with `"own"`: a resolved intra-step self-read (command B reading
 * command A's output within one step) — a chain edge the step-level vocabulary never carries,
 * because at STEP scope "the step read its own output" is noise, while at COMMAND scope it is
 * exactly the intra-step lineage signal.
 */
export type ProvCommandInputRef = Omit<ProvReadRef, "source"> &
    ProvFileKey & {
        /** The read classification, plus `"own"` for a resolved intra-step self-read. */
        source: "input" | "project" | "artifact" | "own";
    };

/**
 * One command execution inside a step that produced files. Records as a PROV **activity** typed
 * `inflexa:Command`. One ref per surviving producer group: the collector is last-write-wins per
 * output path, so after collapse a group is uniquely keyed by its OUTPUT SET (never the producer's
 * object identity, which is meaningless across a durable workflow re-execution). The `kind`
 * discriminator literal stays on the single remaining variant for wire stability.
 *
 * A command with a `callKey` is keyed by its call. A log records each command, and all commands with no output of one step
 * have one output set.
 *
 * NO timestamp field by design: the producer's observation timestamp is re-minted on every durable
 * replay (replay-unstable), so it must never cross into an identifier or a formal PROV position.
 * The command activity therefore carries no formal start/end time at all — its ordering lives on
 * the `wasInformedBy` edge to its step, and the step carries replay-stable settlement times.
 */
export type ProvCommandRef = {
    kind: "command";
    callKey?: ProvCallKey;
    /** The command line the sandbox executed. */
    command: ProvText;
    /** The command's argument vector, when the collector captured one. Recorded as POSIX shell text. */
    args?: ProvText[];
    /** The process exit code. */
    exitCode: number;
    /** Execution duration in ms, when captured — a relative span (replay-stable), NOT an observation timestamp. */
    durationMs?: number;
    /**
     * The name of each program that ran for the command, with no folder. `unknown` when the host did not see them. Absent when the
     * recorder does not ask. The kernel refuses the event when a name has a control character, and a program in a sandbox can select
     * its name. Thus a host gives `unknown` for a list with such a name, else the log loses the command.
     */
    programs?: readonly string[] | "unknown";
    /**
     * The path of the script that the command ran, when it read one. The builder resolves it against the outputs and the inputs of the
     * command. A log keeps a path that it cannot resolve, and no filter reads it. Thus a word of the command line must not be here
     * before the host knows that the command read a file at this path.
     */
    scriptPath?: string;
    /** The files this command wrote — its generation authority; each keys a file entity. */
    outputs: ProvFileKey[];
    /** The command's command-scoped reads: data/upstream/prior reads plus resolved intra-step self-reads. */
    inputs: ProvCommandInputRef[];
};

/**
 * The hash of the turn or the step of a call, and of its call id: 64 lowercase hex characters. A call id is unique in one
 * agent loop only, thus the thread and the call id give two calls of two turns one name.
 */
export type ProvCallKey = string;

/**
 * One file-tool invocation (`write_file` / `edit_file`) that wrote a file — the generation
 * authority a `file_written` event with `generation: "call"` anchors to. Records as a
 * DETERMINISTIC PROV **activity** typed `inflexa:FileToolWrite`, keyed by the invocation id plus a
 * scope disambiguator: `invocationId` is replay-stable (the durably cached model turn minted it)
 * but unique per agent loop only, so the QName mixes in the step key when the write is
 * step-scoped, else the thread. A `callKey` replaces the three.
 */
export type ProvCallRef = {
    callKey?: ProvCallKey;
    /**
     * Epoch-ms of the start of the call. Only a recorder that keeps its first event for good gives it, because a call that
     * runs again has another time. The fold keeps the first one.
     */
    startedAtMs?: number;
    /** The loop's tool-call id — replay-stable, unique within one agent loop only. */
    invocationId: string;
    /** The agent file-tool that authored the content (e.g. `write_file`), an OPEN vocabulary. */
    tool: string;
    /** The thread of the session that wrote the file. Absent when the host scoped no thread. */
    threadId?: string;
    /** The render that the call wrote, when the file is a script that a template rendered. */
    template?: ProvTemplateRender;
};

/**
 * The facts of one template render: the template, the release that served it, and each setting that the script
 * reads with its source. The call activity that wrote the rendered script carries them, thus the script version that
 * the render wrote names its template, and a later edit of the script is a separate version.
 */
export type ProvTemplateRender = {
    /** The template id with its version, for example `tpl-deseq2-two-group@1.0.0`. */
    template: string;
    /** A person or an agent writes the label of a custom template as a free title. */
    label: ProvText;
    /** The method that the template realizes. Absent for a custom template that realizes no catalog method. */
    method?: { id: string; label: string };
    /** The snapshot digest of the release that served the render. Absent for a template source with no releases. */
    snapshot?: string;
    /** Each setting that the script reads, with its value, where the value came from, and the 1-based lines of the script that carry it. */
    settings: { name: string; value?: ProvText | number | boolean | ProvText[]; source: string; lines?: number[] }[];
    /** Each plan value that the agent changed, with the reason. */
    overrides: { slot: string; reason: ProvText }[];
    /** How the installed packages matched the pins of the template. Absent when the template pins no environment. */
    environmentMatch?: string;
};

/**
 * One script that an agent ran in a session (`run_script`) and that read or wrote a file. Recorded as a PROV
 * **activity** that uses the script and each file it read, and that generates each file it wrote. Each file keys
 * into the shared space of the files, thus a derived file chains to the run outputs and inputs it came from.
 */
export type ProvScriptRunRef = {
    callKey?: ProvCallKey;
    /** As in {@link ProvCallRef.startedAtMs}. */
    startedAtMs?: number;
    /** The loop's tool-call id of the script — replay-stable, unique within one agent loop only. */
    invocationId: string;
    /** The thread of the session that ran the script. Absent when the host scoped no thread. */
    threadId?: string;
    /** The saved source of the script. Absent when the session kept no copy. */
    script?: ProvReadKey & { hash: string; size: number };
    /** Each read of the script. */
    reads: readonly ProvReadRef[];
    /** Each file the script wrote. */
    writes: readonly Omit<ProvFileRef, "producer">[];
    /** The tools the script called — an OPEN vocabulary. The activity holds each different tool one time. */
    tools: readonly string[];
    /** The script ran to its end. A failed script keeps the files it wrote before the failure. */
    ok: boolean;
};

/**
 * Where the bytes of a downloaded file came from. A repository maps to the commit entity, and each other source to a
 * source entity.
 */
export type ProvDownloadSource =
    | { kind: "url"; url: ProvText }
    /** `accession` is the record of the repository of data that publishes the URL, for example a GEO Series. */
    | { kind: "geo"; accession: string; url: ProvText }
    /** `repository` is `<owner>/<repo>`, `commit` the full SHA, and `path` the path of the file in the repository. */
    | { kind: "repository"; host: string; repository: string; commit: string; path: string }
    | { kind: "dataset"; name: string; version: string; url: ProvText };

/**
 * One download. Recorded as a PROV **activity** that generates each file, and each file derives from its source. A file
 * keys into the shared space of the files, thus a later read of it resolves to the entity that the download generated.
 */
export type ProvDownloadRef = {
    callKey?: ProvCallKey;
    /** As in {@link ProvCallRef.startedAtMs}. */
    startedAtMs?: number;
    /** The step whose agent asked. Absent when a session asked. */
    step?: ProvStepRef;
    /** The loop's tool-call id of the download — replay-stable, unique within one agent loop only. */
    invocationId: string;
    /** The thread of the session that asked. Absent when the host scoped no thread. */
    threadId?: string;
    files: readonly (ProvFileKey & { size: number; source: ProvDownloadSource })[];
};

/**
 * A started agent session of an analysis. One shape carries both kinds, because to start a session
 * is one action and the kind is data of that action. Recorded as a PROV **activity**; a `report`
 * session also mints the report entity every later act operates on.
 */
export type ProvSessionRef = {
    /** The thread that identifies the session — the key every later report act names. */
    threadId: string;
    /** A `report` session owns a report document; a `conversation` is the session alone. */
    kind: "conversation" | "report";
    /** The thread the session was started from. Absent on a root session. */
    parentThreadId?: string;
};

/**
 * One block operation on a report document — the payload of the four block acts (add, change,
 * remove, move), which share this shape because they differ only in what they did.
 */
export type ProvReportBlockRef = {
    /** The report session that holds the block. */
    threadId: string;
    /** The block the act added, changed, removed, or moved. */
    blockId: string;
    /**
     * The kind of the block after the act, recorded verbatim as an OPEN vocabulary: the kernel
     * carries the value into the document and owns no block grammar, thus a host can record a new
     * kind with no kernel change.
     */
    blockKind: string;
};

/** A title set on a report document. The title sits on the document, thus it names no block. */
export type ProvReportTitleRef = {
    /** The report session whose document carries the title. */
    threadId: string;
    /** The title text the act set. */
    title: ProvText;
};

/** One `(path, content hash)` input of a derivation — the evidence a verifier mounts to make the derived file again. */
export type ProvReportDerivationSourceRef = {
    /** The path of the source file, relative to the workspace root. */
    path: string;
    /** The content hash of the source at derivation time. */
    hash: string;
};

/**
 * A derivation a report session ran. The source chain rides the ref because the emitting host pins
 * it, and a reader cannot rebuild it from the output path alone — one path can be derived again
 * from different sources.
 */
export type ProvReportDerivationRef = {
    /** The report session that ran the derivation. */
    threadId: string;
    /** The path of the derived file, relative to the workspace root. A record is immutable, thus a new derivation takes a new path. */
    outputPath: string;
    /** The content hash of the derived file. */
    outputHash: string;
    /** The content hash of the script that produced the derived file. */
    scriptHash: string;
    /** Every source the derivation read, each as a `(path, hash)` pair. */
    sources: readonly ProvReportDerivationSourceRef[];
};

/** A preview of a report document. */
export type ProvReportPreviewRef = {
    /** The report session whose document the preview shows. */
    threadId: string;
    /** The hash of the draft document that the preview shows, thus a reader ties a preview to its source. */
    documentHash: string;
};

/**
 * A recorded version of a report. Recorded as a PROV **entity** that is a `specializationOf` the
 * report entity — the report, fixed at one point in time.
 */
export type ProvReportVersionRef = {
    /** The report session the version was recorded from. */
    threadId: string;
    /** The version the act recorded. */
    versionId: string;
    /** True when the record superseded an earlier version of the same session. */
    replaced: boolean;
};

/**
 * The outcome of a provenance verification: one of several mutually exclusive states, each with
 * enough detail for a host to render a clear message.
 */
export type VerifyResult =
    | { status: "valid" }
    | { status: "unsigned" }
    | { status: "tampered"; detail: string }
    | { status: "no-key" }
    | { status: "empty" }
    | { status: "invalid-attestation"; detail: string }
    | { status: "invalid-key" }
    | { status: "verify-error"; detail: string };
