# Tasks

## 1. Bounded Bundle & Legacy Readers (`cli/src/modules/prov/verify_file.ts`)

- [x] 1.1 Implement bounded directory `BundleFiles` reader (POSIX relative path check, per-segment symlink refusal, `READ_NO_FOLLOW_FLAGS`, regular-file `fstat`, chunked `limit + 1` cap) and verify with unit tests covering valid reads, absent files, symlinks, path traversal, directories/FIFOs at file slots, and oversized files (`cli/src/modules/prov/test/verify_file.test.ts`).
- [x] 1.2 Implement zero-dependency ZIP `BundleFiles` reader (EOCD, Zip64, Central Directory bounds, non-overlapping entry check, per-entry and total compressed-byte bounds, duplicate/encrypted/non-ASCII/traversal refusal, stored + deflate, data descriptors bit 3, local-vs-CD check, streaming `limit + 1` inflate cap, CRC-32 check, handle cleanup in `finally`) and verify with unit tests covering valid ZIPs, data-descriptor ZIPs, Zip64, overlapping entries, excessive compressed bytes, ZIP bombs, duplicate names, bad CRC-32, corrupt deflate, and archive limits (`cli/src/modules/prov/test/verify_file.test.ts`).
- [x] 1.3 Implement trust file loading (64 KiB cap, `parseTrustFile`, `--trust <path>` override + shipped trust file hook returning the trust source label) and receipt reading (plain note, bundle dir, bundle ZIP, 64 KiB + 1 per-receipt cap, 1,000-receipt cap), and verify with unit tests (`cli/src/modules/prov/test/verify_file.test.ts`).
- [x] 1.4 Implement unified `verifyExportFile` routing bundle directories and ZIPs to `verifyBundle` and legacy `<path>` + `<path>.sig.json` to `verifyLegacyCopy` (64 KiB attestation cap, 256 MiB document cap, fatal UTF-8 decode with `ignoreBOM: true`), and verify with tests against the kernel's `log-service-bundle.json` fixture, `vectors/bundle.json` cases, BOM-prepended legacy docs, damaged/oversized `.sig.json`, and valid legacy exports (`cli/src/modules/prov/test/verify_file.test.ts`).

## 2. CLI Command, Exit Codes, and TUI Caller

- [x] 2.1 Update `runVerifyFile` in `cli/src/modules/prov/verify.ts` to accept `--receipt` and `--trust`, print `formatBundleVerdict(verdict)` verbatim plus the `Trust:` line for bundles (`Trust: file "<path>"` or `Trust: of this release.`), and set exit codes (`0` confirmed, `2` bundle cannot confirm / no release trust file / valid legacy / missing sidecar, `1` failed / damaged or oversized legacy `.sig.json` / error); verify with unit tests in `cli/src/modules/prov/test/verify.test.ts`.
- [x] 2.2 Register `--receipt <path>` (repeatable) and `--trust <path>` on `prov verify-file` in `cli/src/cli/index.ts` keeping `auto` policy with `safeFlags: []`, verify `cli/src/cli/test/agent_policy_tree.test.ts` passes.
- [x] 2.3 Update `"Verify provenance (export)"` in `cli/src/tui/commands.tsx` and existing `verifyExportFile` assertions in `cli/src/server/routes/test/provenance.test.ts` and `cli/src/server/routes/test/analyses.test.ts`; verify `cli/src/client/test/import_boundary.test.ts`, changed tests, `bun run typecheck`, and `bun run lint` pass.

## 3. Integration & Proof

- [x] 3.1 Run the changed test files, `bun run typecheck`, and `bun run lint` through `bell-labs permit`, update `file:line` references in the responsibility map of `design.md`, and confirm each rule of Part 1 (M1-M8, M11-M13) has a passing test.
