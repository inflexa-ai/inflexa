/**
 * The size of the JSON text of a value, measured with no copy of the value and no text.
 *
 * A caller that hands a value to `JSON.stringify` somewhere it cannot bound, for example the bridge into the VM of a
 * script, measures it first. The walk counts the characters that `JSON.stringify` would write, and it stops at the
 * first character past the limit. Thus a value of gigabytes costs a walk up to the limit, and never a text. The
 * escapes of a string cost a write of that string, thus only an `exact` measure counts them, and only for a string
 * that fits without them. The walk keeps one iterator for each open object, thus its memory grows with the depth of
 * the value, and a deep value does not overflow the call stack.
 */

/** The measure of a value: its size within the limit, a size past the limit, or the reason that JSON cannot carry it. */
export type JsonSize =
    | { readonly kind: "within"; readonly chars: number }
    | { readonly kind: "over"; readonly limit: number }
    | { readonly kind: "unserializable"; readonly detail: string };

/** Whether a measure counts the escapes of the strings and the keys. */
export type JsonEscapes = "exact" | "without-escapes";

/** One child of an object or an array: its value, its key in an object, and whether a comma comes before it. */
type Child = { readonly node: unknown; readonly key: string | undefined; readonly comma: boolean; readonly inArray: boolean };

/** The children of an array or an object, in the order that `JSON.stringify` writes them. */
function* childrenOf(object: object): Generator<Child> {
    if (Array.isArray(object)) {
        for (const [index, item] of object.entries()) yield { node: item, key: undefined, comma: index > 0, inArray: true };
        return;
    }
    let comma = false;
    // A member is read only when the walk comes to it, thus a wide object costs no copy of its members.
    for (const key in object) {
        if (!Object.hasOwn(object, key)) continue;
        const field: unknown = Reflect.get(object, key);
        if (field === undefined || typeof field === "function" || typeof field === "symbol") continue;
        yield { node: field, key, comma, inArray: false };
        comma = true;
    }
}

/** The characters of a value with no children, but a string. `inArray` writes a value with no JSON form as `null`. */
function leafChars(node: unknown, inArray: boolean): number {
    switch (typeof node) {
        case "number":
            return Number.isFinite(node) ? String(node).length : 4;
        case "boolean":
            return node ? 4 : 5;
        case "undefined":
        case "function":
        case "symbol":
            return inArray ? 4 : 0;
        default:
            return 4;
    }
}

/**
 * The value as an object or an array, or `undefined` for a primitive and a function. The walk measures any value,
 * not a known shape, thus no schema describes it. `new Object(value)` gives the value itself only for an object.
 */
function objectOf(value: unknown): object | undefined {
    if (typeof value === "function") return undefined;
    const boxed: object = new Object(value);
    return boxed === value ? boxed : undefined;
}

/** Measure the JSON text of `value` against `limit` characters. */
export function measureJson(value: unknown, limit: number, escapes: JsonEscapes = "without-escapes"): JsonSize {
    let chars = 0;
    const addText = (text: string): void => {
        const plain = text.length + 2;
        chars += escapes === "exact" && chars + plain <= limit ? JSON.stringify(text).length : plain;
    };
    const open: Array<{ readonly object: object; readonly children: Generator<Child> }> = [];
    const ancestors = new Set<object>();
    let next: Child | undefined = { node: value, key: undefined, comma: false, inArray: false };
    while (next !== undefined) {
        let { node } = next;
        if (next.comma) chars += 1;
        if (next.key !== undefined) {
            addText(next.key);
            chars += 1;
        }
        if (typeof node === "bigint") return { kind: "unserializable", detail: "a bigint has no JSON form" };
        for (let object = objectOf(node); object !== undefined; object = objectOf(node)) {
            const toJSON: unknown = Reflect.get(object, "toJSON");
            if (typeof toJSON !== "function") break;
            const json: unknown = Reflect.apply(toJSON, object, []);
            node = json;
        }
        const object = objectOf(node);
        if (typeof node === "string") {
            addText(node);
        } else if (object === undefined) {
            chars += leafChars(node, next.inArray);
        } else {
            if (ancestors.has(object)) return { kind: "unserializable", detail: "the value holds a cycle" };
            ancestors.add(object);
            open.push({ object, children: childrenOf(object) });
            chars += 2;
        }
        if (chars > limit) return { kind: "over", limit };
        next = undefined;
        while (next === undefined && open.length > 0) {
            const top = open[open.length - 1];
            const child = top?.children.next();
            if (top !== undefined && child?.done === false) {
                next = child.value;
            } else if (top !== undefined) {
                ancestors.delete(top.object);
                open.pop();
            }
        }
    }
    return { kind: "within", chars };
}
