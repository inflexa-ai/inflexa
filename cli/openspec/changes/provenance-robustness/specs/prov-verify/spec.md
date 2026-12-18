# Spec Delta

## MODIFIED Requirements

### Requirement: CLI verify command

The system SHALL register `inflexa prov verify <analysis>` as a client of the local
server. It SHALL resolve the analysis by id-or-name through the resolve route of
the server, and a name that more analyses share SHALL fail with each candidate
rather than pick one. Before verifying, `GET {A}/provenance/verify` SHALL drain
any pending events in the provenance recorder so newly spooled events are sealed
first. The server SHALL verify the full genesis-to-tip `provenance_chain` against
the local public key and external head anchor (`prov_chain_heads.json`) AND
stored chunk parseability (`mergeProvChunks` -> `tampered` even when the local
key is missing or corrupt), fail explicitly with `verify-error` if unsealed rows
remain in `provenance_pending_events` for the analysis after drain (even when
the local key is missing; `tampered` still takes precedence), and then check
`provenance_drops` (`incomplete` when crypto/structure passes and
`droppedCount > 0`, even when the local key is missing; `tampered` takes
precedence over `incomplete`) before returning `no-key` or `valid`. The command
SHALL print the result and SHALL exit non-zero for `tampered`, `incomplete`,
`untrusted-key`, and `verify-error`.

#### Scenario: Valid signed provenance

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis with a valid multi-link chain and zero drops
- **THEN** it prints a success message indicating the provenance chain is intact and the signature is valid

#### Scenario: Pending events drain before GET verify reads the chain

- **GIVEN** events recently spooled to `provenance_pending_events` that have not yet been flushed by the background timer
- **WHEN** `GET {A}/provenance/verify` runs
- **THEN** the server flushes the recorder first and verifies the newly sealed chain

#### Scenario: Incomplete provenance exits non-zero

- **GIVEN** an analysis with a cryptographically valid chain and 1 row in `provenance_drops`
- **WHEN** `inflexa prov verify my-analysis` runs
- **THEN** it prints a failure message naming the dropped record count and exits non-zero

#### Scenario: Tampered provenance

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis whose chain link was modified, deleted, or rolled back
- **THEN** it prints a failure message indicating the provenance has been tampered with
- **AND** the exit code is non-zero

#### Scenario: Unsigned provenance

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis with an unsigned legacy `analyses.provenance` and empty `provenance_chain`
- **THEN** it prints a message indicating the provenance is unsigned

#### Scenario: Missing public key

- **WHEN** `inflexa prov verify my-analysis` runs with a stored signature but the `prov_key.json` file is absent
- **THEN** it prints a message indicating the signature exists but cannot be verified without the key

#### Scenario: No provenance recorded

- **WHEN** `inflexa prov verify my-analysis` runs against an analysis with no chain links and `NULL` legacy provenance
- **THEN** it prints a message indicating no provenance has been recorded yet

#### Scenario: Unknown analysis

- **WHEN** `inflexa prov verify nonexistent` runs
- **THEN** it prints an error that no analysis matches the reference

#### Scenario: An ambiguous name names each candidate

- **WHEN** `inflexa prov verify shared-name` runs and two analyses have that name
- **THEN** it exits non-zero and lists each candidate with its id, so the user can run it again with an exact id

### Requirement: File-based verification command

The system SHALL register `inflexa prov verify-file <path> [--key <file-or-fingerprint>] [--allow-untrusted]`
that verifies a provenance file against its sidecar without requiring a local
database or analysis row (`AgentPolicy`: `auto`, `safeFlags: []`; both `--key`
and `--allow-untrusted` are excluded from `safeFlags` so overriding the local
trust store escalates to `approval`).
It SHALL locate the sidecar at `<path>.sig.json`, read the provenance file bytes
and the sidecar JSON, recompute `payloadDigest = SHA-256(file_bytes)` (verbatim
bytes, not a chain hash), verify the Ed25519 signature over the digest bytes
using the sidecar's `publicKey`, and enforce origin key pinning:

