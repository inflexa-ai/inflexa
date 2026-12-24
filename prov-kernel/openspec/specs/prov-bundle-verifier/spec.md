# prov-bundle-verifier Specification

## Purpose

Define what the verification of a proof bundle says about each question of an auditor, so that absent evidence never reads as tampering and a changed bundle never reads as correct.

## Requirements

### Requirement: Each question has its own result

The verifier MUST give a result for each of these questions: inclusion (is each record in the log), authorship (who signed each record), completeness (is the history complete), and freshness (is this the newest state at the checkpoint). The state of a result MUST be the worst state of its reasons: first `conflict`, then `not checked`, then `pass`. A result with no reason is a `pass`. Each reason MUST have a code, the folder, a count, and the first place.

#### Scenario: A good bundle

- **WHEN** the verifier reads a bundle in which each part agrees
- **THEN** each result is a `pass`, and the verdict names the origin, the size of the tree, and the analysis

#### Scenario: One question has a problem

- **WHEN** only the head claim of the analysis is absent
- **THEN** freshness is `not checked`, and each other result is a `pass`

### Requirement: Absent evidence is never a conflict

If a file, a line, or an optional field of a bundle is absent, the verifier MUST NOT give a `conflict` that the full bundle does not have, and it MUST NOT give a `pass` that the full bundle does not have. A bundle can have a wrong extra part, or a part of another bundle. The removal of such a part can repair the bundle, and this rule does not apply to it. The folder of the log is another exception: without its first history file, no reason of that folder shows, for example a leaf after a `close`. A limit of the verifier is the last exception: without a part, the verifier can read more of the other parts, and it then gives the result that they have.

#### Scenario: Each part goes away alone

- **WHEN** one file, one line of a history, or one optional field of a bundle is removed
- **THEN** no result becomes a `conflict`, and no result becomes a `pass`

#### Scenario: One of two signers has a conflict in its key folder

- **WHEN** two keys signed a record, the folder of one key has a conflict, and the head claim of the other key is removed
- **THEN** authorship is `not checked`

### Requirement: A conflict needs leaves that the log holds

If the history files, the chain, or the proof of a folder give a reason, the verifier MUST NOT give a `conflict` from that folder. The exceptions are a broken chain and a wrong proof. Without this rule, a person can write a history that accuses a signer, and no log holds it.

#### Scenario: An honest record at a false index

- **WHEN** a line gives an honest record an index after the `revoke` of its key, and the proof is absent
- **THEN** authorship is `not checked`, and it has no reason `KEY_REVOKED`

#### Scenario: A false record in the name of a signer

- **WHEN** a history with no proof has a record with a wrong signature that names the key of a signer
- **THEN** authorship is `not checked`, and it has no reason `SIGNATURE_WRONG`

### Requirement: A changed bundle does not pass

If one bit of a file that counts is different, the verifier MUST give a result that is not a `pass`. The files that do not count are `policy.txt`, the `extra` line of a proof, and a signature that names an unknown key.

#### Scenario: One bit changes

- **WHEN** one bit of a file that counts changes
- **THEN** one or more results are not a `pass`

### Requirement: The trust file is the only root

The verifier MUST take the keys of the log from the trust file of the caller only. The key of a recorder MUST come from a `key` record that a key of the trust file signed. No other text of a bundle MUST give a key. A checkpoint or a head claim that only a `compromised` key signed MUST NOT count, and its result MUST be `not checked`, also when the signature is wrong.

#### Scenario: A full bundle of another operator

- **WHEN** each signature of a bundle is correct under a log key that the trust file does not have
- **THEN** no result is a `pass`, no result is a `conflict`, and the reason is `LOG_KEY_UNKNOWN`

#### Scenario: A key of the log signs an entry

- **WHEN** a key of the trust file signs an `entry`
- **THEN** authorship is `not checked` with the reason `SIGNER_NOT_BOUND`

### Requirement: The steps are a sequence

The verifier MUST do these steps in this order: the version, the checkpoint, the key folders, the folder of the log, the folder of the analysis, and the results. A step MUST use only the results of the steps before it. If the version or the checkpoint does not give a value, the verifier MUST stop, and each question without a reason is `not checked`.

#### Scenario: The version is not known

- **WHEN** the manifest is absent or names another version
- **THEN** inclusion has the reason `FORMAT_UNSUPPORTED`, and each other question has the reason `NEEDS_INCLUSION`

#### Scenario: Inclusion is not a pass

- **WHEN** inclusion is not a `pass` and another question has no reason of its own
- **THEN** that question is `not checked` with the reason `NEEDS_INCLUSION`

### Requirement: Each relation has one rule and one reason

A case of `vectors/bundle.json` decides each rule. If no case has an input, the code of the verifier decides, and that input becomes a case. `vectors/README.md` MUST name each relation of a bundle that the verifier examines, with its code and its state. It explains the rules, and it does not decide them.

#### Scenario: The cases of the vectors

- **WHEN** the verifier reads each case of `vectors/bundle.json`
- **THEN** each question has the state and the codes of the case

#### Scenario: A record of a later version

- **WHEN** a leaf has a kind that the verifier does not know, and its predicate type is not known
- **THEN** authorship and completeness are `not checked` with the reason `RECORD_UNKNOWN`, and inclusion is a `pass`

### Requirement: The state of a signer key is complete before it counts

A record passes authorship only when one of its signatures is of a key whose folder shows its newest state, whose first `bind` is before the record, and for which no `revoke` refuses the record. If a record has more than one signature, the mildest one MUST count. The state of a signature MUST include each reason of the folder of its key.

#### Scenario: The revoke is absent

- **WHEN** a key folder does not show the last leaf of the key
- **THEN** authorship is `not checked` with the reason `KEY_STATE_NOT_SHOWN`

#### Scenario: A second signature is of an unknown key

- **WHEN** a record has one signature that passes and one of an unknown key
- **THEN** the record passes authorship

### Requirement: Each input has a bound

A bundle comes from a stranger. The verifier MUST give a maximum size for each file that it asks for, and it MUST limit the bytes of all files together, the count of the key folders, and the count of the values of the events. It MUST keep one page of a history at one time, and it MUST verify a fixed number of signatures at one time. An input above a limit MUST give the reason `LIMIT`. No bundle MUST make the verifier throw or run without an end.

#### Scenario: A file with no end

- **WHEN** the host returns one byte more than the maximum of a file
- **THEN** the question of that file is `not checked`

#### Scenario: The host fails

- **WHEN** the read function of the host gives an error
- **THEN** the verifier returns that error, and it gives no verdict
