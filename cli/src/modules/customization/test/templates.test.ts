import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "bun:test";

import { customizationFixture } from "../../../test_support/customization.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { customizationRoutes } from "../../../server/routes/customization.ts";
import { createCustomizationService } from "../service.ts";
import { createDirectoryTemplateCatalog, MAX_TEMPLATE_FILE_BYTES, PIN_MARKER } from "../template_files.ts";

function writeSampleTemplateDir(root: string, name: string, opts: { alphaDefault?: number; body?: string } = {}): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const alpha = opts.alphaDefault ?? 0.05;
    writeFileSync(
        join(dir, "TEMPLATE.md"),
        [
            "---",
            `name: ${name}`,
            "description: Custom DE analysis template.",
            "packages: [DESeq2]",
            "realizes: [M-0001]",
            "parameters:",
            "  - name: counts_path",
            "    description: Counts CSV path",
            "  - name: alpha",
            "    type: number",
            `    default: ${String(alpha)}`,
            "---",
            "",
            opts.body ?? "# Custom DE\n\nExpects raw counts.",
        ].join("\n"),
    );
    writeFileSync(join(dir, "run.R"), "counts <- read.csv({{counts_path}})\nalpha <- {{alpha}}\nsource('helpers.R')\n");
    writeFileSync(join(dir, "helpers.R"), "helper_fn <- function(x) x\n");
    return dir;
}

