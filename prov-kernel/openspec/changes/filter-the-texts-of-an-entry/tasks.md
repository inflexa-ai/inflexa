# Tasks

## 1. The table

- [ ] 1.1 `PROV_KEYS` in `src/keys.ts`, with a test that each key of each delta is in it
- [ ] 1.2 `phi_audit.ts` takes its lists from the table. Its tests do not change
- [ ] 1.3 The types of the builders come from the table: `Attributes`, `Statements`, `ProvText`, and the parts of a digest. The bytes of each document do not change

## 2. The filter

- [ ] 2.1 The marker test, before the filter: it shows each text that a delta holds, and each name that changes with a text
- [ ] 2.2 `PhiFilter`, `keepAllTexts`, and the walk in `src/phi_filter.ts`. `applyProvEventDelta` takes the filter
- [ ] 2.3 The names of a download come from the file, and a file with no identity whose source is an address gives no delta

## 3. The chain with no text

- [ ] 3.1 The role of the script
- [ ] 3.2 The programs of a command
- [ ] 3.3 `leftOut` in the lineage model

## 4. The format

- [ ] 4.1 `SPEC.md`, `README.md`, `CLAUDE.md`, and `vectors/README.md`
- [ ] 4.2 New cases at the end of `accept` in `vectors/fold.json`. No published case changes

## 5. The proof

- [ ] 5.1 Typecheck, lint, tests, build, and smoke of the kernel
- [ ] 5.2 The typecheck and the provenance tests of the CLI with the linked kernel
- [ ] 5.3 The time of a delta with 10,000 files, before and after
