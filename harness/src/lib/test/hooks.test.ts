import { describe, expect, it } from "bun:test";
import { Err, Ok, ResultAsync, errAsync, okAsync } from "neverthrow";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { deliverNotice, passGate, type ForeignGateResult, type GateFailure, type GateSettlement, type NoticeFailure } from "../hooks.js";

describe("passGate", () => {
    it("gives the value of a gate that succeeds, as the host gives it", async () => {
        const result = await passGate("resolveSandboxLabels", okAsync<Record<string, string>, GateFailure>({ "example.com/tenant": "acme" }));
        expect(result._unsafeUnwrap()).toEqual({ "example.com/tenant": "acme" });
    });

    it("turns a gate err into a failed refusal that carries the reason of the host", async () => {
        const refusal = (await passGate("RunCharge.open", errAsync<never, GateFailure>({ reason: "r", suspend: false })))._unsafeUnwrapErr();
        expect(refusal).toEqual({ kind: "failed", gate: "RunCharge.open", reason: "r", transient: false });
    });

    it("turns a gate err with transient into a failed refusal that carries the transient flag", async () => {
        const refusal = (
            await passGate("RunAuthorizer.authorize", errAsync<never, GateFailure>({ reason: "unavailable", suspend: false, transient: true }))
        )._unsafeUnwrapErr();
        expect(refusal).toEqual({ kind: "failed", gate: "RunAuthorizer.authorize", reason: "unavailable", transient: true, code: "service_unavailable" });
    });

    it("carries the code of a transient failure, and drops the code of each other one", async () => {
        const refusalOf = async (failure: GateFailure) =>
            (await passGate("ArtifactRegistry.register", errAsync<never, GateFailure>(failure)))._unsafeUnwrapErr();

        for (const code of ["storage_unavailable", "_internal", ".store", "-1", "x".repeat(64)])
            expect(await refusalOf({ reason: "r", suspend: false, transient: true, code })).toMatchObject({ code });
        for (const code of ["", " ", "the store at 10.0.0.7 is down", "a\u0000b", "\u001b[31m", "x".repeat(65)])
            expect(await refusalOf({ reason: "r", suspend: false, transient: true, code })).toMatchObject({ code: "service_unavailable" });
        expect(await refusalOf({ reason: "r", suspend: false, code: "storage_unavailable" })).toEqual({
            kind: "failed",
            gate: "ArtifactRegistry.register",
            reason: "r",
            transient: false,
        });
    });

    it("gives the credential flag priority over the transient flag", async () => {
        const refusal = (
            await passGate("RunAuthorizer.authorize", errAsync<never, GateFailure>({ reason: "expired", suspend: false, credential: true, transient: true }))
        )._unsafeUnwrapErr();
        expect(refusal).toEqual({ kind: "credential", gate: "RunAuthorizer.authorize", reason: "expired" });
    });

    it("gives the suspend flag priority over the transient flag", async () => {
        const refusal = (
            await passGate("RunAuthorizer.authorize", errAsync<never, GateFailure>({ reason: "r", suspend: true, transient: true }))
        )._unsafeUnwrapErr();
        expect(refusal).toEqual({ kind: "suspended", gate: "RunAuthorizer.authorize", reason: "r" });
    });

    it("turns a gate err with suspend into a suspended refusal, not a failed one", async () => {
        const refusal = (await passGate("RunAuthorizer.authorize", errAsync<never, GateFailure>({ reason: "r", suspend: true })))._unsafeUnwrapErr();
        expect(refusal).toEqual({ kind: "suspended", gate: "RunAuthorizer.authorize", reason: "r" });
    });

    it("turns a gate err with credential into a credential refusal, which a person repairs", async () => {
        const refusal = (
            await passGate("resolveRequestHeaders", errAsync<never, GateFailure>({ reason: "expired", suspend: false, credential: true }))
        )._unsafeUnwrapErr();
        expect(refusal).toEqual({ kind: "credential", gate: "resolveRequestHeaders", reason: "expired" });
    });

    it("does not catch a gate whose promise rejects", async () => {
        await expect(
            passGate("RunCharge.open", new ResultAsync<void, GateFailure>(Promise.reject(new Error("host defect")))).match(
                () => "ok",
                () => "err",
            ),
        ).rejects.toThrow("host defect");
    });

    it("gives the outcome of a gate from another copy of neverthrow as a Result of the harness copy", async () => {
        // A structural stand-in for the `ResultAsync` of the neverthrow copy of an embedder: a
        // thenable whose settled value has the methods of a `Result`, but not the class of the harness.
        const foreign = <T>(settled: GateSettlement<T>): ForeignGateResult<T> => ({ then: (resolve) => resolve(settled) });

        const opened = await passGate("RunCharge.open", foreign<number>({ isOk: () => true, value: 7 }));
        const refused = await passGate("RunCharge.open", foreign<number>({ isOk: () => false, error: { reason: "r", suspend: true } }));

        expect(opened).toBeInstanceOf(Ok);
        expect(opened._unsafeUnwrap()).toBe(7);
        expect(refused).toBeInstanceOf(Err);
        expect(refused._unsafeUnwrapErr()).toEqual({ kind: "suspended", gate: "RunCharge.open", reason: "r" });
    });
});

describe("deliverNotice", () => {
    it("resolves true for a notice that succeeds, and logs nothing", async () => {
        const log = createCapturingLogger();
        expect(await deliverNotice(log, "RunCharge.close", okAsync<undefined, NoticeFailure>(undefined))).toBe(true);
        expect(log.records).toEqual([]);
    });

    it("logs the reason of a notice err at the error level, and the outcome stays a success", async () => {
        const log = createCapturingLogger();
        const delivered = await deliverNotice(log, "RunAuthorizer.revoke", errAsync<never, NoticeFailure>({ reason: "r" }));
        expect(delivered).toBe(false);
        expect(log.records).toEqual([{ level: "error", msg: "a notice of the host failed", fields: { notice: "RunAuthorizer.revoke", reason: "r" } }]);
    });

    it("does not catch a notice whose promise rejects", async () => {
        await expect(
            deliverNotice(createCapturingLogger(), "UsageRecorder.record", new ResultAsync<void, NoticeFailure>(Promise.reject(new Error("host defect")))),
        ).rejects.toThrow("host defect");
    });
});
