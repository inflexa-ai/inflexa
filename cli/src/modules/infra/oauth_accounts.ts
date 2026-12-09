import { isMember, keysOf } from "../../lib/types.ts";

/** What setup knows about one account kind that CLIProxyAPI logs in to. */
type OAuthAccount = {
    /** The display name of the account kind, for a person. */
    readonly label: string;
    /** The kind of account at the vendor, for a person. */
    readonly account: string;
    /** The `type` of the credential file that the proxy writes for this account kind. */
    readonly credentialType: string;
    /** The login flag of the binary in the pinned proxy image. */
    readonly loginFlag: string;
    /** The fixed loopback port of the OAuth redirect of the vendor. The login container publishes it. */
    readonly callbackPort: number;
    /**
     * The vendor slug that a login records as the provider of the cliproxy connection. Setup drove the OAuth flow of
     * exactly this vendor, thus the slug is a configured fact, never a guess from a model id.
     */
    readonly slug: string;
    /**
     * The authorization request that the login prints: the endpoint, the client id, and the path of the redirect on
     * {@link OAuthAccount.callbackPort} (the constants of `internal/auth/{claude,codex}` in the pinned proxy). A caller
     * of the callback port can print a URL into the output of the login, thus the login core shows only a URL with
     * these values: a grant then returns only to the login container.
     */
    readonly authorize: { readonly endpoint: string; readonly clientId: string; readonly redirectPath: string };
};

/**
 * The account kinds of the CLIProxyAPI sign-in, in the order of the setup choice. A new login is one entry here, and
 * the login flag must exist in the pinned proxy image: CLIProxyAPI v7.3.17 has no `--login` (Gemini), `--qwen-login`,
 * or `--iflow-login` flag, and a login container with an unknown flag stops with "flag provided but not defined".
 *
 * The table is a leaf: `setup_answers.ts` reads the kinds, and it cannot import `setup.ts`, which imports it.
 */
export const OAUTH_ACCOUNTS = {
    claude: {
        label: "Claude",
        account: "Anthropic account",
        credentialType: "claude",
        loginFlag: "--claude-login",
        callbackPort: 54545,
        slug: "anthropic",
        authorize: { endpoint: "https://claude.ai/oauth/authorize", clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", redirectPath: "/callback" },
    },
    openai: {
        label: "OpenAI",
        account: "ChatGPT account",
        credentialType: "codex",
        loginFlag: "--codex-login",
        callbackPort: 1455,
        slug: "openai",
        authorize: { endpoint: "https://auth.openai.com/oauth/authorize", clientId: "app_EMoamEEZ73f0CkXaXp7hrann", redirectPath: "/auth/callback" },
    },
} as const satisfies Record<string, OAuthAccount>;

/** A cliproxy OAuth account kind: the `--provider` vocabulary in cliproxy mode, and the id of a sign-in. */
export type OAuthAccountKind = keyof typeof OAUTH_ACCOUNTS;

/** The account kinds of {@link OAUTH_ACCOUNTS}, in its order. */
export const OAUTH_ACCOUNT_KINDS: readonly OAuthAccountKind[] = keysOf(OAUTH_ACCOUNTS);

/** True when `value` names an account kind of {@link OAUTH_ACCOUNTS}. */
export function isOAuthAccountKind(value: string): value is OAuthAccountKind {
    return isMember(OAUTH_ACCOUNT_KINDS, value);
}
