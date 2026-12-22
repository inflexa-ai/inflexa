## MODIFIED Requirements

### Requirement: CLI verify command

The system SHALL register `inflexa prov verify <analysis>` as a client of the local server. It SHALL resolve the analysis by id-or-name through the resolve route of the server, and a name that more analyses share SHALL fail with each candidate rather than pick one. The server SHALL flush the in-memory appends of the recorder first, then recompute the chain hash from the stored PROV-JSON, verify the stored signature against the public key, and return the verification result (`GET {A}/provenance/verify`). The command SHALL print the result, and SHALL exit non-zero for `tampered` and `verify-error`.

#### Scenario: Valid signed provenance

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis with a valid signature
- **THEN** it prints a success message indicating the provenance chain is intact and the signature is valid

#### Scenario: Tampered provenance

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis whose `provenance` column was modified after signing
- **THEN** it prints a failure message indicating the provenance has been tampered with
- **AND** the exit code is non-zero

#### Scenario: Unsigned provenance

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis with `NULL` chain hash and signature
- **THEN** it prints a message indicating the provenance is unsigned (recorded before integrity was enabled or without a keypair)

#### Scenario: Missing public key

- **WHEN** `inflexa prov verify my-analysis` runs with a stored signature but the `prov_key.json` file is absent
- **THEN** it prints a message indicating the signature exists but cannot be verified without the key

#### Scenario: Damaged or unreadable key file

- **WHEN** `inflexa prov verify my-analysis` runs and `prov_key.json` exists but is damaged or cannot be read
- **THEN** it prints that the verification could not complete, with the path of the key file and the remedy
- **AND** the exit code is non-zero, whatever provenance the analysis holds, because a damaged key also stops the record

#### Scenario: A verification after a repair saves the held history

- **GIVEN** a server that holds provenance in memory because the key file was damaged
- **WHEN** the person repairs the file and runs `inflexa prov verify my-analysis`
- **THEN** the server signs and stores the held provenance, and the verdict is about it

#### Scenario: No provenance recorded

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis with `NULL` provenance
- **THEN** it prints a message indicating no provenance has been recorded yet

#### Scenario: Unknown analysis

- **WHEN** `inflexa prov verify nonexistent` runs
- **THEN** it prints an error that no analysis matches the reference

#### Scenario: An ambiguous name names each candidate

- **WHEN** `inflexa prov verify shared-name` runs and two analyses have that name
- **THEN** it exits non-zero and lists each candidate with its id, so the user can run it again with an exact id

### Requirement: Export includes a self-describing verification attestation

The system SHALL extend `inflexa prov export` to write an attestation file `provenance.<format>.sig.json` alongside the provenance document when a signature is available (the on-disk `.sig.json` suffix is a continuity-load-bearing convention and does NOT rename). The attestation SHALL be the kernel's schema (`attestationSchema` / `buildAttestation` from `@inflexa-ai/prov-kernel`; the cli supplies the signer from its keypair file) — a self-describing envelope containing all the metadata a third party needs to verify independently:
```json
{
  "payloadType": "application/json; profile=prov-json",
  "payloadDigestAlgorithm": "SHA-256",
  "payloadDigest": "<hex-encoded SHA-256 content digest>",
  "payloadDigestMethod": "verbatim",
  "signatureAlgorithm": "Ed25519",
  "signature": "<hex-encoded Ed25519 signature over the digest>",
  "publicKey": { "kty": "OKP", "crv": "Ed25519", ... }
}
```
`payloadDigestMethod: "verbatim"` declares the digest was computed over the exact stored bytes (not a canonicalized form). This aligns with DSSE's approach of treating the payload as an opaque blob to avoid canonicalization. The JSON wire fields are unchanged by the attestation naming. The kernel schema additionally allows an OPTIONAL `kid` signer id; the cli does not set it, and attestations without it validate unchanged.

#### Scenario: Export with signature writes sidecar

- **WHEN** `inflexa prov export my-analysis --format json` runs and the analysis has a stored signature and the public key is available
- **THEN** it writes `provenance.json` and `provenance.json.sig.json` to the output directory
- **AND** the attestation contains `payloadType`, `payloadDigestAlgorithm`, `payloadDigest`, `payloadDigestMethod`, `signatureAlgorithm`, `signature`, and `publicKey`

#### Scenario: Export hard-fails when signing is impossible — never exported unsigned

- **WHEN** `inflexa prov export my-analysis --format json` runs but signing cannot complete (the keypair file is corrupt, or a crypto operation fails, so `buildAttestation` returns `err(ProvSigningError)`)
- **THEN** the command prints `Signing failed (<type>) — provenance is never exported unsigned.` and exits non-zero via `fail()`
- **AND** for a damaged or unreadable key file the message also names the path of the file and the remedy
- **AND** it does not silently succeed by writing only `provenance.json`: a JSON export always signs (the key is generated on first use), so an unsignable export is a hard failure, not a graceful "provenance only" path

#### Scenario: Third-party verification with sidecar

- **WHEN** a third party has `provenance.json` and `provenance.json.sig.json`
- **THEN** they read `payloadDigestAlgorithm` and `signatureAlgorithm` from the attestation
- **AND** they compute `SHA-256(file_contents)` over the provenance file bytes
- **AND** they compare the result to `payloadDigest`
- **AND** they verify the `signature` against the `payloadDigest` bytes using the `publicKey` with `Ed25519`

### Requirement: Verification result type

The verification result SHALL be the kernel's discriminated union `VerifyResult`
(`@inflexa-ai/prov-kernel`, re-exported from `src/types/prov.ts` — the cli defines no
copy) with the following variants:
- `{ status: "valid" }` — the chain hash (DB path) or payload digest (file path) recomputes correctly AND the Ed25519 signature verifies.
- `{ status: "unsigned" }` — no chain hash / signature is stored (a legacy row recorded before integrity was enabled; current flushes never persist unsigned, so new writes cannot produce this state).
- `{ status: "tampered"; detail: string }` — the recomputed chain hash or payload digest does not match the stored value, or the signature does not verify; `detail` names which.
- `{ status: "no-key" }` — a signature is stored but the public key is missing, so it cannot be verified.
- `{ status: "empty" }` — no provenance has been recorded for the analysis.
- `{ status: "invalid-attestation"; detail: string }` — (file path) the `.sig.json` attestation is missing, malformed, or fails schema validation.
- `{ status: "invalid-key" }` — (file path) the public key embedded in the attestation cannot be imported as an Ed25519 key.
- `{ status: "verify-error"; detail: string }` — a crypto operation (chain-hash/digest computation or signature verification) failed internally, or the key file of this machine exists but is damaged or cannot be read; `detail` carries the cause. A damaged key file gives this variant before each other verdict of the stored chain.

#### Scenario: Each verification outcome maps to exactly one variant

- **WHEN** verification is performed
- **THEN** the result is exactly one of the eight `VerifyResult` variants
