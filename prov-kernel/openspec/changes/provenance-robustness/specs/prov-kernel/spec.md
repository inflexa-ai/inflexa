# Spec Delta

## MODIFIED Requirements

### Requirement: Integrity is a chain hash under an Ed25519 signature

The chain rule SHALL be `H_n = SHA-256(bytes(H_{n-1}) || bytes(json_n))`,
seeded with `SHA-256("")` when no previous hash exists. Signatures SHALL be
Ed25519 over the hex-decoded digest bytes, hex-encoded. The export attestation
SHALL be self-contained (payload digest, signature, and public JWK) and SHALL
validate under `attestationSchema`. The public JWK SHALL carry `kty` `OKP`,
`crv` `Ed25519`, and the base64url `x` key material, and members beyond the
three SHALL stay permitted, as JWK defines optional members. The attestation
was named the "sidecar" before version 0.4.0; the object's field names do not
carry the old name, thus existing artifacts verify unchanged. Provenance SHALL
never be written or exported unsigned — every signing failure surfaces as a
`ProvSigningError` on the err channel.

`publicKeyFingerprint(jwk)` SHALL compute the canonical RFC 7638 JWK Thumbprint
of an Ed25519 public JWK as `sha256:<64 lowercase hex>` over the UTF-8 bytes of
`{"crv":"Ed25519","kty":"OKP","x":"<x>"}` after validating `kty === "OKP"`,
`crv === "Ed25519"`, and `x` decoding to exactly 32 raw bytes.

`verifyAttestation(payload, attestation, opts?)` SHALL verify cryptographic
integrity (key import, `payloadDigest`, and Ed25519 signature) first so tampered
bytes or signatures always return `tampered`. When `opts?.trustedFingerprints`
is supplied, it SHALL then verify that `publicKeyFingerprint(attestation.publicKey)`
is a member of `opts.trustedFingerprints`, returning
`{ status: "untrusted-key", actualFingerprint, detail }` when it is not.

`VerifyResult` SHALL include `{ status: "untrusted-key"; actualFingerprint: string; detail: string }`
and `{ status: "incomplete"; droppedCount: number; detail: string }` alongside the
existing eight variants.

#### Scenario: A correct chain link verifies

- **GIVEN** a stored PROV-JSON, its previous chain hash, its chain hash, and
  a signature by the signer's key
- **WHEN** `verifyProvenance` recomputes the chain and checks the signature
- **THEN** the result is `valid`

#### Scenario: Tampering is detected

- **GIVEN** a payload modified after signing, or a wrong previous hash, or a
  signature over a different digest
- **WHEN** verification runs
- **THEN** the result is `tampered` with a human-readable detail

#### Scenario: An attestation round-trips

- **GIVEN** an attestation built by `buildAttestation` over a payload
- **WHEN** the attestation parses under `attestationSchema` and
  `verifyAttestation` runs against the same payload
- **THEN** the result is `valid`

#### Scenario: A JWK that is not an Ed25519 OKP key fails the schema

- **GIVEN** an attestation whose `publicKey` lacks `kty` `OKP`, `crv`
  `Ed25519`, or the base64url `x` key material
- **WHEN** the attestation parses under `attestationSchema`
- **THEN** the parse fails, and an attestation with the three members and
  further JWK members parses

#### Scenario: RFC 7638 fingerprint validates key material and ignores extra JWK members

- **GIVEN** an Ed25519 public JWK with extra optional members (such as `kid` or `use`)
- **WHEN** `publicKeyFingerprint` runs on that JWK and on the minimal `{ kty, crv, x }` JWK
- **THEN** both return the identical `sha256:<64 hex>` thumbprint
- **AND** a JWK whose `x` does not decode to 32 raw bytes returns an error

#### Scenario: Pinned attestation rejects an unpinned valid keypair

- **GIVEN** a validly signed `(payload, attestation)` pair created by key B
- **WHEN** `verifyAttestation` runs with `trustedFingerprints` containing only key A's fingerprint
- **THEN** the result is `{ status: "untrusted-key", actualFingerprint: <key B fingerprint>, detail }`

#### Scenario: Cryptographic tampering takes precedence over untrusted origin

- **GIVEN** a tampered payload paired with an attestation signed by untrusted key B
- **WHEN** `verifyAttestation` runs with `trustedFingerprints` containing only key A's fingerprint
- **THEN** the result is `{ status: "tampered", detail }` rather than `untrusted-key`

## ADDED Requirements

### Requirement: Incremental delta recording and lossless chunk merging

