# Design

## Context

This subsystem change is part of the unified design and Responsibility Map for issue #623 in `cli/openspec/changes/provenance-robustness/design.md`. Refer to that document for the complete cross-subsystem architecture, live benchmark measurements, Responsibility Map (Rules R2, R3, R4, R5, R6), Access/Copies/Concurrency tables, and resolved C318 decisions.

## Goals / Non-Goals

**Goals:**
- Keep `@inflexa-ai/prov-kernel` pure, storage-free, harness-free, and browser-safe (zero `node:` imports).
- Provide O(1) incremental event-delta production (`ProvSeenState` + `applyProvEventDelta`) and lossless chunk merging (`mergeProvChunks`) that match monolithic `applyProvEvent` + `unified(PROV_UNIFY_OPTIONS)` byte-for-byte.
- Provide `publicKeyFingerprint` (RFC 7638 OKP/Ed25519 JWK thumbprint using `@noble/hashes` SHA-256) and pinned-key checks in `verifyAttestation`.
- Provide `verifyProvenanceChain` for full genesis-to-tip chain verification over ordered `ProvChainLink` records with optional external head-anchor verification.

**Non-Goals:**
- No recorder lifecycle, key file I/O, keyring persistence, or SQLite queries inside `prov-kernel`.
- No wire-format change to existing PROV QNames, relation IDs, chain hash formula, or golden fixture.

## Decisions

1. **Pure O(1) seen-state guards & strict order-preserving chunk merge:** Extract `hasSubject: boolean` plus the document-lookup guards (`runStartTimes`, `reports`, `reportVersions`, `planApprovals`) behind `ProvSeenState` so `applyProvEvent` stays unchanged for existing callers while `applyProvEventDelta` emits only the single event's PROV records without retaining a full `ProvDocument` in memory. `parseProvJsonChunk` validates PROV-JSON container structure before deserialization (rejecting malformed containers like `{"entity":42}`), and `mergeProvChunks` restores section order and ascending `_:idN` anonymous-relation order across chunks so 1-level, 2-level, and N-level per-batch merges match monolithic `applyProvEvent` byte-for-byte.
2. **RFC 7638 JWK thumbprint:** Validate `kty === "OKP"`, `crv === "Ed25519"`, and `x` decoding to exactly 32 raw bytes before hashing `{"crv":"Ed25519","kty":"OKP","x":"..."}` with `@noble/hashes` SHA-256, returning `sha256:<64 lowercase hex>`.
3. **Cryptographic integrity precedes origin trust:** `verifyAttestation` always verifies `payloadDigest` and Ed25519 signature first so a modified payload reports `tampered`, and only then enforces `trustedFingerprints` (`untrusted-key`).
4. **Full chain verification:** `verifyProvenanceChain` validates contiguous `seq = 1..n`, genesis `prevChainHash === null` on `'delta'` link 1 (allowing preserved `prevChainHash` only on migrated `'legacy_snapshot'` at `seq = 1`), unbroken `prevChainHash === prev.chainHash`, hex formatting, recomputed `computeChainHash`, and optional head-anchor consistency (`headSeq >= anchor.seq && linkAt(anchor.seq).chainHash === anchor.chainHash`) BEFORE returning `no-key` when `publicKey === null`, then enforces a valid Ed25519 signature on every link.
