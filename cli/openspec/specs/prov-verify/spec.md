# prov-verify Specification

## Purpose
The verification surface for provenance integrity: the check of the stored chain (`prov verify`, the kernel's `verifyProvenance` and `VerifyResult`), the offline check of a proof bundle (a folder or a ZIP archive) and of a released export (`prov verify-file`, the kernel's `BundleVerdict`), the TUI palette entries, and the self-describing DSSE-style export sidecar. `src/modules/prov/verify.ts` holds the storage reads and the standalone actions of `prov` (`verify-file`, `audit-phi`, `key show`), `src/client/commands/prov.ts` the action of `prov verify`, `src/modules/prov/verify_file.ts` the readers of bundles and released exports, and `src/modules/prov/export.ts` the write of the sidecar.

## Requirements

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

### Requirement: File-based verification command

The system SHALL register `inflexa prov verify-file <path>` as a standalone offline verifier that requires no local database, local server, or network access. It SHALL accept a proof bundle directory, a proof bundle ZIP archive, or a released legacy provenance file paired with `<path>.sig.json`. For a proof bundle, it SHALL accept repeatable `--receipt <path>` (plain checkpoint note file, bundle directory, or bundle ZIP) and `--trust <path>` (explicit trust file overriding the shipped trust file; no config path, no env path, and no placeholder key), enforce strict size, compressed-byte, non-overlap, entry-count, path, symlink, and streaming-decompression bounds on every untrusted input, run the kernel's `verifyBundle`, print `formatBundleVerdict(verdict)` verbatim, and print before it a `Trust:` line giving the `--trust` path in quotes (`Trust: file "<path>"`) or `Trust: of this release.`. When no `--trust` is passed and the release ships no trust file, it SHALL print `Cannot confirm.` explaining that this release has no trust file and exit `2`. For a legacy provenance file with `<path>.sig.json`, it SHALL read the attestation (bounded to 64 KiB) and the document (bounded to 256 MiB, decoded as strict UTF-8 with `ignoreBOM: true`), run the kernel's `verifyLegacyCopy`, and print `formatBundleVerdict(verdict)` verbatim, reporting `"integrity only, legacy format, key not bound"` when the document and attestation agree. The command SHALL exit `0` only when `bundleSummaryOf(verdict)` is `confirmed`, exit `2` for a bundle `cannot confirm`, no release trust file, a valid legacy `.sig.json`, or a plain file with no attestation, and exit `1` for `failed` (`conflict` or `fork`, including a tampered legacy export), a damaged or oversized legacy `.sig.json` (or unreadable/oversized legacy document), or a CLI, trust-file, receipt-path, archive, or I/O error.

#### Scenario: Confirmed proof bundle directory with receipt

- **WHEN** `inflexa prov verify-file <bundle-dir> --trust <trust.json> --receipt <receipt.txt>` runs on a valid proof bundle whose consistency proof connects the receipt
- **THEN** it prints a `Trust:` line naming `<trust.json>`, and then `formatBundleVerdict(verdict)` starting with `Confirmed.`
- **AND** the exit code is `0`

#### Scenario: Confirmed proof bundle ZIP archive without receipt

- **WHEN** `inflexa prov verify-file <bundle.zip> --trust <trust.json>` runs on a valid ZIP proof bundle (with stored or deflate entries, optional data descriptors, and optional Zip64)
- **THEN** it prints a `Trust:` line naming `<trust.json>` (or `of this release.` when the shipped trust file is used), and then `formatBundleVerdict(verdict)` starting with `Confirmed. No receipt was compared.`
- **AND** the exit code is `0`

#### Scenario: Proof bundle with cannot confirm verdict

- **WHEN** `inflexa prov verify-file <bundle> --trust <trust.json>` runs on a bundle with absent evidence (such as a missing head claim or missing consistency proof for a supplied `--receipt`) or a declared reset
- **THEN** it prints the `Trust:` line, and then `formatBundleVerdict(verdict)` starting with `Cannot confirm.` with the exact reason codes
- **AND** the exit code is `2`

#### Scenario: Proof bundle with conflict or fork

