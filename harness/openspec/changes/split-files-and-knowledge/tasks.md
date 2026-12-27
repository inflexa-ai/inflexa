# Tasks

## 1. Before the code

- [x] 1.1 Measure the look at 100,000 files and the search over 50,000 files on the base
- [x] 1.2 Red tests of the replay: a described file with a new name, and one that goes

## 2. The state

- [ ] 2.1 The migration: `cortex_listed_files`, `cortex_outputs`, `cortex_file_notes`, `cortex_group_notes`, `cortex_downloads` by key, `cortex_gone_files`
- [ ] 2.2 `state/listed-files.ts` and `state/outputs.ts` in place of `state/items.ts`; `recordStoredFiles` writes the key, the version, the words, and the listed row
- [ ] 2.3 `state/file-notes.ts`: the words by key, the group notes, the replace of a drive, `queryFileNotes` with the rights of the listing
- [ ] 2.4 `state/file-search.ts`: one hit for each file at its place now, and the rights by key
- [ ] 2.5 `state/downloads.ts` by key, `state/file-regions.ts` with one key, `state/gone-files.ts`, the removal of a drive, the purge
- [x] 2.6 Delete `state/file-moves.ts`

## 3. The port and the look

- [ ] 3.1 `fileKeysOf` and `findGoneKeys` on `HostFiles`, `DiskFileKeys.makeKeys`, and `ReadAccess.fileKeysOf` with parts of 100 and the repeat for a busy path
- [ ] 3.2 A look writes the listing only. Delete `tasks/key-moves.ts`
- [ ] 3.3 `cleanGoneFiles`

## 4. The profile

- [ ] 4.1 `fileKey` in the target of a file and a dataset; `followKeys`; one replay for the profile and the facts; the hint for a lost group
- [ ] 4.2 The keys of the noted files before the notes, and the words by key
- [ ] 4.3 The download tool and the region tools on the key

- [ ] 4.4 A file that leaves into a protected drive: `cortex_left_files`, the rights, the wait of the words, and the rewrite with a model

## 5. The end

- [ ] 5.1 The tests of design "Not proven" for the harness: a move to another drive in each order, two files that change places, a new file at an old path
- [ ] 5.2 The CLI typecheck against the new types, only where the harness breaks it
- [ ] 5.3 Measure again: the look, the search, the lines without tests
- [ ] 5.4 Format, typecheck, lint, the changed tests, `CONTEXT.md`, `CLAUDE.md`
