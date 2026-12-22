# Tasks

## 1. The text, the keys, and the leaf records

- [x] 1.1 `canonical.ts`: the canonical text and its reader. Verify: R1.
- [x] 1.2 `public_key.ts` with `@noble/curves`: the JWK schema, the key id, `trustedKey`. Verify: R16.
- [x] 1.3 `leaf_record.ts`: read, write, the next record, the chain step, the two salted hashes. Verify: R7, R11, R12.

## 2. Entries

- [x] 2.1 `dsse.ts`: PAE, sign, open. Verify: R3 to R5.
- [x] 2.2 `predicates.ts`: one schema for each kind, `readStatement`, `signStatement`, `openStatement`, `subjectIdOf`. Verify: R2, R6 to R10, R13 to R15.

## 3. The vectors

- [x] 3.1 `dsse.json` and `leaf-record.json` with the new rules, and the new files `predicates.json` and `keys.json`. Verify: a reader in Go that shares no code with the kernel gives the same answer for each vector.
- [x] 3.2 `vectors.test.ts` runs each file through the kernel. Verify: a removed rule fails a vector.

## 4. Trust file and in-memory log

- [x] 4.1 `trust_file.ts`. Verify: R9, R20.
- [x] 4.2 `memory_log.ts`. Verify: R18, R19.

## 5. The package

- [x] 5.1 `index.ts`, `README.md`, `CLAUDE.md`, the smoke script. Verify: the smoke script signs and opens an entry under Node.
- [x] 5.2 The cli and the harness resolve the dependencies through the linked kernel. Verify: the cli typecheck and the provenance tests of the cli.
