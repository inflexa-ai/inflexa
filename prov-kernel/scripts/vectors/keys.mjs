import { BASE64URL, base64url, hex, key1, key2, key3, keyId, unhex, withFields, withPadBit } from "./lib.mjs";
import { FORMS } from "./fields.mjs";

const RULE = {
    members: "The keys, members",
    text: "The keys, text of x",
    point: "The keys, point",
    smallOrder: "The keys, small order",
    id: "The keys, key id",
};

const jwk = (x) => ({ kty: "OKP", crv: "Ed25519", x });
const xOf = (point) => base64url(unhex(point));

/** The encoding of `y`, which is one byte. */
const small = (y) => y.toString(16).padStart(2, "0") + "00".repeat(31);
/** The encoding of a number near 2^255, from its first byte. */
const large = (first) => `${first}${"ff".repeat(30)}7f`;
const withSign = (point) => point.slice(0, 62) + (parseInt(point.slice(62), 16) | 0x80).toString(16);

const right = (name, rule, publicKeyHex, publicKey = jwk(xOf(publicKeyHex))) => ({ name, rule, publicKey, publicKeyHex, keyId: keyId(publicKey.x) });
const wrong = (name, rule, publicKey) => ({ name, rule, publicKey, reason: "public-key" });

const SMALL_ORDER = [
    ["y = 0", small(0)],
    ["y = 1", small(1)],
    ["y = -1", large("ec")],
    ["the first point of order 8", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"],
    ["the second point of order 8", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"],
    ["y = 0 written as p", large("ed")],
    ["y = 1 written as p + 1", large("ee")],
];

const NOT_ON_CURVE = [
    ["y = 2 is not on the curve", small(2)],
    ["y = 3 written as p + 3", large("f0")],
];

const { x } = key1.jwk;
const xBytes = Buffer.from(x, "base64url");
// A key whose text has a character of only the URL-safe alphabet.
const urlSafe = [key1, key2, key3].map((key) => key.jwk.x).find((text) => /[-_]/.test(text));

const WRONG_TEXT = [
    ["padding", `${x}=`],
    ["a pad bit that is not zero", withPadBit(x, BASE64URL)],
    ["the standard alphabet", urlSafe.replaceAll("-", "+").replaceAll("_", "/")],
    ["a line feed at the end", `${x}\n`],
    ["a space at the start", ` ${x}`],
    ["31 bytes", base64url(xBytes.subarray(1))],
    ["33 bytes", base64url(Buffer.concat([xBytes, Buffer.of(0)]))],
    ["no bytes", ""],
];

const wrongMembers = (name, another) => [
    ["absent", undefined],
    ["null", null],
    ...(another === undefined ? [["a number", 7]] : [...FORMS.oneOf.wrong, ["another value", another], ["lowercase", jwk(x)[name].toLowerCase()]]),
];

export function keys() {
    const members = [
        ["kty", "EC"],
        ["crv", "X25519"],
        ["x", undefined],
    ];
    return {
        accept: [
            right("the example of RFC 8037", "RFC 8037 appendix A.3; RFC 9278", hex(xBytes)),
            right("the key of RFC 8032 TEST 2", "RFC 8032 section 7.1; RFC 9278", key2.publicKeyHex),
            right("the key of RFC 8032 TEST 3", "RFC 8032 section 7.1; RFC 9278", key3.publicKeyHex),
            right("the point with y = 3", RULE.point, small(3)),
            right("the point with y = 3 and the other sign", RULE.point, withSign(small(3))),
            right(
                "a point that is the sum of a usual point and a point of small order",
                RULE.smallOrder,
                "3b5b475c4b82dd1572799fc546f4c6c03e478c6654aa4c7f945b347ea32af60d",
            ),
            right("other members of the JWK are not part of the key", RULE.id, key2.publicKeyHex, {
                ...jwk(key2.jwk.x),
                kid: "a name",
                use: "sig",
                ext: true,
                key_ops: ["verify"],
            }),
        ],
        refuse: [
            ...SMALL_ORDER.flatMap(([name, point]) => [
                wrong(`small order: ${name}`, RULE.smallOrder, jwk(xOf(point))),
                wrong(`small order: ${name}, with the sign bit`, RULE.smallOrder, jwk(xOf(withSign(point)))),
            ]),
            ...NOT_ON_CURVE.flatMap(([name, point]) => [
                wrong(name, RULE.point, jwk(xOf(point))),
                wrong(`${name}, with the sign bit`, RULE.point, jwk(xOf(withSign(point)))),
            ]),
            ...WRONG_TEXT.map(([name, text]) => wrong(name, RULE.text, jwk(text))),
            ...members.flatMap(([name, another]) =>
                wrongMembers(name, another).map(([form, content]) => wrong(`${name}: ${form}`, RULE.members, withFields(jwk(x), { [name]: content }))),
            ),
        ],
    };
}
