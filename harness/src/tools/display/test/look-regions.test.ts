import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import type { RegionPlace } from "../../../contracts/file-regions.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { makeFileRegion } from "../../../state/file-regions.js";
import { memoryHost } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { messageWith } from "../__fixtures__/open-view.js";
import { createLookTool } from "../look.js";

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => ({ pool, drop } = await withSchema("look_regions")));
afterAll(() => drop());

const TABLE = "gene,x,y\nISG15,1,2\nMYC,2,3\nTP53,3,4\n";

describe("look at a chart of a table with saved regions", () => {
    async function leftOut(path: string, more: object = {}): Promise<unknown> {
        const { host } = memoryHost({ "de.csv": TABLE, "other.csv": TABLE }, {}, { "de.csv": "key-de", "other.csv": "key-other" });
        const workspaceFs = createWorkspaceFilesystem({ files: host, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) });
        const tool = createLookTool({ pool, workspaceFs, resolveAsset: resolveReportAssetFromInstallation });
        const { ctx } = makeToolContext();
        const session = makeSession({ scope: { kind: "analysis", analysisId: "analysis-001", projectId: "p-look" } });
        const view = tool.inputSchema.parse({ view: { kind: "table", path, chart: { type: "scatter", x: "x", y: "y" }, ...more } });
        const result = (await tool.execute(view, { ...ctx, session, messages: messageWith() }))._unsafeUnwrap();
        if (result.outcome !== "looked") throw new Error(result.reason);
        return result.leftOut ?? [];
    }

    it("scenario: A chart with saved regions", async () => {
        const place: RegionPlace = { kind: "table", sheet: null, nameColumn: "gene", rule: { kind: "values", column: "gene", values: ["MYC"] } };
        const file = { projectId: "p-look", fileKey: "key-de" };
        (await makeFileRegion(pool, file, { author: "grace", byAgent: false, region: { name: "Mine", versionTag: "v1", place } }))._unsafeUnwrap();

        expect(await leftOut("de.csv")).toEqual(["saved regions"]);
        expect(await leftOut("de.csv", { hideRegions: true })).toEqual([]);
        expect(await leftOut("other.csv")).toEqual([]);
    });
});
