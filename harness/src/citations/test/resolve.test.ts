import { setTimeout as sleep } from "node:timers/promises";

import { Readable } from "node:stream";

import { describe, expect, it } from "bun:test";

import type { DownloadResponse, NetworkOpts } from "../../downloads/request.js";
import { createCrossrefClient } from "../clients/crossref.js";
import { createCitationResolver } from "../resolve.js";
import type { CitationRecord, CitationSource, CitationSourceClient, CitationSourceOutcome, CitationSourceRequest } from "../types.js";
import { presentAt } from "../../lib/present.js";

/** A `fetch` test double: the callable plus the `preconnect` member that `typeof fetch` carries. */
function fetchDouble(run: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
    return Object.assign(run, { preconnect: fetch.preconnect });
}

const SOURCES: readonly CitationSource[] = ["doi_registry", "crossref", "pubmed", "arxiv", "semantic_scholar"];

function noData(source: CitationSource, request: CitationSourceRequest): CitationSourceOutcome {
    return { source, operation: request.plan.operation, status: "no_data", requestCount: 1, records: [] };
}

function doiRecord(doi: string): CitationRecord {
    return { source: "doi_registry", sourceRecordId: doi, identifiers: { doi }, title: "Example study", year: 2021 };
}

function clientSet(
    handler: (source: CitationSource, request: CitationSourceRequest, signal?: AbortSignal) => Promise<CitationSourceOutcome>,
    counts: Partial<Record<CitationSource, number>> = {},
): CitationSourceClient[] {
    return SOURCES.map((source) => ({
        source,
        resolve: async (request, signal) => {
            counts[source] = (counts[source] ?? 0) + 1;
            return await handler(source, request, signal);
        },
    }));
}

/** The real Crossref client over a fetch that would fail the test if it were ever reached. */
function realCrossref(): CitationSourceClient {
    return createCrossrefClient({
        fetch: fetchDouble(() => {
            return Promise.reject(new Error("Crossref must not be called without an established registration agency"));
        }),
    });
}

function matchingHandler(source: CitationSource, request: CitationSourceRequest): Promise<CitationSourceOutcome> {
    if (source === "doi_registry") {
        const doi = request.normalized.identifiers.doi;
        if (doi === undefined) return Promise.reject(new Error("doi is absent"));
        return Promise.resolve({
            source,
            operation: request.plan.operation,
            status: "ok",
            requestCount: 1,
            records: [doiRecord(doi)],
            identifierEvidence: { type: "doi", identifier: doi, exists: true, registrationAgency: "Crossref", metadataAvailable: true },
        });
    }
    return Promise.resolve(noData(source, request));
}

