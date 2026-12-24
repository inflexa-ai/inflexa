import { readFileSync } from "node:fs";

/**
 * The Python source of the sandbox readouts. The build writes the `dist/` module of this file with the text as a
 * literal (`scripts/copy-assets.mjs`), because a host that bundles the package carries its modules and no other file.
 */
export const CONTAINER_READOUT_SOURCE: string = readFileSync(new URL("./decoder/container_readout.py", import.meta.url), "utf8");
