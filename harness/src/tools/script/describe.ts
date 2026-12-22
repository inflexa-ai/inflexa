/**
 * The text that `describe` gives a script for one tool, and the input type of a tool in the catalog of `run_script`.
 *
 * pi-codemode renders an input type over its limit as `unknown`, with no word about it. Such an answer hides each field
 * from the agent. Thus a type over the limit gives its fields here, each with its path and the first sentence of its
 * meaning, and a path reads one field in full.
 */

import { DEFAULT_INPUT_SCHEMA_MAX_CHARS, renderToolSample, schemaToType } from "@earendil-works/pi-codemode";

import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";

type Schema = Record<string, unknown>;

/** The JSON schemas of a script tool as a script reads them. */
export type ScriptSchemas = {
    readonly input: Schema;
    readonly output?: Schema;
};

export type DescribedTool = { readonly id: string; readonly description: string; readonly schemas: ScriptSchemas };

/** The first sentence of a description. */
export function firstSentence(description: string): string {
    const line = description.split("\n")[0] ?? "";
    const stop = line.indexOf(". ");
    return stop === -1 ? line : line.slice(0, stop + 1);
}

/** One definition of a field: its schema, and whether its object needs it. */
type Definition = { readonly schema: Schema; readonly required: boolean };

/** The fields of one node, by name. Each field holds each distinct definition that a member of a union gives it. */
type Fields = Map<string, Definition[]>;

/**
 * The fields that a script can write inside a node: through each member of a union, each reference, and the items of an
 * array. `open` holds the references on the way to the node, thus a recursive type ends.
 */
function fieldsOf(nodes: readonly Schema[], root: Schema, open: Set<string>): Fields {
    const fields: Fields = new Map();
    const visit = (node: unknown): void => {
        const schema = parseUnknownRecord(node);
        if (schema === undefined) return;
        if (typeof schema.$ref === "string") {
            if (open.has(schema.$ref)) return;
            open.add(schema.$ref);
            visit(definitionOf(schema.$ref, root));
        }
        for (const members of [schema.anyOf, schema.oneOf, schema.allOf]) for (const member of isUnknownArray(members) ? members : []) visit(member);
        visit(schema.items);
        for (const [name, property] of Object.entries(parseUnknownRecord(schema.properties) ?? {})) {
            const definition = parseUnknownRecord(property);
            if (definition === undefined) continue;
            const field: Definition = { schema: definition, required: isUnknownArray(schema.required) && schema.required.includes(name) };
            const known = fields.get(name) ?? [];
            if (!known.some((other) => JSON.stringify(other) === JSON.stringify(field))) fields.set(name, [...known, field]);
        }
    };
    for (const node of nodes) visit(node);
    return fields;
}

/** The definition that a reference of a Zod schema names: `#` for the root, or one entry of `$defs`. */
function definitionOf(ref: string, root: Schema): unknown {
    return ref === "#" ? root : parseUnknownRecord(root.$defs)?.[ref.slice("#/$defs/".length)];
}

/** The type of one field with the meaning of each part of it, one form for each definition. */
function fieldType(name: string, definitions: readonly Definition[], root: Schema): string {
    return definitions
        .map(({ schema, required }) => schemaToType({ type: "object", properties: { [name]: schema }, required: required ? [name] : [], $defs: root.$defs }))
        .join("\n| ");
}

function schemasOf(definitions: readonly Definition[]): Schema[] {
    return definitions.map(({ schema }) => schema);
}

function meaningOf(definitions: readonly Definition[]): string {
    return [...new Set(definitions.flatMap(({ schema: { description } }) => (typeof description === "string" ? [firstSentence(description)] : [])))].join(
        " Or: ",
    );
}

/**
 * One line for each field under `path`. A field whose type is over the limit has no line that a read can answer, thus
 * its own fields stand in its place.
 */
function fieldLines(path: string, nodes: readonly Schema[], root: Schema, open: ReadonlySet<string>): string[] {
    const inside = new Set(open);
    return [...fieldsOf(nodes, root, inside)].flatMap(([name, definitions]) => {
        const fieldPath = path === "" ? name : `${path}.${name}`;
        if (fieldType(name, definitions, root).length > DEFAULT_INPUT_SCHEMA_MAX_CHARS) {
            const nested = fieldLines(fieldPath, schemasOf(definitions), root, inside);
            if (nested.length > 0) return nested;
        }
        const meaning = meaningOf(definitions);
        return [meaning === "" ? `- ${fieldPath}` : `- ${fieldPath}: ${meaning}`];
    });
}

/** The list of the fields under `path`, cut at the limit with the count of the fields that it leaves out. */
function fieldList(id: string, path: string, nodes: readonly Schema[], root: Schema): string {
    const lines = fieldLines(path, nodes, root, new Set());
    let chars = 0;
    const shown = lines.filter((line) => (chars += line.length + 1) <= DEFAULT_INPUT_SCHEMA_MAX_CHARS);
    const cut = lines.length - shown.length;
    return [
        `The type of ${path === "" ? "the input" : `\`${path}\``} is too long to show. Its fields, each with the first sentence of its meaning, are below. ` +
            `\`await describe("${id}.<path>")\` gives one field in full, and a path skips the arrays.`,
        ...shown,
        ...(cut === 0 ? [] : [`[... ${String(cut)} more fields do not fit here ...]`]),
    ].join("\n");
}

/** The description of a tool with its input type and its result type, or with the list of its fields. */
export function describeTool({ id, description, schemas }: DescribedTool): string {
    if (!isOverLimit(schemas.input)) return renderToolSample({ name: id, description, inputSchema: schemas.input, outputSchema: schemas.output });
    return `${description.trim()}\n\n${fieldList(id, "", [schemas.input], schemas.input)}`;
}

/** One field of the input of a tool, with the whole meaning. A path that names no field throws an `Error` for the script. */
export function describeField({ id, schemas }: DescribedTool, path: string): string {
    const root = schemas.input;
    let nodes: readonly Schema[] = [root];
    let reached = "";
    let type = "";
    for (const part of path.split(".")) {
        const fields = fieldsOf(nodes, root, new Set());
        const definitions = fields.get(part);
        if (definitions === undefined) {
            throw new Error(
                `${id} has no field ${JSON.stringify(path)}; the fields of ${reached === "" ? "the input" : JSON.stringify(reached)} are ${[...fields.keys()].join(", ")}`,
            );
        }
        nodes = schemasOf(definitions);
        type = fieldType(part, definitions, root);
        reached = reached === "" ? part : `${reached}.${part}`;
    }
    if (type.length <= DEFAULT_INPUT_SCHEMA_MAX_CHARS) return `${id}, field ${path}:\n${type}`;
    return fieldList(id, path, nodes, root);
}

/** The input type of a catalog entry. A type over the limit says that `describe` gives its fields. */
export function catalogInputType(id: string, input: Schema): string {
    return isOverLimit(input)
        ? `unknown /* too long to show: await describe("${id}") gives the fields */`
        : schemaToType(input, { maxChars: DEFAULT_INPUT_SCHEMA_MAX_CHARS });
}

/** pi-codemode drops the constraint tags of a long type before it gives up, thus the type with no limit does not answer this. */
function isOverLimit(input: Schema): boolean {
    return schemaToType(input).length > DEFAULT_INPUT_SCHEMA_MAX_CHARS && schemaToType(input, { maxChars: DEFAULT_INPUT_SCHEMA_MAX_CHARS }) === "unknown";
}
