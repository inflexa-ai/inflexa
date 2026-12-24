# Spec Delta

## MODIFIED Requirements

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
