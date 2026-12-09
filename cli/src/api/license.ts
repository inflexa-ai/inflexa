/**
 * The response of `GET /api/v1/license`, `POST /api/v1/license/sign-in`, and `POST /api/v1/license/key`: the state of
 * Inflexa Pro on this server, which the activation page shows.
 */
export type LicenseState =
    /** No license key and no sign-in. `notice` tells why, for example a key that Nexus refused. */
    | { state: "signed_out"; notice: string | null }
    /** A device flow runs: the person confirms `userCode` at `verificationUri`. */
    | { state: "signing_in"; userCode: string; verificationUri: string; expiresAt: string }
    /** The server asks Nexus for the license, or it downloads the bundle. `download` is present only during the download. */
    | { state: "checking"; download?: BundleDownload }
    /** Nexus says that the credential has no license. */
    | { state: "unlicensed" }
    /**
     * The server serves the bundle `version` at `/gui/`. `source` is absent when the last licensed answer named none, or
     * when an activation got no answer from Nexus and serves the recorded bundle.
     */
    | { state: "ready"; version: string; source?: LicenseSource }
    | { state: "failed"; message: string };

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