describe("CitationResolver batch orchestration", () => {
    it("deduplicates normalized identifiers and reconstructs original input order", async () => {
        const counts: Partial<Record<CitationSource, number>> = {};
        const resolver = createCitationResolver({}, { clients: clientSet(matchingHandler, counts) });
        const results = await resolver.resolveMany([
            { citation: "DOI: 10.1000/EXAMPLE" },
            { citation: "PMID: 12345678" },
            { citation: "https://doi.org/10.1000/example" },
        ]);

        expect(results.map((result) => result.input.citation)).toEqual(["DOI: 10.1000/EXAMPLE", "PMID: 12345678", "https://doi.org/10.1000/example"]);
        expect(results[0]?.verdict).toBe("verified");
        expect(results[2]?.verdict).toBe("verified");
        expect(counts.doi_registry).toBe(1);
        expect(counts.pubmed).toBe(2);
    });

    it("preserves every caller's supplied values when normalized duplicates share work", async () => {
        const counts: Partial<Record<CitationSource, number>> = {};
        const resolver = createCitationResolver({}, { clients: clientSet(matchingHandler, counts) });

        const results = await resolver.resolveMany([
            { citation: "10.1000/example", title: "Example Study" },
            { citation: "10.1000/example", title: "EXAMPLE STUDY" },
        ]);

        expect(results.map((result) => result.input.title)).toEqual(["Example Study", "EXAMPLE STUDY"]);
        expect(counts.doi_registry).toBe(1);
    });

    it("uses a source batch method and preserves per-input mapping", async () => {
        let batchCalls = 0;
        const pubmed: CitationSourceClient = {
            source: "pubmed",
            resolve: (request) => Promise.resolve(noData("pubmed", request)),
            resolveMany: (requests) => {
                batchCalls += 1;
                try {
                    return Promise.resolve(
                        requests.map((request) => {
                            const pmid = request.normalized.identifiers.pmid;
                            if (pmid === undefined) throw new Error("pmid is absent");
                            return {
                                source: "pubmed",
                                operation: request.plan.operation,
                                status: "ok",
                                requestCount: 1,
                                records: [{ source: "pubmed", sourceRecordId: pmid, identifiers: { pmid }, title: `Paper ${pmid}` }],
                            };
                        }),
                    );
                } catch (err) {
                    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the rejection reason is the thrown value itself; the awaiter reads its identity, and a wrapper would erase it.
                    return Promise.reject(err);
                }
            },
        };
        const others = clientSet((source, request) => Promise.resolve(noData(source, request))).filter((client) => client.source !== "pubmed");
        const resolver = createCitationResolver({}, { clients: [...others, pubmed] });
        const results = await resolver.resolveMany([{ citation: "PMID: 111" }, { citation: "PMID: 222" }]);

        expect(batchCalls).toBe(1);
        expect(results.map((result) => result.candidates[0]?.records[0]?.sourceRecordId)).toEqual(["111", "222"]);
    });

    it("coalesces concurrent identical calls", async () => {
        const counts: Partial<Record<CitationSource, number>> = {};
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const clients = clientSet(async (source, request) => {
            if (source === "doi_registry") await gate;
            return matchingHandler(source, request);
        }, counts);
        const resolver = createCitationResolver({}, { clients });
        const first = resolver.resolveOne({ citation: "10.1000/example" });
        const second = resolver.resolveOne({ citation: "DOI:10.1000/EXAMPLE" });
        await Promise.resolve();
        release();
        await Promise.all([first, second]);
        expect(counts.doi_registry).toBe(1);
        expect(counts.crossref).toBe(1);
    });

    it("contains a source that answers a batch with the wrong number of outcomes", async () => {
        const pubmed: CitationSourceClient = {
            source: "pubmed",
            resolve: (request) => Promise.resolve(noData("pubmed", request)),
            resolveMany: (requests) => Promise.resolve([noData("pubmed", presentAt(requests, 0))]),
        };
        const others = clientSet(matchingHandler).filter((client) => client.source !== "pubmed");
        const resolver = createCitationResolver({}, { clients: [...others, pubmed] });

        const results = await resolver.resolveMany([{ citation: "10.1000/one" }, { citation: "10.1000/two" }]);

        expect(results.map((result) => result.sourceOutcomes.find((outcome) => outcome.source === "pubmed")?.status)).toEqual(["unavailable", "unavailable"]);
        expect(results.map((result) => result.sourceOutcomes.find((outcome) => outcome.source === "doi_registry")?.status)).toEqual(["ok", "ok"]);
    });

    it("contains a source that throws without failing the entries it never touched", async () => {
        const clients = clientSet(async (source, request) => {
            if (source === "crossref" && request.normalized.identifiers.doi === "10.1000/two") throw new Error("socket hang up");
            return matchingHandler(source, request);
        });
        const resolver = createCitationResolver({}, { clients });

        const results = await resolver.resolveMany([{ citation: "10.1000/one" }, { citation: "10.1000/two" }]);

        expect(results.map((result) => result.sourceOutcomes.find((outcome) => outcome.source === "crossref")?.status)).toEqual(["no_data", "unavailable"]);
        expect(results[0]?.verdict).toBe("verified");
        expect(results[1]?.verdict).toBe("verified");
        expect(results[1]?.coverage).toBe("partial");
    });

    it("shares one identifier lookup while comparing each caller's own metadata", async () => {
        const counts: Partial<Record<CitationSource, number>> = {};
        const resolver = createCitationResolver({}, { clients: clientSet(matchingHandler, counts) });

        const results = await resolver.resolveMany([
            { citation: "10.1000/example", title: "Example study" },
            { citation: "10.1000/example", title: "A quite different title" },
        ]);

        expect(counts.doi_registry).toBe(1);
        expect(results.map((result) => result.verdict)).toEqual(["verified", "metadata_mismatch"]);
        expect(results.map((result) => result.comparisons[0]?.supplied)).toEqual(["Example study", "A quite different title"]);
    });

    it("enforces the configured batch maximum", async () => {
        const resolver = createCitationResolver({ maxBatchSize: 1 }, { clients: clientSet(matchingHandler) });
        await expect(resolver.resolveMany([{ citation: "PMID: 1" }, { citation: "PMID: 2" }])).rejects.toThrow("exceeds configured maximum");
    });

    it("propagates cancellation through a pending source", async () => {
        const clients = clientSet(async (source, request, signal) => {
            if (source !== "doi_registry") return noData(source, request);
            await new Promise<void>((_resolve, reject) => {
                signal?.addEventListener("abort", () => {
                    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the abort reason rides as-is; the awaiter classifies the abort by its name.
                    reject(signal.reason);
                });
            });
            return noData(source, request);
        });
        const resolver = createCitationResolver({}, { clients });
        const controller = new AbortController();
        const pending = resolver.resolveOne({ citation: "10.1000/example" }, { signal: controller.signal });
        controller.abort(new DOMException("cancel resolution", "AbortError"));
        await expect(pending).rejects.toThrow("cancel resolution");
    });
});

