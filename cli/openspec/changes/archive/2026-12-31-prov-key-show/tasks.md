# Tasks

## 1. The key reader

- [x] 1.1 Move `readRegularFileBounded` from `verify_file.ts` to `cli/src/lib/fs.ts`.
- [x] 1.2 Write the tests of K1 and K2 in `signing.test.ts` and show their failure. Then use `publicKeySchema` and the bounded read in `signing.ts`, and add `loadPublicJwk`.

## 2. The command

- [x] 2.1 Add `runKeyShow` to `verify.ts`, register `prov key show [--json]` in `cli/index.ts`, and add its rows to `agent_policy_tree.test.ts`. Test K4 to K7.

## 3. Corrections from the review of `prov-verify-bundle`

- [x] 3.1 Correct the error text of a file type in a ZIP archive, add the row of a matching type in the low half, and examine the type of the open file in `hasZipMagic`.
- [x] 3.2 Correct the words of M4 in the archived design, the Purpose of `prov-verify`, and the specs of the deltas.

## 4. Proof

- [x] 4.1 Run the changed tests, lint, typecheck, `dupes`, and `docs:gen`. Run the command on a real key file. Write the `file:line` of each rule into the map.
