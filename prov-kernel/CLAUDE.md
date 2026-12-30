# CLAUDE.md

Guidance for Claude Code that works with the **prov-kernel** package
(`@inflexa-ai/prov-kernel`).

## Project Overview

`@inflexa-ai/prov-kernel` is the Inflexa provenance format kernel. It carries the
Inflexa PROV dialect, and nothing else:

- the document model (`src/document.ts`): QName derivation, the in-package
  tsprov statement builders, `PROV_UNIFY_OPTIONS`, and the injectable digest
- the core event union and its apply function (`src/events.ts`): the
  `ProvEvent` variants of the three families — the analysis lifecycle, the
  execution, and the session and report acts — and `applyProvEvent`. The
  event-to-statements mapping determines the document bytes, thus it is format
- the table of the keys (`src/keys.ts`), which says if a key holds a fact, a name, or
  a text, and the filter of the texts of a log entry (`src/phi_filter.ts`). The types
  of the statement builders and the PHI audit read the table
- the signing primitives (`src/signing.ts`): the chain hash, Ed25519
  sign/verify, and the `ProvSigner` seam
- the lineage read model (`src/lineage.ts`): the node/edge model derived from
  stored PROV-JSON, the generation/usage traversal with self-reported depth
  truncation, the all-edge-kind reachability closure, and the
  file-entity lookup — the one read-side interpretation every consumer shares
- verification and the signed attestation (`src/verify.ts`)
- the actor and ref value types the builders accept (`src/types.ts`)
- the formats of the provenance log: the leaf record (`src/leaf_record.ts`),
  the canonical text (`src/canonical.ts`), the DSSE envelope (`src/dsse.ts`),
  the predicates (`src/predicates.ts`), the public keys (`src/public_key.ts`),
  and the trust file (`src/trust_file.ts`).
  `@inflexa-ai/tlog` owns the tree hashes, the note, and the checkpoint
- the verifier of a proof bundle (`src/bundle.ts`), which reads each chain folder
  with `src/chain_folder.ts`, the document with `src/bundle_document.ts`, and the
  receipts with `src/checkpoint.ts`. It gives the reasons of `src/verdict.ts`. The
  verifier is a sequence: a step takes the values of the steps before it. A new
  relation needs a rule in `vectors/README.md`, a code, and a case in
  `scripts/vectors/bundle.mjs`, in the same commit
- the text of a verdict for a person (`src/verdict_text.ts`), the same for each
  host. No line has a free text of the bundle, because such a text can forge a line
- the fold of the log (`src/fold.ts`): the document of an analysis from its
  entries, and the division of a large delta. Its bytes are frozen under the
  name `inflexa.ai/prov/fold/v1`. A change of the bytes is a new version in a
  new file, and `src/fold.ts` must not import `tsprov`
- the in-memory log for tests (`src/memory_log.ts`), which the front door does
  not export

The kernel obeys the three-layer rule: the harness observes, the kernel
represents, hosts decide. Thus the package must NOT contain a recorder
lifecycle (sink, flush, queue, CAS), signer wiring, or a harness bridge. Each
host owns those. Core statements are produced only through `applyProvEvent`;
each host maps its own extension events onto `appendLifecycleAction`, the
QName derivations, and tsprov interop. The package has no dependency on
`@inflexa-ai/harness`, and it must keep none.

[`SPEC.md`](SPEC.md) is the wire-format contract. It is derived from the code.
If you change a derivation, an identifier scheme, the chain rule, or the
attestation shape, change `SPEC.md` in the same commit, and expect the golden
fixture test to fail until you regenerate the fixture on purpose.
The vectors are the contract of the log formats: a vector decides a rule, and
[`vectors/README.md`](vectors/README.md) explains it. If you change a rule of a
log format, change the vector and the text in the same commit.

### Public interface

`src/index.ts` is the curated front door. It re-exports the document model,
the lineage read model, the signing primitives, the verification functions,
the attestation schema, the formats of the provenance log, the verifier of a
proof bundle, and the value types.
`package.json` declares `type: "module"` and the `exports`
map: `.` goes to `dist/index.js`, and `./*` and `./*.js` go to `dist/*.js`.

## Commands

`@inflexa-ai/prov-kernel` is a library. There is no server entry point.

