import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allCases } from "../cases/index.js";
import { pictureRefusal } from "../lib/provider.js";

const caseOf = (id: string) => allCases.filter((one) => one.id === id);

test("a run of a picture case does not start on a connection with no pictures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-provider-"));
    try {
        const file = join(dir, "provider.json");
        // Port 1 has no server, thus a run that starts reaches no model.
        await writeFile(file, JSON.stringify({ kind: "openai", baseURL: "http://127.0.0.1:1/v1", model: "eval", apiKey: "none" }));
        const args = ["run", "--provider", file, "--case", "picture-look", "--trials", "1", "--timeout", "2", "--out", join(dir, "out.json")];
        // The CLI refuses its own paths under `bun test`, thus the child gets a home of its own and runs as a person runs it.
        const home = { XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"), INFLEXA_DATA_DIR: join(dir, "inflexa") };
        const env = { ...process.env, ...home, NODE_ENV: "production", INFLEXA_BROWSER: "never" };
        const child = Bun.spawn(["bun", "main.ts", ...args], { cwd: join(import.meta.dirname, ".."), env, stdout: "pipe", stderr: "pipe" });
        const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
        expect(stderr).toContain("the connection carries no pictures, and the agent of these cases can look at one: picture-look.");
        expect(stderr).not.toContain("1 cases x 1 trials");
        expect(code).toBe(2);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}, 30_000);

test("each case of an agent that can look needs the pictures, and a planner case does not", () => {
    const blind = { capabilities: { toolCalling: true, imageToolResults: false } };
    expect(pictureRefusal(caseOf("table-significant-genes-held-out"), blind)).toContain("table-significant-genes-held-out");
    expect(pictureRefusal(caseOf("report-look-before-record"), blind)).toContain("report-look-before-record");
    expect(pictureRefusal(caseOf("plan-routes-immune-profiling"), blind)).toBeUndefined();
    expect(pictureRefusal(allCases, { capabilities: { toolCalling: true, imageToolResults: true } })).toBeUndefined();
});
