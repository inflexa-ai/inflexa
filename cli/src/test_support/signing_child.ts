import * as fs from "node:fs";
import { mock } from "bun:test";

// A child process has no test preload, and the key reader calls `JSON.parseWith`.
import "../extensions/index.ts";

// The child of `modules/prov/test/signing.test.ts`: a first start on the key file of the first argument, in its own process.
// With no more arguments, it waits for its stdin and then prints the public key. With a function of `node:fs` and
// `before` or `after`, it prints the call and kills itself there. With `refused`, it prints the type of the refusal.

const [, , file, call, when] = process.argv;
if (file === undefined) throw new Error("signing_child.ts needs the path of a key file");

if (call === "fsyncSync" || call === "linkSync") {
    const real = { ...fs };
    const original: (...args: never[]) => void = real[call];
    await mock.module("node:fs", () => ({
        ...real,
        [call]: (...args: never[]) => {
            if (when === "after") original(...args);
            fs.writeSync(1, `killed at ${call}\n`);
            process.kill(process.pid, "SIGKILL");
        },
    }));
}

// Loaded after the mock, thus the module binds the function that kills.
const { loadOrGenerateKeypair, resetSigningForTests } = await import("../modules/prov/signing.ts");
resetSigningForTests(file);
if (call === undefined) {
    console.log("ready");
    await Bun.stdin.text();
}
if (call === "refused") {
    console.log((await loadOrGenerateKeypair())._unsafeUnwrapErr().type);
    process.exit(0);
}
const { publicKey } = (await loadOrGenerateKeypair())._unsafeUnwrap();
console.log((await crypto.subtle.exportKey("jwk", publicKey)).x);
