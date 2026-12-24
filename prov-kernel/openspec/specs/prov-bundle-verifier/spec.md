# prov-bundle-verifier Specification

## Purpose

Define what the verification of a proof bundle says about each question of an auditor, so that absent evidence never reads as tampering and a changed bundle never reads as correct.

## Requirements

### Requirement: Each question has its own result

The verifier MUST give a result for each of these questions: inclusion (is each record in the log), authorship (who signed each record), completeness (is the history complete), freshness (is this the newest state at the checkpoint), bytes (is the file the document of this history), and receipts (does the log continue each receipt). The state of a result MUST be the worst state of its reasons: first `fork`, then `conflict`, then `declared reset`, then `not checked`, then `pass`. A result with no reason is a `pass`. Each reason MUST have a code, the folder, a count, and the first place.

#### Scenario: A good bundle

- **WHEN** the verifier reads a bundle in which each part agrees, with its document and with a receipt of the caller
- **THEN** each result is a `pass`, and the verdict names the origin, the size of the tree, and the analysis

#### Scenario: One question has a problem

- **WHEN** only the head claim of the analysis is absent
- **THEN** freshness is `not checked`, and no other result changes

### Requirement: Absent evidence is never a conflict

If a file, a line, or an optional field of a bundle is absent, the verifier MUST NOT give a `conflict` or a `fork` that the full bundle does not have, and it MUST NOT give a `pass` that the full bundle does not have. A bundle can have a wrong extra part, or a part of another bundle. The removal of such a part can repair the bundle, and this rule does not apply to it. The folder of the log is another exception. Without its first history file, no reason of that folder shows, for example a leaf after a `close`. Without a part that a declaration of the operator needs, the declaration explains nothing. Two roots of one size are then a `fork`, and a proof that does not connect a lost tree is a `conflict`. A limit of the verifier is the last exception: without a part, the verifier can read more of the other parts, and it then gives the result that they have.

#### Scenario: Each part goes away alone

- **WHEN** one file, one line of a history, or one optional field of a bundle is removed
- **THEN** no result becomes a `conflict` or a `fork`, and no result becomes a `pass`

#### Scenario: An event is absent in the log

- **WHEN** completeness is `not checked`, because an event or a part of an event is absent, no `snapshot` names the document, and the document is not the fold of the history
- **THEN** bytes is `not checked` with the reason `HISTORY_NOT_COMPLETE`

#### Scenario: An event is absent in the log, and a signed snapshot names another document

- **WHEN** completeness is `not checked`, and a `snapshot` with a good signature names the document, and the fold through its leaf gives another one
- **THEN** bytes is a `conflict` with the reason `SNAPSHOT_DIFFERS`, because an absent event is not a leaf that the `snapshot` signs

#### Scenario: A part of a declaration goes away

- **WHEN** a `close` declares a loss that explains two roots of one size, and a part of the folder of the log is removed
- **THEN** receipts is a `fork`, and the text says that the bundle does not show each record of the operator

#### Scenario: One of two signers has a conflict in its key folder

- **WHEN** two keys signed a record, the folder of one key has a conflict, and the head claim of the other key is removed
- **THEN** authorship is `not checked`

#### Scenario: The snapshot that names the document is not readable

- **WHEN** the payload of the `snapshot` that names the document is removed
- **THEN** bytes is `not checked`

### Requirement: A conflict needs leaves that the log holds

If the history files, the chain, or the proof of a folder give a reason, the verifier MUST NOT give a `conflict` from that folder. The exceptions are a broken chain and a wrong proof. Without this rule, a person can write a history that accuses a signer, and no log holds it.

#### Scenario: An honest record at a false index

- **WHEN** a line gives an honest record an index after the `revoke` of its key, and the proof is absent
- **THEN** authorship is `not checked`, and it has no reason `KEY_REVOKED`

#### Scenario: A false record in the name of a signer

- **WHEN** a history with no proof has a record with a wrong signature that names the key of a signer
- **THEN** authorship is `not checked`, and it has no reason `SIGNATURE_WRONG`

### Requirement: A changed bundle does not pass

If one bit of a file that counts is different, the verifier MUST give a result that is not a `pass`. These things do not count:

- `policy.txt`, and the `extra` line of a proof
- a signature that names an unknown key, and a signature beside another good one of the same head claim
- the folder of a key that no signature needs
- a consistency proof that no receipt needs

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

The verifier MUST do these steps in this order: the version, the checkpoint, the key folders, the folder of the log, the folder of the analysis, the document, the receipts, and the results. A step MUST use only the results of the steps before it. If the version or the checkpoint does not give a value, the verifier MUST stop: it compares no receipt, also not with another receipt, and each question without a reason is `not checked`. A reason of the checkpoint MUST NOT go to the receipts.

