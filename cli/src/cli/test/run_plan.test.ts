import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { insertAnchor } from "../../db/primary_mutation.ts";
import { env } from "../../lib/env.ts";
import { asStr256 } from "../../lib/types.ts";
import { runCliAsync } from "../../test_support/cli.ts";
import { attachTestSource, insertTestAnalysis } from "../../test_support/db.ts";
import { cliServerScope } from "../../test_support/server.ts";

const e2e = cliServerScope();

describe("inflexa run --plan (e2e)", () => {
    test("a project with no staged source refuses before the boot, and the run stages nothing (scenario: A project with no staged source refuses the launch)", async () => {
        const dir = e2e.tmp("inflexa-run-plan-");
        const data = join(dir, "data");
        mkdirSync(data);
        writeFileSync(join(data, "counts.csv"), "gene,count\nTP53,12\n");
        const plan = join(dir, "plan.json");
        writeFileSync(plan, "{}");
        insertAnchor({ id: "anc1", createdAt: 1, updatedAt: 1, cachedPath: dir, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({
            id: "ana1",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            name: asStr256("Liver"),
            slug: "liver",
            anchorId: "anc1",
            projectId: "p1",
        });
        // A source that no pass staged: the run must not stage it.
        const sourceId = attachTestSource("ana1", data, true);

        const result = await runCliAsync(["run", "ana1", "--plan", plan], { env: e2e.server().childEnv });

        expect(result.exitCode).toBe(1);
        expect(`${result.stdout}${result.stderr}`).toContain('The project of "Liver" has no staged Local files.');
        expect(existsSync(join(env.sourcesDir, sourceId))).toBe(false);
    });
});
