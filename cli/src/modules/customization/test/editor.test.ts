import { parseCustomizationItem, type CatalogSession } from "@inflexa-ai/harness";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";

import { customizationFixture, type CustomizationFixture } from "../../../test_support/customization.ts";
import { createFileCatalogEditor } from "../editor.ts";
import { createCustomizationService } from "../service.ts";

const session: CatalogSession = { identity: { user: "local" }, scope: { kind: "analysis", analysisId: "a1" }, auth: {} };
const USER = { kind: "user" } as const;

let fixture: CustomizationFixture;

beforeEach(() => {
    fixture = customizationFixture();
});

function editor() {
    return createFileCatalogEditor(createCustomizationService(fixture.opts));
}

describe("the catalog editor of Inflexa local", () => {
    test("gives only the personal library of the person", async () => {
        expect(await editor().targets(session)).toEqual([USER]);
    });

    test("writes a skill draft, publishes it, and attaches it to an agent, in the files of the install", async () => {
        const draft = parseCustomizationItem({
            kind: "skill",
            files: { "SKILL.md": "---\nname: plate-qc\ndescription: Read before you check a plate.\n---\n# Plate QC\n", "notes.md": "notes" },
        })._unsafeUnwrap();
        const catalogEditor = editor();

        const written = (await catalogEditor.writeDraft(session, USER, draft))._unsafeUnwrap();
        const published = (await catalogEditor.publish(session, USER, { kind: "skill", id: "plate-qc" }))._unsafeUnwrap();
        const setup = (await catalogEditor.editSetup(session, USER, { kind: "attach", agent: "analyst", attachment: "skill", name: "plate-qc" }))._unsafeUnwrap();

        expect(written).toMatchObject({ kind: "skill", id: "plate-qc", files: { "notes.md": "notes" } });
        expect(published.status).toBe("published");
        expect(readFileSync(join(fixture.userSkillsDir, "plate-qc", "notes.md"), "utf8")).toBe("notes");
        expect(setup.agents.find((agent) => agent.id === "analyst")?.skills).toContain("plate-qc");
    });

    test("refuses the publish of an agent draft with gaps, and the copy of a skill, because the install has one library", async () => {
        const catalogEditor = editor();
        const draft = parseCustomizationItem({
            kind: "agent",
            format: "inflexa",
            known: { builtinIds: new Set(), connectors: new Set(), mcpServers: new Set(), skills: new Set() },
            files: { "lab.md": "---\nname: lab\ndescription: Lab.\nskills: [absent]\n---\nWork.\n" },
        })._unsafeUnwrap();

        (await catalogEditor.writeDraft(session, USER, draft))._unsafeUnwrap();

        expect(existsSync(join(fixture.agentsDir, "lab.md"))).toBe(true);
        expect((await catalogEditor.publish(session, USER, { kind: "agent", id: "lab" }))._unsafeUnwrapErr().reason).toBe("invalid");
        expect((await catalogEditor.copy(session, { target: USER, item: { kind: "skill", id: "x" } }, USER))._unsafeUnwrapErr().reason).toBe("invalid");
    });

    test("copies an agent under a new id as a clone, and refuses a copy under the same id", async () => {
        const catalogEditor = editor();

        const copied = (await catalogEditor.copy(session, { target: USER, item: { kind: "agent", id: "analyst" } }, USER, "lab-analyst"))._unsafeUnwrap();
        const same = (await catalogEditor.copy(session, { target: USER, item: { kind: "agent", id: "analyst" } }, USER))._unsafeUnwrapErr();

        expect(copied).toMatchObject({ kind: "agent", id: "lab-analyst" });
        expect(existsSync(join(fixture.agentsDir, "lab-analyst.md"))).toBe(true);
        expect(same.reason).toBe("conflict");
    });

    test("writes the auth and the headers of an MCP server into the config", async () => {
        const catalogEditor = editor();
        const draft = { kind: "mcp-server", id: "lims", url: "https://lims.example/mcp", approval: "always", auth: "headers", headers: { authorization: "Bearer ${cred:lims}" } } as const;

        (await catalogEditor.writeDraft(session, USER, draft))._unsafeUnwrap();

        expect(fixture.config.mcp?.lims).toMatchObject({ type: "http", auth: "headers", headers: { authorization: "Bearer ${cred:lims}" } });
    });

    test("names the reason of a refusal of the service", async () => {
        const refusal = (await editor().read(session, USER, { kind: "skill", id: "absent" }))._unsafeUnwrapErr();
        expect(refusal.reason).toBe("not_found");
    });
});
