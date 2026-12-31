# Proposal

## Why

The provenance log names each author key by its RFC 9278 id, but the CLI cannot show the id of its own key. A person or an auditor who holds a verdict with a key id cannot compare it with the key of a machine. The key reader also accepts a public key that no verifier of the log accepts (a second text of the same key), and it reads the complete file with no bound.

## What Changes

- **`inflexa prov key show [--json]`**: a standalone, read-only command. It prints the RFC 9278 id, the public key, and the path of the key file. It never makes or changes the file, and it never prints the private key.
- **Strict public key**: the public key of `prov_key.json` goes through the kernel's `publicKeySchema`. A key that the log cannot name is a damaged key, and it is refused and kept.
- **Bounded read**: a key file above 64 KiB, or a path that is not a regular file (for example a FIFO), is refused with no wait, and the refusal gives the reason.
- **Corrections from the review of `prov-verify-bundle`**: the specs of `cli-core`, `telemetry-export`, and `prov-verify` agree with the code again, the error text for a file type in a ZIP archive is true for each form, and `hasZipMagic` examines the type of the open file.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `prov-signing`: the strict public key, the bound of the read, and the `prov key show` command.
- `cli-core`: the registration of `prov key show`; `prov verify-file` refers to `prov-verify` for its behavior.
- `telemetry-export`: the exception of the offline `prov verify-file`.
- `prov-verify`: the meaning of each variant of the stored-chain result.

## Impact

- `cli/src/modules/prov/signing.ts`: schema, bounded read, public JWK loader.
- `cli/src/lib/fs.ts`: the bounded reader of `verify_file.ts` (`readRegularFileBounded`) moves here, and the key reader uses it.
- `cli/src/modules/prov/verify.ts`, `cli/src/cli/index.ts`: the action and the registration of `prov key show`.
- `cli/src/modules/prov/verify_file.ts`: one error text, one check.
- No dependency, no migration. A key file that Inflexa wrote stays valid: WebCrypto writes the canonical text of `x`.
