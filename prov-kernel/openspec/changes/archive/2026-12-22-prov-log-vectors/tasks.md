# Tasks

## 1. The DSSE vectors

- [x] 1.1 Write `vectors/dsse.json` with the PAE, accept, and refuse vectors. Verify: the inputs are written by hand, SHA-256 and Ed25519 come from standard tools, and `jq` parses the file.
- [x] 1.2 Write the DSSE half of the test, with a compare of the refusal reason. Verify: `bun test` passes, and a reader without one rule fails.

## 2. The leaf record vectors

- [x] 2.1 Write `vectors/leaf-record.json` with the subject keys, the commitments, the chain, the limits, and the refusals. Verify: as 1.1.
- [x] 2.2 Write the leaf half of the test. Verify: as 1.2.

## 3. The contract

- [x] 3.1 Write `vectors/README.md`: the record format, the DSSE profile, the file format, the open inputs, and the way that Go takes the files. Link it from `README.md` and `CLAUDE.md` of the package. Verify: a reader can build the Go check from it.
- [x] 3.2 Run a Go program that shares no code with the test over the two files. Verify: each value is equal, and each refusal has the same reason. The program stays outside the repository.
