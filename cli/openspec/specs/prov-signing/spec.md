# prov-signing Specification

## Purpose
Ed25519 keypair lifecycle (generate-on-first-use, JWK persistence at `env.provKeyPath`) and the sign/verify primitives over SHA-256 chain hashes — the cryptographic foundation for provenance integrity. Lives in `src/modules/prov/signing.ts`. The action of `prov key show` is in `src/modules/prov/verify.ts`.

## Requirements

### Requirement: Signing operation over chain hash

The system SHALL sign a chain hash (a 32-byte SHA-256 digest, hex-encoded) with an
Ed25519 private key, producing a hex-encoded 64-byte signature. The primitive is the
kernel's `signHexDigest` (`@inflexa-ai/prov-kernel`); the cli SHALL NOT carry its own
copy. The cli owns only the keypair FILE lifecycle (generate-on-first-use, JWK
persistence at `env.provKeyPath`, race-safe adoption) and imports a stored pair through
the kernel's `importPrivateKeyJwk`/`importPublicKeyJwk`.

#### Scenario: Sign produces a deterministic signature

- **WHEN** the same chain hash is signed with the same private key twice
- **THEN** both signatures are identical (Ed25519 is deterministic — no nonce)

### Requirement: Verification operation over chain hash and signature

The system SHALL verify a signature against a chain hash, returning a boolean. The
primitive is the kernel's `verifyHexDigest`; the cli SHALL NOT carry its own copy.

#### Scenario: Valid signature verifies

- **WHEN** a chain hash is verified against the signature that signed it and the corresponding public key
- **THEN** verification returns `true`

#### Scenario: Tampered chain hash fails verification

- **WHEN** a chain hash is verified against a signature produced for a different hash
- **THEN** verification returns `false`

### Requirement: Keypair path in env

The system SHALL expose `env.provKeyPath` (at `<configDir>/inflexa/prov_key.json`) in `src/lib/env.ts`, following the existing pattern for `authPath` and `configPath`.

#### Scenario: provKeyPath is derived from configDir

- **WHEN** `env.provKeyPath` is read
- **THEN** it returns `<configDir>/inflexa/prov_key.json`

### Requirement: A keypair is generated only when no key file exists

The system SHALL generate an Ed25519 keypair via `crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])` on the first provenance flush that would produce a signature, only if no file exists at `env.provKeyPath`. The keypair SHALL be exported as JWK and written to `<configDir>/inflexa/prov_key.json` as `{ publicKey: JsonWebKey, privateKey: JsonWebKey }`. Only an absent file SHALL read as "no key".

#### Scenario: First flush generates keypair

- **WHEN** the provenance recorder flushes for the first time and no `prov_key.json` exists
- **THEN** an Ed25519 keypair is generated and written to `prov_key.json`
- **AND** the flush proceeds to sign the chain hash with the new key

#### Scenario: Existing keypair is loaded

- **WHEN** the provenance recorder flushes and `prov_key.json` already exists
- **THEN** the existing keypair is loaded via `crypto.subtle.importKey` and reused

### Requirement: A damaged or unreadable key file is refused and kept

The system SHALL refuse a key file that exists but does not read, is not UTF-8 text, does not parse, does not import, whose private key does not match its public key, or whose public key does not pass the kernel's `publicKeySchema` (the canonical text of `x`, and no key of small order), because no verifier of the log accepts such a key. It SHALL refuse a file that is larger than 64 KiB, and SHALL read at most one byte above that bound. It SHALL also refuse a path that is not a regular file, with no wait. A symbolic link to a regular file is permitted, and a link that leads nowhere is an unreadable file, not an absent one. The refusal SHALL be `keypair_corrupt`. The system SHALL NOT remove, replace, or change the file, and SHALL NOT sign with it. A refusal SHALL NOT stop a run. The rule applies to each read of the file: a process that loaded the good key before the damage SHALL continue to use that key.

#### Scenario: A damaged file is refused and kept

- **WHEN** `prov_key.json` is empty, is cut short, is not JSON, is JSON `null`, or holds a JWK that does not import
- **THEN** the load of the key fails with `keypair_corrupt`
- **AND** the bytes of the file are unchanged

#### Scenario: An unreadable file is refused and kept

- **WHEN** `prov_key.json` exists and the read of it fails for a reason other than that no file has the name
- **THEN** the load of the key fails with `keypair_corrupt`
- **AND** the file is unchanged

#### Scenario: Two halves of different keys never sign

- **WHEN** `prov_key.json` holds a public key and a private key that each import, but that do not belong together
- **THEN** the load of the key fails with `keypair_corrupt`

#### Scenario: A flush with a damaged key writes nothing, and a repair heals it

- **WHEN** the recorder flushes with a damaged key file
- **THEN** no provenance column changes, the analysis stays dirty, and the log names the file and the remedy
- **AND** when the person restores the file, the next flush of the same process signs and stores the full history

