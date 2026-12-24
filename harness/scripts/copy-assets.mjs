// Write the runtime assets into dist/ that `tsc` does not emit.
import { cp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// The sandbox decoder is a Python file in src/. This replaces the emitted module that reads the file with a module
// that holds its text, because a bundler carries only modules (src/input-scan/container-readout-source.ts).
const decoder = await readFile(join(root, "src", "input-scan", "decoder", "container_readout.py"), "utf8");
await writeFile(join(root, "dist", "input-scan", "container-readout-source.js"), `export const CONTAINER_READOUT_SOURCE = ${JSON.stringify(decoder)};\n`);

// The QuickJS wasm of `run_script` ships beside the worker entry, thus a host that bundles the harness can embed
// both (src/tools/script/run-script.ts, `ScriptRuntime`). It resolves the way pi-codemode resolves it.
const codemode = createRequire(import.meta.resolve("@earendil-works/pi-codemode"));
await cp(codemode.resolve("quickjs-wasi/quickjs.wasm"), join(root, "dist", "tools", "script", "quickjs.wasm"));
