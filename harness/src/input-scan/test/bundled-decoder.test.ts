/** The header readout of a host that bundles the built package into one file, as a compiled binary does. */

import { describe, expect, it } from "bun:test";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { leaseOverClient } from "../../sandbox/__fixtures__/leases.js";
import type { SandboxClient } from "../../sandbox/client.js";
import type { ExecRequest } from "../../sandbox/types.js";
import { memoryWorkspace } from "../../workspace/__fixtures__/read-access.js";
import type * as Enrich from "../enrich.js";

const HARNESS = join(import.meta.dir, "../../..");

describe("a bundled host", () => {
    it("runs the decoder of the package on an h5ad file", async () => {
        await using folder = await mkdtempDisposable(join(tmpdir(), "bundled-decoder-"));
        await Bun.build({ entrypoints: [join(HARNESS, "dist/input-scan/enrich.js")], target: "bun", outdir: folder.path });
        // SAFETY: the bundle holds the module that the type names.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the exports of a bundle have no static type
        const { readHeaders } = (await import(pathToFileURL(join(folder.path, "enrich.js")).href)) as typeof Enrich;

        const commands: (readonly string[])[] = [];
        const client: SandboxClient = {
            ...makeFakeSandboxClient(),
            exec(_ref: unknown, request: ExecRequest) {
                commands.push(request.command);
                const stdout = JSON.stringify({ path: "/a1/data/cells.h5ad", fields: { rootKeyCount: 5 } });
                return Promise.resolve({ execId: "wf:1", exitCode: 0, stdout, stderr: "", durationMs: 1, timedOut: false });
            },
        };
        const readouts = await readHeaders({
            targets: [{ path: "data/cells.h5ad", format: "h5ad" }],
            session: makeSession(),
            fs: memoryWorkspace({}).fs,
            lease: leaseOverClient(client, { sandboxId: "s1", host: "127.0.0.1", port: 8080, backend: "docker" }),
            mountRoot: "/a1",
            emit: async () => {},
        });

        // `bun run build` writes `dist/`. After a change of the Python file, an old `dist/` fails here.
        const decoder = await readFile(join(HARNESS, "src/input-scan/decoder/container_readout.py"), "utf8");
        expect(commands).toEqual([["python3", "-c", decoder, "/a1/data/cells.h5ad"]]);
        expect(readouts.get("data/cells.h5ad")).toEqual({ path: "data/cells.h5ad", fields: { rootKeyCount: 5 }, unavailable: undefined });
    });
});
