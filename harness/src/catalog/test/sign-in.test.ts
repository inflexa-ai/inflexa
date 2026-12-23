import { describe, expect, it } from "bun:test";

import { CredentialRefused, hostFailureOf, HostOutage } from "../sign-in.js";

describe("hostFailureOf", () => {
    for (const Failure of [CredentialRefused, HostOutage]) {
        it(`knows a recorded ${Failure.name} by its name, and keeps the recorded error as the cause`, () => {
            const recorded = Object.assign(new Error("the vault does not answer"), { name: Failure.name });
            const failure = hostFailureOf(recorded);
            expect(failure).toBeInstanceOf(Failure);
            expect(failure).toMatchObject({ message: "the vault does not answer", cause: recorded });
        });
    }

    it("gives nothing for each other failure", () => {
        expect(hostFailureOf(new Error("the vault does not answer"))).toBeUndefined();
    });
});
