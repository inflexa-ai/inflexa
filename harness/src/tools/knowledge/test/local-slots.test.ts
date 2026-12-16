/**
 * The bytes of `bindLocalSlots` are the bytes of the reference renderer of
 * the knowledge service for the same values. The literals below are the
 * ones the service writes; a change on either side must land here too.
 */

import { describe, expect, it } from "bun:test";

import { TemplateContractSchema, type TemplateParameter } from "../client.js";
import { contractAnswer } from "../__fixtures__/fake-client.js";
import { bindLocalSlots, FORMULA_FUNCTIONS, validateLocalSlot } from "../local-slots.js";

const PARAMETERS: TemplateParameter[] = [
    { name: "design", type: "formula", description: "d", adaptable: true, local: true },
    { name: "counts_path", type: "string", description: "p", adaptable: true, local: true },
    { name: "batch_column", type: "string", description: "b", adaptable: true, local: true, required: false },
    { name: "covariate_columns", type: "string_list", description: "c", adaptable: true, local: true, required: false },
    { name: "output_prefix", type: "string", description: "o", adaptable: true, local: true, default: "de", pattern: "^[a-z]+$" },
    { name: "n_top", type: "integer", description: "n", adaptable: true, local: true, default: 5 },
    { name: "flag", type: "boolean", description: "f", adaptable: true, local: true, required: false },
    { name: "min_count", type: "integer", description: "m", adaptable: true, default: 10 },
];

const R_SCRIPT = [
    "design <- {{design}}  # [adaptable: design]",
    "counts <- read.csv({{counts_path}})  # [adaptable: counts_path]",
    "batch <- {{batch_column}}  # [adaptable: batch_column]",
    "covariates <- {{covariate_columns}}  # [adaptable: covariate_columns]",
    "prefix <- {{output_prefix}}  # [adaptable: output_prefix]",
    "n_top <- {{n_top}}  # [adaptable: n_top]",
    "flag <- {{flag}}  # [adaptable: flag]",
    "min_count <- 10  # [adaptable: min_count]",
].join("\n");

const LOCALS = { design: "~ batch + condition", counts_path: "/a/counts.csv", covariate_columns: ["sex", "age"] };

