import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolCallRecord, withToolCallRecord } from "../../define-tool.js";
import { createRenderTemplateTool, renderTemplateFiles } from "../render-template.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

const TEMPLATE_MD = [
    "---",
    "name: my-deseq2",
    "description: Run two-group DESeq2.",
    "entrypoint: run.R",
    "parameters:",
    "  - name: counts_path",
    "    description: The counts matrix.",
    "  - name: alpha",
    "    type: number",
    "    default: 0.05",
    "    description: The threshold.",
    "---",
    "",
    "# Custom DESeq2",
    "",
].join("\n");
const RUN_R = "counts_path <- {{counts_path}}\nalpha <- {{alpha}}\n";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("renderTemplateFiles", () => {
    it("renders the entrypoint with the sample values and the defaults", () => {
        const rendered = renderTemplateFiles({ "TEMPLATE.md": TEMPLATE_MD, "run.R": RUN_R }, { counts_path: "/a/counts.csv" });

        if (rendered.kind !== "rendered" || !("ok" in rendered.render)) throw new Error(`expected a render, got ${JSON.stringify(rendered)}`);
        expect(rendered.template.id).toBe("my-deseq2");
        expect(rendered.render.script).toBe('counts_path <- "/a/counts.csv"\nalpha <- 0.05\n');
    });

    it("gives the gaps of a template with a marker that no parameter declares", () => {
        const rendered = renderTemplateFiles({ "TEMPLATE.md": TEMPLATE_MD, "run.R": `${RUN_R}batch <- {{batch}}\n` }, {});

        expect(rendered.kind).toBe("gaps");
        if (rendered.kind !== "gaps") throw new Error("unreachable");
        expect(rendered.gaps.map((gap) => gap.reference)).toContain("batch");
    });

    it("refuses a directory with no TEMPLATE.md", () => {
        expect(renderTemplateFiles({ "run.R": RUN_R }, {})).toEqual({ kind: "refused", refusal: { reason: "no_entry", entry: "TEMPLATE.md" } });
    });

    it("gives the slot values that the template refuses", () => {
        const rendered = renderTemplateFiles({ "TEMPLATE.md": TEMPLATE_MD, "run.R": RUN_R }, { counts_path: "/a/counts.csv", alpha: "high" });

        if (rendered.kind !== "rendered" || "ok" in rendered.render) throw new Error(`expected a refusal, got ${JSON.stringify(rendered)}`);
        expect(rendered.render.issues.map((issue) => issue.slot)).toEqual(["alpha"]);
    });
});

describe("render_template", () => {
    async function workspace() {
        const root = await mkdtemp(join(tmpdir(), "render-template-"));
        roots.push(root);
        return {
            root,
            fs: createWorkspaceFilesystem(
                diskReads({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot: () => Promise.resolve(root) }),
            ),
        };
    }

    it("renders a template directory of the workspace", async () => {
        const { root, fs } = await workspace();
        await mkdir(join(root, "templates", "my-deseq2", "lib"), { recursive: true });
        await writeFile(join(root, "templates", "my-deseq2", "TEMPLATE.md"), TEMPLATE_MD);
        await writeFile(join(root, "templates", "my-deseq2", "run.R"), RUN_R);
        await writeFile(join(root, "templates", "my-deseq2", "lib", "helpers.R"), "helper <- function() 1\n");

        const out: unknown = (
            await createRenderTemplateTool(fs).execute({ path: "templates/my-deseq2", slots: { counts_path: "/a/counts.csv" } }, makeToolContext().ctx)
        )._unsafeUnwrap();

        const shown = {
            status: "rendered",
            language: "R",
            entrypoint: "run.R",
            script: 'counts_path <- "/a/counts.csv"\nalpha <- 0.05\n',
            files: ["lib/helpers.R"],
            slots: [
                { name: "counts_path", value: "/a/counts.csv", source: "caller" },
                { name: "alpha", value: 0.05, source: "default" },
            ],
        };
        expect(out).toEqual(withToolCallRecord(shown, readToolCallRecord(out)));
    });

    it("gives an error for a path that is not a directory of the analysis", async () => {
        const { fs } = await workspace();

        const out = await createRenderTemplateTool(fs).execute({ path: "templates/none" }, makeToolContext().ctx);

        expect(out._unsafeUnwrapErr().error).toContain("templates/none");
    });
});
