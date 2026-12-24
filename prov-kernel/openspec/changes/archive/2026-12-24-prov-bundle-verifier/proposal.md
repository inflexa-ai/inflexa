# Proposal

## Why

The layout of a proof bundle has a contract, and nothing reads a bundle (inflexa#1104). An auditor must be able to examine the history of one analysis offline, with the trust file as the only root. A wrong "pass" is worse than no verifier, and a wrong "conflict" accuses a person. Thus each relation between two parts of a bundle needs a rule, a reason, the code that runs it, and a vector, together.

## What Changes

- A new function `verifyBundle` reads a bundle through a function of the host. It gives an independent result for four questions: inclusion, authorship, completeness, and freshness. Each result is `pass`, `not checked`, or `conflict`, with the codes of its reasons.
- The verifier is a sequence of steps. The result of a step is a value that the next step takes. Thus a rule cannot run on an input that an earlier step refused.
- A new vector file `vectors/bundle.json`: one good bundle, and one case for each relation. The program of the vectors makes it.
- `vectors/README.md` gets the relations of a bundle, written from the code. The list "Open until the verifier" keeps only the relations of the document and of a receipt.
- A key of an entry verifies a signature also where WebCrypto has no Ed25519.
- Corrections of the README and of the spec `prov-log-formats` that the review of the layout named: the source of `fold.json`, its rows that break the rule of `order`, its `path` in place of a `reason`, the rules of the fold with no vector, the digits of a file name, and the use of Zip64.

`verifyBundle` is not in the front door yet. The next change adds the document, the receipts, the old format, and the text for an auditor, and then it exports the function.

## Capabilities

### New Capabilities

- `prov-bundle-verifier`: the results of the verification of a proof bundle, their states, and their bounds.

### Modified Capabilities

- `prov-log-formats`: the README has the relations of a bundle, `bundle.json` holds their vectors, and the lists name the fold.
- `prov-log-codec`: a trusted key verifies a signature with no Ed25519 in WebCrypto.

## Impact

- `src/bundle.ts` and `src/chain_folder.ts` are new. `src/dsse.ts`, `src/public_key.ts`, and `src/predicates.ts` change.
- The type `TrustedKey` loses its member `key`. No code outside the package reads it.
- `scripts/vectors/bundle.mjs` and `vectors/bundle.json` are new. No published vector changes.
- No new dependency: `@noble/curves` is there already.
