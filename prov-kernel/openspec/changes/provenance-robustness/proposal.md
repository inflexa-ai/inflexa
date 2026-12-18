# Proposal

## Why

Issue #623 requires `@inflexa-ai/prov-kernel` to support full genesis-to-tip chain verification, O(1) incremental delta event recording and chunk merging, and RFC 7638 Ed25519 key-pinning verification for exported attestations while keeping zero `node:` imports.

## What Changes

- Add `ProvSeenState`, `seedProvSeenState`, `applyProvEventDelta`, and `mergeProvChunks` in `src/document.ts` so hosts can spool O(1) single-event deltas and flush O(|batch|) chain links while reproducing byte-identical unified PROV-JSON.
- Add `publicKeyFingerprint` (RFC 7638 Ed25519 JWK thumbprint) in `src/signing.ts`.
- Add `verifyProvenanceChain` (full multi-link genesis-to-tip verification with optional external head-anchor check) and pinned-key verification in `verifyAttestation` (`src/verify.ts`), extending `VerifyResult` (`src/types.ts`) with `untrusted-key` and `incomplete`.
- Update `SPEC.md` for key fingerprinting, pinned attestation verification, and multi-link chain verification.

## Capabilities

### Modified Capabilities

- `prov-kernel`: Add incremental delta application and chunk merging, RFC 7638 public-key fingerprinting, origin-pinned `verifyAttestation`, and multi-link `verifyProvenanceChain`.

## Impact

- `prov-kernel/src/document.ts`, `prov-kernel/src/signing.ts`, `prov-kernel/src/verify.ts`, `prov-kernel/src/types.ts`, `prov-kernel/src/index.ts`, `prov-kernel/SPEC.md`, and `prov-kernel/src/test/*`.
- Browser-safety invariant (`src/test/browser-safety.test.ts` — zero `node:` imports) preserved.
