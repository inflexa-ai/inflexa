# Tasks

## 1. The names

- [x] 1.1 `src/provenance/event-id.ts`: the hash of a list, a set, an id of a host, and the key of a call. Tests with literal values that another program made
- [x] 1.2 `src/provenance/file-name.ts`: the place of a path, and the name of a file that was written, downloaded, or read. One test for each row of the table in `design.md`

## 2. The entries

- [x] 2.1 `src/provenance/event-map.ts`: the union of the facts, the actors of the host, and the function from a fact to its entry
- [x] 2.2 A golden row for each kind of fact, with the `eventId`, the scope, and the actor on two hosts. A kind with no row is a type error
- [x] 2.3 The search for two facts with one `eventId`
- [x] 2.4 Each golden entry goes through the division, the signature, and the fold of the kernel. One entry with ids of 300 characters
- [x] 2.5 The gaps: a bad run id, a refused event, a host that throws, and a cut call and turn

## 3. The package

- [x] 3.1 The peer dependency on `@inflexa-ai/prov-kernel`, and the text of the lint rule on `tsprov`
- [ ] 3.2 After the release of the kernel: the lockfile
- [x] 3.3 Format, typecheck, lint, the duplicate check, the build, and the tests of `src/provenance`
