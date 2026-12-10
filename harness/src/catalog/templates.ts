import type { TemplateContract } from "../tools/knowledge/client.js";
import type { VersionRef } from "./types.js";

export const CUSTOM_TEMPLATE_PREFIX = "custom/";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a template id is a lowercase slug of letters, digits, and hyphens, usable as a folder name and script basename.
export const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a knowledge method catalog id has the form M-dddd.
export const METHOD_ID_RE = /^M-\d{4}$/;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a custom template ref carries custom/<slug>@<positive-integer>.
const CUSTOM_REF_RE = /^custom\/([a-z0-9][a-z0-9-]*)@([1-9]\d*)$/;

export type TemplateSourceKind = "custom" | "knowledge";

export type ParsedCustomTemplateRef = {
    readonly id: string;
    readonly version: number;
};

export function isCustomTemplateRef(ref: string): boolean {
    return ref.startsWith(CUSTOM_TEMPLATE_PREFIX);
}

export function templateSourceOf(ref: string): TemplateSourceKind {
    return isCustomTemplateRef(ref) ? "custom" : "knowledge";
}

export function parseCustomTemplateRef(ref: string): ParsedCustomTemplateRef | undefined {
    const match = CUSTOM_REF_RE.exec(ref);
    if (!match) return undefined;
    const id = match[1];
    const version = Number(match[2]);
    if (id === undefined || !Number.isSafeInteger(version) || version < 1) return undefined;
    return { id, version };
}

export function formatCustomTemplateRef(id: string, version: number): string {
    return `${CUSTOM_TEMPLATE_PREFIX}${id}@${version}`;
}

export type CustomTemplateSummary = {
    readonly id: string;
    readonly version: number;
    readonly label: string;
    readonly description: string;
    readonly language: "R" | "python";
    readonly realizes: readonly string[];
    readonly packages: readonly string[];
    readonly notes?: string;
    /** The id of the version, from a host that keeps versions apart from the number. */
    readonly versionId?: string;
};

export type CustomTemplateVersion = CustomTemplateSummary & {
    readonly contract: TemplateContract;
    readonly entrypoint: string;
    readonly script: string;
    readonly files: Readonly<Record<string, string>>;
};

/** A template that exists, that the person of the catalog cannot use. `owner` is the name of its owner, for a person. */
export type TemplateNotShared = { readonly kind: "not_shared"; readonly name: string; readonly owner: string };

/** The text that a person reads when a plan names a template that the person cannot use. */
export function templateNotSharedMessage(refusal: TemplateNotShared): string {
    return `This plan uses the template '${refusal.name}'. ${refusal.owner} must give you access to it.`;
}

/**
 * The custom templates of one owner. `get` with a `VersionRef` gives that version of `id@version`, `not_shared` when
 * the template exists and the person of the catalog cannot use it, and nothing when the host does not hold it. A host
 * whose published versions never change gives no `pin`.
 */
export type TemplateCatalog = {
    readonly list: () => Promise<readonly CustomTemplateSummary[]>;
    readonly get: (id: string, version: number, at?: VersionRef) => Promise<CustomTemplateVersion | TemplateNotShared | undefined>;
    readonly pin?: (id: string, version: number) => Promise<void>;
};

export const EMPTY_TEMPLATE_CATALOG: TemplateCatalog = {
    list: () => Promise.resolve([]),
    get: () => Promise.resolve(undefined),
};
