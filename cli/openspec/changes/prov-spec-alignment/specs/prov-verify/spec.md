## MODIFIED Requirements

### Requirement: File-based verification command

The system SHALL register `inflexa prov verify-file <path>` that verifies a provenance file against its sidecar without requiring a local database or analysis row. It SHALL locate the sidecar at `<path>.sig.json`, read the provenance file and the sidecar JSON, recompute the payload digest (the SHA-256 of the UTF-8 text of the file), compare it with the sidecar's `payloadDigest`, and verify the signature over that digest using the public key from the sidecar. It SHALL NOT compute a chain hash: the sidecar carries none. The public key travels in the sidecar, so a valid result proves that the text of the file did not change after it was signed, not who signed it.

#### Scenario: Valid signed provenance file

- **WHEN** `inflexa prov verify-file provenance.json` runs and `provenance.json.sig.json` exists with a valid signature
- **THEN** it prints a success message indicating the provenance file is intact and the signature is valid

#### Scenario: Tampered provenance file

- **WHEN** `inflexa prov verify-file provenance.json` runs and the file contents do not match the sidecar's `payloadDigest`
- **THEN** it prints a failure message indicating the file has been tampered with
- **AND** the exit code is non-zero

#### Scenario: Missing sidecar

- **WHEN** `inflexa prov verify-file provenance.json` runs and `provenance.json.sig.json` does not exist
- **THEN** it prints a message indicating no sidecar was found and the file cannot be verified
- **AND** the exit code is zero

#### Scenario: Missing provenance file

- **WHEN** `inflexa prov verify-file nonexistent.json` runs and the file does not exist
- **THEN** it prints an error that the file was not found
- **AND** the exit code is non-zero

### Requirement: Verification result type

The verification result SHALL be the kernel's discriminated union `VerifyResult`
(`@inflexa-ai/prov-kernel`, re-exported from `src/types/prov.ts` — the cli defines no
copy) with the following variants:
- `{ status: "valid" }` — the chain hash (DB path) or payload digest (file path) recomputes correctly AND the Ed25519 signature verifies.
- `{ status: "unsigned" }` — no chain hash / signature is stored (a legacy row recorded before integrity was enabled; current flushes never persist unsigned, so new writes cannot produce this state).
- `{ status: "tampered"; detail: string }` — the recomputed chain hash or payload digest does not match the stored value, or the signature does not verify, or (file path) the provenance file cannot be read; `detail` names which.
- `{ status: "no-key" }` — a signature is stored but the public key is missing, so it cannot be verified.
- `{ status: "empty" }` — no provenance has been recorded for the analysis.
- `{ status: "invalid-attestation"; detail: string }` — (file path) the `.sig.json` attestation cannot be read, is malformed, or fails schema validation. A missing attestation gives no `VerifyResult`: `verifyExportFile` returns `null`.
- `{ status: "invalid-key" }` — (file path) the public key embedded in the attestation cannot be imported as an Ed25519 key.
- `{ status: "verify-error"; detail: string }` — a crypto operation (chain-hash/digest computation or signature verification) failed internally; `detail` carries the cause.

#### Scenario: Each verification outcome maps to exactly one variant

- **WHEN** verification is performed
- **THEN** the result is exactly one of the eight `VerifyResult` variants