- With `--key <file-or-fingerprint>`: accept ONLY that pinned key/fingerprint.
- Without `--key` and without `--allow-untrusted` (default, fail-closed): accept
  ONLY this machine's local public key (`env.provKeyPath`, when present) or a
  key pinned in `env.provTrustedKeysPath` (`prov_trusted_keys.json`). An unpinned
  signer returns `{ status: "untrusted-key", actualFingerprint, detail }` and
  exits non-zero, printing the signer's fingerprint and commands to pin or pass
  `--allow-untrusted`.
- With `--allow-untrusted`: skip origin trust pinning and verify cryptographic
  integrity only.

#### Scenario: Valid signed provenance file

- **WHEN** `inflexa prov verify-file provenance.json` runs and `provenance.json.sig.json` carries a valid signature from this machine's key or a pinned key in `prov_trusted_keys.json`
- **THEN** it prints a success message indicating the provenance file is intact and the signature is valid

#### Scenario: Swapped-pair attack from untrusted key is rejected by default

- **GIVEN** a forged `provenance.json` and `provenance.json.sig.json` validly signed by an unpinned attacker keypair
- **WHEN** bare `inflexa prov verify-file provenance.json` runs
- **THEN** it returns `untrusted-key`, prints the signer's `sha256:<64 hex>` fingerprint, and exits non-zero

#### Scenario: Explicit --key pins verification to one key

- **WHEN** `inflexa prov verify-file provenance.json --key sender-pub.json` runs
- **THEN** it exits 0 only when the sidecar's key matches `sender-pub.json`, and exits non-zero with `untrusted-key` otherwise

#### Scenario: Explicit --allow-untrusted opts into integrity-only check

- **WHEN** `inflexa prov verify-file provenance.json --allow-untrusted` runs on an unpinned valid pair
- **THEN** it verifies `payloadDigest` and Ed25519 signature and exits 0

#### Scenario: Tampered provenance file

- **WHEN** `inflexa prov verify-file provenance.json` runs and the file contents do not match the sidecar's `payloadDigest`
- **THEN** it prints a failure message indicating the file has been tampered with (even if the key is untrusted)
- **AND** the exit code is non-zero

#### Scenario: Missing sidecar

- **WHEN** `inflexa prov verify-file provenance.json` runs and `provenance.json.sig.json` does not exist
- **THEN** it prints a message indicating no sidecar was found and the file cannot be verified
- **AND** the exit code is non-zero

#### Scenario: Missing provenance file

- **WHEN** `inflexa prov verify-file nonexistent.json` runs and the file does not exist
- **THEN** it prints an error that the file was not found

### Requirement: Verification result type

The verification result SHALL be the kernel's discriminated union `VerifyResult`
(`@inflexa-ai/prov-kernel`, re-exported from `src/types/prov.ts` — the cli defines no
copy) with the ten variants:
- `{ status: "valid" }` — full chain (DB path) or payload digest + trusted origin (file path) verified with zero recorded drops.
- `{ status: "unsigned" }` — legacy unsigned provenance row with no chain links.
- `{ status: "tampered"; detail: string }` — chain/digest mismatch, signature failure, gap/fork, rollback against external head anchor, or corrupt stored JSON.
- `{ status: "untrusted-key"; actualFingerprint: string; detail: string }` — (file path) cryptographic integrity passed, but the signer's RFC 7638 fingerprint is not pinned.
- `{ status: "incomplete"; droppedCount: number; detail: string }` — (DB path) cryptographic chain passed, but `provenance_drops` recorded dropped event(s).
- `{ status: "no-key" }` — a signature is stored but the public key is missing.
- `{ status: "empty" }` — no provenance has been recorded for the analysis.
- `{ status: "invalid-attestation"; detail: string }` — (file path) `.sig.json` is missing, malformed, or fails schema validation.
- `{ status: "invalid-key" }` — (file path) the embedded public key cannot be imported as Ed25519.
- `{ status: "verify-error"; detail: string }` — an internal crypto, storage, or corrupt keyring error occurred.

