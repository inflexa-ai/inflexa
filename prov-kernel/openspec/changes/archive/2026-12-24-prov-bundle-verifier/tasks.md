# Tasks

## 1. Signatures

- [x] 1.1 `TrustedKey.verify` with the fallback to `@noble/curves`, and the envelope vectors with no Ed25519 in WebCrypto
- [x] 1.2 The result of each signature of an envelope in `src/dsse.ts`
- [x] 1.3 The reader of the head claim in `src/predicates.ts`

## 2. The vectors

- [x] 2.1 `scripts/vectors/bundle.mjs`: the log, the tree, the proofs, the claims, and the good bundle
- [x] 2.2 One case for each relation, with the expected codes written by hand
- [x] 2.3 `src/test/bundle.test.ts` runs each case, and it fails before the verifier exists

## 3. The verifier

- [x] 3.1 `src/chain_folder.ts`: the pages, the chain, the records, the proof, the head claim
- [x] 3.2 `src/bundle.ts`: the version, the checkpoint, the keys, the log, the analysis, the results
- [x] 3.3 The limits

## 4. The tests over a whole bundle

- [x] 4.1 Each file, line, and optional field goes away alone
- [x] 4.2 One bit of each byte changes
- [x] 4.3 One past each limit, a host that fails, a host that counts its open pages
- [x] 4.4 Measure the time and the memory at the limit of the bytes
- [x] 4.5 Verify the example bundle of the log service

## 5. The text

- [x] 5.1 The relations of a bundle in `vectors/README.md`, from the code
- [x] 5.2 The corrections of the README that the review of the layout named
- [x] 5.3 `CLAUDE.md` of the package, and the lines of the responsibility map
