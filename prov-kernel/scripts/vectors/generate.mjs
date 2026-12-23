#!/usr/bin/env node
// Writes the vector files. `node scripts/vectors/generate.mjs [directory]`, and the default directory is `vectors/`.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { bundle } from "./bundle.mjs";
import { dsse } from "./dsse.mjs";
import { keys } from "./keys.mjs";
import { leafRecord } from "./leaf_record.mjs";
import { predicates } from "./predicates.mjs";

const directory = process.argv[2] ?? fileURLToPath(new URL("../../vectors", import.meta.url));
const files = { "bundle.json": bundle, "dsse.json": dsse, "keys.json": keys, "leaf-record.json": leafRecord, "predicates.json": predicates };
for (const [name, make] of Object.entries(files)) writeFileSync(join(directory, name), `${JSON.stringify(make(), null, 2)}\n`);