describe("CitationResolver cache policy", () => {
    it("caches positive outcomes within the positive TTL", async () => {
        const counts: Partial<Record<CitationSource, number>> = {};
        const resolver = createCitationResolver({ cache: { positiveTtlMs: 100 } }, { clients: clientSet(matchingHandler, counts), now: () => 0 });
        await resolver.resolveOne({ citation: "10.1000/example" });
        await resolver.resolveOne({ citation: "DOI:10.1000/EXAMPLE" });
        expect(counts.doi_registry).toBe(1);
    });

    it("expires negative entries on their shorter TTL", async () => {
        let now = 0;
        const counts: Partial<Record<CitationSource, number>> = {};
        const clients = clientSet((source, request) => Promise.resolve(noData(source, request)), counts);
        const resolver = createCitationResolver({ cache: { negativeTtlMs: 10 } }, { clients, now: () => now });
        const input = { citation: "No such bibliographic work" };
        await resolver.resolveOne(input);
        await resolver.resolveOne(input);
        expect(counts.crossref).toBe(1);
        now = 11;
        await resolver.resolveOne(input);
        expect(counts.crossref).toBe(2);
    });

    it("does not cache a result containing unavailable coverage", async () => {
        const counts: Partial<Record<CitationSource, number>> = {};
        const clients = clientSet(
            (source, request) =>
                Promise.resolve(
                    source === "crossref"
                        ? { source, operation: request.plan.operation, status: "unavailable", requestCount: 1, records: [], detail: "HTTP 503" }
                        : noData(source, request),
                ),
            counts,
        );
        const resolver = createCitationResolver({}, { clients });
        const input = { citation: "An unresolved work" };
        await resolver.resolveOne(input);
        await resolver.resolveOne(input);
        expect(counts.crossref).toBe(2);
    });

    it("never derives not_found from a DOI whose registration agency was never established", async () => {
        // The registry is the only source that can name the agency Crossref's exact
        // lookup is gated on. With it off, neither authority that could establish the
        // DOI has spoken, so absence of evidence must not read as evidence of absence.
        const resolver = createCitationResolver(
            { sources: { doi_registry: { enabled: false } } },
            {
                clients: [
                    ...clientSet((source, request) => Promise.resolve(noData(source, request))).filter((client) => client.source !== "crossref"),
                    realCrossref(),
                ],
            },
        );

        const result = await resolver.resolveOne({ citation: "10.1000/example" });

        const crossrefOutcome = result.sourceOutcomes.find((outcome) => outcome.source === "crossref");
        expect(crossrefOutcome).toMatchObject({ status: "unavailable" });
        expect(crossrefOutcome?.detail).toContain("registration agency undetermined");
        expect(result).toMatchObject({ verdict: "inconclusive", coverage: "partial" });
    });

    it("never derives not_found from an unavailable DOI handle lookup", async () => {
        const resolver = createCitationResolver(
            {},
            {
                clients: clientSet((source, request) =>
                    Promise.resolve(
                        source === "doi_registry"
                            ? { source, operation: request.plan.operation, status: "unavailable", requestCount: 1, records: [], detail: "HTTP 503" }
                            : noData(source, request),
                    ),
                ),
            },
        );

        const result = await resolver.resolveOne({ citation: "10.1000/example" });

        expect(result).toMatchObject({ verdict: "inconclusive", coverage: "partial" });
    });
});