#### Scenario: The version is not known

- **WHEN** the manifest is absent or names another version
- **THEN** inclusion has the reason `FORMAT_UNSUPPORTED`, and authorship, completeness, freshness, and bytes have the reason `NEEDS_INCLUSION`

#### Scenario: The checkpoint has a wrong signature, and the caller gives a receipt

- **WHEN** the signature of the checkpoint is not valid
- **THEN** receipts is `not checked` with the reason `NEEDS_INCLUSION`

#### Scenario: Inclusion is not a pass

- **WHEN** inclusion is not a `pass`, and authorship, completeness, freshness, or bytes has no reason of its own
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

An `entry`, a `snapshot`, or a `gap` passes authorship only when one of its signatures is of a key whose folder shows its newest state, whose first `bind` is before the record, and for which no `revoke` refuses the record. A `key`, a `redact`, or an `operator` passes only with a signature of a key of the trust file, and it needs no `bind`. If a record has more than one signature, the mildest one MUST count. The state of a signature MUST include each reason of the folder of its key.

#### Scenario: The revoke is absent

- **WHEN** a key folder does not show the last leaf of the key
- **THEN** authorship is `not checked` with the reason `KEY_STATE_NOT_SHOWN`

#### Scenario: A second signature is of an unknown key

- **WHEN** a record has one signature that passes and one of an unknown key
- **THEN** the record passes authorship

### Requirement: Each input has a bound

A bundle comes from a stranger. The verifier MUST give a maximum size for each file that it asks for, and it MUST limit the bytes of all files together, the count of the key folders, and the memory. The leaves, the subjects of the folders, the keys, the events, the records of the operator, and the document MUST take from one limit of the memory, because the verifier keeps all of them at the same time. An honest history of 100,000 entries with a document of 50 MB MUST be below the default limits. The second read of the history has a limit of its bytes of its own, equal to that of all files. It MUST keep one page of a history at one time, and it MUST verify a fixed number of signatures at one time. An input above a limit MUST give the reason `LIMIT`, but a manifest above its maximum is a version that is not known. No bundle and no receipt MUST make the verifier throw or run without an end.

#### Scenario: A file with no end

- **WHEN** the host returns one byte more than the maximum of a file
- **THEN** the question of that file is `not checked`

#### Scenario: A history that needs too much memory

- **WHEN** the leaves and the events of a history need more memory than the limit
- **THEN** inclusion is `not checked` with the reason `LIMIT`, and no result is a `conflict` or a `fork` that a larger limit does not give, except when the limit hides a declaration of the operator

#### Scenario: Keys that need too much memory

- **WHEN** the keys of the key folders need more memory than the limit
- **THEN** authorship and inclusion are `not checked`, and no result is a `conflict` or a `fork` that a larger limit does not give, except when the limit hides a declaration of the operator

#### Scenario: A limit of the memory hides the records of the operator

- **WHEN** a limit of the memory stops the folder of the log, and a `close` in it declares the loss of the last leaf of a receipt
- **THEN** inclusion is `not checked` with the reason `LIMIT`, two roots of one size are a `fork`, a proof that does not connect the receipt is a `conflict`, and the line of each of the two reasons says that a record of the operator can explain it

#### Scenario: A page of the folder of the log above its maximum

- **WHEN** the host returns one byte more than the maximum of the only page of the folder of the log, and each result of the full bundle is a `pass`
- **THEN** inclusion is `not checked` with the reason `LIMIT`, and the summary is cannot confirm

#### Scenario: A document that needs too much memory

- **WHEN** the history is below the limit of the memory, and its document is not
- **THEN** bytes is `not checked` with the reason `LIMIT`, and the four questions about the history keep their results

#### Scenario: The host fails

- **WHEN** the read function of the host gives an error
- **THEN** the verifier returns that error, and it gives no verdict

### Requirement: The document is the fold of the history

The verifier MUST compare the document of the bundle with the fold of the history. If a `snapshot` names the digest of the document, the fold ends at the leaf that the `snapshot` names. Else the fold ends at the last leaf. A `snapshot` with no good signature also selects the leaf, but it MUST NOT give a `conflict`. The comparison MUST run only when the leaves of the analysis pass inclusion and each record is readable. A document with an `entry` after its last leaf MUST NOT be a `pass`: it is `not checked`, and the verdict names the last leaf of the document and that of the history. The two sides agree only when each byte is equal. Each `entry` through the last leaf of the document is in the fold, also one with no good signature.

#### Scenario: The document of the full history

