import { describe, expect, it } from "bun:test";

import { toThrowable } from "../../lib/result.js";
import { AccessRefused, CredentialRefused, fatalHostFailureOf, hostFailureOf, HostOutage } from "../sign-in.js";

describe("fatalHostFailureOf", () => {
    it("gives the nearest failure of the host, and not a refusal under it", () => {
        const nearest = new CredentialRefused("the mandate is closed", { cause: new AccessRefused("account_frozen", true) });
        expect(fatalHostFailureOf(new Error("the tool failed", { cause: nearest }))).toBe(nearest);
    });

    it("finds a refused access in the causes of an error, also in a recorded one", () => {
        const refused = new AccessRefused("account_frozen", true);
        expect(fatalHostFailureOf(new Error("the tool failed", { cause: refused }))).toBe(refused);
        const recorded = Object.assign(new Error("the host refused the access of a command"), {
            name: "AccessRefused",
            reason: "account_frozen",
            suspend: true,
        });
        expect(fatalHostFailureOf(new Error("the tool failed", { cause: recorded }))).toMatchObject({
            name: "AccessRefused",
            reason: "account_frozen",
            suspend: true,
        });
    });
});

describe("hostFailureOf", () => {
    for (const Failure of [CredentialRefused, HostOutage]) {
        it(`knows a recorded ${Failure.name} by its name, and keeps the recorded error as the cause`, () => {
            const recorded = Object.assign(new Error("the vault does not answer"), { name: Failure.name });
            const failure = hostFailureOf(recorded);
            expect(failure).toBeInstanceOf(Failure);
            expect(failure).toMatchObject({ message: "the vault does not answer", cause: recorded });
        });
    }

    for (const Failure of [CredentialRefused, HostOutage]) {
        it(`finds a ${Failure.name} in the causes of the error of a file read`, () => {
            const failure = new Failure("the service restarts");
            const read = toThrowable({ type: "fetch_failed", op: "host.read", cause: failure });
            expect(hostFailureOf(read)).toBe(failure);
            expect(hostFailureOf(new Error("the read failed", { cause: read }))).toBe(failure);
        });
    }

    it("finds the failure in a recorded error, which keeps the value of a file error and not its cause", () => {
        const recorded = Object.assign(new Error("fetch_failed"), {
            name: "ResultError",
            value: { type: "fetch_failed", op: "host.read", cause: { name: "HostOutage", message: "the service restarts", code: "catalog_unavailable" } },
        });
        expect(hostFailureOf(recorded)).toMatchObject({ name: "HostOutage", message: "the service restarts", code: "catalog_unavailable" });
    });

    it("gives nothing for each other failure", () => {
        expect(hostFailureOf(new Error("the vault does not answer"))).toBeUndefined();
    });
});
