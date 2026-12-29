// A child process has no test preload, and the key reader calls `JSON.parseWith`.
import "../extensions/index.ts";

import { createProvLogStore } from "../modules/prov/log_store.ts";
import { loadOrGenerateKeypair, resetSigningForTests } from "../modules/prov/signing.ts";
import { signedEntry } from "./prov_log.ts";

// A child of `modules/prov/test/log_store.test.ts`: another process with the database and the key file of the test. It
// waits for its stdin, thus the children start together. Then it prints the origin, and appends its entries one by one.

const [, , keyFile, analysisId, name, count] = process.argv;
if (keyFile === undefined || analysisId === undefined || name === undefined)
    throw new Error("log_child.ts needs a key file, an analysis, a name of its events, and a count");

resetSigningForTests(keyFile);
const store = createProvLogStore(loadOrGenerateKeypair);
const keypair = (await loadOrGenerateKeypair())._unsafeUnwrap();
console.log("ready");
await Bun.stdin.text();
const origin = (await store.originOf(analysisId))._unsafeUnwrap();
console.log(origin);
for (let order = 0; order < Number(count); order++) {
    (await store.append(analysisId, [await signedEntry(keypair, { origin, analysisId, eventId: `${name} ${String(order)}`, order })]))._unsafeUnwrap();
}
