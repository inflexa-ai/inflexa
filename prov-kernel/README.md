# @inflexa-ai/prov-kernel

`@inflexa-ai/prov-kernel` is the Inflexa provenance format kernel. It carries the
Inflexa PROV dialect: the document model (QName derivation, unify options, an
injectable digest, and the `appendLifecycleAction` extension primitive), the
lineage read model (`deriveLineageModel`, `computeLineage`, `computeReachable`,
`findFileEntity`),
the chain-hash and Ed25519 sign/verify primitives, the signed-attestation
schema, the formats of the provenance log, and the actor and ref value types
that the events carry.
[`SPEC.md`](SPEC.md) gives the exact wire format, sufficient for an independent
implementation. The [log vectors](https://github.com/inflexa-ai/inflexa/tree/main/prov-kernel/vectors)
give the rules of the log formats.

The package is a kernel, not a recorder. The three-layer rule divides the work:

- **The harness observes.** It reports facts: a run started, a command ran, a
  file appeared.
- **The kernel represents.** It turns each fact into PROV statements with
  deterministic identifiers, and it signs and verifies the result. The core
  event union (`ProvEvent`) and its apply function (`applyProvEvent`) live
  here: the event-to-statements mapping determines the document bytes, thus it
  is format.
- **Hosts decide.** Each host owns its recorder lifecycle, its emission
  policy, its storage, and its key custody. Core statements are produced only
  through `applyProvEvent`; a host maps its own extension events onto
  `appendLifecycleAction`, the QName derivations, and tsprov interop.

Thus the package deliberately does NOT contain a recorder (sink, flush,
queue, CAS) or signer wiring. Those are host-owned.

The package runs in browser and server runtimes. No module imports a
`node:`-prefixed module. The digest is the synchronous SHA-256 from the
audited `@noble/hashes` package. The signature primitives use the Web
Crypto API (`globalThis.crypto`). Thus a browser bundler resolves every
import.

## Use

```bash
npm install @inflexa-ai/prov-kernel

npm run build   # tsc -p tsconfig.json — emit dist/ from src/
bun test        # run the test suite (Node is the runtime; bun runs tests only)
```

```ts
import { createProvDocumentModel, applyProvEvent, PROV_UNIFY_OPTIONS, createKeypairSigner, buildAttestation, verifyAttestation } from "@inflexa-ai/prov-kernel";

const model = createProvDocumentModel(); // or inject a historical digest
const doc = model.freshDocument({ analysisId: "a1" });
applyProvEvent(model, doc, { type: "run_started", analysisId: "a1", actor, run: { runId: "r1", startedAtMs } });
const json = doc.unified(PROV_UNIFY_OPTIONS).serialize("json");
```

The digest that derives every QName suffix is injectable, because it is
identity-load-bearing: a host with existing documents must inject its
historical digest function, or its identifier space forks. The default digest
is canonical for new documents.

### An entry of the provenance log

```ts
import { openStatement, signStatement, trustedKey } from "@inflexa-ai/prov-kernel";

const signed = await signStatement(signer, {
    kind: "entry",
    predicate: { origin, analysisId, eventId: "run-1/started", scope: "run:run-1", order: 0, delta: JSON.parse(json) },
});
const key = await trustedKey(publicKeyJwk); // refuses a weak key
if (signed.isErr() || key.isErr()) throw new Error("no entry");

const envelope = new TextEncoder().encode(signed.value);
const opened = await openStatement(envelope, [key.value]); // the content comes out only under a trusted key
```

Each call gives a `Result` of neverthrow. A test of a recorder can use the
in-memory log in place of the log service:
`import { createMemoryLog } from "@inflexa-ai/prov-kernel/memory_log"`. It
has the bounds and the identity rule of the service, and the refusal codes for
an entry and for a request. It has no code for the state of a log or of a key,
for example a revoked key.

### The document of a log

`applyProvEventDelta(model, event)` gives the `delta` of one event.
`divideDelta(delta)` refuses a delta that no reader can fold, and it divides a
large one. Call it for each delta before you sign it, and put each `part` into
the entry with its `delta`.

A reader makes the document from the entries of one analysis. It can add them in
each order and one page at a time:

```ts
import { createFoldV1 } from "@inflexa-ai/prov-kernel";

const fold = createFoldV1();
for (const { kind, predicate } of statements)
    if (kind === "entry" && predicate.analysisId === analysisId) fold.add(predicate);
const result = fold.result(); // { document, amended }, or the reason of a refusal
```

Here `statements` holds the results of `openStatement` with the keys that you
trust, thus each entry has a valid signature. To do the check of a snapshot, add
the entries through its `throughSeq`.

`createFoldV1(snapshot)` starts from the document of a snapshot. If a later
entry changes a value of the snapshot, the result is the error `history`: fold
the entries from the first leaf. The rules are in "The fold" of the
[log vectors](https://github.com/inflexa-ai/inflexa/tree/main/prov-kernel/vectors).

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
