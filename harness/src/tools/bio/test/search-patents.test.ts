import { afterEach, describe, expect, it } from "bun:test";
import { requestUrlText } from "../../../lib/test/request-url.js";
import { z } from "zod";

import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readFixture } from "../../lib/__fixtures__/fixture-runner.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { createSearchPatentsTool } from "../search-patents.js";
import { presentAt } from "../../../lib/present.js";

const realFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = realFetch;
});

/** A `fetch` test double: the callable plus the `preconnect` member that `typeof fetch` carries. */
function fetchDouble(run: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
    return Object.assign(run, { preconnect: fetch.preconnect });
}

type SeenRequest = {
    readonly url: URL;
    readonly body: unknown;
};

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Route a stubbed fetch by URL substring, and record each request. Unmatched URLs 404. */
const PatentLookupSchema = z.object({ data: z.array(z.json()) });

function stubFetch(routes: Array<[string, () => Response]>): SeenRequest[] {
    const seen: SeenRequest[] = [];
    globalThis.fetch = fetchDouble((input, init) => {
        const request: SeenRequest = {
            url: new URL(requestUrlText(input)),
            body: typeof init?.body === "string" ? parseJsonAs(init.body, z.json()) : undefined,
        };
        seen.push(request);
        for (const [needle, make] of routes) {
            if (request.url.toString().includes(needle)) return Promise.resolve(make());
        }
        return Promise.resolve(json({ error: { status: 404, code: "NOT_FOUND", message: "unrouted" } }, 404));
    });
    return seen;
}

const tool = createSearchPatentsTool({ apiKey: () => Promise.resolve("amass_test") });

/** Parse the input the way the loop does, thus the defaults of the schema apply. */
async function run(input: Record<string, unknown>) {
    const { ctx } = makeToolContext();
    // `Tool` erases the schema generic, so `parse` hands back `unknown`; the schema
    // and the execute input type come from one declaration in the tool module.
    return tool.execute(tool.inputSchema.parse(input), ctx);
}

const PATENT = "AMPC_EzkKarMF7cIFSt3SZg13CV1tr3M";

describe("search_patents — action 'search'", () => {
    it("asks for no claims and no description, and joins a list filter with commas", async () => {
        const seen = stubFetch([["/patentcore/records?", () => json(readFixture("amass", "patent-search.json"))]]);

        const result = (await run({ query: "imatinib mesylate crystal", assignee: ["Novartis", "Natco"], countryCode: ["US", "CN"] }))._unsafeUnwrap();

        const params = presentAt(seen, 0).url.searchParams;
        expect(params.getAll("include")).toEqual([]);
        expect(params.get("assignee")).toBe("Novartis,Natco");
        expect(params.get("countryCode")).toBe("US,CN");
        expect(params.get("limit")).toBe("10");
        if (!("patents" in result)) throw new Error("expected a search answer");
        expect(presentAt(result.patents, 0).publicationNumber).toBe("CN-103570677-A");
        expect(result.patents[0]).not.toHaveProperty("claims");
    });

    it("rejects a limit above 20", () => {
        expect(tool.inputSchema.safeParse({ query: "imatinib", limit: 21 }).success).toBe(false);
    });

    it("states the YYYY-MM-DD shape of each date filter in the JSON Schema of the input", () => {
        const names = [
            "minPublicationDate",
            "maxPublicationDate",
            "minFilingDate",
            "maxFilingDate",
            "minPriorityDate",
            "maxPriorityDate",
            "minGrantDate",
            "maxGrantDate",
        ];
        const properties = z.toJSONSchema(tool.inputSchema).properties;
        for (const name of names) {
            expect(properties).toMatchObject({ [name]: { pattern: "^\\d{4}-\\d{2}-\\d{2}$" } });
        }
    });

    it("accepts a YYYY-MM-DD date filter and rejects any other text shape", () => {
        expect(tool.inputSchema.safeParse({ query: "imatinib", minPublicationDate: "2026-08-24" }).success).toBe(true);
        expect(tool.inputSchema.safeParse({ query: "imatinib", minPublicationDate: "26-08-24" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ query: "imatinib", minPublicationDate: "2026/08/24" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ query: "imatinib", maxGrantDate: "2026-08-2a" }).success).toBe(false);
    });
});

describe("search_patents — action 'details'", () => {
    it("resolves a publication number, then asks for the claims only when told to", async () => {
        const lookup = PatentLookupSchema.parse(readFixture("amass", "patent-lookup.json"));
        const seen = stubFetch([
            ["/patentcore/records/lookup", () => json({ data: [lookup.data[0]] })],
            [`/patentcore/records/${PATENT}`, () => json(readFixture("amass", "patent-record.json"))],
        ]);

        const result = (await run({ action: "details", publicationNumber: "CN-103570677-A", includeClaims: true }))._unsafeUnwrap();

        expect(presentAt(seen, 0).body).toEqual({ items: [{ publicationNumber: "CN-103570677-A" }] });
        expect(presentAt(seen, 1).url.searchParams.getAll("include")).toEqual(["claims"]);
        expect(result).toMatchObject({ status: "found", patent: { amassId: PATENT, claims: "" } });
    });

    it("gives the candidates of an application number with two publications", async () => {
        const lookup = PatentLookupSchema.parse(readFixture("amass", "patent-lookup.json"));
        const seen = stubFetch([["/patentcore/records/lookup", () => json({ data: [lookup.data[1]] })]]);

        const result = (await run({ action: "details", applicationNumber: "CN-201310332334-A" }))._unsafeUnwrap();

        expect(result).toEqual({ status: "ambiguous", candidates: ["AMPC_VqlmWsgcRLp4IrwXtNg7n4bp0RT", PATENT] });
        expect(seen).toHaveLength(1);
    });

    it("gives not_found for an in-band lookup miss, with no get request", async () => {
        const lookup = PatentLookupSchema.parse(readFixture("amass", "patent-lookup.json"));
        const seen = stubFetch([["/patentcore/records/lookup", () => json({ data: [lookup.data[2]] })]]);

        const result = (await run({ action: "details", publicationNumber: "US-0000000-B2" }))._unsafeUnwrap();

        expect(result).toEqual({ status: "not_found" });
        expect(seen).toHaveLength(1);
    });

    it("takes exactly one identifier", () => {
        expect(tool.inputSchema.safeParse({ action: "details", amassId: PATENT, publicationNumber: "US-1-B2" }).success).toBe(false);
    });
});

describe("search_patents — the key", () => {
    it("throws terminally with no key, before a request goes to Amass", async () => {
        const seen = stubFetch([]);
        const keyless = createSearchPatentsTool({ apiKey: () => Promise.resolve("") });
        const { ctx } = makeToolContext();
        // `parse` hands back `unknown` (`Tool` erases the schema generic); the input type and the schema share one declaration.
        await expect(keyless.execute(keyless.inputSchema.parse({ query: "imatinib" }), ctx)).rejects.toThrow("AMASS_API_KEY");
        expect(seen).toHaveLength(0);
    });

    it("throws on a rejected key, never an empty result", async () => {
        stubFetch([["/patentcore/records?", () => json({ error: { status: 401, code: "UNAUTHORIZED", message: "Unauthorized" } }, 401)]]);
        await expect(run({ query: "imatinib" })).rejects.toThrow("AMASS_API_KEY");
    });
});