- **WHEN** `inflexa prov verify-file <bundle> --trust <trust.json>` runs on a bundle whose document differs, signature fails, chain is broken, or receipts show a fork
- **THEN** it prints the `Trust:` line, and then `formatBundleVerdict(verdict)` starting with `Failed.` with the exact reason codes
- **AND** the exit code is `1`

#### Scenario: Valid signed provenance file

- **WHEN** `inflexa prov verify-file provenance.json` runs and `provenance.json.sig.json` exists with a matching digest and valid signature
- **THEN** it prints `formatBundleVerdict(verdict)` starting with `Cannot confirm. Integrity only, legacy format, key not bound.`
- **AND** the exit code is `2`

#### Scenario: Tampered provenance file

- **WHEN** `inflexa prov verify-file provenance.json` runs and the file contents do not match `provenance.json.sig.json` (including a prepended UTF-8 BOM)
- **THEN** it prints `formatBundleVerdict(verdict)` starting with `Failed.` with reason `LEGACY_DIFFERS`
- **AND** the exit code is `1`

#### Scenario: Damaged or oversized legacy `.sig.json`

- **WHEN** `inflexa prov verify-file provenance.json` runs and `provenance.json.sig.json` is malformed JSON, fails schema validation, has an invalid or small-order key, or exceeds 64 KiB
- **THEN** it prints `formatBundleVerdict(verdict)` with `FILE_UNREADABLE` or `LIMIT` on `bytes`
- **AND** the exit code is `1`

#### Scenario: Missing sidecar

- **WHEN** `inflexa prov verify-file provenance.json` runs and `provenance.json.sig.json` does not exist
- **THEN** it prints a message stating no proof bundle or `.sig.json` attestation was found
- **AND** the exit code is `2`

#### Scenario: Missing provenance file

- **WHEN** `inflexa prov verify-file nonexistent.json` runs and the file does not exist
- **THEN** it prints an error that the file was not found to stderr
- **AND** the exit code is `1`

#### Scenario: Missing receipt or invalid trust file

- **WHEN** `inflexa prov verify-file` is given a missing `--receipt <path>`, receipt ZIP files that together exceed 1 GiB, or an unreadable or malformed `--trust <path>`
- **THEN** it prints an error naming the path and cause to stderr
- **AND** the exit code is `1`

#### Scenario: Proof bundle without `--trust` when release ships no trust file

- **WHEN** `inflexa prov verify-file <bundle>` runs without `--trust` and the release ships no trust file
- **THEN** it prints a `Cannot confirm.` message explaining that this release has no trust file yet
- **AND** the exit code is `2`

#### Scenario: Hostile directory bundle with symlink or oversized file

- **WHEN** a directory bundle contains a symbolic link along a requested file path, or a file exceeding the kernel's size limit
- **THEN** a symbolic link is refused with a clear error and exit code `1`, and an oversized file stops reading at `limit + 1` bytes and yields `LIMIT` (or `FORMAT_UNSUPPORTED` when `manifest.json` exceeds its limit), exiting `2`

#### Scenario: Hostile or corrupt ZIP bundle

- **WHEN** a ZIP bundle has overlapping entry byte ranges, bytes that no part of the archive claims, an archive comment, entry names that are equal in lower case, an entry below the name of a file, a name with a character or a form that not each tool keeps, a flag that is not for deflate, a data descriptor, or UTF-8 (for example encryption), a stored entry with content and a data descriptor, a data descriptor with no signature, an entry that is a symbolic link or another special file, an entry of a Unix or macOS host whose Unix type is only in the low half of the attributes (also a type that matches the name), extra fields other than times, owners, the mark of a `jar` file, and one Zip64 field, a host other than DOS, Unix, NTFS, VFAT, and macOS, the name of a file that the verification asks for in another case, or exceeds archive bounds, or an entry that the verification reads has excessive compressed bytes, bad CRC-32, corrupt deflate data, bytes after its deflate stream, or data expanding past `limit` (a ZIP bomb)
- **THEN** a corrupt, overlapping, or out-of-bounds archive fails with a clear error and exit code `1`, and an entry expanding past `limit` aborts inflation at `limit + 1` bytes and yields `LIMIT` (or `FORMAT_UNSUPPORTED` when `manifest.json` exceeds its limit), exiting `2`

