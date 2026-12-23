import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { parsedJson } from "../../../test_support/json.ts";
import { idleBoot } from "../../../test_support/server.ts";
import { fsRoutes } from "../fs.ts";

// The files belong to the harness: `harness/sample-project/` (its sample-project spec).
const PROJECT = fileURLToPath(new URL("../../../../../harness/sample-project/", import.meta.url));

const manifestSchema = z.object({
    entries: z.array(
        z.object({
            members: z.array(z.object({ path: z.string(), size: z.number(), sha256: z.string() })),
        }),
    ),
});
const listSchema = z.object({
    entries: z.array(z.object({ path: z.string(), type: z.enum(["file", "folder", "symlink"]) })),
    total: z.number(),
});

test("the local server lists and gives each file of the sample project, for each name and size", async () => {
    const routes = fsRoutes(idleBoot());
    const root = realpathSync(join(PROJECT, "files"));
    const files: string[] = [];
    const folders = [root];
    let pages = 0;
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
        let seen = 0;
        for (let page = 0, total = 1; seen < total; page += 1) {
            const response = await routes.request(
                `/list?${new URLSearchParams({ path: folder, hidden: "true", page: String(page), perPage: "10" }).toString()}`,
            );
            expect(response.status).toBe(200);
            const list = listSchema.parse(await response.json());
            expect(list.entries).not.toBeEmpty();
            expect(list.entries.length).toBeLessThanOrEqual(10);
            total = list.total;
            seen += list.entries.length;
            pages = Math.max(pages, page + 1);
            for (const { path, type } of list.entries) (type === "folder" ? folders : files).push(path);
        }
    }

    expect(pages).toBeGreaterThan(1);

    const given = [];
    for (const path of files) {
        const response = await routes.request(`/read?${new URLSearchParams({ path }).toString()}`);
        expect(response.status).toBe(200);
        const bytes = Buffer.from(await response.arrayBuffer());
        given.push({
            path: relative(root, path).replaceAll(sep, "/"),
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
        });
    }

    const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : 1);
    const { entries } = parsedJson(readFileSync(join(PROJECT, "manifest.json"), "utf8"), manifestSchema);
    expect(given.sort(byPath)).toEqual(entries.flatMap(({ members }) => members).sort(byPath));
});
