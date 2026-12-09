import { describe, expect, test } from "bun:test";

import { checkEndpointHost, type ResolveHost } from "../model_endpoint.ts";

/** A resolver that answers `addresses` for each name, and fails for a name that it does not know. */
function resolverOf(addresses: Record<string, readonly string[]>): ResolveHost {
    return (name) => {
        const known = addresses[name];
        return known === undefined ? Promise.reject(new Error(`getaddrinfo ENOTFOUND ${name}`)) : Promise.resolve(known);
    };
}

const noLookup: ResolveHost = () => Promise.reject(new Error("an IP literal must not resolve"));

describe("checkEndpointHost", () => {
    test("refuses an IP literal of each refused class, and names the class (scenario: An IP literal of each refused class is refused)", async () => {
        const cases: ReadonlyArray<readonly [string, string]> = [
            ["http://169.254.169.254/v1", "a link-local address"],
            ["http://[fe80::1]/v1", "a link-local address"],
            ["http://0.0.0.0:8080/v1", "an unspecified address"],
            ["http://[::]/v1", "an unspecified address"],
            ["http://224.0.0.1/v1", "a multicast address"],
            ["http://[ff02::1]/v1", "a multicast address"],
            ["http://255.255.255.255/v1", "the broadcast address"],
            ["http://240.0.0.1/v1", "a reserved address"],
            ["http://[::ffff:169.254.169.254]/v1", "a link-local address"],
            ["http://[64:ff9b::a9fe:a9fe]/v1", "a link-local address"],
            // The URL parser writes the decimal form of an IPv4 address in dotted form.
            ["http://2852039166/v1", "a link-local address"],
            ["http://100.100.100.200/latest/meta-data", "a cloud metadata address"],
            ["http://[fd00:ec2::254]/latest/meta-data", "a cloud metadata address"],
            ["http://[fd20:ce::254]/computeMetadata/v1", "a cloud metadata address"],
        ];
        for (const [baseURL, phrase] of cases) {
            const { type, reason } = (await checkEndpointHost(baseURL, noLookup))._unsafeUnwrapErr();
            expect([type, reason.includes(`is ${phrase}.`)], baseURL).toEqual(["refused", true]);
            // Only a link-local IPv6 address names the IPv4 remedy.
            expect(reason.endsWith("write its IPv4 address in the base URL."), baseURL).toBe(baseURL.includes("fe80"));
        }
    });

    test("refuses each address at the edge of a refused range, and permits each address one step outside it", async () => {
        const refused = [
            "169.254.0.0",
            "169.254.255.255",
            "224.0.0.0",
            "239.255.255.255",
            "240.0.0.0",
            "255.255.255.254",
            "0.255.255.255",
            "fe80::",
            "febf:ffff::1",
            "ff00::",
            "ffff::1",
        ];
        const permitted = [
            "100.100.100.199",
            "100.100.100.201",
            "fd00:ec2::253",
            "fd20:ce::253",
            "fd20:ce::255",
            "169.253.255.255",
            "169.255.0.0",
            "223.255.255.255",
            "1.0.0.0",
            "fe7f:ffff::1",
            "fec0::1",
            "feff::1",
        ];
        for (const address of refused) {
            const literal = address.includes(":") ? `[${address}]` : address;
            expect((await checkEndpointHost(`http://${literal}/v1`, noLookup)).isErr(), address).toBe(true);
        }
        for (const address of permitted) {
            const literal = address.includes(":") ? `[${address}]` : address;
            expect((await checkEndpointHost(`http://${literal}/v1`, noLookup)).isOk(), address).toBe(true);
        }
    });

    test("refuses a link-local address that a lookup gives with its zone, and names the remedy (scenario: A link-local address with a zone is refused, with a remedy)", async () => {
        const resolve = resolverOf({ "gpu-box.local": ["192.168.1.20", "fe80::1%en0"] });
        const { reason } = (await checkEndpointHost("http://gpu-box.local:11434/v1", resolve))._unsafeUnwrapErr();
        expect(reason).toStartWith("The host gpu-box.local resolves to fe80::1%en0, which is a link-local address.");
        expect(reason).toEndWith("For a machine on the local network, write its IPv4 address in the base URL.");
    });

    test("refuses a name when one of its addresses is refused (scenario: A name that resolves to a refused address is refused)", async () => {
        const resolve = resolverOf({ "llm-gateway.example.com": ["93.184.215.14", "169.254.169.254"] });
        expect((await checkEndpointHost("https://llm-gateway.example.com/v1", resolve))._unsafeUnwrapErr()).toEqual({
            type: "refused",
            reason:
                "The host llm-gateway.example.com resolves to 169.254.169.254, which is a link-local address. " +
                "The server sends no request to a link-local, unspecified, multicast, broadcast, reserved, or cloud metadata address.",
        });
    });

    test("permits loopback, private, shared, and public addresses (scenario: Loopback and private endpoints stay permitted)", async () => {
        const resolve = resolverOf({
            localhost: ["::1", "127.0.0.1"],
            "llm-gateway.example.com": ["10.0.0.5"],
            "tailnet-gateway.example.com": ["100.100.1.2"],
            "ula-gateway.example.com": ["fd12:3456::1"],
            "api.example.com": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"],
        });
        for (const baseURL of [
            "http://localhost:11434/v1",
            "http://127.0.0.1:11434/v1",
            "http://[::1]:8080/v1",
            "http://192.168.1.20:8000/v1",
            "https://llm-gateway.example.com/v1",
            "https://tailnet-gateway.example.com/v1",
            "https://ula-gateway.example.com/v1",
            "https://api.example.com/v1",
        ]) {
            expect((await checkEndpointHost(baseURL, resolve)).isOk(), baseURL).toBe(true);
        }
    });

    test("refuses a name that does not resolve, because the lookup of fetch can answer a refused address (scenario: A name that does not resolve is refused)", async () => {
        expect((await checkEndpointHost("https://nowhere.example.com/v1", resolverOf({})))._unsafeUnwrapErr()).toEqual({
            type: "unresolved",
            reason: "The host nowhere.example.com did not resolve: getaddrinfo ENOTFOUND nowhere.example.com.",
        });
    });

    test("refuses a name whose lookup passes its bound", async () => {
        const never: ResolveHost = () => new Promise(() => undefined);
        expect((await checkEndpointHost("https://slow.example.com/v1", never, 20))._unsafeUnwrapErr()).toEqual({
            type: "unresolved",
            reason: "The host slow.example.com did not resolve within 0.02 s.",
        });
    });

    test("passes a loopback name with no lookup, also where the hosts file maps it to a link-local address", async () => {
        const hosts = resolverOf({ localhost: ["127.0.0.1", "::1", "fe80::1%lo0"], "ollama.localhost": ["fe80::1%lo0"] });
        for (const baseURL of ["http://localhost:11434/v1", "http://ollama.localhost:11434/v1"]) {
            expect((await checkEndpointHost(baseURL, hosts)).isOk(), baseURL).toBe(true);
        }
    });

    test("refuses an answer of the lookup that is not an IP address", async () => {
        expect((await checkEndpointHost("https://odd.example.com/v1", resolverOf({ "odd.example.com": ["not-an-address"] })))._unsafeUnwrapErr()).toEqual({
            type: "unresolved",
            reason: "The host odd.example.com did not resolve: not-an-address is not an IP address.",
        });
    });

    test("the lookup of the system resolver refuses a name of the reserved `.invalid` domain as unresolved", async () => {
        expect((await checkEndpointHost("https://nowhere.invalid/v1"))._unsafeUnwrapErr().type).toBe("unresolved");
    }, 10_000);

    test.each([["localhost:11434/v1"], ["file:///etc/passwd"]])("refuses %s, a base URL with no host, as a URL that does not parse", async (baseURL) => {
        expect((await checkEndpointHost(baseURL, noLookup))._unsafeUnwrapErr()).toEqual({ type: "refused", reason: "The base URL is not a URL with a host." });
    });

    test("refuses a base URL that does not parse", async () => {
        expect((await checkEndpointHost("not a url", noLookup))._unsafeUnwrapErr()).toEqual({
            type: "refused",
            reason: "The base URL is not a URL with a host.",
        });
    });
});
