# Tasks

## 1. Incremental Delta Recording and Chunk Merging

- [x] 1.1 Add `ProvSeenState` (tracking `hasSubject`, `runStartTimes`, `reports`, `reportVersions`), `seedProvSeenState`, `applyProvEventDelta`, and `mergeProvChunks` in `prov-kernel/src/document.ts` (and `src/events.ts` / `src/index.ts`), ensuring `hasSubject` emits `inflexa:analysis-<id>` on the first delta even when the first event is not `analysis_created`. Verify with unit tests in `prov-kernel/src/test/document.test.ts` proving byte-for-byte equality with monolithic `applyProvEvent` + `unified(PROV_UNIFY_OPTIONS)` across all event families and boundary cases.

## 2. RFC 7638 Key Fingerprinting and Full Chain Verification

- [x] 2.1 Add `publicKeyFingerprint` in `prov-kernel/src/signing.ts` using `@noble/hashes` SHA-256 (zero `node:` imports) with strict 32-byte base64url `x` validation, and export from `src/index.ts`. Verify with unit tests in `prov-kernel/src/test/signing.test.ts` covering canonical RFC 7638 vectors, extra JWK fields, and malformed inputs.
- [x] 2.2 Extend `VerifyResult` in `prov-kernel/src/types.ts` with `untrusted-key` and `incomplete`, add `ProvChainLink` and `ProvChainHeadAnchor` types, extend `verifyAttestation` with `opts?: { trustedFingerprints?: readonly string[] }` (integrity checked before trust), and implement `verifyProvenanceChain` in `prov-kernel/src/verify.ts`. Verify with unit tests in `prov-kernel/src/test/verify.test.ts` covering multi-link valid chains, tampered/deleted/swapped links, rollback/fork anchor violations, untrusted origin rejection, and tampered-over-untrusted precedence.

## 3. Specification and Package Verification

- [x] 3.1 Update `prov-kernel/SPEC.md` for RFC 7638 key fingerprinting, pinned attestation verification, and multi-link chain verification, format changed `src/` files with `bun run format:file`, and verify `bun run typecheck`, `bun run lint`, `bun test`, and `bun run build && bun run smoke` (including `browser-safety.test.ts`) all pass.
