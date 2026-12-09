/**
 * The response of `GET /api/v1/license` and of each `POST` route under it: the state of Inflexa Pro on this server, which
 * the activation page shows.
 */
export type LicenseState =
    /** No license key and no sign-in. `notice` tells why. `keyRefused` is true when Nexus refused the license key. */
    | { state: "signed_out"; notice: string | null; keyRefused?: true }
    /** A device flow runs: the person confirms `userCode` at `verificationUri`. */
    | { state: "signing_in"; userCode: string; verificationUri: string; expiresAt: string }
    /**
     * The server asks Nexus for the license, or it downloads the bundle. `license` is present after a licensed answer, and
     * `download` only during the download.
     */
    | { state: "checking"; license?: ActiveLicense; download?: BundleDownload }
    /**
     * Nexus says that the credential has no license. `email` is the email of the signed-in user, when the sign-in names
     * one. `byKey` is true when the credential is a license key.
     */
    | { state: "unlicensed"; email?: string; byKey?: true }
    /**
     * The server serves the bundle `version` at `/gui/`. `source` is absent when the last licensed answer named none, or
     * when an activation got no answer from Nexus and serves the recorded bundle.
     */
    | { state: "ready"; version: string; source?: LicenseSource }
    /** `license` and `download` are present when the download stopped after its first byte. */
    | { state: "failed"; message: string; license?: ActiveLicense; download?: BundleDownload };

/** A licensed answer during an activation. `account` is the email of the signed-in user or the nickname of the license key. */
export type ActiveLicense = {
    account: string | null;
};

/** The progress of the bundle download. `totalBytes` is `null` when the bucket declared no size that the server can trust. */
export type BundleDownload = {
    bytes: number;
    totalBytes: number | null;
};

/** An organization of Nexus that gives the license. */
export type LicenseOrganization = {
    id: string;
    name: string;
};

/** What gives the license: the organizations of the signed-in user, or a license key with its organization. */
export type LicenseSource = { kind: "user"; organizations: LicenseOrganization[] } | { kind: "key"; nickname: string; organization: LicenseOrganization };

/** The body of `POST /api/v1/license/key`. */
export type LicenseKeyRequest = {
    key: string;
};