describe("CitationResolver canonical outcome fixtures", () => {
    it("returns not_found only after every applicable source completes with no data", async () => {
        const resolver = createCitationResolver({}, { clients: clientSet((source, request) => Promise.resolve(noData(source, request))) });

        const result = await resolver.resolveOne({ citation: "A canonical work that does not exist anywhere" });

        expect(result).toMatchObject({ verdict: "not_found", coverage: "complete" });
        expect(result.candidates).toEqual([]);
    });

    it("reports supplied metadata mismatches without discarding the identified record", async () => {
        const resolver = createCitationResolver(
            {},
            {
                clients: clientSet((source, request) => {
                    if (source !== "doi_registry") return Promise.resolve(noData(source, request));
                    const doi = request.normalized.identifiers.doi;
                    if (doi === undefined) return Promise.reject(new Error("doi is absent"));
                    return Promise.resolve({
                        source,
                        operation: request.plan.operation,
                        status: "ok",
                        requestCount: 1,
                        records: [{ ...doiRecord(doi), title: "Canonical title", year: 2021 }],
                        identifierEvidence: { type: "doi", identifier: doi, exists: true, registrationAgency: "Crossref", metadataAvailable: true },
                    });
                }),
            },
        );

        const result = await resolver.resolveOne({ citation: "10.1000/example", title: "Incorrect supplied title", year: 1999 });

        expect(result.verdict).toBe("metadata_mismatch");
        expect(result.comparisons.map(({ field, status }) => [field, status])).toEqual([
            ["title", "mismatch"],
            ["year", "mismatch"],
        ]);
        expect(result.candidates[0]?.records[0]?.title).toBe("Canonical title");
    });

    it("retains matching evidence and partial coverage when another source is unavailable", async () => {
        const resolver = createCitationResolver(
            {},
            {
                clients: clientSet((source, request) => {
                    if (source === "crossref") {
                        return Promise.resolve({
                            source,
                            operation: request.plan.operation,
                            status: "unavailable",
                            requestCount: 1,
                            records: [],
                            detail: "HTTP 503",
                        });
                    }
                    if (source === "semantic_scholar") {
                        return Promise.resolve({
                            source,
                            operation: request.plan.operation,
                            status: "ok",
                            requestCount: 1,
                            records: [
                                {
                                    source,
                                    sourceRecordId: "canonical-paper",
                                    identifiers: { corpusId: "canonical-paper" },
                                    title: "A canonical source-failure fixture",
                                    authors: ["Jane Smith"],
                                    year: 2024,
                                },
                            ],
                        });
                    }
                    return Promise.resolve(noData(source, request));
                }),
            },
        );

        const result = await resolver.resolveOne({
            citation: "Smith J. A canonical source-failure fixture. 2024.",
            title: "A canonical source-failure fixture",
            authors: ["Jane Smith"],
            year: 2024,
        });

        expect(result.sourceOutcomes.find((outcome) => outcome.source === "crossref")?.status).toBe("unavailable");
        expect(result.sourceOutcomes.find((outcome) => outcome.source === "semantic_scholar")?.records).toHaveLength(1);
        expect(result.coverage).toBe("partial");
        expect(result.verdict).not.toBe("not_found");
    });
});

describe("the keys of a call", () => {
    it("sends the NCBI key of each call, thus two owners with two keys share one resolver", async () => {
        const urls: string[] = [];
        const resolver = createCitationResolver(
            { sources: { doi_registry: { enabled: false }, crossref: { enabled: false }, arxiv: { enabled: false }, semantic_scholar: { enabled: false } } },
            {
                fetch: fetchDouble((input) => {
                    urls.push(input instanceof Request ? input.url : input.toString());
                    return Promise.resolve(new Response("unavailable", { status: 503 }));
                }),
                sleep: () => Promise.resolve(),
            },
        );

        await resolver.resolveOne({ citation: "PMID: 22745249" }, { keys: { ncbi: "k1" } });
        await resolver.resolveOne({ citation: "PMID: 22745249" }, { keys: { ncbi: "k2" } });

        const keys = urls.map((url) => new URL(url).searchParams.get("api_key"));
        expect(keys).toContain("k1");
        expect(keys).toContain("k2");
        expect(keys.indexOf("k1")).toBeLessThan(keys.indexOf("k2"));
    });
});

