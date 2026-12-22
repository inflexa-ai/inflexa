import { describe, expect, it } from "bun:test";

import { BUILTIN_AGENTS } from "../../catalog/builtins.js";
import { createInMemoryCatalog } from "../../catalog/memory.js";
import { resolveCatalog } from "../../catalog/resolve.js";
import { CredentialRefused } from "../../catalog/sign-in.js";
import type { CitationResolver } from "../../citations/types.js";
import { buildConnectorTools, liveSourcesOf } from "../build.js";
import { CONNECTORS, CONNECTOR_IDS } from "../registry.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";

const fakeResolver: CitationResolver = {
    resolveOne: () => Promise.reject(new Error("unused")),
    resolveMany: () => Promise.reject(new Error("unused")),
};

describe("connector registry", () => {
    it("gives each tool to exactly one connector", () => {
        const owners = new Map<string, string[]>();
        for (const connector of CONNECTORS.values()) {
            for (const tool of connector.tools({
                credential: () => Promise.resolve(undefined),
                endpoint: "http://127.0.0.1:1",
                citationResolver: fakeResolver,
            })) {
                owners.set(tool.id, [...(owners.get(tool.id) ?? []), connector.id]);
            }
        }
        for (const [tool, connectors] of owners) expect({ tool, connectors }).toEqual({ tool, connectors: [connectors[0] ?? ""] });
    });

    it("lets each default connector of each built-in agent resolve", () => {
        for (const agent of BUILTIN_AGENTS) {
            for (const id of agent.defaults.connectors)
                expect({ agent: agent.id, id, known: CONNECTORS.has(id) }).toEqual({ agent: agent.id, id, known: true });
        }
    });

    it("keeps the ids unique", () => {
        expect(new Set(CONNECTOR_IDS).size).toBe(CONNECTOR_IDS.length);
    });

    it("names the live lookups of the built-in executors", () => {
        const analyst = BUILTIN_AGENTS.find((agent) => agent.id === "analyst")?.defaults.connectors ?? [];
        const drugAnalyst = BUILTIN_AGENTS.find((agent) => agent.id === "drug-analyst")?.defaults.connectors ?? [];
        for (const source of ["gnomAD", "HumanBase tissue networks", "MyGene.info"]) expect(liveSourcesOf(analyst)).toContain(source);
        for (const source of ["ChEMBL", "FAERS"]) expect(liveSourcesOf(drugAnalyst)).toContain(source);
    });
});

describe("buildConnectorTools", () => {
    it("gives every tool of an attached connector and nothing else", async () => {
        const catalog = createInMemoryCatalog();
        const tools = buildConnectorTools(catalog, await resolveCatalog(catalog), ["context7", "chembl"], {});
        expect(tools.map((tool) => tool.id).sort()).toEqual(["chembl", "query_docs", "resolve_library_id"]);
    });

    it("leaves out a disabled connector", async () => {
        const catalog = createInMemoryCatalog({ connectors: [{ id: "chembl", enabled: false }] });
        const tools = buildConnectorTools(catalog, await resolveCatalog(catalog), ["chembl", "pubchem"], {});
        expect(tools.map((tool) => tool.id)).toEqual(["pubchem"]);
    });

    it("reads no credential at the build: each tool reads the credential of its slot at the call", async () => {
        const read: string[] = [];
        const base = createInMemoryCatalog({ connectors: [{ id: "comptox", enabled: true, credentials: { "epa-ccte": "epa-lab" } }] });
        const catalog = {
            ...base,
            credential: (name: string) => {
                read.push(name);
                return base.credential(name);
            },
        };
        const [comptox] = buildConnectorTools(catalog, await resolveCatalog(catalog), ["comptox"], {});
        expect(read).toEqual([]);

        await expect(comptox?.execute({ query: "benzene", dataset: "chemical" }, makeToolContext().ctx)).rejects.toBeInstanceOf(CredentialRefused);
        expect(read).toEqual(["epa-lab"]);
    });

    it("refuses the credential of the work at a call of a required slot with no value, thus the work pauses", async () => {
        const catalog = createInMemoryCatalog();
        const [patents] = buildConnectorTools(catalog, await resolveCatalog(catalog), ["patents"], {});
        await expect(patents?.execute({ action: "search", query: "kinase inhibitor" }, makeToolContext().ctx)).rejects.toBeInstanceOf(CredentialRefused);
    });

    it("gives no web search without an engine or an endpoint", async () => {
        const catalog = createInMemoryCatalog();
        expect(buildConnectorTools(catalog, await resolveCatalog(catalog), ["web-search"], {})).toEqual([]);
        const pointed = createInMemoryCatalog({ connectors: [{ id: "web-search", enabled: true, endpoint: "http://127.0.0.1:28437" }] });
        const tools = buildConnectorTools(pointed, await resolveCatalog(pointed), ["web-search"], {});
        expect(tools.map((tool) => tool.id)).toEqual(["web_search"]);
    });

    it("leaves out a tool that the host turns off, and keeps the other tools of the connector", async () => {
        const catalog = createInMemoryCatalog({ connectors: [{ id: "context7", enabled: true, disabledTools: ["query_docs"] }] });
        const tools = buildConnectorTools(catalog, await resolveCatalog(catalog), ["context7"], {});
        expect(tools.map((tool) => tool.id)).toEqual(["resolve_library_id"]);
    });

    it("lets a refused host credential reach the call", async () => {
        const base = createInMemoryCatalog();
        const catalog = { ...base, credential: () => Promise.reject(new CredentialRefused()) };
        const [comptox] = buildConnectorTools(catalog, await resolveCatalog(catalog), ["comptox"], {});
        await expect(comptox?.execute({ query: "benzene", dataset: "chemical" }, makeToolContext().ctx)).rejects.toBeInstanceOf(CredentialRefused);
    });
});
