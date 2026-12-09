/**
 * The write interface of the customization. The harness declares it, and a host realizes it over its own store: the
 * CLI over its files, and Cortex over the routes of Nexus. The harness stores no item. The chat agent changes a setup
 * only through it.
 */

import type { Result } from "neverthrow";

import type { ImportDraft, ImportGap } from "../contracts/customization-import.js";
import type { CatalogSession, SingleAgentRole } from "./types.js";

/**
 * The library that a change goes to: one of the two levels of the customization (`catalog/owner.ts`). `user` is the
 * library of the person of the session, and `analysis` is the library of the analysis of the session. The session
 * names the ids, thus a target cannot name a library of a different person or a different analysis.
 */
export type CatalogTarget = { readonly kind: "user" } | { readonly kind: "analysis" };

export type CatalogItemKind = "agent" | "skill" | "template" | "mcp-server";

/** One item of a library. A template can name one version. */
export type ItemRef = { readonly kind: CatalogItemKind; readonly id: string; readonly version?: number };

/** One item in a list. */
export type CatalogItemSummary = {
    readonly kind: CatalogItemKind;
    readonly id: string;
    readonly description?: string;
    /** `draft`: it has gaps, or nobody published it. */
    readonly status: "published" | "draft";
    readonly version?: number;
    /** Where the item came from, as text, for an imported copy. */
    readonly source?: string;
};

export type ItemView = CatalogItemSummary & {
    /** The files of the item by relative path. An MCP server has none. */
    readonly files: Readonly<Record<string, string>>;
    readonly gaps: readonly ImportGap[];
    /** The URL of an MCP server. */
    readonly url?: string;
    /** True when the item needs a sign-in or a key before it works. */
    readonly needsCredential: boolean;
};

/**
 * How an HTTP MCP server authenticates: an OAuth sign-in of its owner, headers whose values can reference stored
 * credentials as `${cred:<name>}`, or nothing.
 */
export type McpServerAuth =
    | { readonly auth: "oauth" }
    | { readonly auth: "headers"; readonly headers: Readonly<Record<string, string>> }
    | { readonly auth: "none" };

/** A new MCP server of a library. The host checks the URL against the org policy. */
export type McpServerDraft = {
    readonly kind: "mcp-server";
    readonly id: string;
    readonly url: string;
    readonly approval: "always" | "never";
} & McpServerAuth;

export type EditorDraft = ImportDraft | McpServerDraft;

/**
 * One edit of the setup of a library. A library attaches a connector to an agent or detaches it. Only the org policy
 * turns a connector on or off, thus no edit of a library does.
 */
export type SetupChange =
    | {
          readonly kind: "attach" | "detach";
          readonly agent: string;
          readonly attachment: "connector" | "mcp" | "skill";
          readonly name: string;
      }
    | { readonly kind: "role"; readonly role: SingleAgentRole; readonly agent: string }
    | { readonly kind: "enable"; readonly item: "mcp" | "agent"; readonly id: string; readonly enabled: boolean };

export type SetupView = {
    readonly roles: Readonly<Partial<Record<SingleAgentRole, string>>>;
    readonly agents: readonly {
        readonly id: string;
        readonly enabled: boolean;
        readonly connectors: readonly string[];
        readonly mcp: readonly string[];
        readonly skills: readonly string[];
    }[];
};

export type EditorRefusalReason = "not_found" | "forbidden" | "policy" | "conflict" | "invalid" | "unavailable";

export type EditorRefusal = {
    readonly reason: EditorRefusalReason;
    /** The text of the host, for example the rule of the org policy that refused the change. */
    readonly text?: string;
};

export type CatalogEditor = {
    /** The targets that the person of the session can change in the analysis of the session. The host decides them from its grants. */
    readonly targets: (session: CatalogSession) => Promise<readonly CatalogTarget[]>;
    readonly list: (session: CatalogSession, target: CatalogTarget, kind?: CatalogItemKind) => Promise<Result<readonly CatalogItemSummary[], EditorRefusal>>;
    readonly read: (session: CatalogSession, target: CatalogTarget, item: ItemRef) => Promise<Result<ItemView, EditorRefusal>>;
    /** Write a draft, with its gaps. `source` records where an import came from, as text. */
    readonly writeDraft: (session: CatalogSession, target: CatalogTarget, draft: EditorDraft, source?: string) => Promise<Result<ItemView, EditorRefusal>>;
    readonly publish: (session: CatalogSession, target: CatalogTarget, item: ItemRef) => Promise<Result<ItemView, EditorRefusal>>;
    /** Copy an item from one library into a library, under `id` when it is given. The copy records its source. */
    readonly copy: (
        session: CatalogSession,
        from: { readonly target: CatalogTarget; readonly item: ItemRef },
        to: CatalogTarget,
        id?: string,
    ) => Promise<Result<ItemView, EditorRefusal>>;
    readonly remove: (session: CatalogSession, target: CatalogTarget, item: ItemRef, mode: "delete" | "archive") => Promise<Result<void, EditorRefusal>>;
    readonly editSetup: (session: CatalogSession, target: CatalogTarget, change: SetupChange) => Promise<Result<SetupView, EditorRefusal>>;
    /** The page where a person signs in or sets a key for the target, when the host has one. */
    readonly setupLink: (session: CatalogSession, target: CatalogTarget) => string | undefined;
};
