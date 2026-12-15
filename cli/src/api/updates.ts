/** The phase of the update that the server applies. `idle` before an apply and after a bundle-only apply. */
export type UpdatePhase = "idle" | "downloading" | "installing" | "restarting" | "failed";

/** The apply of an update: its phase, and the reason for the person of a `failed` one. */
export type UpdateApply = { state: Exclude<UpdatePhase, "failed">; error: null } | { state: "failed"; error: { message: string } };

/**
 * The body of `GET /api/v1/updates`, `POST /api/v1/updates/check`, and `POST /api/v1/updates/apply`. Its shape does not
 * change with `API_VERSION`: a bundle that does not match the server must still read it and start an update. Each
 * version has no leading `v`.
 */
export type UpdatesState = {
    /** `latest` is `null` before the first check, when the release read failed, and for a build from source. */
    cli: { current: string; latest: string | null };
    /** `current` is `null` while the server serves no bundle. `latest` is `null` when the license answer named none. */
    bundle: { current: string | null; latest: string | null };
    /** True when a part has a `current` and a `latest` that are not equal. */
    available: boolean;
    /** The time of the last check, as ISO 8601, or `null` before the first one. */
    checkedAt: string | null;
    apply: UpdateApply;
};