```bash
tsc -p tsconfig.build.json    # Build: emit dist/ from src/ (also `bun run build`)
bun test                # Unit tests (in src/test/)
bun run typecheck       # the type check command over tsconfig.json (covers the test files)
bun run lint            # oxlint (oxlint.config.ts)
bun run smoke           # load dist/ under Node, one QName, one sign/verify roundtrip, one log entry, one fold, one bundle
node scripts/vectors/generate.mjs    # Write vectors/*.json from their source, except fold.json
```

**Runtime**: browser and server. A module in `src/` must not import a
`node:`-prefixed module — `src/test/browser-safety.test.ts` guards the built
`dist/`. Bun is only for the tests (`bun test`).

**After a change**, run `bun run typecheck`, `bun run lint`, `bun test`, and
`bun run build && bun run smoke`.

## Formatting

**After you edit a source file in `src/`, run `bun run format:file <paths>` on
the files that you changed.** Do this before you report the task as complete.
Format only a file inside `src/`. Never format a markdown file, a config file,
or the golden fixture.

## Invariants

These invariants are load-bearing. Read them before you change `src/`.

1. **Identifiers are deterministic.** Each execution QName and each execution
   relation id derives from content, not from randomness or a clock. A durable
   host re-emits the same records on recovery, and `unified()` collapses them
   by identifier. Two anonymous relations merge only when they are equal in each
   attribute — thus each execution relation carries an explicit id.
2. **The digest is injectable and identity-load-bearing.** Every file,
   command, and model-agent QName embeds the digest output. A producer with
   existing documents must keep its own digest function, or its identifier
   space forks. `defaultProvDigest` (SHA-256, first 8 bytes, base36) is the
   canonical default.
3. **A replay-unstable timestamp never enters an identifier or a formal PROV
   position.** Run and step times come from the payload (replay-stable clock
   reads). A command activity carries no formal time at all. A call, a script run,
   and a download carry a start time only when the event gives `startedAtMs`.
4. **One generation edge per file entity, or one per activity in a log.** With no
   identity and no `callKey`, each authority writes the same `gen-{fileDigest}` id,
   so the edge merges instead of duplicating. Else the activity is in the id,
   because two calls can write the same bytes to one path.
5. **Unify is last-write-wins** (`PROV_UNIFY_OPTIONS`): a resumed run or step
   supersedes its earlier terminal outcome.
6. **A new key needs a line in the table of the keys.** A log entry is permanent, and a
   key with the wrong class puts the name of a person into it. If the key can hold free
   text, its class is `text`, and its value has the type `ProvText`. No QName and no
   relation id of a delta comes from a text.
7. **Provenance is never written unsigned.** Each signing failure surfaces as
   a `ProvSigningError` on the err channel.

## Error handling — neverthrow

Failure is modeled as a `Result` or `ResultAsync` value (neverthrow). The
`must-use-result` rule of the type check command (`typecheck.config.ts`)
enforces consumption. Verification functions
return a `VerifyResult` status value instead — a verification outcome is data,
not a failure.

## Code Comments

A comment describes the **current state** of the code, not its history. Write
a comment only when a future reader would be surprised or misled without it: a
hidden constraint, a non-obvious invariant, or a workaround for a specific
bug.

## Testing

Tests live in `src/test/` and run with `bun test`. No database and no
container is necessary.

**Test the state, not the interactions.** Assert on returned values and on
serialized documents.

The golden fixture (`src/__fixtures__/golden-document.json`) guards
cross-recorder drift: a fully deterministic document, built from fixed ids and
fixed epoch-ms timestamps, must serialize to the committed bytes. Never use
`Date.now()` in a test. If the format changes on purpose, regenerate the
fixture and record the change in `SPEC.md`.

## References

- **Wire format**: [`SPEC.md`](SPEC.md) — the contract for an independent
  implementation.
- **Log formats**: [`vectors/README.md`](vectors/README.md) — the rules of the leaf
  record, the DSSE profile, the predicates, the fold, the keys, the trust file, the
  head claim, the bundle, and the relations of a bundle, and the vectors that the Go
  implementation shares. A published vector does not change. `scripts/vectors/` makes
  each vector file except `fold.json`. It must not import the kernel, thus a defect of
  the kernel cannot come into these vectors.
- **Specs**: [`openspec/specs/`](openspec/specs/) — the feature
  specifications, and the source of truth for the design decisions.
- **Package README**: [`README.md`](README.md) — the surface a consumer faces.
