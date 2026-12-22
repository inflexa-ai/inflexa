/**
 * The provenance domain model, re-exported from `@inflexa-ai/prov-kernel` — the kernel owns the
 * Inflexa PROV dialect (the value shapes, the statement builders, and the signed bytes they
 * produce); the cli owns only its recorder lifecycle and its bus contract. The bus members in
 * `events.ts` and every prov module consume these names from here, so the cli-facing import path
 * stays local while the shapes stay the kernel's.
 *
 * Two cli identity conventions ride on top of the kernel shapes:
 *
 * - `ProvActor` user: the cli passes an opaque `id` and never an `email`. A stored document can also
 *   hold an agent that an earlier version keyed by an email. It stays, because a document is
 *   append-only, thus one person can have more than one user agent in one document.
 * - `ProvActor` system: the cli passes `label: "inflexa cli"` and always a `commit`, matching the
 *   attributes its historical system agent carried.
 */
export type {
    ProvActor,
    ProvModelId,
    ProvInputRef,
    ProvRunRef,
    ProvRunOutcome,
    ProvPlanApprovalRef,
    ProvStepRef,
    ProvStepOutcome,
    ProvUsedInputRef,
    ProvFileRef,
    ProvFileKey,
    ProvCommandInputRef,
    ProvCommandRef,
    ProvCallRef,
    ProvDownloadRef,
    ProvScriptRunRef,
    ProvSessionRef,
    ProvReportBlockRef,
    ProvReportTitleRef,
    ProvReportDerivationSourceRef,
    ProvReportDerivationRef,
    ProvReportPreviewRef,
    ProvReportVersionRef,
    VerifyResult,
} from "@inflexa-ai/prov-kernel";
