/**
 * `@inflexa-ai/prov-kernel` — the Inflexa provenance format kernel. The public surface is the Inflexa
 * PROV dialect: the document model (QName derivation, unify options, injectable digest, the
 * `appendLifecycleAction` extension primitive), the core event union and its apply function, the
 * lineage read model, the chain-hash and Ed25519 sign/verify primitives, the signed-attestation
 * schema, the formats of the provenance log, the verifier of a proof bundle, and the actor/ref value
 * types the events carry.
 *
 * Deliberately absent: any recorder lifecycle (sink, flush, queue, CAS), signer wiring, or
 * harness dependency. Each host owns its own recorder and emission policy; the kernel owns the
 * representation and its integrity.
 */

export type {
    ProvActor,
    ProvActModel,
    ProvModelId,
    ProvSubject,
    ProvText,
    ProvRunRef,
    ProvRunOutcome,
    ProvPlanApprovalRef,
    ProvStepRef,
    ProvStepOutcome,
    ProvUsedInputRef,
    ProvReadRef,
    ProvReadKey,
    ProvReadFacts,
    ProvReadRanges,
    ProvFileRef,
    ProvFileKey,
    ProvFileIdentity,
    ProvFileVersion,
    ProvCommandInputRef,
    ProvCommandRef,
    ProvCallKey,
    ProvCallRef,
    ProvTemplateRender,
    ProvDownloadRef,
    ProvDownloadSource,
    ProvScriptRunRef,
    ProvSessionRef,
    ProvReportBlockRef,
    ProvReportTitleRef,
    ProvReportDerivationSourceRef,
    ProvReportDerivationRef,
    ProvReportPreviewRef,
    ProvReportVersionRef,
    VerifyResult,
} from "./types.js";

// Extension mechanism: `appendLifecycleAction`, the QName derivations, and tsprov interop. The per-core-event builders are internal — `applyProvEvent` and `applyProvEventDelta` are the sole supported producers of core statements.
export { createProvDocumentModel, defaultProvDigest, PROV_UNIFY_OPTIONS } from "./document.js";
export type { ProvDigest, ProvDocumentModel, ProvDocumentModelOptions } from "./document.js";

export { applyProvEvent, applyProvEventDelta } from "./events.js";
export type { ProvEvent, ProvEventError } from "./events.js";

export { keepAllTexts } from "./phi_filter.js";
export type { PhiFilter } from "./phi_filter.js";

export { createFoldV1, divideDelta, FOLD_V1 } from "./fold.js";
export type { AmendedAttribute, DivideDeltaError, Fold, Folded, FoldEntry, FoldError } from "./fold.js";

export { computeLineage, computeReachable, deriveLineageModel, findFileEntity } from "./lineage.js";
export type {
    LineageActivityKind,
    LineageActivityNode,
    LineageAgentKind,
    LineageAgentNode,
    LineageAnalysisNode,
    LineageEdge,
    LineageEdgeKind,
    LineageFileNode,
    LineageInputNode,
    LineageModel,
    LineageNode,
    LineageReportNode,
    LineageReportVersionNode,
    LineageWalk,
    ProvReadError,
} from "./lineage.js";

export {
    computeChainHash,
    computePayloadDigest,
    createKeypairSigner,
    importPrivateKeyJwk,
    importPublicKeyJwk,
    signHexDigest,
    verifyHexDigest,
} from "./signing.js";
export type { ProvPublicKeyJwk, ProvSigner, ProvSigningError } from "./signing.js";

export { attestationSchema, buildAttestation, formatVerifyResult, verifyAttestation, verifyPayload, verifyProvenance } from "./verify.js";
export type { ProvAttestation } from "./verify.js";

export { auditProvPhi, deidentifyProvDocument, formatPhiAuditReport } from "./phi_audit.js";
export type { DeidentifyProvError, DeidentifyProvOptions, PhiAuditError, PhiAuditFinding, PhiAuditOptions, PhiAuditReport, PhiAuditRule } from "./phi_audit.js";

// The formats of the provenance log. The in-memory log for tests is at `@inflexa-ai/prov-kernel/memory_log`.
export {
    advanceHead,
    computeCommitment,
    computeSubjectKey,
    formatLeafRecord,
    LEAF_KINDS,
    leafRecordHash,
    nextLeafRecord,
    parseLeafRecord,
    readLeafRecord,
} from "./leaf_record.js";
export type { LeafKind, LeafRecord, LeafRecordError, SubjectHead } from "./leaf_record.js";

export { MAX_ENTRY_PAYLOAD } from "./dsse.js";
export type { EnvelopeError, SignEnvelopeError } from "./dsse.js";

export { openStatement, readStatement, signHeadClaim, signStatement, subjectIdOf } from "./predicates.js";
export type { HeadClaim, JsonObject, OpenedStatement, ProvStatement, ReadStatement, SignStatementError, StatementError } from "./predicates.js";

export { keyIdOf, publicKeySchema, trustedKey } from "./public_key.js";
export type { Ed25519PublicJwk, PublicKeyError, TrustedKey } from "./public_key.js";

export { logKeysOf, parseTrustFile } from "./trust_file.js";
export type { LogKey, TrustFile, TrustFileError } from "./trust_file.js";

export { BUNDLE_LIMITS, verifyBundle, verifyLegacyCopy } from "./bundle.js";
export type { BundleLimits, VerifyBundleOpts } from "./bundle.js";
export type { BundleFiles } from "./chain_folder.js";
export { bundleSummaryOf } from "./verdict.js";
export type { BundleSummary, BundleVerdict } from "./verdict.js";
export { formatBundleVerdict } from "./verdict_text.js";