The kernel SHALL provide pure O(1) incremental event-delta primitives
(`ProvSeenState`, `seedProvSeenState`, `applyProvEventDelta`) and lossless chunk
merging (`mergeProvChunks`) so hosts can spool and sign O(|batch|) PROV-JSON
deltas without retaining or re-unifying the full analysis document on every
event or flush.

`ProvSeenState` SHALL track `hasSubject: boolean` alongside `runStartTimes`,
`reports`, and `reportVersions`. Whenever `hasSubject` is false,
`applyProvEventDelta` SHALL emit the analysis subject entity
`inflexa:analysis-<id>` on that delta chunk even when the first event is not
`analysis_created`. `mergeProvChunks` SHALL merge ordered PROV-JSON chunks under
`PROV_UNIFY_OPTIONS` and produce bytes identical to monolithic `applyProvEvent`
followed by `unified(PROV_UNIFY_OPTIONS).serialize("json")`; for a single chunk
it SHALL validate parseability and preserve its exact bytes.

#### Scenario: Chunked delta recording matches monolithic application byte-for-byte

- **GIVEN** a sequence covering analysis lifecycle, runs, superseded step and run outcomes, commands, file-tool calls, plan approval, script runs, duplicate report sessions, and duplicate report versions
- **WHEN** events are applied individually via `applyProvEventDelta` into per-event or per-batch chunks and merged via `mergeProvChunks`
- **THEN** the merged PROV-JSON string is byte-for-byte identical to applying all events onto one `ProvDocument` via `applyProvEvent` and serializing under `unified(PROV_UNIFY_OPTIONS)`

#### Scenario: First event that is not analysis_created still emits the subject entity

- **GIVEN** an empty `ProvSeenState` (`hasSubject: false`)
- **WHEN** `applyProvEventDelta` receives a `run_started` event before any `analysis_created` event
- **THEN** the emitted delta chunk includes the `inflexa:analysis-<id>` subject entity and sets `hasSubject: true`

#### Scenario: First-declaration and occurrence-time guards hold across chunk boundaries

- **GIVEN** a `run_started`, a `session_created(report)`, and a `report_version_recorded` recorded in chunk 1, followed by duplicate re-emissions in chunk 2
- **WHEN** `seedProvSeenState` seeds from chunk 1 and chunk 2 is produced via `applyProvEventDelta` and merged via `mergeProvChunks`
- **THEN** the earliest `prov:startTime` survives and report/version first-declaration edges are not duplicated

### Requirement: Full genesis-to-tip chain verification with optional external anchor

The kernel SHALL provide `verifyProvenanceChain(links, publicKey, opts?)` to
verify an ordered list of signed chain links (`seq`, `payloadKind`,
`payloadJson`, `prevChainHash`, `chainHash`, `signature`) from genesis to tip.
Verification SHALL enforce contiguous `seq` starting at `1`, `prevChainHash === null`
for a `'delta'` link at `seq = 1`, `link[k].prevChainHash === link[k - 1].chainHash`
for every `k > 1`, recomputed `computeChainHash(prevChainHash, payloadJson) === chainHash`,
and a valid Ed25519 signature on every link.

When `opts?.anchor` (`{ seq, chainHash }`) is provided, verification SHALL
additionally enforce `links.length >= anchor.seq` and
`links[anchor.seq - 1].chainHash === anchor.chainHash`, returning `tampered`
on any rollback or fork.

#### Scenario: Multi-link chain verifies end to end

- **GIVEN** a 3-link delta chain starting at `seq = 1` with `prevChainHash = null` and valid signatures on all 3 links
- **WHEN** `verifyProvenanceChain` runs with the matching public key
- **THEN** the result is `{ status: "valid" }`

#### Scenario: Tampered, deleted, or swapped middle link is detected

- **GIVEN** a 3-link chain where link 2's payload is altered, link 2 is omitted (`seq` jumps `1 -> 3`), or link 2's `prevChainHash` disagrees with link 1's `chainHash`
- **WHEN** `verifyProvenanceChain` runs
- **THEN** the result is `{ status: "tampered", detail }` naming the offending sequence number

#### Scenario: External monotonic anchor detects rollback and fork without false positives

- **GIVEN** an external anchor `{ seq: 2, chainHash: H_2 }`
- **WHEN** the chain has links `1..3` with `link[2].chainHash === H_2`
- **THEN** verification returns `{ status: "valid" }` (allowing DB to lead anchor after a crash between DB commit and anchor write)
- **AND** when the chain is rolled back to `seq = 1` or forked with `link[2].chainHash !== H_2`, verification returns `{ status: "tampered", detail }`