- **WHEN** the document is the fold of each entry of the history
- **THEN** bytes is a `pass`

#### Scenario: The document is older than the head

- **WHEN** a `snapshot` names the document, and an `entry` is after the leaf that the `snapshot` names
- **THEN** bytes is `not checked` with the reason `DOCUMENT_BEHIND_HEAD`, and the verdict names the two leaves

#### Scenario: A changed document

- **WHEN** one byte of the document is different
- **THEN** bytes is a `conflict` with the reason `DOCUMENT_DIFFERS`

#### Scenario: A snapshot that nobody vouches for

- **WHEN** a `snapshot` with no good signature names the document, and the fold through its leaf gives another one
- **THEN** bytes is `not checked` with the reason `SNAPSHOT_NOT_SIGNED`

#### Scenario: The verifier cannot make the document

- **WHEN** the `snapshot` names a fold that the verifier does not have or a copy with no personal data, or the fold refuses a record
- **THEN** bytes is `not checked`, with a reason for each of these causes

#### Scenario: No document

- **WHEN** the bundle has no document
- **THEN** bytes is `not checked` with the reason `NO_DOCUMENT`

### Requirement: The log continues each receipt

A receipt is a checkpoint that the caller kept. For each receipt, the verifier MUST show with a consistency proof that the smaller one of the two trees is the start of the larger one, in the two directions of the sizes. Two trees of one size need no proof: their roots are equal, or they are a `fork`. An empty tree has no proof, thus a receipt of an empty tree is `not checked` when the checkpoint has another size. A receipt counts only with a good signature of a key of the trust file that is not `compromised`. A receipt with another signature or with a damaged text proves nothing, thus it is `not checked`. A receipt with the root of the checkpoint, or that a proof connects, is of this log, and it MUST NOT get a reason. The verifier MUST compare the roots after it reads each receipt: if no limit stops a read, the order of the receipts MUST NOT change an answer.

#### Scenario: An older receipt with its proof

- **WHEN** the consistency proof connects the receipt and the checkpoint, also when an older key signed the receipt
- **THEN** receipts is a `pass`

#### Scenario: The proof is absent or wrong

- **WHEN** no consistency proof is there, or it has another count of hashes
- **THEN** receipts is `not checked`, and a proof with the correct count that does not connect the two roots is a `conflict`

#### Scenario: Two roots of one size

- **WHEN** the checkpoint and a receipt, or two receipts, have one origin and one size and two roots
- **THEN** receipts is a `fork`

#### Scenario: No receipt

- **WHEN** the caller gives no receipt
- **THEN** receipts is `not checked` with the reason `NO_RECEIPT`

### Requirement: A declared loss is not a fork

If a good `operator` record of the proven folder of the log explains why the log does not continue a receipt, receipts MUST be a `declared reset`. A `close` explains it when its lost range has the last leaf of the receipt. It explains each reason of the consistency proof but a limit of the verifier, and one second root of a size that is not more than that of the checkpoint. It explains no receipt that is of this log, because such a receipt needs no explanation. A `successor` explains it when it names the origin of the receipt. A declared reset MUST NOT be a `pass`. If the `successor` names another root for the size of the receipt, the result is a `conflict`.

#### Scenario: A lost range

- **WHEN** a `close` declares the loss of the last leaf of a receipt, and no proof connects the receipt, also when the bundle has the correct proof of its own log
- **THEN** receipts is a `declared reset`

#### Scenario: A receipt of this log beside a lost receipt

- **WHEN** a `close` declares the loss of the last leaf of two receipts of one size with two roots, and a proof connects one of them
- **THEN** receipts is a `declared reset`, and only the other receipt has a reason, in each order of the two

#### Scenario: A limit and a declared loss

- **WHEN** a `close` declares the loss of the last leaf of a receipt, and the consistency proof is above its maximum size
- **THEN** receipts is `not checked` with the reason `LIMIT`

#### Scenario: Two histories that a loss does not explain

- **WHEN** a `close` declares the loss of the last leaf of two receipts, the two receipts have one size and two roots, and this size is more than that of the checkpoint, or the checkpoint or a receipt of this log has a third root of this size
- **THEN** receipts is a `fork`

#### Scenario: A record that does not explain the difference

- **WHEN** the lost range of the `close` ends before the last leaf of the receipt, or no log key signed the `close`
- **THEN** the `close` has no effect on the receipt

### Requirement: The verdict names what the operator declared

The verdict MUST name each good `operator` record of the proven folder of the log, also one with a type that the verifier does not know. If the bundle shows no such record, the verdict MUST say so, and it MUST NOT say that none exists. For a `replay`, the verdict MUST give the count of the entries of this analysis in its range, also of an entry with no payload. If the log does not prove the leaves of the analysis, the verdict MUST NOT give a count. No such record MUST change a result, except by a rule that names it.

