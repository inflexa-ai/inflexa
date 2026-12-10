import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { CONNECTOR_TOOLS, CONNECTORS } from "../../connectors/registry.js";
import { CONNECTOR_METADATA } from "../connectors.js";

describe("the connector metadata", () => {
    it("has one tool factory for each connector, and no factory with no metadata", () => {
        expect(Object.keys(CONNECTOR_TOOLS).sort()).toEqual(CONNECTOR_METADATA.map((connector) => connector.id).sort());
        expect([...CONNECTORS.keys()]).toEqual(CONNECTOR_METADATA.map((connector) => connector.id));
    });

    it("gives each connector its links and what an agent can do with it", () => {
        for (const connector of CONNECTOR_METADATA) {
            expect({ id: connector.id, website: URL.canParse(connector.links.website), docs: URL.canParse(connector.links.docs) }).toEqual({
                id: connector.id,
                website: true,
                docs: true,
            });
            expect(connector.capabilities.length, connector.id).toBeGreaterThan(0);
        }
    });

    it("gives each connector a name for a person, and no two connectors the same name", () => {
        const names = CONNECTOR_METADATA.map((connector) => connector.name);
        expect(names.filter((name) => name.trim() === "")).toEqual([]);
        expect(new Set(names).size).toBe(names.length);
        expect(CONNECTOR_METADATA.find((connector) => connector.id === "chembl")?.name).toBe("ChEMBL");
    });

    it("imports no module at runtime, thus a browser loads it", () => {
        const source = readFileSync(new URL("../connectors.ts", import.meta.url), "utf8");
        expect(source.split("\n").filter((line) => line.startsWith("import ") && !line.startsWith("import type "))).toEqual([]);
    });
});