describe("the requests that reach Crossref", () => {
    it("runs one at a time, also when doi.org redirects the metadata request of a DOI to Crossref", async () => {
        let active = 0;
        let maximum = 0;
        const reached = new Set<string>();
        const resolver = createCitationResolver(
            { sources: { pubmed: { enabled: false }, arxiv: { enabled: false }, semantic_scholar: { enabled: false } } },
            {
                sleep: () => Promise.resolve(),
                fetch: fetchDouble(async (input) => {
                    const url = new URL(input instanceof Request ? input.url : input.toString());
                    if (url.pathname.startsWith("/api/handles/")) return Response.json({ responseCode: 1 });
                    if (url.pathname.startsWith("/doiRA/")) return Response.json([{ RA: "Crossref" }]);
                    reached.add(url.host);
                    active += 1;
                    maximum = Math.max(maximum, active);
                    await sleep(2);
                    active -= 1;
                    return Response.json(url.host === "doi.org" ? { title: "Example study" } : { message: { title: ["Example study"], items: [] } });
                }),
            },
        );

        await Promise.all([
            resolver.resolveMany([{ citation: "10.1000/one" }, { citation: "10.1000/two" }, { citation: "10.1000/three" }]),
            resolver.resolveMany([{ citation: "A work with no identifier" }, { citation: "Another work with no identifier" }]),
        ]);

        expect([...reached].sort()).toEqual(["api.crossref.org", "doi.org"]);
        expect(maximum).toBe(1);
    });
});

describe("the requests to doi.org", () => {
    type Answer = { readonly status: number; readonly body?: string; readonly headers?: Record<string, string> };
    const answerOf = ({ status, body = "", headers = {} }: Answer): DownloadResponse => ({ status, headers, body: Readable.from([body]) });
    const only = { crossref: { enabled: false }, pubmed: { enabled: false }, arxiv: { enabled: false }, semantic_scholar: { enabled: false } };
    const to = (location: string): Answer => ({ status: 302, headers: { location } });
    const study: Answer = { status: 200, body: JSON.stringify({ title: "Example study" }) };

    /** Resolve one DOI whose metadata requests get the answers in order, and give each connection for the metadata and each wait. */
    async function resolveWith(...answers: readonly Answer[]) {
        const connected: string[] = [];
        const waits: number[] = [];
        const network: NetworkOpts = {
            resolveHost: (host) => Promise.resolve([{ address: host === "intranet.example" ? "10.0.0.7" : "93.184.216.34", family: 4 }]),
            request: (url) => {
                if (url.pathname.startsWith("/api/handles/")) return Promise.resolve(answerOf({ status: 200, body: JSON.stringify({ responseCode: 1 }) }));
                if (url.pathname.startsWith("/doiRA/")) return Promise.resolve(answerOf({ status: 200, body: JSON.stringify([{ RA: "Crossref" }]) }));
                connected.push(url.host);
                return Promise.resolve(answerOf(presentAt(answers, connected.length - 1, "the next answer")));
            },
            pause: () => Promise.resolve(),
        };
        const sleep = (ms: number): Promise<void> => {
            waits.push(ms);
            return Promise.resolve();
        };
        const resolver = createCitationResolver({ sources: only }, { network, sleep });
        const [result] = await resolver.resolveMany([{ citation: "10.1000/one" }]);
        return { outcome: result?.sourceOutcomes[0], connected, waits };
    }

    it("read the metadata at a public address", async () => {
        const { outcome, connected } = await resolveWith(to("https://api.crossref.org/v1/works/one"), study);
        expect(connected).toEqual(["doi.org", "api.crossref.org"]);
        expect(outcome).toMatchObject({ status: "ok", records: [{ title: "Example study" }] });
    });

    it.each(["https://intranet.example/x", "https://api.crossref.org:80@intranet.example/x", "http://api.crossref.org/x"])(
        "open no connection for a redirect to %s, and do not try again",
        async (target) => {
            const { outcome, connected } = await resolveWith(to(target));
            expect(connected).toEqual(["doi.org"]);
            expect(outcome).toMatchObject({ status: "unavailable", identifierEvidence: { exists: true, metadataAvailable: false } });
        },
    );

    it("read no answer over the size limit, and do not ask for it again", async () => {
        const large = { status: 200, body: JSON.stringify({ title: "Example study", padding: "x".repeat(6 * 1024 * 1024) }) };
        const { outcome, connected } = await resolveWith(large);
        expect(connected).toEqual(["doi.org"]);
        expect(outcome?.status).toBe("unavailable");
        expect(outcome?.detail).toContain("the answer is over");
    });

    it("wait as long as a busy server asks", async () => {
        const { outcome, connected, waits } = await resolveWith({ status: 429, headers: { "retry-after": "3" } }, study);
        expect(connected).toEqual(["doi.org", "doi.org"]);
        expect(waits).toContain(3_000);
        expect(outcome).toMatchObject({ status: "ok" });
    });

    it("take an answer with no content as no metadata", async () => {
        const { outcome } = await resolveWith({ status: 204 });
        expect(outcome).toMatchObject({ status: "unavailable", identifierEvidence: { metadataAvailable: false } });
    });
});