#### Scenario: A process that holds the good key signs on

- **WHEN** a process loaded the good key, and the file is damaged after that
- **THEN** the process signs with the good key, and the file is unchanged

#### Scenario: A public key that the log cannot name is refused

- **WHEN** `prov_key.json` holds a public key whose `x` has padding, has pad bits that are not zero, or is a point of small order
- **THEN** the load of the key fails with `keypair_corrupt`
- **AND** the bytes of the file are unchanged

#### Scenario: A link that leads nowhere

- **WHEN** `prov_key.json` is a symbolic link whose target does not exist
- **THEN** the load of the key fails with `keypair_corrupt`, no key is made, and the link is unchanged

#### Scenario: A file above the bound, or a FIFO

- **WHEN** `prov_key.json` is larger than 64 KiB, or is a FIFO that has no writer
- **THEN** the load of the key fails with `keypair_corrupt` and does not wait
- **AND** the message of the refusal gives the reason

### Requirement: The first write of the key is atomic and durable

The system SHALL write a new key so that the key file is absent or complete at each moment, and the process that makes the key SHALL sync the file before the file gets its name, and the folder of the file (on a platform that can sync a folder) before that process signs. On macOS, the sync of the folder SHALL empty the cache of the drive, because a plain sync stops there. A volume that has no such flush gets the plain sync. A file system that answers the plain sync of a folder with `EINVAL` has no sync of a folder, and no new try changes that, thus this answer SHALL NOT be an error. Each other failure of a sync is an error of the write. A process that found no key file SHALL sign nothing before a good sync of the folder, also when another call of the same process or another process made the key. After a sync that failed, it SHALL sync the folder again, and it MUST NOT remove the key, because another process can use it already. When more processes start at the same time with no key file, each SHALL use the one key that the file holds.

#### Scenario: The sync of the folder fails

- **WHEN** the key file gets its name, and the sync of its folder fails
- **THEN** each call of the process gives an error and signs nothing until a sync of the folder is good, and then it uses the key of the file

#### Scenario: A file system with no sync of a folder

- **WHEN** the file system answers the sync of the folder of the key file with `EINVAL`
- **THEN** the process uses the key of the file

#### Scenario: Another load makes the key

- **WHEN** a load of a process found no key file, and another process or another load then makes the key
- **THEN** no load of the process gives that key before a sync of the folder is good

#### Scenario: A kill during the first write

- **WHEN** the process is killed before the key file has its name
- **THEN** no key file exists, and the next start makes a key

#### Scenario: A kill after the key file has its name

- **WHEN** the process is killed directly after the key file has its name
- **THEN** the file holds a complete key, and the next start loads it

#### Scenario: Two processes at the first start

- **WHEN** two processes find no key file at the same time
- **THEN** both use the key that the file holds

### Requirement: The refusal tells the person what to do

The message of a refused key file SHALL name the path of the file, SHALL say that provenance is not saved until the file is repaired, SHALL say to repair it before Inflexa stops because the unsaved provenance is only in memory, and SHALL give the remedy: restore the file or its permissions, or move it away to get a new key that does not verify the older signatures. The TUI SHALL show the message one time at its start.

#### Scenario: The TUI starts with a damaged key

- **WHEN** the TUI opens an analysis and the key file is damaged
- **THEN** a notice shows the message, and the chat stays usable

### Requirement: prov key show gives the identity of the signing key

The system SHALL give `inflexa prov key show`, a read of `env.provKeyPath` that needs no local server and no database. It SHALL print the RFC 9278 id of the key (the kernel's `keyIdOf`), the public key as a JWK with only `kty`, `crv`, and `x`, and the path of the key file. With `--json` it SHALL print one JSON object with `keyId`, `publicKey`, and `path`. A text for a person SHALL leave out each control character of the path, and the JSON SHALL give the exact path. The command SHALL NOT make, replace, or change the key file, and SHALL NOT print a member of the private key.

#### Scenario: The key of this machine

- **WHEN** `inflexa prov key show` runs and the key file is good
- **THEN** it prints the id, the public key, and the path, and exits `0`
- **AND** the id is the JWK thumbprint URI of the public key, which the kernel writes as the `keyid` of each envelope that the key signs

#### Scenario: JSON output

- **WHEN** `inflexa prov key show --json` runs and the key file is good
- **THEN** stdout is one JSON object with `keyId`, `publicKey`, and `path`, and no member `d`

#### Scenario: No key yet

- **WHEN** `inflexa prov key show` runs and no key file exists
- **THEN** it prints to stderr that no signing key is at the path yet and when Inflexa makes one, and exits `1`
- **AND** no file is made

#### Scenario: A damaged key

- **WHEN** `inflexa prov key show` runs and the key file is damaged
- **THEN** it prints the message of the refusal to stderr, exits `1`, and the file is unchanged
