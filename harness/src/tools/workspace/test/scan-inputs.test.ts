import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { INDEX_ROOT_FILES_DIR } from "../../../workspace/disk-roots.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createScanInputsTool } from "../scan-inputs.js";

let base: string;

beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "scan-inputs-"));
    await mkdir(join(base, "source", INDEX_ROOT_FILES_DIR, "vcf"), { recursive: true });
    await mkdir(join(base, "analysis"));
    await writeFile(join(base, "source", INDEX_ROOT_FILES_DIR, "vcf", "S001.vcf"), "##fileformat=VCFv4.2\n");
    await writeFile(join(base, "source", INDEX_ROOT_FILES_DIR, "samples.csv"), "id\n1\n");
});

afterAll(async () => {
    await rm(base, { recursive: true, force: true });
});

describe("scan_inputs", () => {
    it("scans the folder of the project that its `/project/...` path names, and no file beside it", async () => {
        const workspaceFs = createWorkspaceFilesystem(
            diskReads({
                resolveWorkspaceRoot: () => Promise.resolve(join(base, "analysis")),
                resolveProjectView: () =>
                    Promise.resolve({
                        project: { indexRoots: [{ indexRootId: "src1", name: "Source", root: { hostPath: join(base, "source") }, protected: false }] },
                        output: null,
                        outputsProtected: false,
                        siblings: [],
                    }),
            }),
        );
        const { ctx } = makeToolContext();

        const scan = (await createScanInputsTool({ workspaceFs, analysisId: "an-1" }).execute({ path: "/project/src1/vcf" }, ctx))._unsafeUnwrap();

        expect(scan).toMatchObject({ path: "/project/src1/vcf", fileCount: 1 });
        expect(scan.manifest).not.toContain("samples.csv");
    });
});
