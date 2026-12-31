# Spec Delta: prov-verify

## MODIFIED Requirements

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

- **WHEN** a ZIP bundle has overlapping entry byte ranges, bytes that no part of the archive claims, an archive comment, entry names that are equal in lower case, an entry below the name of a file, a name with a character or a form that not each tool keeps, a flag that is not for deflate, a data descriptor, or UTF-8 (for example encryption), a stored entry with content and a data descriptor, a data descriptor with no signature, an entry that is a symbolic link or another special file, extra fields other than times, owners, the mark of a `jar` file, and one Zip64 field, a host other than DOS, Unix, NTFS, VFAT, and macOS, the name of a file that the verification asks for in another case, or exceeds archive bounds, or an entry that the verification reads has excessive compressed bytes, bad CRC-32, corrupt deflate data, bytes after its deflate stream, or data expanding past `limit` (a ZIP bomb)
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

The stored-chain verification result (`prov verify`) SHALL be the kernel's discriminated union `VerifyResult` (`@inflexa-ai/prov-kernel`, re-exported from `src/types/prov.ts` — the cli defines no copy) with its variants (`valid`, `unsigned`, `tampered`, `no-key`, `empty`, `invalid-attestation`, `invalid-key`, `verify-error`). The file and bundle verification result (`prov verify-file` and TUI export verification) SHALL use the kernel's `BundleVerdict` and `bundleSummaryOf` (`confirmed`, `cannot confirm`, `failed`).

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