#### Scenario: A bundle that a usual ZIP tool packs again

- **WHEN** a person packs the folder of a confirmed bundle with a usual ZIP tool and the method deflate, and the bundle has an empty file (`consistency/<m>-<n>.txt` with equal sizes), which such a tool can write as a stored entry with a signed data descriptor
- **THEN** the verdict and the exit code are those of the folder

#### Scenario: Other content in a file that the verification does not read

- **WHEN** a bundle directory or a bundle ZIP has other content in a file that the kernel does not read, for example `policy.txt`, or has a file at the name of an optional folder, for example `log`
- **THEN** the verdict and the exit code are those of the bundle without that content, because a reader ignores such a file

#### Scenario: A ZIP entry that the verification does not read hides another entry

- **WHEN** the verdict of a bundle ZIP is `confirmed`, and an entry that the kernel did not read has bytes after its deflate stream, more or less data than its declared size, or a CRC-32 that does not agree
- **THEN** the command prints no verdict, fails with a clear error, and exits `1`, because another tool can extract a hidden entry over a file that the verdict confirms

#### Scenario: A legacy export with the name of a ZIP archive

- **WHEN** `inflexa prov verify-file report.zip` runs on a released legacy export with the name `report.zip` and its `report.zip.sig.json`
- **THEN** it verifies the file as a legacy export, because the first bytes of a file show a ZIP archive, and its name does not

#### Scenario: ZIP archive takes precedence over a sidecar

- **WHEN** a ZIP proof bundle at `<path>` also has a `<path>.sig.json` file beside it
- **THEN** `inflexa prov verify-file <path>` verifies `<path>` as a ZIP proof bundle rather than falling back to the legacy sidecar

### Requirement: Verification result type

The stored-chain verification result (`prov verify`) SHALL be the kernel's discriminated union `VerifyResult` (`@inflexa-ai/prov-kernel`, re-exported from `src/types/prov.ts` — the cli defines no copy) with these variants:

- `valid`: the chain hash recomputes, and the signature verifies.
- `unsigned`: no chain hash or no signature is stored. The recorder never stores an unsigned document, thus only an old row gives it.
- `tampered`: the chain hash does not agree with the stored one, or the signature does not verify. `detail` names which.
- `no-key`: a signature is stored, but no key file exists.
- `empty`: no provenance is recorded for the analysis.
- `verify-error`: a crypto operation failed, or the key file is damaged or cannot be read. `detail` gives the cause. A damaged key file gives this variant before each other one.
- `invalid-attestation` and `invalid-key`: the kernel gives them only for an attestation, thus never for the stored chain.

The file and bundle verification result (`prov verify-file` and TUI export verification) SHALL use the kernel's `BundleVerdict` and `bundleSummaryOf` (`confirmed`, `cannot confirm`, `failed`).

#### Scenario: Each verification outcome maps to exactly one variant

- **WHEN** stored-chain verification is performed
- **THEN** the result is exactly one of the `VerifyResult` variants

#### Scenario: File and bundle verification produces a BundleVerdict

- **WHEN** `prov verify-file` verifies a proof bundle or a legacy `.sig.json` export
- **THEN** the verdict is a kernel `BundleVerdict` formatted with `formatBundleVerdict`

### Requirement: Verification logic is pure and testable

The verification logic SHALL be the kernel's pure functions (`verifyProvenance` for the stored chain, and `verifyBundle` / `verifyLegacyCopy` for exported bundles and legacy `.sig.json` files). They SHALL NOT perform DB queries or file I/O — the cli's `verifyAnalysisIntegrity` and `verifyExportFile` wrap them with the storage reads (integrity columns, bundle directories/ZIPs, receipts, trust files, `.sig.json` files, the key file).

#### Scenario: Verification function is testable without DB

- **WHEN** the verify function is called with in-memory inputs (prov JSON, chain hash, signature, public key)
- **THEN** it returns a `VerifyResult` without touching the database or filesystem

### Requirement: TUI verify command