#### Scenario: A replay

- **WHEN** one entry of the analysis is in the range of a `replay` and one is after it
- **THEN** the verdict names one entry as a replay of an older document, and each result is as without the record

#### Scenario: The folder of the log is absent

- **WHEN** a bundle has no folder `log/`
- **THEN** the verdict has no list of the `operator` records, and it does not have an empty list

### Requirement: A person can read the verdict

The verifier MUST give the verdict as lines of text, the same ones for each host. The first line MUST be the summary: failed, if a result is a `conflict` or a `fork`. Confirmed, if each result is a `pass`, or if receipts is the only other one and its only reason is that the caller gave no receipt. Then the same line says that no receipt was compared. Cannot confirm, in each other case. Each result and each reason MUST have a line, and a reason names its place. A reason of many folders MUST have a bound of its lines. If the bundle does not show each record of the operator through the checkpoint, and such a record can explain a `fork` or a `conflict` of the receipts, the line of that reason MUST say so. No loss explains a third root of one size, or two roots of the size 0. For the log of the checkpoint, no loss explains two roots of a size that is more than that of the checkpoint. Thus the line of such a `fork` MUST NOT say so. If one line is about more than one receipt, it says so when a record can explain one of them. The records of the operator of another log are never in the bundle. A line about another reason MUST NOT say it. The verdict MUST NOT give the analysis, the last record, a signer, or a gap from leaves that the log does not prove. A line MUST NOT accuse a person, and it MUST NOT hold a text of the bundle that can start a new line or change the order of the characters.

#### Scenario: No receipt

- **WHEN** each other result is a `pass`, and the caller gave no receipt
- **THEN** the summary is confirmed, it says that no receipt was compared, and another line says why a receipt is important

#### Scenario: A receipt that nobody can compare

- **WHEN** each other result is a `pass`, and the receipt of the caller is damaged or has no consistency proof
- **THEN** the summary is cannot confirm

#### Scenario: Two logs, and one of them can have a declaration

- **WHEN** a receipt of this log and the checkpoint have two roots of one size, the folder of the log is complete, and two receipts of another log have two roots of one size
- **THEN** only the line about the other log says that a record of the operator can explain the difference

#### Scenario: A fork that no loss can explain

- **WHEN** a bundle has no folder of the log, and the signed notes of its log have three roots of one size, or two roots of a size that is more than that of the checkpoint
- **THEN** the line of the `fork` does not say that a record of the operator can explain it

#### Scenario: Two roots of another log above the size of the checkpoint

- **WHEN** two receipts of another log have two roots of one size, and this size is more than that of the checkpoint
- **THEN** the line of the `fork` says that a record of the operator can explain it

#### Scenario: One line about two kinds of a fork

- **WHEN** a bundle has no folder of the log, one receipt is in a `fork` that a loss can explain, and one is in a `fork` that no loss explains
- **THEN** the one line of the two receipts says that a record of the operator can explain it

#### Scenario: A limit

- **WHEN** a limit of the verifier stopped a step
- **THEN** a line says that a limit stopped the check

#### Scenario: A line feed in a record

- **WHEN** a delta that the fold refuses has a key with a line feed
- **THEN** each line of the text is one line

### Requirement: The old format never passes

For a document with an attestation of the old format, the verifier MUST give a verdict of the same form. No result MUST be a `pass`, because the key of the attestation is in the attestation itself. If the document does not agree with the digest or the signature, bytes is a `conflict`. If the key, the digest, or the signature is not in its form, or if the document is above the limit of the verifier, bytes is `not checked`. A failure of the runtime MUST be an error, and not a verdict.

#### Scenario: A good old export

- **WHEN** the document agrees with its attestation
- **THEN** each result is `not checked` with the reason `LEGACY_FORMAT`, and the text says: integrity only, legacy format, key not bound

#### Scenario: An attestation that is not in its form

- **WHEN** the signature of the attestation is not hex
- **THEN** bytes is `not checked` with the reason `FILE_UNREADABLE`, and the function does not throw

#### Scenario: A changed old export

- **WHEN** one byte of the document is different
- **THEN** bytes is a `conflict` with the reason `LEGACY_DIFFERS`

### Requirement: The log service and the verifier agree

A test MUST verify a bundle that the code of the log service made, with no change of its files.

#### Scenario: The bundle of the log service

- **WHEN** the verifier reads the bundle of the log service, its document, and a receipt of the same log
- **THEN** each result is a `pass`
