import type { ProvText } from "@inflexa-ai/prov-kernel";
import { describe, expect, test } from "bun:test";

import { callKeyOf, hashOf, idText, type Named, setOf } from "../event-id.js";

/** Each hash is a literal that `hashlib` of Python made from the RFC 8785 text. A log is permanent, thus a change of one is a defect. */

describe("the hash of a list", () => {
    test.each<[string, readonly Named[], string]>([
        ["two texts", ["a", "b"], "0473ef2dc0d324ab659d3580c1134e9d812035905c4781fdd6d529b0c6860e13"],
        ["null and a list", ["a", null, [["b", "c"]]], "5c5d75b530da513ae0d559aaf9195791dd3aa85b8d38c2cb375fa937a5c687ab"],
        ["characters with an escape", ['"|/\\é\n\u0001😀'], "069837877a262ffe5f31ce786db0fcff3445694e73faaba39f27f52fee559243"],
        ["a lone surrogate", ["\ud800"], "69119aac5ce42bc93c1667db0454297ffaa342c431efa2dfdf48af101c035106"],
    ])("%s", (_name, values, hash) => {
        expect(hashOf(...values)).toBe(hash);
    });

    test("a text of a fact does not compile in a name, because a reader who guesses the text could find it there", () => {
        const title: ProvText = "The report of Maria";
        // @ts-expect-error -- a title is a text.
        const named: Named = title;
        // @ts-expect-error -- a list with a title has a text.
        expect(hashOf("a", [title])).toBe(hashOf("a", [named]));
        // @ts-expect-error -- a title is no id.
        expect(idText(title)).toBe(`#${hashOf("The report of Maria")}`);
    });
});

describe("a set", () => {
    test("two orders give one list, and a member that is there two times counts one time", () => {
        const sorted: Named = [["a", "x"], ["a", "y"], ["b"]];

        expect(setOf([["b"], ["a", "y"], ["a", "x"], ["b"]])).toEqual(sorted);
        expect(setOf([["a", "x"], ["b"], ["a", "y"]])).toEqual(sorted);
    });

    test("the order is the one of the UTF-16 code units, and not the one of the code points", () => {
        expect(setOf(["\ue000", "😀", "z"])).toEqual(["z", "😀", "\ue000"]);
    });
});

describe("an id in a readable name", () => {
    test.each([
        ["a UUID", "3f2a0c1e-0000-4000-8000-000000000001"],
        ["100 characters", "x".repeat(100)],
    ])("%s stays", (_name, id) => {
        expect(idText(id)).toBe(id);
    });

    test.each([
        ["101 characters", "x".repeat(101), "#63bb79539acd0b63a89bc28610c35432eccae54a27e0cbf2e9df437196a8a91a"],
        ["a slash", "a/b", "#1693b0cfc4dae1878cdb4234fe0c8d96b42766f997045bc65bc7db525d867213"],
        ["no character", "", "#055539df4a0b804c58caf46c0cd2941af10d64c1395ddd8e50b5f55d945841e6"],
    ])("%s becomes its hash", (_name, id, text) => {
        expect(idText(id)).toBe(text);
    });

    test("an id that is the hash of another one has another text", () => {
        expect(idText(hashOf("a/b"))).not.toBe(idText("a/b"));
        expect(idText(idText("a/b"))).not.toBe(idText("a/b"));
    });
});

describe("the key of a call", () => {
    test("a step gives its run and its step, and each other call its turn", () => {
        expect(callKeyOf({ runId: "run-1", stepId: "step-1", callId: "call-1" })).toBe("e192c80775919874d77c8e8092f3885dd3be5701e8643a6e200dd1e966f77ead");
        expect(callKeyOf({ turnId: "turn-1", callId: "call-1" })).toBe("1b3412a04ca7cb07e793c70fef6d47887c539e869781f169da3d912c799803f1");
    });
});
