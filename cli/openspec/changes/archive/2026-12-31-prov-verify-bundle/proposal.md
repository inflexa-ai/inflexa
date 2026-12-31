# Proposal

## Why

`inflexa prov verify-file <path>` currently reads only legacy `<path>.sig.json` attestations, whose public key travels inside the attestation itself and reports `"verified"` even though no transparency log binds the key. Auditors and users need `prov verify-file` to verify RFC 6962 proof bundles offline through `@inflexa-ai/prov-kernel`'s `verifyBundle` (with `--receipt` continuity checks and an explicit trust file) while keeping a bounded, honest reader for released `.sig.json` exports that never overstates what was checked.

## What Changes

- **Bundle verification in `prov verify-file <path>`**: Accept a plain-files bundle directory or a ZIP bundle archive, read files on demand within strict size/count/path/symlink/overlap/compressed-byte bounds, load the trust file (`--trust <path>` or the shipped trust file when present), read repeatable `--receipt <path>` files (plain checkpoint notes or bundles), and run `@inflexa-ai/prov-kernel`'s `verifyBundle`.
- **Verdict output, trust source, and exit codes**: Render verdicts exclusively with `formatBundleVerdict(verdict)` from `@inflexa-ai/prov-kernel`, and print which trust file was used (`Trust: file "<path>"` for `--trust`, or `Trust: of this release.`) so a bundle verified against an arbitrary `--trust` file cannot look identical to a release-trusted `"Confirmed."`. Exit `0` only on `confirmed`, `2` on `cannot confirm` (`not checked` or `declared reset`), and `1` on `failed` (`conflict` or `fork`), damaged/oversized legacy `.sig.json`, or CLI/archive/I/O errors.
- **BREAKING — Legacy `.sig.json` exit codes and output**: Route `<path>` + `<path>.sig.json` through `verifyLegacyCopy` with strict size bounds (64 KiB attestation, 256 MiB document) and `ignoreBOM: true` UTF-8 decoding, reporting `"Cannot confirm. Integrity only, legacy format, key not bound."`. In v0.29.8, a valid `.sig.json` and a missing `.sig.json` each exited `0`; now each exits `2` (`cannot confirm`) so a self-signed `.sig.json` cannot spoof exit `0`. Because `prov export` still writes only `.sig.json` until the CLI log lands (`inflexa-1108-cli-log`), every new `prov export` verified with `prov verify-file` also exits `2` until bundle export ships. A damaged or oversized `.sig.json` keeps exit `1`, as in v0.29.8.
- **TUI export verification**: Update the `"Verify provenance (export)"` palette action (`src/tui/commands.tsx`) to consume the same `BundleVerdict`-based export verifier and display `formatBundleVerdict` instead of the legacy chain-hash `"verified"` string.
- **Stack Part 2 (follow-up branch `feat/1109-prov-key`)**: RFC 9278 JWK thumbprint key IDs in `signing.ts` and `prov key show [--json]`, tracked in the lane responsibility map in `design.md` and specified in its own stacked change.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `prov-verify`: Replace legacy-only `prov verify-file` and `verifyExportFile` requirements with offline proof bundle verification (`verifyBundle`, directory and ZIP containers, `--receipt`, `--trust`, trust-source printing, bounds, exit codes) plus bounded legacy `.sig.json` verification (`verifyLegacyCopy`) and aligned TUI export verification.

## Impact

- `cli/src/lib/fs.ts`: Added `READ_NONBLOCK_FLAGS` beside `READ_NO_FOLLOW_FLAGS` for top-level user-supplied file opens without blocking on FIFOs.
- `cli/src/index.ts` and `cli/src/cli/index.ts`: Resolve the invoked command against the registered Commander option grammar (`isOfflineCommand`) and skip all startup network hooks (`initOtel` and `pendingUpdate`) when invoking offline `prov verify-file`.
- `cli/src/modules/prov/verify_file.ts`: Bounded directory/ZIP `BundleFiles` readers, receipt reader, trust file loader, and unified bundle + legacy verification entry point (client-safe for `src/tui/commands.tsx` under `oxlint.config.ts`).
- `cli/src/modules/prov/verify.ts`: Updated `runVerifyFile` CLI action (options, verdict + trust-source printing, exit codes).
- `cli/src/cli/index.ts`: New options on `inflexa prov verify-file` (`--receipt`, `--trust`) keeping `auto` policy with `safeFlags: []` (an agent must not approve a forgery with `--trust`; `cli/src/cli/test/agent_policy_tree.test.ts` passes unchanged).
- `cli/src/tui/commands.tsx`: Extracted and updated `verifyExportedProvenance` (`"Verify provenance (export)"` handler) to show the `BundleVerdict` in a `ResultsDialog`.
- `cli/src/modules/prov/test/verify_file.test.ts`, `cli/src/modules/prov/test/zip_fixture.ts`, `cli/src/test_support/legacy_export.ts`, `cli/src/test_support/bundle_dir.ts`, `cli/src/modules/prov/test/verify.test.ts`, `cli/src/tui/test/commands.test.ts`, `cli/src/tui/test/verify_export_dialog.render.test.tsx`, `cli/src/server/routes/test/provenance.test.ts`, `cli/src/server/routes/test/analyses.test.ts`: Updated and expanded tests using kernel bundle vectors and ZIP/directory/legacy/TUI/adversarial fixtures.
- Dependencies: None added (ZIP reading uses built-in `node:fs/promises` + `node:zlib`; verification uses existing `@inflexa-ai/prov-kernel`).
- Untouched by design: `cli/src/db/`, `harness/`, and `prov-kernel/`.