#### Scenario: Each verification outcome maps to exactly one variant

- **WHEN** verification is performed
- **THEN** the result is exactly one of the ten `VerifyResult` variants, and every exhaustive switch (including `formatVerifyResult` and TUI `noticeKindFor`) handles all ten

### Requirement: Verification logic is pure and testable

The verification logic SHALL be the kernel's pure functions (`verifyProvenance`,
`verifyProvenanceChain`, `verifyPayload`, `verifyAttestation`) that take in-memory
inputs and return a `VerifyResult`. They SHALL NOT perform DB queries or file I/O —
the cli's `verifyAnalysisIntegrity` and `verifyExportFile` wrap them with storage
reads (`provenance_chain`, `provenance_drops`, `prov_chain_heads.json`, `.sig.json`,
`prov_key.json`, `prov_trusted_keys.json`). `verify_file.ts` SHALL remain client-safe
with zero imports from `src/db/`, `src/server/`, `src/lib/bus.ts`, or the harness.

#### Scenario: Verification function is testable without DB

- **WHEN** `verifyProvenanceChain` or `verifyAttestation` is called with in-memory inputs
- **THEN** it returns a `VerifyResult` without touching the database or filesystem

### Requirement: TUI verify command

The system SHALL keep "Verify provenance (internal)" and "Verify provenance (export)"
in the command palette (category "Analysis"), enabled when an analysis is open.
`noticeKindFor` in `src/tui/commands.tsx` SHALL map all ten `VerifyResult` variants
exhaustively, rendering `untrusted-key` and `incomplete` as `"error"` notices.

#### Scenario: TUI verify shows result as notice

- **WHEN** the user selects "Verify provenance (internal)" from the command palette
- **THEN** a notice is displayed with the verification status that the server returned

#### Scenario: An export with no attestation is named

- **WHEN** the user selects "Verify provenance (export)" and the analysis has no exported `provenance.json`
- **THEN** a notice tells the user to export the provenance first

#### Scenario: TUI verify maps untrusted-key and incomplete to error notices

- **WHEN** `Verify provenance (internal)` receives `incomplete` or `Verify provenance (export)` receives `untrusted-key`
- **THEN** the TUI displays an `"error"` notice naming the status detail

### Requirement: The export runs in the local server after a recorder flush

`inflexa prov export` and the export entries of the TUI palette SHALL be clients
of `POST {A}/provenance/export`. The server SHALL flush the pending provenance spool into `provenance_chain`
before materializing and serializing the document, thus each export holds every
event that the server recorded. Before minting an export or `.sig.json`
attestation for an analysis with a non-empty `provenance_chain`, the server
SHALL cryptographically verify the full chain via `verifyProvenanceChain` so an
altered or forged link can never be attested. If stored provenance is corrupt,
tampered, or unsealed, export SHALL fail explicitly naming the failure rather
than exporting partial, unverified, or reset data. The command SHALL resolve `--output` against its
own working folder and send the absolute path. Without `--output`, the server SHALL
write into the output folder of the analysis. A signing failure SHALL refuse the
export with its signing error named, and nothing SHALL be written. The server SHALL
write the folder, the document, and the attestation off the event loop.

#### Scenario: An export includes the newest events

- **GIVEN** a server whose recorder holds a spooled completed step
- **WHEN** `inflexa prov export my-analysis` runs
- **THEN** the written document holds that step

#### Scenario: A relative output path is the folder of the command

- **WHEN** `inflexa prov export my-analysis --output out/prov.json` runs in the folder `/work`
- **THEN** the server writes `/work/out/prov.json`, not a path under the folder of the server process