describe("custom templates — catalog, service, and freeze-at-pin", () => {
    it("imports, edits unpinned in place, freezes on pin, bumps to v2 on replace/edit, exports, renders, and blocks pinned removal", async () => {
        const fixture = customizationFixture();
        const service = createCustomizationService(fixture.opts);
        const catalog = createDirectoryTemplateCatalog(fixture.templatesDir);

        const srcDir = writeSampleTemplateDir(join(fixture.root, "staging"), "my-de", { alphaDefault: 0.05 });

        // Dry-run render a local folder before import.
        const preview = await awaitOk(service.renderTemplate({ target: srcDir, slots: { counts_path: "/a/counts.csv" } }));
        expect(preview.ok).toBe(true);
        if (preview.ok) {
            expect(preview.script).toContain('read.csv("/a/counts.csv")');
            expect(preview.script).toContain("alpha <- 0.05");
            expect(preview.files).toEqual([{ path: "helpers.R", content: "helper_fn <- function(x) x\n" }]);
        }
        // storedOnly=true must refuse directory paths and unpinned references.
        expect((await service.renderTemplate({ target: srcDir, storedOnly: true, slots: { counts_path: "/a/counts.csv" } }))._unsafeUnwrapErr()).toMatchObject({
            type: "invalid_template",
        });

        // Import creates v1.
        const imported = await awaitOk(service.importTemplate(srcDir));
        expect(imported.id).toBe("my-de");
        expect(imported.version).toBe(1);
        expect(imported.ref).toBe("custom/my-de@1");
        expect(imported.invalid).toBe(false);
        expect(imported.pinned).toBe(false);

        // Second import without --replace conflicts.
        expect((await service.importTemplate(srcDir))._unsafeUnwrapErr()).toEqual({ type: "template_exists", id: "my-de" });

        // Replace while unpinned overwrites v1 in place and keeps backup.
        const srcDirV1Edit = writeSampleTemplateDir(join(fixture.root, "staging-edit"), "my-de", { alphaDefault: 0.01 });
        const replaced = await awaitOk(service.importTemplate(srcDirV1Edit, { replace: true }));
        expect(replaced.version).toBe(1);
        expect(replaced.previous).toBeDefined();

        // Catalog lists latest valid version and pins v1.
        const listed = await catalog.list();
        expect(listed.map((t) => `${t.id}@${String(t.version)}`)).toEqual(["my-de@1"]);
        await catalog.pin("my-de", 1);
        expect(existsSync(join(fixture.templatesDir, "my-de", "1", PIN_MARKER))).toBe(true);

        // Replace after pin creates v2 and leaves v1 intact.
        const srcDirV2 = writeSampleTemplateDir(join(fixture.root, "staging-v2"), "my-de", { alphaDefault: 0.1 });
        const bumped = await awaitOk(service.importTemplate(srcDirV2, { replace: true }));
        expect(bumped.version).toBe(2);
        expect(bumped.pinned).toBe(false);
        expect(bumped.versions.map((v) => `${String(v.version)}:${v.pinned ? "pinned" : "open"}`)).toEqual(["1:pinned", "2:open"]);

        const v1Catalog = await catalog.get("my-de", 1);
        const v2Catalog = await catalog.get("my-de", 2);
        expect(v1Catalog?.contract.parameters.find((p) => p.name === "alpha")?.default).toBe(0.01);
        expect(v2Catalog?.contract.parameters.find((p) => p.name === "alpha")?.default).toBe(0.1);

        // Pin v2, then writeTemplateFile copies v2 -> v3.
        await catalog.pin("my-de", 2);
        const helpersDigest = (await awaitOk(service.readTemplateFile("my-de", "helpers.R"))).digest;
        const wrote = await awaitOk(service.writeTemplateFile("my-de", "helpers.R", "helper_fn <- function(x) x + 1\n", helpersDigest));
        expect(wrote.version).toBe(3);
        expect(readFileSync(join(fixture.templatesDir, "my-de", "2", "helpers.R"), "utf8")).toBe("helper_fn <- function(x) x\n");
        expect(readFileSync(join(fixture.templatesDir, "my-de", "3", "helpers.R"), "utf8")).toBe("helper_fn <- function(x) x + 1\n");

        // Export omits .pinned marker.
        const exportDir = join(fixture.root, "exported");
        const exported = await awaitOk(service.exportTemplate("my-de", exportDir, { version: 1 }));
        expect(exported.version).toBe(1);
        expect(existsSync(join(exportDir, "TEMPLATE.md"))).toBe(true);
        expect(existsSync(join(exportDir, PIN_MARKER))).toBe(false);

        // Removing pinned template without force fails; with force succeeds.
        expect((await service.removeTemplate("my-de"))._unsafeUnwrapErr()).toEqual({ type: "template_pinned", id: "my-de", version: 1 });
        await awaitOk(service.removeTemplate("my-de", { force: true }));
        expect((await awaitOk(service.listTemplates())).templates).toEqual([]);
    });

    it("exposes template HTTP routes for list, import, render, file edit, and delete", async () => {
        const fixture = customizationFixture();
        const service = createCustomizationService(fixture.opts);
        const app = customizationRoutes(service);
        const srcDir = writeSampleTemplateDir(join(fixture.root, "http-src"), "http-de");

        const importRes = await app.request("/templates/import", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: srcDir }),
        });
        expect(importRes.status).toBe(201);

        const listRes = await app.request("/templates");
        expect(listRes.status).toBe(200);
        expect(await listRes.json()).toMatchObject({ templates: [{ id: "http-de", version: 1 }] });

        const renderRes = await app.request("/templates/render", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ target: "custom/http-de@1", slots: { counts_path: "/data/c.csv" } }),
        });
        expect(renderRes.status).toBe(200);
        expect(await renderRes.json()).toMatchObject({ ok: true, ref: "custom/http-de@1" });

        const helpersDigest = (await awaitOk(service.readTemplateFile("http-de", "helpers.R"))).digest;
        const putRes = await app.request("/templates/http-de/file", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "helpers.R", content: "helper_fn <- function(x) x * 2\n", baseDigest: helpersDigest }),
        });
        expect(putRes.status).toBe(200);
        expect(await putRes.json()).toMatchObject({ id: "http-de", version: 1, path: "helpers.R" });

        const delRes = await app.request("/templates/http-de", { method: "DELETE" });
        expect(delRes.status).toBe(200);
    });

    it("scenario: a file at the limit of the store — a template file of control characters at the limit is saved", async () => {
        const fixture = customizationFixture();
        const service = createCustomizationService(fixture.opts);
        const app = customizationRoutes(service);
        await awaitOk(service.importTemplate(writeSampleTemplateDir(join(fixture.root, "staging"), "limit-de")));
        // JSON writes each control character as six bytes, thus the body is above the default body limit.
        const content = "\u0001".repeat(MAX_TEMPLATE_FILE_BYTES);
        const helpersDigest = (await awaitOk(service.readTemplateFile("limit-de", "helpers.R"))).digest;

        const response = await app.request("/templates/limit-de/file", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "helpers.R", content, baseDigest: helpersDigest }),
        });

        expect(response.status).toBe(200);
        expect((await awaitOk(service.readTemplateFile("limit-de", "helpers.R"))).content).toBe(content);
    });
});
