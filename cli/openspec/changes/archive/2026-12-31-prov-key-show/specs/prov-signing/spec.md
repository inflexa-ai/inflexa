# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