describe("bindLocalSlots", () => {
    it("R: the literals of the service for a formula, a string, a list, a default, an absent optional, and a boolean", () => {
        const bound = bindLocalSlots({ language: "R", parameters: PARAMETERS }, R_SCRIPT, { ...LOCALS, flag: true });
        if (!bound.ok) throw new Error(JSON.stringify(bound.issues));
        expect(bound.script.split("\n")).toEqual([
            "design <- ~ batch + condition  # [adaptable: design]",
            'counts <- read.csv("/a/counts.csv")  # [adaptable: counts_path]',
            "batch <- NA_character_  # [adaptable: batch_column]",
            'covariates <- c("sex", "age")  # [adaptable: covariate_columns]',
            'prefix <- "de"  # [adaptable: output_prefix]',
            "n_top <- 5  # [adaptable: n_top]",
            "flag <- TRUE  # [adaptable: flag]",
            "min_count <- 10  # [adaptable: min_count]",
        ]);
        expect(bound.slots.map((slot) => [slot.name, slot.source, slot.lines])).toEqual([
            ["design", "caller", [1]],
            ["counts_path", "caller", [2]],
            ["covariate_columns", "caller", [4]],
            ["output_prefix", "default", [5]],
            ["n_top", "default", [6]],
            ["flag", "caller", [7]],
        ]);
    });

    it("Python: None and [] for an absent scalar and an absent list, True for a boolean", () => {
        const script = [
            "BATCH = {{batch_column}}",
            "COVARIATES = {{covariate_columns}}",
            "FLAG = {{flag}}",
            "COUNTS = {{counts_path}}",
            "DESIGN = {{design}}",
        ].join("\n");
        const bound = bindLocalSlots({ language: "python", parameters: PARAMETERS }, script, {
            design: "~ condition",
            counts_path: "/a/counts.csv",
            flag: false,
        });
        if (!bound.ok) throw new Error(JSON.stringify(bound.issues));
        expect(bound.script).toBe('BATCH = None\nCOVARIATES = []\nFLAG = False\nCOUNTS = "/a/counts.csv"\nDESIGN = ~ condition');
    });

    it("keeps the read flag of the marked report, and a marker of a slot that is not local", () => {
        const bound = bindLocalSlots({ language: "R", parameters: PARAMETERS }, "x <- {{counts_path}}\ny <- {{unknown_slot}}", { ...LOCALS }, [
            { name: "counts_path", read: false },
        ]);
        if (!bound.ok) throw new Error(JSON.stringify(bound.issues));
        expect(bound.script).toBe('x <- "/a/counts.csv"\ny <- {{unknown_slot}}');
        expect(bound.slots.find((slot) => slot.name === "counts_path")).toMatchObject({ read: false });
    });

    it("refuses a required slot with no value, a value the contract refuses, a slot that is not local, and a type this host does not render", () => {
        const missing = bindLocalSlots({ language: "R", parameters: PARAMETERS }, R_SCRIPT, { counts_path: "/a/counts.csv" });
        expect(missing.ok).toBe(false);
        if (!missing.ok) expect(missing.issues.map((issue) => issue.slot)).toEqual(["design"]);
        const wrong = bindLocalSlots({ language: "R", parameters: PARAMETERS }, R_SCRIPT, { ...LOCALS, output_prefix: "Not-Lower" });
        expect(wrong.ok).toBe(false);
        const stray = bindLocalSlots({ language: "R", parameters: PARAMETERS }, R_SCRIPT, { ...LOCALS, min_count: 3 });
        expect(stray.ok).toBe(false);
        expect(validateLocalSlot({ name: "odd", type: "matrix", description: "o", adaptable: true, local: true }, "x")).toMatchObject({ slot: "odd" });
    });

    it("binds a local slot whose contract states a null default as a slot with no default", () => {
        const contract = TemplateContractSchema.parse({
            ...contractAnswer(),
            parameters: [
                { name: "batch_column", type: "string", description: "b", adaptable: true, local: true, required: false, default: null },
                { name: "counts_path", type: "string", description: "p", adaptable: true, local: true, default: null },
            ],
        });
        const script = "batch <- {{batch_column}}\ncounts <- {{counts_path}}";
        const optional = bindLocalSlots({ language: "R", parameters: contract.parameters }, script, { counts_path: "/a/counts.csv" });
        if (!optional.ok) throw new Error(JSON.stringify(optional.issues));
        expect(optional.script).toBe('batch <- NA_character_\ncounts <- "/a/counts.csv"');
        expect(optional.slots.map((slot) => slot.name)).toEqual(["counts_path"]);
        const required = bindLocalSlots({ language: "R", parameters: contract.parameters }, script, {});
        expect(required.ok).toBe(false);
        if (!required.ok) expect(required.issues).toEqual([{ slot: "counts_path", reason: "the local slot is required and has no value" }]);
    });

    it("validates formula slots against Athena's transform list and emits a readable reason instead of raw regex", () => {
        const formulaSlot: TemplateParameter = { name: "design", type: "formula", description: "d", adaptable: true, local: true };
        expect(validateLocalSlot(formulaSlot, "~ log2(age) + factor(batch) + condition")).toBeUndefined();
        expect(validateLocalSlot(formulaSlot, "~ np.log1p(dose) + condition")).toBeUndefined();

        for (const bad of ["~ q() + condition", "~ batch + condition\nsystem(1)", "~ pkg::log(age) + condition", "~ repeat + condition"]) {
            const issue = validateLocalSlot(formulaSlot, bad);
            expect(issue?.slot).toBe("design");
            expect(issue?.reason).toContain("on one line");
            for (const fn of FORMULA_FUNCTIONS) expect(issue?.reason).toContain(fn);
        }

        // Combined server formula pattern: disallowed call gets the readable formula reason; slot-pattern failure unwraps to the declared pattern.
        const serverRule = `^~(?:[*+ \\t(-]|:(?!:)|\\)(?![ \\t]*\\()|(?:${FORMULA_FUNCTIONS.map((name) => name.replaceAll(".", "\\.")).join("|")})\\(|(?!repeat(?![A-Za-z0-9_.]))[A-Za-z0-9_.]+(?![ \\t]*[A-Za-z0-9_.(]))+$`;
        const wrappedSlot: TemplateParameter = {
            ...formulaSlot,
            pattern: `^(?=${serverRule.slice(1)})[\\s\\S]*?(?:condition\\s*$)`,
        };
        expect(validateLocalSlot(wrappedSlot, "~ log2(age) + condition")).toBeUndefined();
        const badCall = validateLocalSlot(wrappedSlot, "~ exit() + condition");
        expect(badCall?.reason).toContain("It can call only these functions:");
        const wrongTail = validateLocalSlot(wrappedSlot, "~ squamous + response");
        expect(wrongTail?.reason).toBe("the value must match condition\\s*$");
    });
});