The system SHALL add a "Verify provenance (internal)" entry to the command palette (category "Analysis"), enabled when an analysis is open. It SHALL ask the local server for the verification result of the stored chain (`GET {A}/provenance/verify`) and display the result as a notice. A failed request SHALL display an error notice. The system SHALL also add a "Verify provenance (export)" entry. For it, the server SHALL name the path of the exported `provenance.json` of the analysis. Then the TUI process SHALL verify that export locally through the same bundle-and-legacy verifier as `inflexa prov verify-file`. When no attestation exists for the exported file, it SHALL display a warning notice stating no `.sig.json` attestation was found. Otherwise it SHALL display every line of `formatBundleVerdict(verdict)` in a dialog that scrolls and stays open until the user closes it, with the `Trust:` line first for a bundle. A verification that gives no verdict (no trust file in the release, or an archive or I/O error) SHALL display a notice.

#### Scenario: TUI verify shows result as notice

- **WHEN** the user selects "Verify provenance (internal)" from the command palette
- **THEN** a notice is displayed with the verification status that the server returned

#### Scenario: An export with no attestation is named

- **WHEN** the user selects "Verify provenance (export)" and the analysis has no exported `provenance.json`
- **THEN** a notice tells the user to export the provenance first

#### Scenario: An export with no sidecar warns the user

- **WHEN** the user selects "Verify provenance (export)" and `provenance.json` exists without `provenance.json.sig.json`
- **THEN** a warning notice states that no `.sig.json` attestation was found

#### Scenario: TUI export verify renders honest legacy verdict

- **WHEN** the user selects "Verify provenance (export)" on a legacy `provenance.json` with a valid `.sig.json` attestation
- **THEN** a dialog displays `formatBundleVerdict(verdict)` including `Integrity only, legacy format, key not bound.`

#### Scenario: TUI export verify keeps the trust source visible

- **WHEN** the user selects "Verify provenance (export)" and the verifier gives the verdict of a proof bundle
- **THEN** the first line of the dialog is the `Trust:` line, and the complete verdict follows it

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

### Requirement: The export runs in the local server after a recorder flush

`inflexa prov export` and the export entries of the TUI palette SHALL be clients of `POST {A}/provenance/export`. The server SHALL flush the in-memory appends of the provenance recorder into the signed chain before it serializes the document, thus each export holds each event that the server recorded. A flush that fails SHALL NOT stop the export: the export then holds the last stored chain. The command SHALL resolve `--output` against its own working folder and send the absolute path. Without `--output`, the server SHALL write into the output folder of the analysis. A signing failure SHALL refuse the export with its signing error named, and nothing SHALL be written. A PROV-N export of a document with a value that PROV-N cannot hold SHALL be refused, and nothing SHALL be written. Its message SHALL name the attribute that the serializer reports, and SHALL say that a PROV-JSON export holds each value. A delete that keeps the files SHALL refuse after that failed export (`analysis-service`). The server SHALL write the folder, the document, and the attestation off the event loop, so an output folder on a hung mount stops only the export request.

#### Scenario: An export includes the newest events

- **GIVEN** a server whose recorder holds a completed step that it did not flush yet
- **WHEN** `inflexa prov export my-analysis` runs
- **THEN** the written document holds that step

#### Scenario: A relative output path is the folder of the command

- **WHEN** `inflexa prov export my-analysis --output out/prov.json` runs in the folder `/work`
- **THEN** the server writes `/work/out/prov.json`, not a path under the folder of the server process

#### Scenario: PROV-N cannot hold a value of the document

- **GIVEN** a stored document whose plan summary ends inside a surrogate pair
- **WHEN** the export asks for PROV-N, with or without de-identification
- **THEN** the server refuses it with a message that names the attribute and PROV-JSON, writes no file, and a PROV-JSON export of the same document succeeds

#### Scenario: An export that PROV-N cannot hold refuses a delete that keeps the files

- **GIVEN** the same stored document
- **WHEN** the user deletes the analysis, keeps its files, and asks for a PROV-N export
- **THEN** the server refuses with 409 `conflict`, and the row and the workspace folder stay
- **AND** the same delete with a PROV-JSON export completes
