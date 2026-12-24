# Proposal

## Why

`verifyBundle` answers four questions about a proof bundle, and no consumer can call it (inflexa#1104). An auditor also asks if the file that they hold is the document of the history, and if the log still continues the receipt that they kept. Codes are not an answer for a person: each result needs a text that says what was shown, what was not, and why. The holder of an old export with its attestation must get an honest answer also.

## What Changes

- `verifyBundle` answers two more questions. *Bytes*: is the document of the bundle the fold of its history? *Receipts*: does the log continue each checkpoint that the caller kept?
- Two more states: `fork`, for two signed checkpoints of one size with two roots, and `declared reset`, for a difference that a record of the operator explains.
- The verdict names the facts that a reader needs: the last record, the last record of the document, the signers, the gaps, the replaced attributes, and the `operator` records. It says when the bundle shows no `operator` record.
- A new function gives the text for an auditor, one line for each fact. The first line is the summary: confirmed, cannot confirm, or failed.
- A new function gives the verdict of an old document with its attestation. It is never a pass: integrity only, legacy format, key not bound.
- `vectors/README.md` has no open relation any more. `bundle.json` gets a case for each relation of the document, of a receipt, and of a `recovery`, a `rotation`, and a `successor`.
- A test holds a bundle that the code of the log service made.
- One limit of the memory, for the leaves, the keys, the events, the records of the operator, and the document. A history of 100,000 entries with a document of 50 MB is below it.
- The front door exports the verifier.
- Corrections that the review of the last change named: sentences of the three specs that are wider than the code, and two tests.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-bundle-verifier`: the document, the receipts, the two states, the facts of the verdict, the text, and the old format.
- `prov-log-formats`: the README has no open relation, and the name of a requirement agrees with its text.
- `prov-log-codec`: one scenario names what a reader gets.

## Impact

- `src/bundle.ts`, `src/chain_folder.ts`, `src/verdict.ts`, and `src/index.ts` change. `src/bundle_document.ts`, `src/checkpoint.ts`, and `src/verdict_text.ts` are new. `src/fold.ts` changes in its time and its memory only, and in no byte of a document. `Fold` gets `digest` and `kept`.
- `verifyAttestation` stays as it is.
- No row of `bundle.json` changes. The new cases go to the end.
- No new dependency, and no release.
